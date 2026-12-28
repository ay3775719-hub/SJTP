import { Aperture, ArrowCounterClockwise, ChatCircleText, Columns, Copy, DotsThree, Export, FolderSimplePlus, Sparkle, Star, Swatches, Tag, Trash, X } from '@phosphor-icons/react'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { copyAssets, dragToChat } from './assetTransfer'
import { museApi } from '../../api/client'
import { useAssetStore } from '../../stores/useAssetStore'
import { useVisualSimilarityStore } from '../../stores/useVisualSimilarityStore'
import { showNotice, useNoticeStore } from '../../stores/useNoticeStore'
import { flattenFolderTree } from '../sidebar/folderTree'
import { useExportDialogStore } from '../export/useExportDialogStore'
import { useHuntStore } from '../hunt/useHuntStore'
import { usePromptStudioStore } from '../studio/usePromptStudioStore'

type SelectionMenu = 'folder' | 'tag' | 'more'

interface DockAction {
  label: string
  title: string
  icon: React.JSX.Element
  collapseAt: number
  run: () => void
}

export function GallerySelectionBar(): React.JSX.Element {
  const assets = useAssetStore((state) => state.assets)
  const bootstrap = useAssetStore((state) => state.bootstrap)
  const query = useAssetStore((state) => state.query)
  const selectedIds = useAssetStore((state) => state.selectedIds)
  const clearSelection = useAssetStore((state) => state.clearSelection)
  const removeSelected = useAssetStore((state) => state.removeSelected)
  const restoreSelected = useAssetStore((state) => state.restoreSelected)
  const setSelectedFavorite = useAssetStore((state) => state.setSelectedFavorite)
  const openCompare = useAssetStore((state) => state.openCompare)
  const [menu, setMenu] = useState<SelectionMenu | null>(null)
  const [width, setWidth] = useState(Infinity)
  const previewOpen = useAssetStore((state) => state.previewOpen)
  const compareOpen = useAssetStore((state) => state.compareAssetIds.length > 0)
  const [tagName, setTagName] = useState('')
  const rootRef = useRef<HTMLDivElement>(null)
  const ids = [...selectedIds]
  const selectedAssets = assets.filter((asset) => selectedIds.has(asset.id))
  const allFavorite = selectedAssets.length > 0 && selectedAssets.every((asset) => asset.favorite)

  const canCompare = ids.length >= 2 && ids.length <= 4
  const collapseExtrasAt = query.deleted ? 560 : canCompare ? 860 : 700
  const actions: DockAction[] = []
  if (!query.deleted) {
    const label = allFavorite ? '取消收藏' : '收藏'
    actions.push({
      label, title: label, collapseAt: canCompare && allFavorite ? 910 : collapseExtrasAt,
      icon: <Star size={18} weight={allFavorite ? 'fill' : 'duotone'} className="icon-favorite" />,
      run: () => void setSelectedFavorite(!allFavorite)
    })
  }
  actions.push(
    { label: '复制', title: '复制所选 (Ctrl+C)', collapseAt: 560, icon: <Copy size={18} weight="duotone" className="icon-copy" />, run: () => void copyAssets(ids) },
    { label: '导出', title: '导出所选素材', collapseAt: 560, icon: <Export size={18} weight="duotone" className="icon-export" />, run: () => useExportDialogStore.getState().open(ids) },
    { label: '拖到聊天', title: '打开原生文件托盘，再拖入 ChatGPT 等网页聊天框', collapseAt: collapseExtrasAt, icon: <ChatCircleText size={18} weight="duotone" className="icon-chat" />, run: () => dragToChat(ids) }
  )
  if (canCompare) {
    if (!query.deleted && selectedAssets.length === ids.length && selectedAssets.every(a => a.mediaType === 'image')) {
      actions.push({
        label: '参考板', title: '提炼共同风格并生成参考板与提示词', collapseAt: 860,
        icon: <Swatches size={18} weight="duotone" className="icon-board" />,
        run: () => usePromptStudioStore.getState().open(ids)
      })
    }
    actions.push({ label: '并排对比', title: '并排对比 (C)', collapseAt: query.deleted ? 560 : 680, icon: <Columns size={18} weight="duotone" className="icon-compare" />, run: () => openCompare(ids) })
    if (!query.deleted) actions.push({
      label: '找相似', title: '按这组图的氛围找相似', collapseAt: 620,
      icon: <Sparkle size={18} weight="duotone" className="icon-similar" />,
      run: () => void useVisualSimilarityStore.getState().findSimilarGroup(ids)
    })
  }
  if (!query.deleted && ids.length >= 1 && ids.length <= 4) actions.push({
    label: '按样图找图', title: '以所选图片为风格参考发起 AI 找图', collapseAt: 760,
    icon: <Aperture size={18} weight="duotone" className="icon-hunt" />,
    run: () => {
      const references = selectedAssets.map(({ id, filename, mediaType, thumbnailUrl, folderIds }) => ({
        id, filename, mediaType, thumbnailUrl, folderIds
      }))
      const common = references[0]?.folderIds.filter((id) => references.every((item) => item.folderIds.includes(id))) ?? []
      const folderId = query.folderId && common.includes(query.folderId) ? query.folderId : common[0]
      void useHuntStore.getState().openCreateWithReferences(references, folderId ?? null)
    }
  })
  const overflow = actions.filter((action) => width <= action.collapseAt)
  const renderAction = ({ label, title, icon, run }: DockAction): React.JSX.Element => (
    <button key={label} type="button" title={title} aria-label={label} onClick={() => { setMenu(null); run() }}>{icon}{label}</button>
  )

  // The side panes resize independently of the Electron window.
  useLayoutEffect(() => {
    const workspace = rootRef.current?.closest('.asset-workspace')
    if (!workspace) return
    const measure = (): void => setWidth(workspace.clientWidth)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(workspace)
    return () => observer.disconnect()
  }, [])

  const canOpen = !previewOpen && !compareOpen && (menu !== 'more' || overflow.length > 0)
  useEffect(() => {
    if (!menu) return
    if (!canOpen) { setMenu(null); return }
    const close = (event: PointerEvent): void => {
      const target = event.target
      if (target instanceof Element && rootRef.current?.contains(target) && target.closest('.selection-popover, [aria-expanded]')) return
      setMenu(null)
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.isComposing || rootRef.current?.closest('[inert]')) return
      event.preventDefault()
      event.stopImmediatePropagation()
      rootRef.current?.querySelector<HTMLButtonElement>('[aria-expanded="true"]')?.focus()
      setMenu(null)
    }
    window.addEventListener('pointerdown', close)
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      window.removeEventListener('pointerdown', close)
      window.removeEventListener('keydown', onKeyDown, true)
    }
  }, [menu, canOpen])

  const toggle = (target: SelectionMenu): void => setMenu((current) => current === target ? null : target)

  const placeInFolder = async (folderId: string, folderName: string): Promise<void> => {
    const sourceFolderId = query.folderId
    if (sourceFolderId === folderId) {
      showNotice(`素材已经在“${folderName}”中`)
      setMenu(null)
      return
    }
    try {
      if (sourceFolderId) await museApi.folders.moveAssets(ids, sourceFolderId, folderId)
      else await museApi.folders.attachAssets(ids, folderId)
      setMenu(null)
      useNoticeStore.getState().show({
        message: sourceFolderId ? `已移动 ${ids.length} 项素材到“${folderName}”` : `已添加 ${ids.length} 项素材到“${folderName}”`,
        tone: 'success',
        actionLabel: '撤销',
        action: async () => {
          if (sourceFolderId) await museApi.folders.moveAssets(ids, folderId, sourceFolderId)
          else await museApi.folders.detachAssets(ids, folderId)
          showNotice('已撤销文件夹操作', 'success')
        }
      })
    } catch (error) {
      showNotice('文件夹操作失败', 'error', error instanceof Error ? error.message : String(error))
    }
  }

  const attachTag = async (tagId: string, name: string): Promise<void> => {
    try {
      await museApi.tags.attach(ids, tagId)
      setMenu(null)
      setTagName('')
      useNoticeStore.getState().show({
        message: `已为 ${ids.length} 项素材添加“${name}”标签`,
        tone: 'success',
        actionLabel: '撤销',
        action: async () => {
          await museApi.tags.detach(ids, tagId)
          showNotice('已撤销标签操作', 'success')
        }
      })
    } catch (error) {
      showNotice('添加标签失败', 'error', error instanceof Error ? error.message : String(error))
    }
  }

  const createOrAttachTag = async (): Promise<void> => {
    const name = tagName.trim()
    if (!name) return
    const existing = bootstrap?.tags.find((tagItem) => tagItem.name.localeCompare(name, undefined, { sensitivity: 'accent' }) === 0)
    if (existing) return attachTag(existing.id, existing.name)
    try {
      const created = await museApi.tags.create(name)
      await attachTag(created.id, created.name)
    } catch (error) {
      showNotice('创建标签失败', 'error', error instanceof Error ? error.message : String(error))
    }
  }

  return (
    <div ref={rootRef} className="selection-action-bar" role="toolbar" aria-label="所选素材操作">
      <strong>已选择 {ids.length} 项</strong>
      {!query.deleted && <>
        <button type="button" aria-label="文件夹" aria-expanded={menu === 'folder'} onClick={() => toggle('folder')}><FolderSimplePlus size={18} weight="duotone" className="icon-folder" />文件夹</button>
        {menu === 'folder' && <div className="selection-popover folder-picker" role="menu">
          <div className="selection-popover-title">移动或添加到文件夹</div>
          {flattenFolderTree(bootstrap?.folders ?? []).map(({ folder, pathLabel }) => <button type="button" role="menuitem" key={folder.id} title={pathLabel} aria-label={pathLabel} disabled={query.folderId === folder.id} onClick={() => void placeInFolder(folder.id, pathLabel)}><span>{pathLabel}</span><small>{folder.assetCount}</small></button>)}
          {!bootstrap?.folders.length && <p>还没有文件夹</p>}
        </div>}
        <button type="button" aria-label="标签" aria-expanded={menu === 'tag'} onClick={() => toggle('tag')}><Tag size={18} weight="duotone" className="icon-tag" />标签</button>
        {menu === 'tag' && <div className="selection-popover tag-picker">
          <form onSubmit={(event) => { event.preventDefault(); void createOrAttachTag() }}>
            <input autoFocus value={tagName} onChange={(event) => setTagName(event.currentTarget.value)} placeholder="输入或新建标签" maxLength={80} />
            <button type="submit" title="添加标签" aria-label="添加" disabled={!tagName.trim()}>添加</button>
          </form>
          {!!bootstrap?.tags.length && <div className="tag-picker-list">{bootstrap.tags.map((tagItem) => <button type="button" key={tagItem.id} title={tagItem.name} aria-label={tagItem.name} onClick={() => void attachTag(tagItem.id, tagItem.name)}><span>{tagItem.name}</span><small>{tagItem.assetCount ?? 0}</small></button>)}</div>}
        </div>}
      </>}
      {actions.filter((action) => width > action.collapseAt).map(renderAction)}
      {overflow.length > 0 && <>
        <button type="button" aria-label="更多" aria-expanded={menu === 'more'} onClick={() => toggle('more')}><DotsThree size={18} weight="bold" />更多</button>
        {menu === 'more' && <div className="selection-popover selection-more" role="group" aria-label="更多操作">{overflow.map(renderAction)}</div>}
      </>}
      <span className="selection-action-divider" />
      {query.deleted
        ? <button type="button" className="restore" title="恢复所选素材" onClick={() => void restoreSelected()}><ArrowCounterClockwise size={18} weight="duotone" />恢复</button>
        : <button type="button" className="danger" onClick={() => void removeSelected()} title="移到回收站 (Delete)" aria-label="回收站"><Trash size={18} weight="duotone" />回收站</button>}
      <button type="button" className="selection-clear" onClick={clearSelection} aria-label="取消选择" title="取消选择 (Esc)"><X size={18} /></button>
    </div>
  )
}
