import { useMemo, useState } from 'react'
import { ArrowRight, CheckSquareOffset, FolderPlus, FolderSimple, Images, Plus, Trash } from '@phosphor-icons/react'
import type { HuntDetail } from '@shared/types/domain'
import { Dialog, DialogContent, DialogTitle, DialogDescription } from '../../components/ui/dialog'
import { HuntFolderDialog } from './HuntFolderDialog'
import { useAssetStore } from '../../stores/useAssetStore'
import { useNaturalSearchStore } from '../../stores/useNaturalSearchStore'
import { showNotice } from '../../stores/useNoticeStore'
import { flattenFolderTree, type FolderTreeRow } from '../sidebar/folderTree'
import { useHuntStore } from './useHuntStore'
import s from './hunt.module.css'

export function useHuntFolders() {
  const folders = useAssetStore((st) => st.bootstrap?.folders)
  return useMemo(() => flattenFolderTree(folders ?? []), [folders])
}

export function HuntBatchActions({ task, folders }: { task: HuntDetail; folders: FolderTreeRow[] }) {
  const {
    review,
    loading,
    updateTaskConfig,
    assignTaskFolder,
    continueMoreGroups,
    rescueItems,
    trashTaskAssets,
    closeWorkbench,
    refreshTasks
  } = useHuntStore()
  const [confirm, setConfirm] = useState<string[] | null>(null)
  const [adding, setAdding] = useState(false)
  const ids = task.activeAssetIds ?? []
  const media = task.items.filter((i) => i.role === 'media')
  const pending = media.filter((i) => i.state === 'review').map((i) => i.id)
  const rejected = media.filter((i) => i.state === 'rejected').map((i) => i.id)
  const queue = pending.length
    ? pending
    : rejected.length
      ? rejected
      : media
          .filter((i) => i.state !== 'cache_missing' && (i.previewCacheKey || (i.assetId && ids.includes(i.assetId))))
          .map((i) => i.id)
  const canContinue = task.mode === 'keyword' && task.plan && ['completed', 'stopped'].includes(task.state)
  async function assign() {
    if (!task.folderId) return
    const n = await assignTaskFolder(task.id, task.folderId)
    if (n !== null) showNotice(n ? '已归入 ' + n + ' 项素材' : '跟随任务的分组暂无新增素材', 'success')
  }
  async function withdraw() {
    if (!confirm) return
    const count = await trashTaskAssets(task.id, confirm)
    setConfirm(null)
    if (count !== null) showNotice('已移入回收站 ' + count + ' 项，可在回收站还原', 'success')
    else await refreshTasks()
  }
  function gallery() {
    closeWorkbench()
    useNaturalSearchStore.getState().resetPresentation()
    void useAssetStore.getState().loadAssets({ huntTaskId: task.id, sort: 'imported-desc', limit: 160 })
  }
  return (
    <div className={s.batch} aria-label="归类与审核" role="group">
      <div className={s.row}>
        <h3>
          <FolderSimple size={16} />
          归类与审核
        </h3>
        <select
          aria-label="任务目标文件夹"
          className={s.destination}
          disabled={loading}
          value={task.folderId ?? ''}
          onChange={(e) => void updateTaskConfig(task.id, { folderId: e.currentTarget.value || null })}
        >
          <option value="">不指定文件夹</option>
          {folders.map(({ folder, pathLabel }) => (
            <option key={folder.id} value={folder.id}>
              {pathLabel}
            </option>
          ))}
        </select>
        <button
          className={s.button}
          disabled={loading}
          onClick={() => setAdding(true)}
        >
          <FolderPlus size={15} />
          新建文件夹
        </button>
        {ids.length > 0 && task.folderId && (
          <button className={s.button} disabled={loading} title="仅归入跟随任务的分组" onClick={() => void assign()}>
            已入库归入此分组
          </button>
        )}
      </div>
      {(queue.length > 0 || ids.length > 0 || canContinue) && (
        <div className={s.row}>
          {queue.length > 0 && (
            <button className={s.primary} disabled={loading} onClick={() => review(queue[0]!, queue)}>
              <CheckSquareOffset size={16} />
              一键审核
            </button>
          )}
          {pending.length > 0 && (
            <button className={s.button} disabled={loading} onClick={() => void rescueItems(pending)}>
              一键全部待审核入库（{pending.length}）
            </button>
          )}
          {canContinue && (
            <button className={s.button} disabled={loading} onClick={() => void continueMoreGroups(task.id)}>
              <Plus size={14} />
              再抓 {task.config.targetGroups} 组新帖
            </button>
          )}
          {ids.length > 0 && (
            <>
              <button className={s.ghost} disabled={loading} onClick={gallery}>
                <Images size={16} />
                在图库中查看（{ids.length}）<ArrowRight size={14} />
              </button>
              <button
                className={s.ghost + ' ' + s.withdraw}
                disabled={loading}
                aria-label="撤回已入库到回收站"
                title="撤回已入库到回收站"
                onClick={() => setConfirm(ids)}
              >
                <Trash size={15} />
                撤回
              </button>
            </>
          )}
        </div>
      )}
      {task.stats.imported > 0 && ids.length === 0 && (
        <span className={s.muted}>这批素材已移出图库。回收站中的素材可随时还原。</span>
      )}
      {adding && (
        <HuntFolderDialog
          description="创建后将作为本任务的目标文件夹。"
          onClose={() => setAdding(false)}
          onAssign={(folderId) => updateTaskConfig(task.id, { folderId })}
        />
      )}
      <Dialog
        open={!!confirm}
        onOpenChange={(open) => {
          if (!open) setConfirm(null)
        }}
      >
        <DialogContent className={s.confirm}>
          <header className={s.dialogHeader}>
            <DialogTitle>撤回这批素材？</DialogTitle>
            <DialogDescription>
              将本任务已入库的 {confirm?.length}{' '}
              项素材移入回收站，可随时在回收站还原。包含复用的图库已有素材，其他分组也会受影响。
            </DialogDescription>
          </header>
          <footer className={s.footer}>
            <button className={s.button} onClick={() => setConfirm(null)}>
              取消
            </button>
            <button className={s.danger} disabled={loading} onClick={() => void withdraw()}>
              确认移入回收站
            </button>
          </footer>
        </DialogContent>
      </Dialog>
    </div>
  )
}
