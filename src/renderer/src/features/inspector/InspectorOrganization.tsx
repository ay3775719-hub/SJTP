import { Plus, X } from '@phosphor-icons/react'
import { useEffect, useRef, useState } from 'react'
import type { Asset } from '@shared/types/domain'
import { museApi } from '../../api/client'
import { useAssetStore } from '../../stores/useAssetStore'
import { useDuplicateStore } from '../../stores/useDuplicateStore'
import { useNaturalSearchStore } from '../../stores/useNaturalSearchStore'
import { showNotice, useNoticeStore } from '../../stores/useNoticeStore'
import { flattenFolderTree } from '../sidebar/folderTree'

type Membership = 'folder' | 'tag'
type NamedItem = { id: string; name: string }

function OrganizationChips({ items, empty, onNavigate, onDetach, busy }: {
  items: NamedItem[]
  empty: string
  onNavigate: (id: string) => void
  onDetach: (item: NamedItem) => void
  busy: boolean
}): React.JSX.Element {
  if (!items.length) return <span className="muted-copy">{empty}</span>
  return <div className="organization-chips">
    {items.map((item) => <span className="organization-chip" key={item.id}>
      <button type="button" title={item.name} onClick={() => onNavigate(item.id)}>{item.name}</button>
      <button
        type="button"
        className="organization-detach"
        aria-label={`移除 ${item.name}`}
        disabled={busy}
        onClick={(event) => { event.stopPropagation(); onDetach(item) }}
      ><X size={11} /></button>
    </span>)}
  </div>
}

export function InspectorOrganization({ asset }: { asset: Asset }): React.JSX.Element {
  const bootstrap = useAssetStore((state) => state.bootstrap)
  const setQuery = useAssetStore((state) => state.setQuery)
  const previewOpen = useAssetStore((state) => state.previewOpen)
  const compareOpen = useAssetStore((state) => state.compareAssetIds.length > 0)
  const [picker, setPicker] = useState<Membership | null>(null)
  const [tagName, setTagName] = useState('')
  const [busy, setBusy] = useState(false)
  const pickerRef = useRef<HTMLDivElement>(null)
  const folders = bootstrap?.folders ?? []
  const tags = bootstrap?.tags ?? []
  const attachedFolders = folders.filter((folder) => asset.folderIds.includes(folder.id))
  const availableFolders = flattenFolderTree(folders).filter(({ folder }) => !asset.folderIds.includes(folder.id))
  const attachedTagIds = new Set(asset.tags.map((tag) => tag.id))
  const availableTags = tags.filter((tag) => !attachedTagIds.has(tag.id))

  useEffect(() => {
    if (!picker) return
    if (previewOpen || compareOpen) { setPicker(null); return }
    const onPointerDown = (event: PointerEvent): void => {
      if (event.target instanceof Node && !pickerRef.current?.contains(event.target)) setPicker(null)
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.isComposing || pickerRef.current?.closest('[inert]')) return
      event.preventDefault()
      event.stopImmediatePropagation()
      pickerRef.current?.querySelector('button')?.focus()
      setPicker(null)
    }
    window.addEventListener('pointerdown', onPointerDown)
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      window.removeEventListener('pointerdown', onPointerDown)
      window.removeEventListener('keydown', onKeyDown, true)
    }
  }, [picker, previewOpen, compareOpen])

  const navigate = (kind: Membership, id: string): void => {
    useDuplicateStore.getState().closePage()
    useNaturalSearchStore.getState().resetPresentation()
    void setQuery({
      search: undefined, naturalSearch: undefined, searchResultSetId: undefined, unclassified: undefined,
      folderId: kind === 'folder' ? id : undefined, tagIds: kind === 'tag' ? [id] : undefined,
      smartCollectionId: undefined, favorite: undefined, recent: undefined, deleted: false
    })
  }

  const updateMembership = (kind: Membership, id: string, attach: boolean): Promise<void> => {
    const assetIds = [asset.id]
    if (kind === 'folder') return attach ? museApi.folders.attachAssets(assetIds, id) : museApi.folders.detachAssets(assetIds, id)
    return attach ? museApi.tags.attach(assetIds, id) : museApi.tags.detach(assetIds, id)
  }

  const changeMembership = async (kind: Membership, resolveItem: () => NamedItem | Promise<NamedItem>, attach: boolean): Promise<void> => {
    if (busy) return
    setBusy(true)
    const label = kind === 'folder' ? '文件夹' : '标签'
    try {
      const item = await resolveItem()
      await updateMembership(kind, item.id, attach)
      if (attach) {
        setPicker((current) => current === kind ? null : current)
        if (kind === 'tag') setTagName('')
        showNotice(kind === 'folder' ? `已添加到文件夹「${item.name}」` : `已添加标签「${item.name}」`, 'success')
        return
      }
      useNoticeStore.getState().show({
        message: kind === 'folder' ? `已从文件夹「${item.name}」移出` : `已移除标签「${item.name}」`,
        tone: 'success',
        actionLabel: '撤销',
        action: async () => {
          try {
            await updateMembership(kind, item.id, true)
            showNotice(`已撤销${label}操作`, 'success')
          } catch (error) { showNotice('撤销失败', 'error', error instanceof Error ? error.message : String(error)) }
        }
      })
    } catch (error) {
      showNotice(`${label}操作失败`, 'error', error instanceof Error ? error.message : String(error))
    } finally { setBusy(false) }
  }

  const createOrAttachTag = (): void => {
    const name = tagName.trim()
    if (!name) return
    const sameName = (tag: NamedItem): boolean => tag.name.localeCompare(name, undefined, { sensitivity: 'accent' }) === 0
    if (asset.tags.some(sameName)) {
      showNotice(`素材已添加标签「${name}」`)
      return
    }
    const existing = tags.find(sameName)
    void changeMembership('tag', () => existing ?? museApi.tags.create(name), true)
  }

  return <section className="inspector-section organization-section">
    <div className="organization-row">
      <h3>文件夹</h3>
      <OrganizationChips items={attachedFolders} empty="未分类" busy={busy} onNavigate={(id) => navigate('folder', id)} onDetach={(folder) => void changeMembership('folder', () => folder, false)} />
      <div className="organization-picker-anchor" ref={picker === 'folder' ? pickerRef : undefined}>
        <button type="button" className="organization-add" title="添加到文件夹" aria-label="添加到文件夹" aria-expanded={picker === 'folder'} onClick={() => setPicker(picker === 'folder' ? null : 'folder')}><Plus size={14} /></button>
        {picker === 'folder' && <div className="selection-popover organization-picker" role="group" aria-label="选择文件夹">
          {availableFolders.map(({ folder, pathLabel }) => <button type="button" key={folder.id} title={pathLabel} disabled={busy} onClick={() => void changeMembership('folder', () => ({ id: folder.id, name: pathLabel }), true)}>{pathLabel}</button>)}
          {!availableFolders.length && <p>没有可添加的文件夹</p>}
        </div>}
      </div>
    </div>
    <div className="organization-row">
      <h3>标签</h3>
      <OrganizationChips items={asset.tags} empty="未添加标签" busy={busy} onNavigate={(id) => navigate('tag', id)} onDetach={(tag) => void changeMembership('tag', () => tag, false)} />
      <div className="organization-picker-anchor" ref={picker === 'tag' ? pickerRef : undefined}>
        <button type="button" className="organization-add" title="添加标签" aria-label="添加标签" aria-expanded={picker === 'tag'} onClick={() => setPicker(picker === 'tag' ? null : 'tag')}><Plus size={14} /></button>
        {picker === 'tag' && <div className="selection-popover organization-picker tag-picker" role="group" aria-label="选择标签">
          <form onSubmit={(event) => { event.preventDefault(); createOrAttachTag() }}>
            <input autoFocus aria-label="输入或新建标签" placeholder="输入或新建标签" maxLength={80} value={tagName} onChange={(event) => setTagName(event.currentTarget.value)} />
            <button type="submit" disabled={busy || !tagName.trim()}>添加</button>
          </form>
          {!!availableTags.length && <div className="tag-picker-list">
            {availableTags.map((tag) => <button type="button" key={tag.id} disabled={busy} onClick={() => void changeMembership('tag', () => tag, true)}>{tag.name}</button>)}
          </div>}
        </div>}
      </div>
    </div>
  </section>
}
