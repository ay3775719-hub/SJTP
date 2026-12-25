import { needsAttention, useHuntStore } from '../hunt/useHuntStore'
import { useEffect, useMemo, useRef, useState, type ComponentType, type MouseEventHandler } from 'react'
import type { IconProps } from '@phosphor-icons/react'
import { Aperture, CaretDown, CaretRight, ChatCircleDots, ClockCounterClockwise, Copy, DotsThree, Folder, FolderSimpleDashed, FunnelSimple, Gear, Heart, FilmStrip, ImageSquare, PencilSimple, Plus, Sparkle, Tag as TagIcon, Trash, Tray, WarningCircle } from '@phosphor-icons/react'
import type { Folder as MuseFolder, Tag } from '@shared/types/domain'
import { useAssetStore } from '../../stores/useAssetStore'
import { museApi } from '../../api/client'
import { useSmartCollectionEditorStore } from '../smartCollections/useSmartCollectionEditorStore'
import { useAIStore } from '../../stores/useAIStore'
import { useCollectionSuggestionStore } from '../smartCollections/useCollectionSuggestionStore'
import { useDuplicateStore } from '../../stores/useDuplicateStore'
import { useMuseAgentStore } from '../../stores/useMuseAgentStore'
import { showNotice, useNoticeStore } from '../../stores/useNoticeStore'
import { clearDraggingAssets, getDraggingAssets } from '../gallery/assetDragState'
import { flattenFolderTree, getDescendantFolderIds, type FolderTreeRow } from './folderTree'
import { cleanView, navigateAssetView } from './navigateAssetView'
import museIcon from '../../assets/muse-icon.png'
import './sidebar-hunt.css'

interface NavItemProps {
  icon: ComponentType<IconProps>
  iconTone?: 'blue' | 'recent' | 'video' | 'amber' | 'rose' | 'violet' | 'cyan' | 'danger' | 'neutral'
  iconWeight?: IconProps['weight']
  label: string
  count?: number
  active: boolean
  onClick: MouseEventHandler<HTMLButtonElement>
}

const formatCount = (value: number): string => value.toLocaleString('zh-CN')

function SidebarRow({ icon: Icon, iconTone, iconWeight = iconTone ? 'duotone' : 'regular', label, count, active, onClick }: NavItemProps): React.JSX.Element {
  return (
    <button className={`sidebar-item ${active ? 'active' : ''}`} onClick={onClick}>
      <Icon className="sidebar-icon" data-tone={iconTone} size={iconTone ? 17 : 16} weight={iconWeight} />
      <span className="sidebar-item-label">{label}</span>
      <span className="sidebar-spacer" />
      {count !== undefined && <span className="sidebar-count">{formatCount(count)}</span>}
    </button>
  )
}

function SidebarHuntHero({ active }: { active: boolean }): React.JSX.Element {
  const huntCount = useHuntStore((state) => state.tasks.filter(needsAttention).length)
  const running = useHuntStore((state) => state.tasks.filter((task) => task.state === 'planning' || task.state === 'running').length)
  const status = running ? 'running' : huntCount ? 'attention' : 'idle'
  const summary = huntCount
    ? [running && `${running} 个任务进行中`, huntCount > running && `${huntCount - running} 个任务暂停或待审核`].filter(Boolean).join('，')
    : '自动找图'

  return (
    <div className="sidebar-hunt-feature">
      <button
        type="button"
        className={`sidebar-item sidebar-hunt-hero${active ? ' active' : ''}`}
        data-status={status}
        aria-current={active ? 'page' : undefined}
        aria-label="AI 找图"
        aria-description={`图文 · 视频整组抓，${summary}`}
        title={summary}
        onClick={() => void useHuntStore.getState().openWorkbench()}
      >
        <span className="sidebar-hunt-icon"><Aperture size={20} weight="bold" aria-hidden /></span>
        <span className="sidebar-hunt-copy">
          <strong>AI 找图</strong>
          <span>图文 · 视频整组抓</span>
        </span>
        <span className="sidebar-hunt-pill">{huntCount > 99 ? '99+' : huntCount || '自动'}</span>
      </button>
    </div>
  )
}

function SidebarSectionHeader({ title, badge, actionLabel, disabled, onAction }: { title: string; badge?: string; actionLabel: string; disabled?: boolean; onAction?(): void }): React.JSX.Element {
  return (
    <div className="sidebar-heading">
      <span>{title}{badge && <b>{badge}</b>}</span>
      <button disabled={disabled} onClick={onAction} title={disabled ? '此功能尚未启用' : actionLabel} aria-label={actionLabel}><Plus size={15} /></button>
    </div>
  )
}

const COLLAPSED_FOLDERS_KEY = 'muse:collapsed-folders'

function readCollapsedFolders(): Set<string> {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(COLLAPSED_FOLDERS_KEY) ?? '[]')
    return new Set(Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : [])
  } catch { return new Set() }
}

function FolderItem({ row, collapsed, onToggle, onCreateChild, onRename, onRemove }: {
  row: FolderTreeRow
  collapsed: boolean
  onToggle(): void
  onCreateChild(folder: MuseFolder): void
  onRename(folder: MuseFolder): void
  onRemove(row: FolderTreeRow): void
}): React.JSX.Element {
  const huntOpen = useHuntStore(state => state.open)
  const { folder, depth, hasChildren, pathLabel } = row
  const query = useAssetStore((state) => state.query)
  const [over, setOver] = useState(false)
  const [overCount, setOverCount] = useState(0)
  const [menuOpen, setMenuOpen] = useState(false)
  const rowRef = useRef<HTMLDivElement>(null)
  const hasAssetDrag = (types: readonly string[]): boolean => types.includes('application/x-muse-asset-id')
  useEffect(() => {
    if (!menuOpen) return
    const close = (event: PointerEvent): void => { if (!rowRef.current?.contains(event.target as Node)) setMenuOpen(false) }
    window.addEventListener('pointerdown', close)
    return () => window.removeEventListener('pointerdown', close)
  }, [menuOpen])
  return (
    <div
      ref={rowRef}
      className={`folder-sidebar-row ${over ? 'folder-drop-target' : ''}`}
      style={{ marginInlineStart: depth * 14 }}
      title={pathLabel}
      onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setMenuOpen(false) }}
      onKeyDown={(event) => { if (event.key === 'Escape') setMenuOpen(false) }}
      onContextMenu={(event) => { event.preventDefault(); setMenuOpen(true) }}
      onDragOver={(event) => {
        if (!hasAssetDrag(event.dataTransfer.types)) return
        event.preventDefault()
        event.dataTransfer.dropEffect = query.folderId && query.folderId !== folder.id ? 'move' : 'copy'
        const nextCount = getDraggingAssets().length || Math.max(1, useAssetStore.getState().selectedIds.size)
        if (!over) setOver(true)
        if (overCount !== nextCount) setOverCount(nextCount)
      }}
      onDragLeave={(event) => {
        if (event.currentTarget.contains(event.relatedTarget as Node | null)) return
        setOver(false); setOverCount(0)
      }}
      onDrop={(event) => {
        const dragging = getDraggingAssets()
        if (!hasAssetDrag(event.dataTransfer.types) && !dragging.length) { setOver(false); setOverCount(0); return }
        event.preventDefault()
        const assetId = event.dataTransfer.getData('application/x-muse-asset-id') || event.dataTransfer.getData('text/plain')
        const { selectedIds } = useAssetStore.getState()
        const ids = dragging.length ? [...dragging] : assetId ? (selectedIds.has(assetId) ? [...selectedIds] : [assetId]) : []
        setOver(false); setOverCount(0); clearDraggingAssets()
        if (!ids.length) return
        if (query.folderId === folder.id) { showNotice(`素材已经在“${folder.name}”中`); return }
        const sourceFolderId = query.folderId
        void (async () => {
          try {
            if (sourceFolderId) await museApi.folders.moveAssets(ids, sourceFolderId, folder.id)
            else await museApi.folders.attachAssets(ids, folder.id)
            useNoticeStore.getState().show({
              message: sourceFolderId ? `已移动 ${ids.length} 项素材到“${folder.name}”` : `已添加 ${ids.length} 项素材到“${folder.name}”`,
              tone: 'success', actionLabel: '撤销',
              action: async () => {
                if (sourceFolderId) await museApi.folders.moveAssets(ids, folder.id, sourceFolderId)
                else await museApi.folders.detachAssets(ids, folder.id)
                showNotice('已撤销文件夹操作', 'success')
              }
            })
          } catch (error) { showNotice('文件夹操作失败', 'error', error instanceof Error ? error.message : String(error)) }
        })()
      }}
    >
      {hasChildren && <button type="button" className="folder-tree-toggle" aria-expanded={!collapsed} aria-label={`${collapsed ? '展开' : '折叠'} ${folder.name}`} onClick={onToggle}>
        {collapsed ? <CaretRight size={12} /> : <CaretDown size={12} />}
      </button>}
      <SidebarRow icon={Folder} label={folder.name} count={folder.assetCount} active={!huntOpen && query.folderId === folder.id} onClick={() => void navigateAssetView({ folderId: folder.id })} />
      {over && <span className="folder-drop-cue">{query.folderId ? '移动' : '添加'} {overCount} 项</span>}
      <button type="button" className="folder-actions-button" aria-label={`${folder.name}的更多操作`} aria-haspopup="menu" aria-expanded={menuOpen} title="文件夹操作" onClick={() => setMenuOpen((open) => !open)}><DotsThree size={17} weight="bold" /></button>
      {menuOpen && <div className="folder-actions-menu" role="menu">
        <button type="button" role="menuitem" onClick={() => { setMenuOpen(false); onCreateChild(folder) }}><Plus size={15} />新建子文件夹</button>
        <button type="button" role="menuitem" onClick={() => { setMenuOpen(false); onRename(folder) }}><PencilSimple size={15} />重命名</button>
        <button type="button" role="menuitem" className="danger" onClick={() => { setMenuOpen(false); onRemove(row) }}><Trash size={15} />删除文件夹…</button>
      </div>}
    </div>
  )
}

type TagAction = { type: 'rename' | 'merge' | 'remove'; tag: Tag }

function TagItem({ tag, active, canMerge, onAction }: {
  tag: Tag
  active: boolean
  canMerge: boolean
  onAction(action: TagAction): void
}): React.JSX.Element {
  const [menuOpen, setMenuOpen] = useState(false)
  const rowRef = useRef<HTMLDivElement>(null)
  const [openAbove, setOpenAbove] = useState(false)
  const openMenu = (): void => {
    const row = rowRef.current
    const bounds = row?.closest('.sidebar-scroll')?.getBoundingClientRect()
    setOpenAbove(Boolean(row && bounds && bounds.bottom - row.getBoundingClientRect().bottom < 110))
    setMenuOpen(true)
  }
  useEffect(() => {
    if (!menuOpen) return
    const close = (event: PointerEvent): void => { if (!rowRef.current?.contains(event.target as Node)) setMenuOpen(false) }
    window.addEventListener('pointerdown', close)
    return () => window.removeEventListener('pointerdown', close)
  }, [menuOpen])
  const choose = (type: TagAction['type']): void => {
    setMenuOpen(false)
    onAction({ type, tag })
  }
  return (
    <div ref={rowRef} className={`tag-sidebar-row ${openAbove ? 'tag-menu-above' : ''}`}
      onContextMenu={(event) => { event.preventDefault(); openMenu() }}
      onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setMenuOpen(false) }}
      onKeyDown={(event) => { if (event.key === 'Escape' && menuOpen) { event.stopPropagation(); setMenuOpen(false) } }}>
      <SidebarRow icon={TagIcon} label={tag.name} count={tag.assetCount ?? 0} active={active}
        onClick={(event) => {
          if (event.ctrlKey || event.metaKey) {
            useHuntStore.getState().closeWorkbench()
            void useAssetStore.getState().toggleTagFilter(tag.id)
          } else void navigateAssetView({ tagIds: [tag.id] })
        }} />
      <button type="button" className="folder-actions-button" aria-label={`${tag.name}的更多操作`} aria-haspopup="menu" aria-expanded={menuOpen}
        title="标签操作" onClick={() => { if (menuOpen) setMenuOpen(false); else openMenu() }}><DotsThree size={17} weight="bold" /></button>
      {menuOpen && <div className="folder-actions-menu" role="menu">
        <button type="button" role="menuitem" onClick={() => choose('rename')}><PencilSimple size={15} />重命名</button>
        {canMerge && <button type="button" role="menuitem" onClick={() => choose('merge')}><TagIcon size={15} />合并到其他标签…</button>}
        <button type="button" role="menuitem" className="danger" onClick={() => choose('remove')}><Trash size={15} />删除标签…</button>
      </div>}
    </div>
  )
}

function TagManagementDialog({ action, tags, onClose }: { action: TagAction; tags: Tag[]; onClose(): void }): React.JSX.Element {
  const { type, tag } = action
  const [name, setName] = useState(tag.name)
  const [targetId, setTargetId] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const target = tags.find(({ id }) => id === targetId)
  const title = type === 'rename' ? '重命名标签' : type === 'merge' ? '合并标签' : `删除“${tag.name}”？`
  const submit = async (): Promise<void> => {
    if (busy || (type === 'merge' && !target) || (type === 'rename' && !name.trim())) return
    setBusy(true)
    setError(null)
    try {
      if (type === 'rename') await museApi.tags.rename(tag.id, name)
      else {
        if (type === 'merge' && target) await museApi.tags.merge(tag.id, target.id)
        else await museApi.tags.remove(tag.id)
        const { query, primaryTagId, setQuery } = useAssetStore.getState()
        if (query.tagIds?.includes(tag.id)) {
          const replacement = type === 'merge' ? target?.id : undefined
          const tagIds = [...new Set(query.tagIds.flatMap((id) => id === tag.id ? (replacement ? [replacement] : []) : [id]))]
          await setQuery({ tagIds: tagIds.length ? tagIds : undefined }, undefined, primaryTagId === tag.id ? replacement : undefined)
        }
      }
      onClose()
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : String(reason)
      setError(message.replace(/^(?:Error invoking remote method '[^']+': Error: )?[A-Z_]+:\s*/, ''))
      setBusy(false)
    }
  }
  const close = (): void => { if (!busy) onClose() }
  return <div className="input-dialog-backdrop" onMouseDown={(event) => { if (event.currentTarget === event.target) close() }}>
    <form className={`input-dialog tag-management-dialog ${type === 'remove' ? 'delete-confirm' : ''}`} role="dialog" aria-modal="true" aria-label={title}
      onSubmit={(event) => { event.preventDefault(); void submit() }}
      onKeyDown={(event) => { event.stopPropagation(); if (event.key === 'Escape') close() }}>
      <strong>{title}</strong>
      {type === 'rename' && <input autoFocus aria-label="标签名称" value={name} disabled={busy} maxLength={80}
        onFocus={(event) => event.currentTarget.select()} onChange={(event) => setName(event.target.value)} />}
      {type === 'merge' && <>
        <select autoFocus aria-label="目标标签" value={targetId} disabled={busy} onChange={(event) => setTargetId(event.target.value)}>
          <option value="">选择目标标签</option>
          {tags.filter(({ id }) => id !== tag.id).map(({ id, name: label }) => <option key={id} value={id}>{label}</option>)}
        </select>
        {target && <p>将“{tag.name}”下的素材合并到“{target.name}”，并删除“{tag.name}”。</p>}
      </>}
      {type === 'remove' && <p>只会删除这个标签，不会删除其中的素材。</p>}
      {error && <p className="dialog-error" role="alert">{error}</p>}
      <div>
        <button type="button" autoFocus={type === 'remove'} disabled={busy} onClick={close}>取消</button>
        <button type="submit" className={type === 'remove' ? 'danger-button' : 'primary'}
          disabled={busy || (type === 'merge' && !target) || (type === 'rename' && (!name.trim() || name.trim() === tag.name))}>
          {type === 'rename' ? '保存' : type === 'merge' ? '合并' : '删除标签'}
        </button>
      </div>
    </form>
  </div>
}

export function Sidebar(): React.JSX.Element {
  const bootstrap = useAssetStore((state) => state.bootstrap)
  const query = useAssetStore((state) => state.query)
  const favoriteFilter = useAssetStore((state) => state.favoriteSource === 'toolbar')
  const setQuery = useAssetStore((state) => state.setQuery)
  const [dialog, setDialog] = useState<'folder' | 'tag' | null>(null)
  const [parentFolder, setParentFolder] = useState<MuseFolder | null>(null)
  const [collapsedIds, setCollapsedIds] = useState(readCollapsedFolders)
  const folders = bootstrap?.folders
  const folderRows = useMemo(() => flattenFolderTree(folders ?? [], collapsedIds), [folders, collapsedIds])
  useEffect(() => {
    try { localStorage.setItem(COLLAPSED_FOLDERS_KEY, JSON.stringify([...collapsedIds])) } catch { return }
  }, [collapsedIds])
  const [name, setName] = useState('')
  const [renameFolder, setRenameFolder] = useState<MuseFolder | null>(null)
  const [deleteFolder, setDeleteFolder] = useState<FolderTreeRow | null>(null)
  const [tagAction, setTagAction] = useState<TagAction | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const suggestionCount = useCollectionSuggestionStore((state) => state.result?.items.length ?? 0)
  const suggestionsOpen = useCollectionSuggestionStore((state) => state.open)
  const huntOpen = useHuntStore(state => state.open)
  const duplicatesOpen = useDuplicateStore((state) => state.open)
  const duplicateCount = useDuplicateStore((state) => state.status?.groupCount ?? 0)

  const submit = async (): Promise<void> => {
    const value = name.trim()
    if (!value || !dialog) return
    try {
      if (dialog === 'folder') {
        await museApi.folders.create(value, parentFolder?.id)
        if (parentFolder) setCollapsedIds((current) => new Set([...current].filter((id) => id !== parentFolder.id)))
      }
      else await museApi.tags.create(value)
      setDialog(null); setName(''); setActionError(null)
    } catch (error) { setActionError(error instanceof Error ? error.message : String(error)) }
  }

  if (!bootstrap) return <aside className="sidebar sidebar-loading" />
  const { stats } = bootstrap
  const navigate = (patch: Partial<typeof query>): void => { void navigateAssetView(patch) }
  const submitRename = async (): Promise<void> => {
    const value = name.trim()
    if (!renameFolder || !value) return
    try {
      await museApi.folders.rename(renameFolder.id, value)
      setRenameFolder(null); setName(''); setActionError(null)
    } catch (error) { setActionError(error instanceof Error ? error.message : String(error)) }
  }
  const confirmRemoveFolder = async (): Promise<void> => {
    if (!deleteFolder) return
    try {
      const removedId = deleteFolder.folder.id
      const removedIds = getDescendantFolderIds(bootstrap.folders, removedId)
      await museApi.folders.remove(removedId)
      setDeleteFolder(null); setActionError(null)
      setCollapsedIds((current) => new Set([...current].filter((id) => !removedIds.has(id))))
      const current = useAssetStore.getState().query.folderId
      if (current && removedIds.has(current)) await setQuery(cleanView)
    } catch (error) { setActionError(error instanceof Error ? error.message : String(error)) }
  }
  return (
    <aside className="sidebar">
      <div
        className="sidebar-titlebar app-drag-region"
        onDoubleClick={(event) => {
          if (!(event.target instanceof Element && event.target.closest('.no-drag'))) museApi.window.toggleMaximize()
        }}
      >
        <div className="brand"><img src={museIcon} alt="" />Muse</div>
      </div>
      <div className="sidebar-scroll">
        <SidebarHuntHero active={huntOpen} />
        <nav className="primary-nav" aria-label="素材导航">
          <SidebarRow icon={ImageSquare} iconTone="blue" label="全部素材" count={stats.total} active={!query.huntTaskId && !query.mediaType && !query.search && !query.naturalSearch && !query.searchResultSetId && (!query.favorite || favoriteFilter) && !query.deleted && !query.folderId && !query.unclassified && !query.tagIds?.length && !query.recent && !query.smartCollectionId && !duplicatesOpen && !huntOpen} onClick={() => navigate(cleanView)} />
          <SidebarRow icon={FilmStrip} iconTone="video" label="视频" count={stats.videos} active={query.mediaType === 'video' && !query.deleted && !duplicatesOpen && !huntOpen} onClick={() => navigate({ ...cleanView, mediaType: 'video' })} />
          <SidebarRow icon={FolderSimpleDashed} iconTone="amber" label="未分类" count={stats.unclassified} active={!query.mediaType && query.unclassified === true && !duplicatesOpen && !huntOpen} onClick={() => navigate({ ...cleanView, unclassified: true })} />
          <SidebarRow icon={Tray} iconTone="recent" label="最近添加" count={stats.recentlyAdded} active={!query.mediaType && query.recent === 'added' && !duplicatesOpen && !huntOpen} onClick={() => navigate({ ...cleanView, recent: 'added', sort: 'imported-desc' })} />
          <SidebarRow icon={ClockCounterClockwise} iconTone="neutral" label="最近使用" count={stats.recentlyOpened} active={!query.mediaType && query.recent === 'opened' && !duplicatesOpen && !huntOpen} onClick={() => navigate({ ...cleanView, recent: 'opened' })} />
          <SidebarRow icon={Heart} iconTone="rose" label="收藏" count={stats.favorites} active={!query.mediaType && query.favorite === true && !favoriteFilter && !query.unclassified && !query.folderId && !query.tagIds?.length && !query.recent && !query.smartCollectionId && !query.search && !query.naturalSearch && !query.searchResultSetId && !query.deleted && !duplicatesOpen && !huntOpen} onClick={() => navigate({ ...cleanView, favorite: true })} />
          <SidebarRow icon={Copy} iconTone="cyan" label="重复素材" count={duplicateCount} active={duplicatesOpen} onClick={() => { useHuntStore.getState().closeWorkbench(); void useDuplicateStore.getState().openPage() }} />
          <SidebarRow icon={Trash} iconTone="danger" label="回收站" count={stats.trash} active={query.deleted === true && !duplicatesOpen && !huntOpen} onClick={() => navigate({ ...cleanView, deleted: true })} />
        </nav>

        <section className="sidebar-section">
          <SidebarSectionHeader title="智能集合" badge="规则" actionLabel="创建智能集合" onAction={() => useSmartCollectionEditorStore.getState().openCreate()} />
          <div aria-label="整理建议入口"><SidebarRow icon={Sparkle} iconTone="violet" label="整理建议" count={suggestionCount} active={suggestionsOpen} onClick={() => { useHuntStore.getState().closeWorkbench(); void useCollectionSuggestionStore.getState().openPanel() }} /></div>
          {bootstrap.smartCollections.map((collection) => <div key={collection.id} className="smart-sidebar-row" onContextMenu={(event) => { event.preventDefault(); void museApi.smartCollections.showContextMenu(collection.id) }}><SidebarRow icon={collection.invalidRuleIds.length ? WarningCircle : FunnelSimple} label={collection.name} count={collection.assetCount} active={!huntOpen && query.smartCollectionId === collection.id} onClick={() => navigate({ ...cleanView, smartCollectionId: collection.id })} /></div>)}
          {bootstrap.smartCollections.length === 0 && <p className="sidebar-empty">尚未创建智能集合</p>}
        </section>

        <section className="sidebar-section">
          <SidebarSectionHeader title="文件夹" actionLabel="新建文件夹" onAction={() => { setActionError(null); setName(''); setParentFolder(null); setDialog('folder') }} />
          {folderRows.map((row) => <FolderItem key={row.folder.id} row={row} collapsed={collapsedIds.has(row.folder.id)}
            onToggle={() => setCollapsedIds((current) => {
              const next = new Set(current)
              if (!next.delete(row.folder.id)) next.add(row.folder.id)
              return next
            })}
            onCreateChild={(item) => { setActionError(null); setName(''); setParentFolder(item); setDialog('folder') }}
            onRename={(item) => { setActionError(null); setName(item.name); setRenameFolder(item) }}
            onRemove={(item) => { setActionError(null); setDeleteFolder(item) }} />)}
          {bootstrap.folders.length === 0 && <p className="sidebar-empty">还没有文件夹</p>}
        </section>

        <section className="sidebar-section">
          <SidebarSectionHeader title="标签" actionLabel="新建标签" onAction={() => { setActionError(null); setName(''); setDialog('tag') }} />
          {bootstrap.tags.map((tag) => <TagItem key={tag.id} tag={tag} active={!huntOpen && (query.tagIds?.includes(tag.id) ?? false)}
            canMerge={bootstrap.tags.length > 1} onAction={setTagAction} />)}
          {bootstrap.tags.length === 0 && <p className="sidebar-empty">还没有标签</p>}
        </section>
      </div>
      <div className="sidebar-bottom-actions">
        <button className="sidebar-agent" onClick={() => void useMuseAgentStore.getState().openPanel()}><span className="sidebar-agent-icon"><ChatCircleDots size={18} weight="duotone" /></span>Muse AI</button>
        <button className="sidebar-settings" onClick={() => useAIStore.getState().openSettings()}><Gear size={16} />设置 <small>v{bootstrap.appVersion}</small></button>
      </div>

      {dialog && (
        <div className="input-dialog-backdrop" onMouseDown={(event) => { if (event.currentTarget === event.target) setDialog(null) }}>
          <form className="input-dialog" onSubmit={(event) => { event.preventDefault(); void submit() }}>
            <strong>{dialog === 'tag' ? '新建标签' : parentFolder ? `在“${parentFolder.name}”下新建子文件夹` : '新建文件夹'}</strong>
            <input autoFocus value={name} onChange={(event) => setName(event.target.value)} maxLength={dialog === 'folder' ? 120 : 80} />
            {actionError && <p className="dialog-error">{actionError}</p>}
            <div><button type="button" onClick={() => setDialog(null)}>取消</button><button type="submit" className="primary" disabled={!name.trim()}>创建</button></div>
          </form>
        </div>
      )}
      {renameFolder && (
        <div className="input-dialog-backdrop" onMouseDown={(event) => { if (event.currentTarget === event.target) setRenameFolder(null) }}>
          <form className="input-dialog" onSubmit={(event) => { event.preventDefault(); void submitRename() }}>
            <strong>重命名文件夹</strong>
            <input autoFocus value={name} onFocus={(event) => event.currentTarget.select()} onChange={(event) => setName(event.target.value)} maxLength={120} />
            {actionError && <p className="dialog-error">{actionError}</p>}
            <div><button type="button" onClick={() => setRenameFolder(null)}>取消</button><button type="submit" className="primary" disabled={!name.trim() || name.trim() === renameFolder.name}>保存</button></div>
          </form>
        </div>
      )}
      {deleteFolder && (
        <div className="input-dialog-backdrop" onMouseDown={(event) => { if (event.currentTarget === event.target) setDeleteFolder(null) }}>
          <div className="input-dialog delete-confirm folder-delete-confirm">
            <strong><WarningCircle size={18} />删除“{deleteFolder.folder.name}”？</strong>
            {deleteFolder.descendantCount > 0
              ? <p>将同时删除其下 {formatCount(deleteFolder.descendantCount)} 个子文件夹，素材仍会保留在“全部素材”中。</p>
              : <p>不会删除其中的 <b>{formatCount(deleteFolder.folder.assetCount)}</b> 项素材，素材仍会保留在“全部素材”中。</p>}
            {actionError && <p className="dialog-error">{actionError}</p>}
            <div><button type="button" onClick={() => setDeleteFolder(null)}>取消</button><button type="button" className="danger-button" onClick={() => void confirmRemoveFolder()}>删除文件夹</button></div>
          </div>
        </div>
      )}
      {tagAction && <TagManagementDialog action={tagAction} tags={bootstrap.tags} onClose={() => setTagAction(null)} />}
    </aside>
  )
}
