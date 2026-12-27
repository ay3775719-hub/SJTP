import { create } from 'zustand'
import type { Asset, AssetOrientation, AssetQuery, BootstrapPayload, Folder, TrashPurgeResult, VisualSimilarityResult } from '@shared/types/domain'

interface SimilarityView {
  source: Asset
  sources: Asset[]
  scores: Record<string, number>
  tiers: Record<string, 'very_similar' | 'similar' | 'related'>
  indexedCount: number
  pendingCount: number
  searchMs: number
}

export type FavoriteSource = 'sidebar' | 'toolbar'
interface PreviousGalleryView { assets: Asset[]; total: number; nextCursor: string | null; query: AssetQuery; favoriteSource: FavoriteSource | undefined; primaryTagId: string | undefined; selectedIds: Set<string>; focusedId: string | null; anchorId: string | null; scrollTop: number }
interface GalleryPosition { loadedCount: number; scrollTop: number; focusedId: string | null; anchorId: string | null; selectedIds: string[] }
const galleryViewKey = (query: AssetQuery): string => JSON.stringify(Object.entries(query).filter(([key, value]) => key !== 'cursor' && key !== 'limit' && value !== undefined).sort(([a], [b]) => a.localeCompare(b)))
import { museApi } from '../api/client'
import { showNotice, useNoticeStore } from './useNoticeStore'
import { getDescendantFolderIds } from '../features/sidebar/folderTree'

interface AssetState {
  bootstrap: BootstrapPayload | null
  assets: Asset[]
  total: number
  nextCursor: string | null
  query: AssetQuery
  favoriteSource: FavoriteSource | undefined
  primaryTagId: string | undefined
  selectedIds: Set<string>
  focusedId: string | null
  anchorId: string | null
  loading: boolean
  importing: boolean
  loadingMore: boolean
  error: string | null
  zoom: number
  viewMode: 'masonry' | 'grid'
  previewOpen: boolean
  previewContext: { assets: Asset[]; focusedId: string } | null
  compareAssetIds: string[]
  comparedAssets: Asset[]
  undoDeletedIds: string[]
  similarity: SimilarityView | null
  agentResultTitle: string | null
  previousGalleryView: PreviousGalleryView | null
  galleryScrollTop: number
  galleryColumnCount: number
  galleryPositions: Record<string, GalleryPosition>
  navigationRequestId: number
  initialize(): Promise<void>
  refreshFromDatabase(scope?: 'all' | 'opened' | 'updated', updatedAssetIds?: string[]): Promise<void>
  recordOpened(id: string, openedAt: string): void
  loadAssets(nextQuery?: AssetQuery, favoriteSource?: FavoriteSource, primaryTagId?: string): Promise<void>
  loadMore(): Promise<void>
  setQuery(patch: Partial<AssetQuery>, favoriteSource?: FavoriteSource, primaryTagId?: string): Promise<void>
  toggleTagFilter(id: string): Promise<void>
  select(id: string, mode: 'replace' | 'toggle' | 'range'): void
  selectAll(): void
  clearSelection(): void
  moveFocus(delta: number): void
  setZoom(value: number): void
  setViewMode(value: 'masonry' | 'grid'): void
  setPreviewOpen(open: boolean): void
  openPreviewContext(assets: Asset[], focusedId: string): void
  movePreviewFocus(delta: number): void
  openCompare(ids?: string[]): void
  removeFromCompare(id: string): void
  closeCompare(): void
  toggleFavorite(id: string): Promise<void>
  setSelectedFavorite(favorite: boolean): Promise<void>
  setRating(ids: string[], rating: number): Promise<void>
  setNotes(id: string, notes: string): Promise<Asset | null>
  renameAsset(id: string, filename: string): Promise<Asset | null>
  importFromDialog(): Promise<void>
  importPaths(paths: string[]): Promise<void>
  importFromClipboard(): Promise<void>
  removeSelected(): Promise<void>
  removeAssets(ids: string[]): Promise<void>
  restoreSelected(): Promise<void>
  emptyTrash(): Promise<TrashPurgeResult | null>
  undo(): Promise<void>
  enterSimilarity(result: VisualSimilarityResult): void
  exitSimilarity(): void
  enterAgentSearch(title: string, resultSetId: string): Promise<void>
  exitAgentResult(): void
  setGalleryScrollTop(value: number): void
  setGalleryColumnCount(count: number): void
}

const messageFor = (error: unknown): string => error instanceof Error ? error.message.replace(/^[A-Z_]+:\s*/, '') : String(error)

export const MAX_INCREMENTAL_ASSET_UPDATES = 50

const usesNameSort = (query: AssetQuery): boolean => query.sort === 'name-asc' || query.sort === 'name-desc'

const emptyComparison = { compareAssetIds: [], comparedAssets: [] }

function updateComparison(state: AssetState, update: (asset: Asset) => Asset | null): Pick<AssetState, 'compareAssetIds' | 'comparedAssets'> {
  if (!state.compareAssetIds.length) return emptyComparison
  const comparedAssets = state.compareAssetIds.flatMap((id) => {
    const asset = state.comparedAssets.find((item) => item.id === id) ?? state.assets.find((item) => item.id === id)
    const updated = asset && update(asset)
    return updated ? [updated] : []
  })
  const compareAssetIds = comparedAssets.length === state.compareAssetIds.length
    ? state.compareAssetIds : comparedAssets.map((asset) => asset.id)
  return { compareAssetIds, comparedAssets }
}

function refreshComparison(state: AssetState, items: Asset[], keepFiltered: boolean): Pick<AssetState, 'compareAssetIds' | 'comparedAssets'> {
  return updateComparison(state, (asset) => items.find((item) => item.id === asset.id)
    ?? (keepFiltered || !state.assets.some((item) => item.id === asset.id) ? asset : null))
}

// Other filters depend on fields that asset:updated does not change, or use a full refresh.
function matchesMetadataFilters(asset: Asset, query: AssetQuery, folders: readonly Folder[] = []): boolean {
  const { tagIds } = query
  const folderIds = query.folderId ? getDescendantFolderIds(folders, query.folderId) : undefined
  const longEdge = Math.max(asset.width, asset.height)
  const orientation: AssetOrientation | undefined = asset.width > 0 && asset.height > 0
    ? (Math.abs(asset.width - asset.height) * 20 <= longEdge ? 'square' : asset.width < asset.height ? 'portrait' : 'landscape')
    : undefined
  return (!folderIds || asset.folderIds.some(id => folderIds.has(id))) &&
    (!query.mediaType || (asset.mediaType ?? 'image') === query.mediaType) &&
    (!query.unclassified || asset.folderIds.length === 0) &&
    (!tagIds?.length || tagIds.every((id) => asset.tags.some((tag) => tag.id === id))) &&
    (query.favorite === undefined || asset.favorite === query.favorite) &&
    (!query.minRating || asset.rating >= query.minRating) &&
    (!query.orientation || orientation === query.orientation) &&
    (!query.minLongEdge || longEdge >= query.minLongEdge) &&
    (!query.formats?.length || query.formats.some(format => format.toLowerCase() === asset.extension.toLowerCase()))
}

type AssetMetadataPatch = Partial<Pick<Asset, 'favorite' | 'rating' | 'filename' | 'notes'>>

function updateAssetMetadata(state: AssetState, patches: ReadonlyMap<string, AssetMetadataPatch>): Partial<AssetState> {
  const update = (assets: Asset[]): Asset[] => assets.map((asset) => {
    const patch = patches.get(asset.id)
    return patch ? { ...asset, ...patch } : asset
  })
  return {
    assets: update(state.assets),
    comparedAssets: update(state.comparedAssets),
    previewContext: state.previewContext && { ...state.previewContext, assets: update(state.previewContext.assets) },
    previousGalleryView: state.previousGalleryView && { ...state.previousGalleryView, assets: update(state.previousGalleryView.assets) }
  }
}

let readPendingGalleryScrollTop: (() => number | undefined) | undefined

export function registerGalleryScrollReader(read: () => number | undefined): () => void {
  readPendingGalleryScrollTop = read
  return () => {
    if (readPendingGalleryScrollTop === read) readPendingGalleryScrollTop = undefined
  }
}

export const useAssetStore = create<AssetState>((set, get) => ({
  bootstrap: null,
  assets: [], total: 0, nextCursor: null,
  query: { sort: 'imported-desc', limit: 160 },
  favoriteSource: undefined,
  primaryTagId: undefined,
  selectedIds: new Set(),
  focusedId: null,
  anchorId: null,
  loading: true,
  importing: false, loadingMore: false,
  error: null,
  zoom: 0.48,
  viewMode: 'masonry',
  previewOpen: false,
  previewContext: null,
  ...emptyComparison,
  undoDeletedIds: [],
  similarity: null, agentResultTitle: null, previousGalleryView: null, galleryScrollTop: 0,
  galleryColumnCount: 4,
  galleryPositions: {}, navigationRequestId: 0,

  initialize: async () => {
    set({ loading: true, error: null })
    try {
      const bootstrap = await museApi.app.getBootstrap()
      const query = get().query
      const page = await museApi.assets.list(query)
      set({
        bootstrap, assets: page.items, total: page.total, nextCursor: page.nextCursor, loading: false,
        zoom: bootstrap.preferences.galleryZoom, viewMode: bootstrap.preferences.galleryView,
        focusedId: null, selectedIds: new Set(), anchorId: null
      })
    } catch (error) { set({ error: messageFor(error), loading: false }) }
  },

  recordOpened: (id, openedAt) => set((state) => {
    const update = (assets: Asset[]): Asset[] => {
      const index = assets.findIndex(asset => asset.id === id)
      const asset = assets[index]
      if (!asset || (asset.lastOpenedAt && asset.lastOpenedAt >= openedAt)) return assets
      const updated = assets.slice()
      updated[index] = { ...asset, lastOpenedAt: openedAt }
      return updated
    }
    return {
      assets: update(state.assets),
      comparedAssets: update(state.comparedAssets),
      previewContext: state.previewContext && { ...state.previewContext, assets: update(state.previewContext.assets) },
      previousGalleryView: state.previousGalleryView && { ...state.previousGalleryView, assets: update(state.previousGalleryView.assets) }
    }
  }),

  refreshFromDatabase: async (scope = 'all', updatedAssetIds) => {
    try {
      const state = get()
      const bootstrap = await museApi.app.getBootstrap()
      if (scope === 'opened') {
        set({ bootstrap })
        const current = get()
        const usesOpenedDate = bootstrap.smartCollections.some(collection => collection.id === current.query.smartCollectionId && collection.rules.some(rule => rule.field === 'lastOpenedAt'))
        if (current.similarity || (current.query.recent !== 'opened' && !usesOpenedDate)) return
      }
      if (get().query !== state.query || get().loading) return
      if (scope === 'updated' && updatedAssetIds?.length && updatedAssetIds.length <= MAX_INCREMENTAL_ASSET_UPDATES) {
        const { query } = state
        // SQLite evaluates Lab matches, including newly analyzed colors on already visible assets.
        const needsFullRefresh = Boolean(state.similarity || query.huntTaskId || query.smartCollectionId || query.search || query.naturalSearch || query.searchResultSetId || query.sourceDomains?.length || query.sourceTypes?.length || query.similarColorHex)
        const beforeFetch = get()
        if (!needsFullRefresh || beforeFetch.previewContext || beforeFetch.previousGalleryView || beforeFetch.compareAssetIds.length) {
          const latest = new Map(await Promise.all([...new Set(updatedAssetIds)].map(async id => [id, await museApi.assets.get(id)] as const)))
          const current = get()
          if (current.query !== query || current.similarity !== state.similarity || current.loading) return
          const replaceAsset = (asset: Asset): Asset => {
            const updated = latest.get(asset.id)
            if (!updated) return asset
            // An opened event can arrive while the metadata requests are in flight.
            return asset.lastOpenedAt && asset.lastOpenedAt > (updated.lastOpenedAt ?? '')
              ? { ...updated, lastOpenedAt: asset.lastOpenedAt }
              : updated
          }
          const contexts = {
            previewContext: current.previewContext && { ...current.previewContext, assets: current.previewContext.assets.map(replaceAsset) },
            previousGalleryView: current.previousGalleryView && { ...current.previousGalleryView, assets: current.previousGalleryView.assets.map(replaceAsset) },
            // A metadata edit may remove an asset from the gallery filter while it is being compared.
            ...updateComparison(current, (asset) => latest.get(asset.id) === null ? null : replaceAsset(asset))
          }
          if (!needsFullRefresh) {
            const loaded = new Map(current.assets.map(asset => [asset.id, asset]))
            const restricted = Boolean(query.folderId || query.unclassified || query.tagIds?.length || query.favorite !== undefined || query.minRating || query.formats?.length || query.orientation || query.minLongEdge || query.similarColorHex)
            const nameSorted = usesNameSort(query)
            const removedIds = new Set<string>()
            let reloadPages = false
            for (const [id, asset] of latest) {
              const previous = loaded.get(id)
              const matches = asset !== null && matchesMetadataFilters(asset, query, bootstrap.folders)
              if (!previous && matches && (restricted || (nameSorted && current.nextCursor))) reloadPages = true
              if (previous && !matches) removedIds.add(id)
              if (previous && asset && nameSorted && previous.filename !== asset.filename) reloadPages = true
            }
            // A concurrently appended page may already reflect the removals in its offset and total.
            if (!reloadPages && (!removedIds.size || current.nextCursor === state.nextCursor)) {
              const assets = current.assets.filter(asset => !removedIds.has(asset.id)).map(replaceAsset)
              const total = Math.max(0, current.total - removedIds.size)
              const focusedRemoved = current.focusedId !== null && removedIds.has(current.focusedId)
              // Plain gallery cursors are row offsets. Shift the next one by the number of loaded rows removed.
              const nextCursor = current.nextCursor && assets.length < total
                ? String(Math.max(0, Number(current.nextCursor) - removedIds.size)) : null
              set({
                ...contexts, bootstrap, assets, total, nextCursor,
                selectedIds: removedIds.size ? new Set([...current.selectedIds].filter(id => !removedIds.has(id))) : current.selectedIds,
                ...(focusedRemoved ? { focusedId: null, previewOpen: current.previewOpen && current.previewContext !== null } : {}),
                ...(current.anchorId && removedIds.has(current.anchorId) ? { anchorId: null } : {})
              })
              return
            }
          }
          set(contexts)
        }
      }
      if (state.similarity) {
        const { source, sources } = state.similarity
        const result = sources.length > 1
          ? await museApi.visualSimilarity.findSimilarGroup(sources.map(({ id }) => id))
          : await museApi.visualSimilarity.findSimilar(source.id)
        if (get().query !== state.query || get().similarity !== state.similarity || get().loading) return
        const scores = Object.fromEntries(result.results.map((item) => [item.asset.id, item.score]))
        const tiers = Object.fromEntries(result.results.map((item) => [item.asset.id, item.tier])) as SimilarityView['tiers']
        const assets = result.results.map((item) => item.asset)
        set({ bootstrap, assets, total: assets.length, nextCursor: null, ...refreshComparison(get(), assets, scope === 'updated'), similarity: { source: result.source, sources: result.sources ?? [result.source], scores, tiers, indexedCount: result.indexedCount, pendingCount: result.pendingCount, searchMs: result.searchMs } })
        return
      }
      const activeCollectionExists = !state.query.smartCollectionId || bootstrap.smartCollections.some((collection) => collection.id === state.query.smartCollectionId)
      const query = activeCollectionExists ? state.query : { ...state.query, smartCollectionId: undefined }
      // Refresh text matches after metadata edits and reuse that result set for subsequent pages.
      const searchResultSetId = (query.search || query.naturalSearch) && scope !== 'opened' ? undefined : query.searchResultSetId
      let page = await museApi.assets.list({ ...query, searchResultSetId, cursor: undefined })
      const refreshedQuery = page.resultSetId ? { ...query, searchResultSetId: page.resultSetId } : query
      const items = [...page.items]
      while (page.nextCursor && items.length < Math.max(state.assets.length, get().assets.length)) {
        if (get().query !== state.query || get().loading) return
        page = await museApi.assets.list({ ...refreshedQuery, cursor: page.nextCursor })
        if (!page.items.length) break
        items.push(...page.items)
      }
      const current = get()
      if (current.query !== state.query || current.loading || current.similarity) return
      const focusedStillExists = items.some((asset) => asset.id === current.focusedId)
      const itemIds = new Set(items.map(asset => asset.id))
      const selected = new Set([...current.selectedIds].filter(id => itemIds.has(id)))
      set({
        bootstrap, query: refreshedQuery, assets: items, total: page.total, nextCursor: page.nextCursor,
        ...refreshComparison(current, items, scope === 'updated'),
        ...(focusedStillExists ? { selectedIds: selected } : {
          focusedId: null, selectedIds: new Set<string>(), anchorId: null,
          previewOpen: current.previewOpen && current.previewContext !== null
        })
      })
    } catch (error) { set({ error: messageFor(error) }) }
  },

  loadAssets: async (nextQuery, favoriteSource, primaryTagId) => {
    const previous = get()
    const query = { ...(nextQuery ?? previous.query), cursor: undefined }
    const galleryPositions = { ...previous.galleryPositions }
    if (!previous.loading && !previous.similarity && !previous.agentResultTitle) {
      galleryPositions[galleryViewKey(previous.query)] = { loadedCount: previous.assets.length, scrollTop: readPendingGalleryScrollTop?.() ?? previous.galleryScrollTop, focusedId: previous.focusedId, anchorId: previous.anchorId, selectedIds: [...previous.selectedIds] }
    }
    const position = galleryPositions[galleryViewKey(query)]
    const navigationRequestId = previous.navigationRequestId + 1
    const tagId = primaryTagId ?? previous.primaryTagId
    set({
      loading: true, loadingMore: false, error: null, query, galleryPositions, navigationRequestId,
      favoriteSource: query.favorite ? favoriteSource ?? previous.favoriteSource : undefined,
      primaryTagId: tagId && query.tagIds?.includes(tagId) ? tagId : undefined,
      previewOpen: false, previewContext: null, ...emptyComparison
    })
    try {
      const targetCount = Math.max(query.limit ?? 120, position?.loadedCount ?? 0)
      let page = await museApi.assets.list({ ...query, limit: Math.min(500, targetCount) })
      const items = [...page.items]
      while (page.nextCursor && items.length < targetCount) {
        if (get().navigationRequestId !== navigationRequestId) return
        page = await museApi.assets.list({ ...query, searchResultSetId: page.resultSetId ?? query.searchResultSetId, cursor: page.nextCursor, limit: Math.min(500, targetCount - items.length) })
        if (!page.items.length) break
        items.push(...page.items)
      }
      if (get().navigationRequestId !== navigationRequestId) return
      const ids = new Set(items.map(asset => asset.id))
      const effectiveQuery = page.resultSetId ? { ...query, searchResultSetId: page.resultSetId } : query
      const staysInAgentResult = previous.agentResultTitle && query.searchResultSetId === previous.query.searchResultSetId
      set({ assets: items, total: page.total, nextCursor: page.nextCursor, loading: false, query: effectiveQuery, similarity: null,
        agentResultTitle: staysInAgentResult ? previous.agentResultTitle : null,
        previousGalleryView: staysInAgentResult ? previous.previousGalleryView : null,
        galleryScrollTop: position?.scrollTop ?? 0,
        focusedId: position?.focusedId && ids.has(position.focusedId) ? position.focusedId : null,
        selectedIds: new Set(position?.selectedIds.filter(id => ids.has(id)) ?? []),
        anchorId: position?.anchorId && ids.has(position.anchorId) ? position.anchorId : null })
    } catch (error) { if (get().navigationRequestId === navigationRequestId) set({ error: messageFor(error), loading: false }) }
  },

  loadMore: async () => {
    const { nextCursor, loadingMore, query, similarity, loading } = get()
    if (similarity || loading) return
    if (!nextCursor || loadingMore) return
    set({ loadingMore: true })
    try {
      const page = await museApi.assets.list({ ...query, cursor: nextCursor })
      set((state) => state.query !== query || state.nextCursor !== nextCursor ? state : ({ assets: [...state.assets, ...page.items], total: page.total, nextCursor: page.nextCursor }))
    } catch (error) { set({ error: messageFor(error) }) }
    finally { set({ loadingMore: false }) }
  },

  setQuery: async (patch, favoriteSource, primaryTagId) => {
    const query = { ...get().query, ...patch, cursor: undefined }
    await get().loadAssets(query, favoriteSource, primaryTagId)
  },

  toggleTagFilter: async (id) => {
    const { query, setQuery } = get()
    const selected = query.tagIds ?? []
    const tagIds = selected.includes(id) ? selected.filter((tagId) => tagId !== id) : [...selected, id]
    await setQuery({ tagIds: tagIds.length ? tagIds : undefined })
  },

  select: (id, mode) => set((state) => {
    const selected = new Set(state.selectedIds)
    if (mode === 'replace') { selected.clear(); selected.add(id) }
    if (mode === 'toggle') selected.has(id) ? selected.delete(id) : selected.add(id)
    if (mode === 'range') {
      const start = state.assets.findIndex((asset) => asset.id === (state.anchorId ?? id))
      const end = state.assets.findIndex((asset) => asset.id === id)
      selected.clear()
      state.assets.slice(Math.min(start, end), Math.max(start, end) + 1).forEach((asset) => selected.add(asset.id))
    }
    return { selectedIds: selected, focusedId: selected.has(id) ? id : ([...selected].at(-1) ?? null), anchorId: mode === 'range' ? state.anchorId : id }
  }),

  selectAll: () => set((state) => ({ selectedIds: new Set(state.assets.map((asset) => asset.id)), focusedId: state.focusedId ?? state.assets[0]?.id ?? null })),
  clearSelection: () => set({ selectedIds: new Set(), focusedId: null, anchorId: null }),
  moveFocus: (delta) => set((state) => {
    if (!state.assets.length) return state
    const current = Math.max(0, state.assets.findIndex((asset) => asset.id === state.focusedId))
    const next = state.assets[Math.min(state.assets.length - 1, Math.max(0, current + delta))]
    return next ? { focusedId: next.id, selectedIds: new Set([next.id]), anchorId: next.id } : state
  }),

  setZoom: (zoom) => {
    const clampedZoom = Math.min(1, Math.max(0, zoom))
    set({ zoom: clampedZoom })
    void museApi.app.updatePreferences({ galleryZoom: clampedZoom })
  },
  setViewMode: (viewMode) => {
    set({ viewMode })
    void museApi.app.updatePreferences({ galleryView: viewMode })
  },
  setPreviewOpen: (previewOpen) => {
    set({ previewOpen, ...(previewOpen ? emptyComparison : { previewContext: null }) })
  },
  openPreviewContext: (assets, focusedId) => {
    if (!assets.some((asset) => asset.id === focusedId)) return
    set({ previewOpen: true, previewContext: { assets, focusedId }, ...emptyComparison })
  },
  movePreviewFocus: (delta) => set((state) => {
    const assets = state.previewContext?.assets ?? state.assets
    const focusedId = state.previewContext?.focusedId ?? state.focusedId
    const current = Math.max(0, assets.findIndex((asset) => asset.id === focusedId))
    const next = assets[Math.min(assets.length - 1, Math.max(0, current + delta))]
    if (!next) return state
    return state.previewContext
      ? { previewContext: { ...state.previewContext, focusedId: next.id } }
      : { focusedId: next.id, selectedIds: new Set([next.id]), anchorId: next.id }
  }),
  openCompare: (ids) => {
    const { assets, selectedIds, loading } = get()
    if (loading) return
    const selected = ids ? new Set(ids) : selectedIds
    const comparedAssets: Asset[] = []
    for (const asset of assets) {
      if (!selected.has(asset.id)) continue
      comparedAssets.push(asset)
      if (comparedAssets.length === 4) break
    }
    if (comparedAssets.length >= 2) set({
      comparedAssets, compareAssetIds: comparedAssets.map((asset) => asset.id), previewOpen: false, previewContext: null
    })
  },
  removeFromCompare: (id) => set((state) => updateComparison(state, (asset) => asset.id === id ? null : asset)),
  closeCompare: () => set(emptyComparison),
  toggleFavorite: async (id) => {
    try {
      const asset = await museApi.assets.toggleFavorite(id)
      set((state) => updateAssetMetadata(state, new Map([[id, { favorite: asset.favorite }]])))
    } catch (error) { showNotice('收藏操作失败', 'error', messageFor(error)) }
  },
  setSelectedFavorite: async (favorite) => {
    const ids = [...get().selectedIds]
    if (!ids.length) return
    try {
      const affectedCount = await museApi.assets.setFavorite(ids, favorite)
      if (affectedCount === ids.length) set((state) => updateAssetMetadata(state, new Map(ids.map((id) => [id, { favorite }]))))
      showNotice(favorite ? `已收藏 ${affectedCount} 项素材` : `已取消收藏 ${affectedCount} 项素材`, 'success')
    } catch (error) { showNotice('收藏操作失败', 'error', messageFor(error)) }
  },
  setRating: async (ids, rating) => {
    const assetIds = [...new Set(ids)]
    if (!assetIds.length) return
    try {
      const affectedCount = await museApi.assets.setRating(assetIds, rating)
      if (!affectedCount) return
      const patches = new Map<string, AssetMetadataPatch>()
      if (affectedCount === assetIds.length) {
        for (const id of assetIds) patches.set(id, { rating })
      } else {
        const { assets, comparedAssets, previewContext, previousGalleryView } = get()
        const visibleIds = new Set([...assets, ...comparedAssets, ...(previewContext?.assets ?? []), ...(previousGalleryView?.assets ?? [])].map((asset) => asset.id))
        const updated = await Promise.all(assetIds.filter((id) => visibleIds.has(id)).map((id) => museApi.assets.get(id)))
        for (const asset of updated) {
          if (asset) patches.set(asset.id, { rating: asset.rating })
        }
      }
      set((state) => updateAssetMetadata(state, patches))
    } catch (error) { showNotice('评分失败', 'error', messageFor(error)) }
  },
  setNotes: async (id, notes) => {
    try {
      const asset = await museApi.assets.setNotes(id, notes)
      set((state) => updateAssetMetadata(state, new Map([[id, { notes: asset.notes ?? '' }]])))
      return asset
    } catch (error) {
      showNotice('保存备注失败', 'error', messageFor(error))
      return null
    }
  },
  renameAsset: async (id, filename) => {
    try {
      const asset = await museApi.assets.rename(id, filename)
      set((state) => {
        const metadata = updateAssetMetadata(state, new Map([[id, { filename: asset.filename }]]))
        // Keep the old active filename so the refresh can detect a change in sort order.
        return usesNameSort(state.query) ? { ...metadata, assets: state.assets } : metadata
      })
      return asset
    } catch (error) {
      showNotice('重命名失败', 'error', messageFor(error))
      return null
    }
  },
  importFromDialog: async () => {
    set({ importing: true, error: null })
    try {
      const result = await museApi.desktop.openFileDialog(get().query.folderId)
      showImportResult(result)
    }
    catch (error) { showNotice('导入失败', 'error', messageFor(error)) }
    finally { set({ importing: false }) }
  },
  importPaths: async (paths) => {
    if (!paths.length) return
    set({ importing: true, error: null })
    try {
      const result = await museApi.assets.importPaths(paths, get().query.folderId)
      showImportResult(result)
    }
    catch (error) { showNotice('导入失败', 'error', messageFor(error)) }
    finally { set({ importing: false }) }
  },
  importFromClipboard: async () => {
    if (get().importing) return
    set({ importing: true, error: null })
    try {
      const result = await museApi.assets.importClipboard(get().query.folderId)
      showImportResult(result)
    } catch (error) { showNotice('粘贴导入失败', 'error', messageFor(error)) }
    finally { set({ importing: false }) }
  },
  removeSelected: () => get().removeAssets([...get().selectedIds]),
  removeAssets: async (ids) => {
    if (!ids.length) return
    try {
      await museApi.assets.remove(ids)
      set((state) => ({
        undoDeletedIds: ids,
        ...updateComparison(state, (asset) => ids.includes(asset.id) ? null : asset)
      }))
      useNoticeStore.getState().show({
        message: `已将 ${ids.length} 项素材移到回收站`, tone: 'success', actionLabel: '撤销',
        action: async () => {
          try {
            await museApi.assets.restore(ids)
            if (get().undoDeletedIds === ids) set({ undoDeletedIds: [] })
            showNotice('素材已恢复', 'success')
          } catch (error) { showNotice('恢复失败', 'error', messageFor(error)) }
        }
      })
    }
    catch (error) { showNotice('无法移到回收站', 'error', messageFor(error)) }
  },
  restoreSelected: async () => {
    const ids = [...get().selectedIds]
    if (!ids.length) return
    try {
      await museApi.assets.restore(ids)
      set({ selectedIds: new Set(), focusedId: null, anchorId: null, previewOpen: false })
      await get().refreshFromDatabase()
      showNotice(`已恢复 ${ids.length} 项素材`, 'success')
    } catch (error) { showNotice('恢复失败', 'error', messageFor(error)) }
  },
  emptyTrash: async () => {
    try {
      const result = await museApi.assets.emptyTrash()
      set({ selectedIds: new Set(), focusedId: null, anchorId: null, previewOpen: false, undoDeletedIds: [], error: null })
      await get().refreshFromDatabase()
      showNotice(`已永久清理 ${result.deletedCount} 项素材`, 'success', result.fileCleanupPending ? '部分缓存文件将在稍后清理' : undefined)
      return result
    } catch (error) { showNotice('清空回收站失败', 'error', messageFor(error)); return null }
  },
  undo: async () => {
    const ids = get().undoDeletedIds
    if (!ids.length) return
    try { await museApi.assets.restore(ids); set({ undoDeletedIds: [] }) }
    catch (error) { set({ error: messageFor(error) }) }
  },
  enterSimilarity: (result) => set((state) => {
    const previousGalleryView = state.previousGalleryView ?? { assets: state.assets, total: state.total, nextCursor: state.nextCursor, query: state.query, favoriteSource: state.favoriteSource, primaryTagId: state.primaryTagId, selectedIds: state.selectedIds, focusedId: state.focusedId, anchorId: state.anchorId, scrollTop: readPendingGalleryScrollTop?.() ?? state.galleryScrollTop }
    const scores = Object.fromEntries(result.results.map((item) => [item.asset.id, item.score]))
    const tiers = Object.fromEntries(result.results.map((item) => [item.asset.id, item.tier])) as SimilarityView['tiers']
    const assets = result.results.map((item) => item.asset), focusedId = assets[0]?.id ?? null
    return { previousGalleryView, agentResultTitle: null, similarity: { source: result.source, sources: result.sources ?? [result.source], scores, tiers, indexedCount: result.indexedCount, pendingCount: result.pendingCount, searchMs: result.searchMs }, assets, total: assets.length, nextCursor: null, focusedId, selectedIds: focusedId ? new Set([focusedId]) : new Set<string>(), anchorId: focusedId, loading: false, galleryScrollTop: 0, ...emptyComparison }
  }),
  exitSimilarity: () => set((state) => {
    if (!state.previousGalleryView) return { similarity: null, previousGalleryView: null, ...emptyComparison }
    const { scrollTop, ...view } = state.previousGalleryView
    return { ...view, galleryScrollTop: scrollTop, similarity: null, previousGalleryView: null, ...emptyComparison }
  }),
  enterAgentSearch: async (title, resultSetId) => {
    const state = get()
    const previousGalleryView = state.previousGalleryView ?? { assets: state.assets, total: state.total, nextCursor: state.nextCursor, query: state.query, favoriteSource: state.favoriteSource, primaryTagId: state.primaryTagId, selectedIds: state.selectedIds, focusedId: state.focusedId, anchorId: state.anchorId, scrollTop: readPendingGalleryScrollTop?.() ?? state.galleryScrollTop }
    set({ loading: true, error: null, ...emptyComparison })
    try {
      const query: AssetQuery = { searchResultSetId: resultSetId, sort: 'imported-desc', limit: 160 }
      const page = await museApi.assets.list(query)
      const focusedId = page.items[0]?.id ?? null
      set({ previousGalleryView, agentResultTitle: title, similarity: null, query, favoriteSource: undefined, primaryTagId: undefined, assets: page.items, total: page.total, nextCursor: page.nextCursor, focusedId, selectedIds: focusedId ? new Set([focusedId]) : new Set<string>(), anchorId: focusedId, loading: false, galleryScrollTop: 0 })
    } catch (error) { set({ error: messageFor(error), loading: false }) }
  },
  exitAgentResult: () => set((state) => {
    if (!state.previousGalleryView) return { agentResultTitle: null, previousGalleryView: null, ...emptyComparison }
    const { scrollTop, ...view } = state.previousGalleryView
    return { ...view, galleryScrollTop: scrollTop, agentResultTitle: null, similarity: null, previousGalleryView: null, ...emptyComparison }
  }),
  setGalleryScrollTop: (galleryScrollTop) => set({ galleryScrollTop }),
  setGalleryColumnCount: (count) => {
    if (!Number.isFinite(count)) return
    const galleryColumnCount = Math.max(1, Math.trunc(count))
    if (get().galleryColumnCount === galleryColumnCount) return
    set({ galleryColumnCount })
  }
}))

function showImportResult(result: { previewUnavailable?: number; imported: Asset[]; duplicateIds: string[]; failures: Array<{ path: string; message: string }> }): void {
  if (!result.imported.length && !result.duplicateIds.length && !result.failures.length) return
  const parts: string[] = []
  if (result.duplicateIds.length) parts.push(`${result.duplicateIds.length} 项已存在`)
  if (result.failures.length) parts.push(`${result.failures.length} 项失败`)
  const videoFailure = result.failures.find(f => /^视频(容器|检查工具)/.test(f.message))
  if (videoFailure) parts.push(videoFailure.message)
  if (result.previewUnavailable) parts.push(`${result.previewUnavailable} 个视频本机无法预览，已保留原件`)
  if (result.imported.length) showNotice(`已导入 ${result.imported.length} 项素材`, result.failures.length || result.previewUnavailable ? 'info' : 'success', parts.join(' · ') || undefined)
  else if (result.duplicateIds.length && !result.failures.length) showNotice('所选素材已经在 Muse 中', 'info')
  else showNotice('没有导入素材', 'error', parts.join(' · '))
}
