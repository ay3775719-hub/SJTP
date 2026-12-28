import { useRef, useState } from 'react'
import { ArrowSquareOut, CheckSquare, DotsThree, DownloadSimple, Trash } from '@phosphor-icons/react'
import type { HuntGroup, HuntTask } from '@shared/types/domain'
import { manualReviewOnly } from '@shared/huntPolicy'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../../components/ui/dialog'
import { Popover, PopoverContent, PopoverTrigger } from '../../components/ui/popover'
import { showNotice } from '../../stores/useNoticeStore'
import type { FolderTreeRow } from '../sidebar/folderTree'
import { HuntFolderDialog } from './HuntFolderDialog'
import { useHuntStore } from './useHuntStore'
import s from './hunt.module.css'

interface Props {
  number: string
  task: HuntTask
  group: HuntGroup
  folders: FolderTreeRow[]
  activeImportedCount: number
  eligibleCount: number
  reviewCount: number
  filtered: boolean
  onSelectAll(): void
}

export function HuntGroupActions({
  number, task, group, folders, activeImportedCount, eligibleCount, reviewCount, filtered, onSelectAll
}: Props) {
  const { approveGroup, assignGroupFolder, deleteGroup, openPost, loading } = useHuntStore()
  const [menu, setMenu] = useState(false)
  const [adding, setAdding] = useState(false)
  const [confirm, setConfirm] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const locked = task.state === 'planning' || task.state === 'running'
  const manual = manualReviewOnly(task)
  const approveCount = manual ? reviewCount : eligibleCount
  const approveHint = manual ? '仅将本组待审核的条目入库' : '将本组待审核和已淘汰的条目一起入库'
  const override = task.checkpoint?.groupFolders?.[group.id]
  const taskFolderLabel = folders.find((row) => row.folder.id === task.folderId)?.pathLabel
  const destination = override === undefined ? 'inherit' :
    folders.find((row) => row.folder.id === override)?.folder.id ?? 'none'

  function selectFolder(value: string) {
    setMenu(false)
    if (value === '__create__') {
      trigger.current?.focus()
      setAdding(true)
    } else if (value === 'inherit' || value === 'none') {
      void assignGroupFolder(group.id, { mode: value })
    } else {
      void assignGroupFolder(group.id, { mode: 'folder', folderId: value })
    }
  }
  function approve() {
    setMenu(false)
    void approveGroup(group.id)
  }
  async function remove(trashAssets: boolean) {
    if (locked || loading) return
    setConfirm(false)
    const result = await deleteGroup(group.id, trashAssets)
    if (!result) return
    const count = result.trashedAssetIds.length
    showNotice('已删除' + number + (count ? '，已将 ' + count + ' 项素材移入回收站' : ''), 'success')
  }

  const deleteButton = (
    <button type="button" className={s.groupIcon + ' ' + s.deleteGroup} aria-label={'删除' + number}
      title={locked ? '请先暂停任务再删除分组' : '删除整组'}
      disabled={locked || loading} onClick={() => activeImportedCount ? setConfirm(true) : void remove(false)}>
      <Trash size={16} />
    </button>
  )
  if (filtered) return (
    <>
      <button type="button" className={s.groupIcon} aria-label="打开原帖" title="打开原帖"
        onClick={() => void openPost(group.pageUrl)}>
        <ArrowSquareOut size={16} />
      </button>
      {deleteButton}
    </>
  )

  return (
    <>
      {reviewCount > 0 && (
        <button type="button" className={s.button} disabled={loading} onClick={approve} title={approveHint}>
          整组入库
        </button>
      )}
      <Popover open={menu} onOpenChange={setMenu}>
        <PopoverTrigger asChild>
          <button type="button" ref={trigger} className={s.groupIcon} aria-label={number + '更多操作'} title="更多操作">
            <DotsThree size={18} weight="bold" />
          </button>
        </PopoverTrigger>
        <PopoverContent align="end" className={s.groupMenu} aria-label={number + '更多操作'}
          onCloseAutoFocus={(event) => { if (adding) event.preventDefault() }}>
          <label className={s.menuFolder}>
            归入文件夹
            <select
              aria-label={number + '归入文件夹'}
              className={s.destination}
              data-override={override !== undefined}
              disabled={loading}
              value={destination}
              onChange={(event) => selectFolder(event.currentTarget.value)}
            >
              <option value="inherit">
                {taskFolderLabel ? '归入：' + taskFolderLabel + '（跟随任务）' : '不归入（跟随任务）'}
              </option>
              <option value="none">本组不归入文件夹</option>
              {folders.map(({ folder, pathLabel }) => (
                <option key={folder.id} value={folder.id}>归入：{pathLabel}</option>
              ))}
              <option value="__create__">+ 新建文件夹…</option>
            </select>
          </label>
          {eligibleCount > 0 && (
            <button type="button" disabled={loading} onClick={() => { setMenu(false); onSelectAll() }}>
              <CheckSquare size={15} />全选未入库（{eligibleCount}）
            </button>
          )}
          {approveCount > 0 && (
            <button type="button" disabled={loading} onClick={approve} title={approveHint}>
              <DownloadSimple size={15} />整组入库（{approveCount}）
            </button>
          )}
          <button type="button" onClick={() => { setMenu(false); void openPost(group.pageUrl) }}>
            <ArrowSquareOut size={15} />打开原帖
          </button>
        </PopoverContent>
      </Popover>
      {deleteButton}
      {adding && (
        <HuntFolderDialog
          description={'创建后仅用于' + number + '，本组已入库素材会同步归入。'}
          onClose={() => setAdding(false)}
          onAssign={async (folderId) => (await assignGroupFolder(group.id, { mode: 'folder', folderId })) !== null}
        />
      )}
      <Dialog open={confirm} onOpenChange={setConfirm}>
        <DialogContent className={s.confirm}>
          <header className={s.dialogHeader}>
            <DialogTitle>删除{number}？</DialogTitle>
            <DialogDescription>
              本组暂存文件将被清除。开启历史去重后，找图会跳过这篇帖子。其他分组仍在使用的素材会保留在图库。
            </DialogDescription>
          </header>
          <footer className={s.footer + ' ' + s.deleteOptions}>
            <button type="button" className={s.button} onClick={() => setConfirm(false)}>取消</button>
            <button type="button" className={s.button} disabled={locked || loading} onClick={() => void remove(false)}>
              仅移除分组记录（保留图库素材）
            </button>
            <button type="button" className={s.danger} disabled={locked || loading} onClick={() => void remove(true)}>
              连同已入库素材移入回收站（{activeImportedCount}）
            </button>
          </footer>
        </DialogContent>
      </Dialog>
    </>
  )
}
