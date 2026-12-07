// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Asset, AssetPage, AssetQuery } from '@shared/types/domain'

const api = vi.hoisted(() => ({ list: vi.fn(), get: vi.fn(), rename: vi.fn(), getBootstrap: vi.fn(), prepare: vi.fn(), findSimilar: vi.fn(), findSimilarGroup: vi.fn() }))
vi.mock('../api/client', () => ({ museApi: {
  assets: { list: api.list, get: api.get, rename: api.rename },
  app: { getBootstrap: api.getBootstrap },
  visualSimilarity: { prepare: api.prepare, findSimilar: api.findSimilar, findSimilarGroup: api.findSimilarGroup }
} }))
import { useAssetStore } from './useAssetStore'
import { useVisualSimilarityStore } from './useVisualSimilarityStore'

const assets = Array.from({ length: 1120 }, (_, index): Asset => ({
  id: `asset-${index}`, filename: `${index}.jpg`, originalFilename: `${index}.jpg`, extension: 'jpg', mimeType: 'image/jpeg',
  width: 120, height: 90, size: 1000, favorite: false, rating: 0,
  createdAt: '2026-11-24T00:00:00.000Z', importedAt: '2026-11-24T00:00:00.000Z', lastOpenedAt: null,
  sourceUrl: null, sourceDomain: null, sourceTitle: null, sourceAuthor: null, sourceSavedAt: null, importSource: 'local',
  thumbnailUrl: '', previewUrl: '', colors: [], colorAnalysis: null, folderIds: [], tags: [], ai: null
}))
const pageFor = (query: AssetQuery, rows = assets): AssetPage => {
  const offset = Number(query.cursor ?? 0)
  const items = rows.slice(offset, offset + Math.min(query.limit ?? 160, 500))
  return { items, total: rows.length, nextCursor: offset + items.length < rows.length ? String(offset + items.length) : null }
}

beforeEach(() => {
  vi.resetAllMocks()
  api.getBootstrap.mockResolvedValue({ smartCollections: [] })
  api.list.mockImplementation(async (query: AssetQuery) => pageFor(query))
  useAssetStore.setState({ ...useAssetStore.getInitialState(), loading: false, assets: assets.slice(0, 640), total: assets.length, nextCursor: '640', focusedId: 'asset-530', selectedIds: new Set(['asset-530']), anchorId: 'asset-530', previewOpen: true, galleryScrollTop: 19000 })
  useVisualSimilarityStore.setState(useVisualSimilarityStore.getInitialState())
})

describe('Tag and visual search refresh', () => {
  it('removes an asset when an incremental update leaves only one of the required tags', async () => {
    const first = { id: 'cold', name: '冷调', type: 'manual' } as const
    const second = { id: 'studio', name: '棚拍', type: 'manual' } as const
    const match = { ...assets[0]!, tags: [first, second] }
    useAssetStore.setState({ assets: [match], total: 1, nextCursor: null, query: { tagIds: [first.id, second.id] } })
    api.get.mockResolvedValue({ ...match, tags: [first] })
    await useAssetStore.getState().refreshFromDatabase('updated', [match.id])
    expect(useAssetStore.getState().assets).toEqual([])
    expect(useAssetStore.getState().total).toBe(0)
    expect(api.list).not.toHaveBeenCalled()
  })

  it('resumes the same group after model setup and keeps its reference IDs on refresh', async () => {
    const [source, second, candidate] = assets
    const sources = [source!, second!]
    const ids = sources.map(({ id }) => id)
    const result = {
      source: source!, sources, results: [{ asset: candidate!, score: 0.9, tier: 'very_similar' }],
      indexedCount: 3, totalEligible: 3, pendingCount: 0, searchMs: 1
    }
    api.prepare.mockResolvedValue({ modelState: 'ready' })
    api.findSimilarGroup.mockResolvedValue(result)
    const visual = useVisualSimilarityStore.getState()
    await visual.findSimilarGroup([...ids, ids[0]!])
    expect(useVisualSimilarityStore.getState()).toMatchObject({ setupOpen: true, pendingAssetIds: ids })
    expect(api.findSimilarGroup).not.toHaveBeenCalled()

    await visual.prepare()
    expect(useVisualSimilarityStore.getState()).toMatchObject({ setupOpen: false, pendingAssetIds: [], loading: false })
    expect(useAssetStore.getState().similarity?.sources).toEqual(sources)
    expect(api.findSimilarGroup).toHaveBeenCalledExactlyOnceWith(ids)
    await useAssetStore.getState().refreshFromDatabase()
    expect(api.findSimilarGroup.mock.calls).toEqual([[ids], [ids]])
    expect(api.findSimilar).not.toHaveBeenCalled()
    expect(useAssetStore.getState().assets).toEqual([candidate])
  })
})

describe('Gallery refresh while previewing paginated results', () => {
  it('updates the opened image and recent-use count without reloading any gallery pages', async () => {
    const state = useAssetStore.getState()
    const openedAt = '2026-11-24T06:00:00.000Z'
    api.getBootstrap.mockResolvedValueOnce({ smartCollections: [], stats: { recentlyOpened: 6 } })
    state.recordOpened('asset-530', openedAt)
    await state.refreshFromDatabase('opened')
    const current = useAssetStore.getState()
    expect(api.list).not.toHaveBeenCalled()
    expect(current.bootstrap?.stats.recentlyOpened).toBe(6)
    expect(current.assets[530]?.lastOpenedAt).toBe(openedAt)
    expect(current.assets[529]).toBe(state.assets[529])
    expect(current.previewOpen).toBe(true)
    expect(current.galleryScrollTop).toBe(19000)
  })

  it('refreshes the Recently Used view after recording an opened image', async () => {
    useAssetStore.setState({ query: { recent: 'opened', limit: 160 } })
    await useAssetStore.getState().refreshFromDatabase('opened')
    expect(api.list).toHaveBeenCalledWith({ recent: 'opened', limit: 160, cursor: undefined })
  })

  it('keeps all loaded pages, preview, selection and scroll during a full library refresh', async () => {
    await useAssetStore.getState().refreshFromDatabase()
    const state = useAssetStore.getState()
    expect(api.list.mock.calls.map(([query]) => query.cursor)).toEqual([undefined, '160', '320', '480'])
    expect(state.assets).toHaveLength(640)
    expect(state.nextCursor).toBe('640')
    expect(state.focusedId).toBe('asset-530')
    expect([...state.selectedIds]).toEqual(['asset-530'])
    expect(state.previewOpen).toBe(true)
    expect(state.galleryScrollTop).toBe(19000)
    await state.loadMore()
    expect(useAssetStore.getState().assets).toHaveLength(800)
    expect(new Set(useAssetStore.getState().assets.map(asset => asset.id)).size).toBe(800)
  })

  it('keeps a newer selection made while the refresh is pending', async () => {
    let resume!: () => void
    api.getBootstrap.mockImplementationOnce(() => new Promise(resolve => { resume = () => resolve({ smartCollections: [] }) }))
    const refresh = useAssetStore.getState().refreshFromDatabase()
    useAssetStore.getState().select('asset-540', 'replace')
    resume()
    await refresh
    expect(useAssetStore.getState().focusedId).toBe('asset-540')
    expect([...useAssetStore.getState().selectedIds]).toEqual(['asset-540'])
  })

  it('does not restore an old folder after navigation during a refresh', async () => {
    let resume!: () => void
    api.getBootstrap.mockImplementationOnce(() => new Promise(resolve => { resume = () => resolve({ smartCollections: [] }) }))
    const refresh = useAssetStore.getState().refreshFromDatabase()
    const newAssets = assets.slice(0, 3)
    useAssetStore.setState({ query: { folderId: 'another-folder', limit: 160 }, assets: newAssets })
    resume()
    await refresh
    expect(useAssetStore.getState().query.folderId).toBe('another-folder')
    expect(useAssetStore.getState().assets).toEqual(newAssets)
  })

  it('closes preview if the focused image really was removed from the query', async () => {
    api.list.mockImplementation(async (query: AssetQuery) => pageFor(query, assets.filter(asset => asset.id !== 'asset-530')))
    await useAssetStore.getState().refreshFromDatabase()
    expect(useAssetStore.getState().previewOpen).toBe(false)
    expect(useAssetStore.getState().focusedId).toBeNull()
  })

  it('rebuilds the keyword result set after a metadata change and reuses it across pages', async () => {
    useAssetStore.setState({ query: { search: '棚拍提示词', searchResultSetId: 'old', limit: 160 } })
    api.list.mockImplementation(async (query: AssetQuery) => ({ ...pageFor(query), resultSetId: 'new' }))
    await useAssetStore.getState().refreshFromDatabase('updated', ['asset-530'])
    expect(api.list.mock.calls.map(([query]) => query.searchResultSetId)).toEqual([undefined, 'new', 'new', 'new'])
    expect(useAssetStore.getState().query.searchResultSetId).toBe('new')
    expect(useAssetStore.getState().assets).toHaveLength(640)
  })

  it('refreshes a Lab filter in SQLite when the color of a visible asset changes', async () => {
    const query = { similarColorHex: '#D93829', limit: 160 }
    useAssetStore.setState({ query })
    api.list.mockImplementation(async (page: AssetQuery) => pageFor(page, assets.filter((asset) => asset.id !== 'asset-530')))
    await useAssetStore.getState().refreshFromDatabase('updated', ['asset-530'])
    expect(api.list).toHaveBeenCalledWith(expect.objectContaining(query))
    expect(useAssetStore.getState().assets.some(({ id }) => id === 'asset-530')).toBe(false)
  })

  it('ignores an obsolete load-more response after a refresh already advanced its cursor', async () => {
    let resume!: () => void
    api.list.mockImplementationOnce((query: AssetQuery) => new Promise(resolve => { resume = () => resolve(pageFor(query)) }))
    const more = useAssetStore.getState().loadMore()
    useAssetStore.setState({ assets: assets.slice(0, 800), nextCursor: '800' })
    resume()
    await more
    expect(useAssetStore.getState().assets).toHaveLength(800)
    expect(useAssetStore.getState().nextCursor).toBe('800')
  })
})

describe('Gallery comparison state', () => {
  it('requires two loaded assets, uses gallery order, and caps the selection at four', () => {
    const { openCompare } = useAssetStore.getState()
    openCompare(['asset-4', 'missing', 'asset-4'])
    expect(useAssetStore.getState().compareAssetIds).toEqual([])
    expect(useAssetStore.getState().previewOpen).toBe(true)

    useAssetStore.setState({ selectedIds: new Set(['asset-5', 'asset-4', 'asset-3', 'asset-2', 'asset-1']) })
    openCompare()
    expect(useAssetStore.getState().compareAssetIds).toEqual(['asset-1', 'asset-2', 'asset-3', 'asset-4'])
    expect(useAssetStore.getState().previewOpen).toBe(false)
  })

  it('keeps a single remaining asset, closes on removing the last, and resets on navigation', async () => {
    const { openCompare, removeFromCompare, loadAssets } = useAssetStore.getState()
    openCompare(['asset-2', 'asset-1'])
    removeFromCompare('asset-2')
    expect(useAssetStore.getState().compareAssetIds).toEqual(['asset-1'])
    removeFromCompare('asset-1')
    expect(useAssetStore.getState().compareAssetIds).toEqual([])
    openCompare(['asset-2', 'asset-1'])
    const navigation = loadAssets({ folderId: 'wardrobe' })
    expect(useAssetStore.getState().compareAssetIds).toEqual([])
    await navigation
  })

  it('drops assets removed from the active gallery by a database refresh', async () => {
    const { openCompare, refreshFromDatabase } = useAssetStore.getState()
    openCompare(['asset-2', 'asset-1'])
    const remaining = assets.filter((asset) => asset.id !== 'asset-2')
    api.list.mockImplementation(async (query: AssetQuery) => pageFor(query, remaining))
    await refreshFromDatabase()
    expect(useAssetStore.getState().compareAssetIds).toEqual(['asset-1'])
  })

  it('keeps a compared asset available after editing it out of the gallery filter', async () => {
    const first = { ...assets[1]!, rating: 5 }
    const second = { ...assets[2]!, rating: 5 }
    useAssetStore.setState({ query: { minRating: 5 }, assets: [first, second], total: 2, nextCursor: null })
    const { openCompare, refreshFromDatabase } = useAssetStore.getState()
    openCompare([first.id, second.id])
    api.get.mockResolvedValueOnce({ ...second, rating: 0 })
    await refreshFromDatabase('updated', [second.id])
    expect(useAssetStore.getState().assets).toEqual([first])
    expect(useAssetStore.getState().comparedAssets).toEqual([first, { ...second, rating: 0 }])

    api.list.mockResolvedValueOnce({ items: [first], total: 1, nextCursor: null })
    await refreshFromDatabase()
    expect(useAssetStore.getState().compareAssetIds).toEqual([first.id, second.id])
  })
})

describe('Incremental metadata refresh', () => {
  const original = assets[530]!
  const updated = { ...original, folderIds: ['target'] }

  it('updates a loaded asset and preview metadata without reloading any pages', async () => {
    const bootstrap = { smartCollections: [], folders: [{ id: 'target', assetCount: 1 }] }
    api.getBootstrap.mockResolvedValueOnce(bootstrap)
    api.get.mockResolvedValueOnce(updated)
    useAssetStore.getState().openPreviewContext([original], original.id)

    await useAssetStore.getState().refreshFromDatabase('updated', [original.id])

    const state = useAssetStore.getState()
    expect(api.get).toHaveBeenCalledExactlyOnceWith(original.id)
    expect(api.list).not.toHaveBeenCalled()
    expect(state.bootstrap).toBe(bootstrap)
    expect(state.assets[530]).toBe(updated)
    expect(state.assets[529]).toBe(assets[529])
    expect(state.previewContext?.assets[0]).toBe(updated)
    expect(state.total).toBe(1120)
    expect(state.nextCursor).toBe('640')
  })

  it('keeps a moved asset that still matches its ancestor and dimensions', async () => {
    const folders = [{ id: 'source', parentId: null }, { id: 'child', parentId: 'source' }, { id: 'target', parentId: 'child' }]
    const asset = { ...updated, width: 1026, height: 1080 }
    useAssetStore.setState({ query: { folderId: 'source', orientation: 'square', minLongEdge: 1080 } })
    api.getBootstrap.mockResolvedValueOnce({ smartCollections: [], folders })
    api.get.mockResolvedValueOnce(asset)
    await useAssetStore.getState().refreshFromDatabase('updated', [original.id])
    expect(api.list).not.toHaveBeenCalled()
    expect(useAssetStore.getState().assets[530]).toBe(asset)
    expect(useAssetStore.getState().selectedIds.has(original.id)).toBe(true)
  })

  it.each([{ folderId: 'source' }, { unclassified: true }])('removes an asset that leaves %j and keeps the next page contiguous', async (filter) => {
    const query = { ...filter, limit: 160 }
    useAssetStore.setState({ query })
    api.get.mockResolvedValueOnce(updated)
    const remaining = assets.filter(asset => asset.id !== original.id)
    api.list.mockImplementation(async (request: AssetQuery) => pageFor(request, remaining))

    await useAssetStore.getState().refreshFromDatabase('updated', [original.id])

    const state = useAssetStore.getState()
    expect(api.list).not.toHaveBeenCalled()
    expect(state.assets).toEqual(remaining.slice(0, 639))
    expect(state.total).toBe(1119)
    expect(state.nextCursor).toBe('639')
    expect(state.selectedIds.size).toBe(0)
    expect(state.focusedId).toBeNull()
    expect(state.anchorId).toBeNull()
    expect(state.previewOpen).toBe(false)
    await state.loadMore()
    expect(api.list).toHaveBeenCalledExactlyOnceWith({ ...query, cursor: '639' })
    expect(useAssetStore.getState().assets).toEqual(remaining.slice(0, 799))
  })

  it('reloads a restricted view when an unloaded asset now matches it', async () => {
    const newMember = { ...assets[700]!, folderIds: ['target'] }
    useAssetStore.setState({ query: { folderId: 'target', limit: 160 } })
    api.get.mockResolvedValueOnce(newMember)
    api.list.mockImplementation(async (request: AssetQuery) => pageFor(request, [newMember, ...assets.slice(0, 640)]))

    await useAssetStore.getState().refreshFromDatabase('updated', [newMember.id])

    expect(api.get).toHaveBeenCalledExactlyOnceWith(newMember.id)
    expect(api.list).toHaveBeenCalled()
    expect(useAssetStore.getState().assets[0]).toBe(newMember)
    expect(useAssetStore.getState().total).toBe(641)
  })

  it('reloads name-sorted pages after renaming from the inspector', async () => {
    useAssetStore.setState({ query: { sort: 'name-asc', limit: 160 } })
    const renamed = { ...original, filename: '000.jpg' }
    api.rename.mockResolvedValueOnce(renamed)
    api.get.mockResolvedValueOnce(renamed)
    api.list.mockImplementation(async (request: AssetQuery) => pageFor(request, [renamed, ...assets.filter(asset => asset.id !== original.id)]))

    await useAssetStore.getState().renameAsset(original.id, renamed.filename)
    await useAssetStore.getState().refreshFromDatabase('updated', [original.id])

    expect(api.list.mock.calls.map(([request]) => request.cursor)).toEqual([undefined, '160', '320', '480'])
    expect(useAssetStore.getState().assets[0]).toBe(renamed)
  })
})

describe('Gallery column count', () => {
  it('starts at four, updates to the truncated count and clamps to one', () => {
    const { galleryColumnCount, setGalleryColumnCount } = useAssetStore.getState()
    expect(galleryColumnCount).toBe(4)
    setGalleryColumnCount(7)
    expect(useAssetStore.getState().galleryColumnCount).toBe(7)
    setGalleryColumnCount(3.8)
    expect(useAssetStore.getState().galleryColumnCount).toBe(3)
    setGalleryColumnCount(-2)
    expect(useAssetStore.getState().galleryColumnCount).toBe(1)
    setGalleryColumnCount(0.8)
    expect(useAssetStore.getState().galleryColumnCount).toBe(1)
    setGalleryColumnCount(Number.NaN)
    setGalleryColumnCount(Number.POSITIVE_INFINITY)
    expect(useAssetStore.getState().galleryColumnCount).toBe(1)
  })

  it('keeps the same state and skips notifications when the count is unchanged', () => {
    const listener = vi.fn()
    const unsubscribe = useAssetStore.subscribe(listener)
    try {
      const state = useAssetStore.getState()
      state.setGalleryColumnCount(4)
      state.setGalleryColumnCount(4.9)
      expect(useAssetStore.getState()).toBe(state)
      expect(listener).not.toHaveBeenCalled()
    } finally {
      unsubscribe()
    }
  })
})

describe('Remembering folder browsing positions', () => {
  it('restores independent scroll positions, loaded ranges and selection when returning to folders', async () => {
    useAssetStore.setState({ query: { folderId: 'autumn', limit: 160, sort: 'imported-desc' } })
    await useAssetStore.getState().setQuery({ folderId: 'poses' })
    expect(useAssetStore.getState().galleryScrollTop).toBe(0)
    expect(useAssetStore.getState().focusedId).toBeNull()
    useAssetStore.getState().setGalleryScrollTop(1200)
    useAssetStore.getState().select('asset-12', 'replace')
    await useAssetStore.getState().setQuery({ folderId: 'autumn' })
    let state = useAssetStore.getState()
    expect(state.assets).toHaveLength(640)
    expect(state.galleryScrollTop).toBe(19000)
    expect(state.focusedId).toBe('asset-530')
    expect([...state.selectedIds]).toEqual(['asset-530'])
    expect(state.anchorId).toBe('asset-530')
    expect(state.previewOpen).toBe(false)
    await state.setQuery({ folderId: 'poses' })
    state = useAssetStore.getState()
    expect(state.assets).toHaveLength(160)
    expect(state.galleryScrollTop).toBe(1200)
    expect(state.focusedId).toBe('asset-12')
  })

  it('starts new folders at the top without inheriting another folder selection', async () => {
    await useAssetStore.getState().setQuery({ folderId: 'new-folder' })
    expect(useAssetStore.getState().galleryScrollTop).toBe(0)
    expect(useAssetStore.getState().selectedIds.size).toBe(0)
    expect(useAssetStore.getState().assets).toHaveLength(160)
  })

  it('ignores a slower folder response after the user switches again', async () => {
    let resume!: () => void
    api.list.mockImplementationOnce((query: AssetQuery) => new Promise(resolve => { resume = () => resolve(pageFor(query)) }))
    const slow = useAssetStore.getState().setQuery({ folderId: 'slow-folder' })
    await useAssetStore.getState().setQuery({ folderId: 'latest-folder' })
    useAssetStore.getState().setGalleryScrollTop(800)
    resume()
    await slow
    expect(useAssetStore.getState().query.folderId).toBe('latest-folder')
    expect(useAssetStore.getState().galleryScrollTop).toBe(800)
  })

  it('re-queries saved folders and drops selected assets that have since been removed', async () => {
    useAssetStore.setState({ query: { folderId: 'autumn', limit: 160 } })
    await useAssetStore.getState().setQuery({ folderId: 'poses' })
    api.list.mockImplementation(async (query: AssetQuery) => pageFor(query, assets.filter(asset => asset.id !== 'asset-530')))
    await useAssetStore.getState().setQuery({ folderId: 'autumn' })
    expect(useAssetStore.getState().focusedId).toBeNull()
    expect(useAssetStore.getState().selectedIds.size).toBe(0)
    expect(useAssetStore.getState().assets.some(asset => asset.id === 'asset-530')).toBe(false)
  })
})
