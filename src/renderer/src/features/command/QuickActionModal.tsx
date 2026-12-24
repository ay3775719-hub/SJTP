import { useHuntStore } from '../hunt/useHuntStore'
import { MagnifyingGlass } from '@phosphor-icons/react'
import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react'
import type { Asset, AssetQuery, Tag } from '@shared/types/domain'
import { museApi } from '../../api/client'
import { useAIStore } from '../../stores/useAIStore'
import { useAssetStore } from '../../stores/useAssetStore'
import { useDuplicateStore } from '../../stores/useDuplicateStore'
import { useVisualSimilarityStore } from '../../stores/useVisualSimilarityStore'
import { showNotice, useNoticeStore } from '../../stores/useNoticeStore'
import { flattenFolderTree } from '../sidebar/folderTree'
import { navigateAssetView } from '../sidebar/navigateAssetView'
import { useExportDialogStore } from '../export/useExportDialogStore'

interface Action { id: string; label: string; run(): void | Promise<void> }
interface ActionGroup { label: string; actions: Action[] }

const views: ReadonlyArray<readonly [string, string, Partial<AssetQuery>]> = [
  ['all', '全部素材', {}], ['video', '视频', { mediaType: 'video' }], ['unclassified', '未分类', { unclassified: true }],
  ['added', '最近添加', { recent: 'added', sort: 'imported-desc' }], ['opened', '最近使用', { recent: 'opened' }],
  ['favorite', '收藏', { favorite: true }], ['trash', '回收站', { deleted: true }]
]

function noticeWithUndo(message: string, undo: () => Promise<void>): void {
  useNoticeStore.getState().show({
    message, tone: 'success', actionLabel: '撤销',
    action: async () => {
      try { await undo(); showNotice('已撤销快速归类', 'success') }
      catch (error) { showNotice('撤销失败', 'error', error instanceof Error ? error.message : String(error)) }
    }
  })
}

async function placeInFolder(assets: Asset[], targetId: string, path: string, sourceId?: string): Promise<void> {
  const hadSource = (asset: Asset): boolean => sourceId !== undefined && asset.folderIds.includes(sourceId)
  const hadTarget = (asset: Asset): boolean => asset.folderIds.includes(targetId)
  const changedIds = assets.filter((asset) => hadSource(asset) || !hadTarget(asset)).map(({ id }) => id)
  if (!changedIds.length) { showNotice(`所选素材已在“${path}”中`); return }
  if (sourceId) await museApi.folders.moveAssets(changedIds, sourceId, targetId)
  else await museApi.folders.attachAssets(changedIds, targetId)

  noticeWithUndo(`已将 ${changedIds.length} 项素材归类到“${path}”`, async () => {
    const moved = assets.filter((asset) => hadSource(asset) && !hadTarget(asset)).map(({ id }) => id)
    const restored = assets.filter((asset) => hadSource(asset) && hadTarget(asset)).map(({ id }) => id)
    const added = assets.filter((asset) => !hadSource(asset) && !hadTarget(asset)).map(({ id }) => id)
    if (sourceId && moved.length) await museApi.folders.moveAssets(moved, targetId, sourceId)
    if (sourceId && restored.length) await museApi.folders.attachAssets(restored, sourceId)
    if (added.length) await museApi.folders.detachAssets(added, targetId)
  })
}

async function attachTag(assets: Asset[], tagOrName: Tag | string): Promise<void> {
  const tag = typeof tagOrName === 'string' ? await museApi.tags.create(tagOrName) : tagOrName
  const added = assets.filter((asset) => !asset.tags.some(({ id }) => id === tag.id)).map(({ id }) => id)
  if (!added.length) { showNotice(`所选素材已有标签“${tag.name}”`); return }
  await museApi.tags.attach(added, tag.id)
  noticeWithUndo(`已为 ${added.length} 项素材添加标签“${tag.name}”`, () => museApi.tags.detach(added, tag.id))
}

export default function QuickActionModal({ onClose }: { onClose(): void }): React.JSX.Element {
  const bootstrap = useAssetStore((state) => state.bootstrap)
  const assets = useAssetStore((state) => state.assets)
  const selectedIds = useAssetStore((state) => state.selectedIds)
  const query = useAssetStore((state) => state.query)
  const huntOpen = useHuntStore(state => state.open)
  const duplicatesOpen = useDuplicateStore((state) => state.open)
  const [search, setSearch] = useState('')
  const [highlightedId, setHighlightedId] = useState<string>()
  const running = useRef(false)
  const listId = useId()
  const optionRef = useRef<HTMLButtonElement>(null)
  const selected = query.deleted || duplicatesOpen || huntOpen || !selectedIds.size ? [] : assets.filter(({ id }) => selectedIds.has(id))
  const allFavorite = selected.every(({ favorite }) => favorite)
  const keyword = search.trim()
  const terms = keyword.toLowerCase().split(/\s+/)
  const matches = (label: string): boolean => terms.every((term) => label.toLowerCase().includes(term))
  const folders = flattenFolderTree(bootstrap?.folders ?? [])
  const tags = bootstrap?.tags ?? []
  const groups: ActionGroup[] = []

  if (selected.length) {
    const ids = selected.map(({ id }) => id)
    groups.push({ label: '归类到文件夹', actions: folders.filter(({ folder, pathLabel }) => folder.id !== query.folderId && matches(pathLabel)).map(({ folder, pathLabel }) => ({
      id: `place-${folder.id}`, label: pathLabel, run: () => placeInFolder(selected, folder.id, pathLabel, query.folderId)
    })) })
    const tagActions: Action[] = tags.filter(({ name }) => matches(name)).map((tag) => ({
      id: `add-tag-${tag.id}`, label: tag.name, run: () => attachTag(selected, tag)
    }))
    if (keyword && keyword.length <= 80 && !tags.some(({ name }) => name.toLowerCase() === keyword.toLowerCase())) {
      tagActions.push({ id: 'create-tag', label: `新建并添加标签 “${keyword}”`, run: () => attachTag(selected, keyword) })
    }
    groups.push({ label: '添加标签', actions: tagActions })
    const shortcuts: Action[] = [
      { id: 'toggle-favorite', label: allFavorite ? '取消收藏所选' : '收藏所选', run: () => useAssetStore.getState().setSelectedFavorite(!allFavorite) },
      ...(ids.length >= 2 && ids.length <= 4 ? [
        { id: 'compare', label: '并排对比', run: () => useAssetStore.getState().openCompare(ids) },
        { id: 'find-similar-group', label: '按这组图的氛围找相似', run: () => useVisualSimilarityStore.getState().findSimilarGroup(ids) }
      ] : []),
      { id: 'export-selection', label: '批量导出所选', run: () => useExportDialogStore.getState().open([...selectedIds]) },
      { id: 'trash-selection', label: '移到回收站', run: () => useAssetStore.getState().removeSelected() }
    ]
    groups.push({ label: '快捷操作', actions: shortcuts.filter(({ label }) => matches(label)) })
  }

  const jump = (id: string, label: string, patch: Partial<AssetQuery>): Action => ({ id, label, run: () => navigateAssetView(patch) })
  groups.push(
    { label: '跳转到视图', actions: [
      ...views.map(([id, label, patch]) => jump(`view-${id}`, label, patch)),
      { id: 'duplicates', label: '重复素材', run: () => { useHuntStore.getState().closeWorkbench(); return useDuplicateStore.getState().openPage() } },
      { id: 'hunt', label: 'AI 找图', run: () => useHuntStore.getState().openWorkbench() },
      { id: 'import', label: '导入图片', run: () => useAssetStore.getState().importFromDialog() },
      { id: 'settings', label: '打开设置', run: () => useAIStore.getState().openSettings() }
    ].filter(({ label }) => matches(label)) },
    { label: '跳转到文件夹', actions: folders.filter(({ pathLabel }) => matches(pathLabel)).map(({ folder, pathLabel }) => jump(`folder-${folder.id}`, pathLabel, { folderId: folder.id })) },
    { label: '跳转到标签', actions: tags.filter(({ name }) => matches(name)).map(({ id, name }) => jump(`tag-${id}`, name, { tagIds: [id] })) },
    { label: '跳转到智能集合', actions: (bootstrap?.smartCollections ?? []).filter(({ name }) => matches(name)).map(({ id, name }) => jump(`collection-${id}`, name, { smartCollectionId: id })) }
  )
  const actions = groups.flatMap(({ actions }) => actions)
  const activeIndex = Math.max(0, actions.findIndex(({ id }) => id === highlightedId))
  const active = actions[activeIndex]

  useEffect(() => { optionRef.current?.scrollIntoView?.({ block: 'nearest' }) }, [active?.id])

  const execute = (action: Action): void => {
    if (running.current) return
    running.current = true
    onClose()
    void Promise.resolve().then(action.run).catch((error) => {
      showNotice('快速操作失败', 'error', error instanceof Error ? error.message : String(error))
    })
  }

  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.nativeEvent.isComposing) return
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onClose(); return }
    if (event.key === 'Tab') { event.preventDefault(); return }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      if (actions.length) setHighlightedId(actions[(activeIndex + (event.key === 'ArrowDown' ? 1 : -1) + actions.length) % actions.length]?.id)
    }
    if (event.key === 'Enter') { event.preventDefault(); if (active && !event.repeat) execute(active) }
  }

  return <div className="quick-action-backdrop" onClick={(event) => { if (event.target === event.currentTarget) onClose() }}>
    <section className="quick-action-dialog" role="dialog" aria-modal="true" aria-label="快速操作" onKeyDown={onKeyDown}>
      <div className="quick-action-search">
        <MagnifyingGlass size={18} aria-hidden="true" />
        <input autoFocus role="combobox" aria-label="搜索快速操作" aria-expanded="true" aria-controls={listId}
          aria-activedescendant={active ? `${listId}-${active.id}` : undefined} value={search}
          onChange={(event) => { setSearch(event.target.value); setHighlightedId(undefined) }}
          placeholder={selected.length ? `归类已选 ${selected.length} 项素材，或搜索文件夹、标签、视图…` : '搜索文件夹、标签或视图快速跳转…'} />
      </div>
      <div className="quick-action-results" id={listId} role="listbox" aria-label="操作结果">
        {groups.filter(({ actions }) => actions.length).map(({ label, actions }) => <div key={label} role="group" aria-label={label}>
          <div className="quick-action-group-label" aria-hidden="true">{label}</div>
          {actions.map((action) => <button key={action.id} id={`${listId}-${action.id}`} type="button" role="option" tabIndex={-1}
            ref={action.id === active?.id ? optionRef : undefined} aria-selected={action.id === active?.id} title={action.label}
            onMouseDown={(event) => event.preventDefault()} onClick={() => execute(action)}>{action.label}</button>)}
        </div>)}
      </div>
      {!actions.length && <p className="quick-action-empty" role="status">没有匹配的操作</p>}
      <footer><span>↑ ↓ 选择</span><span>↵ 执行</span><span>Esc 关闭</span></footer>
    </section>
  </div>
}
