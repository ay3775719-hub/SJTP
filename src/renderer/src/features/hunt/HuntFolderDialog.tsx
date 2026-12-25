import { useState } from 'react'
import { Dialog, DialogContent, DialogTitle, DialogDescription } from '../../components/ui/dialog'
import { museApi } from '../../api/client'
import { useAssetStore } from '../../stores/useAssetStore'
import s from './hunt.module.css'

interface Props {
  description: string
  onClose(): void
  onAssign(id: string): Promise<boolean>
}

export function HuntFolderDialog({ description, onClose, onAssign }: Props) {
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  async function create(name: string) {
    if (!name || saving) return
    setSaving(true)
    try {
      const folder = await museApi.folders.create(name)
      await useAssetStore.getState().refreshFromDatabase()
      if (await onAssign(folder.id)) onClose()
      else setError('文件夹已创建，请重新选择目标文件夹')
    } catch (e) {
      setError(e instanceof Error ? e.message : '创建文件夹失败')
    } finally {
      setSaving(false)
    }
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !saving) onClose()
      }}
    >
      <DialogContent className={s.confirm}>
        <header className={s.dialogHeader}>
          <DialogTitle>新建文件夹</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </header>
        <form
          onSubmit={(e) => {
            e.preventDefault()
            void create(String(new FormData(e.currentTarget).get('name')).trim())
          }}
        >
          <div className={s.body}>
            <input
              name="name"
              required
              pattern=".*\S.*"
              aria-label="新文件夹名称"
              placeholder="文件夹名称"
              maxLength={120}
            />
            {error && (
              <span role="alert" className={s.error}>
                {error}
              </span>
            )}
          </div>
          <footer className={s.footer}>
            <button type="button" className={s.button} onClick={() => onClose()} disabled={saving}>
              取消
            </button>
            <button className={s.primary} disabled={saving}>
              创建并选中
            </button>
          </footer>
        </form>
      </DialogContent>
    </Dialog>
  )
}
