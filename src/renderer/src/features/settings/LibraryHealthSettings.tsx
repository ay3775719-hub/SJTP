import { useState } from 'react'
import { HardDrives } from '@phosphor-icons/react'
import type { LibraryHealthReport } from '@shared/types/domain'
import { museApi } from '../../api/client'

type HealthAction = 'inspect' | 'cleanup' | 'compact'

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`
}

export function LibraryHealthSettings(): React.JSX.Element {
  const [report, setReport] = useState<LibraryHealthReport | null>(null)
  const [busy, setBusy] = useState<HealthAction | null>(null)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')

  const run = async (action: HealthAction): Promise<void> => {
    setBusy(action)
    setMessage('')
    setError('')
    try {
      if (action === 'cleanup') {
        const result = await museApi.desktop.cleanupOrphanThumbnails()
        setMessage(`已清理 ${result.removedCount} 个孤儿缩略图，释放 ${formatBytes(result.freedBytes)}`)
      }
      if (action === 'compact') {
        const result = await museApi.desktop.compactDatabase()
        setMessage(`数据库压缩完成，压缩前 ${formatBytes(result.beforeBytes)}，压缩后 ${formatBytes(result.afterBytes)}，释放 ${formatBytes(result.freedBytes)}`)
      }
      setReport(await museApi.desktop.inspectLibraryHealth())
    } catch (reason) {
      setError((reason instanceof Error ? reason.message : String(reason)).replace(/^Error invoking remote method '[^']+': Error: /, ''))
    } finally { setBusy(null) }
  }

  return <section className="library-transfer-settings library-health-settings" aria-labelledby="library-health-title" aria-busy={busy !== null}>
    <div className="visual-index-settings-title"><div><HardDrives size={17} /><span><strong id="library-health-title">素材库健康</strong></span></div></div>
    <div className="library-transfer-actions">
      <button type="button" className="visual-index-primary" disabled={busy !== null} onClick={() => void run('inspect')}>
        {busy === 'inspect' ? '正在检查…' : '检查素材库健康'}
      </button>
      <button type="button" disabled={busy !== null || !report?.orphanThumbnailCount} onClick={() => void run('cleanup')}>
        {busy === 'cleanup' ? '正在清理…' : '清理孤儿缩略图'}
      </button>
      <button type="button" disabled={busy !== null} onClick={() => void run('compact')}>
        {busy === 'compact' ? '正在压缩…' : '压缩数据库 (VACUUM)'}
      </button>
    </div>
    {report && <div aria-live="polite">
      <dl className="visual-index-model library-health-metrics">
        <dt>缺失原图</dt><dd>{report.missingOriginalCount}</dd>
        <dt>孤儿缩略图</dt><dd>{report.orphanThumbnailCount} 个 · {formatBytes(report.orphanThumbnailBytes)}</dd>
        <dt>数据库体积</dt><dd>{formatBytes(report.databaseBytes)} · 可回收 {formatBytes(report.reclaimableDbBytes)}</dd>
        <dt>未完成 AI 分析</dt><dd>{report.unanalyzedAiCount}</dd>
      </dl>
      {!!report.missingOriginals.length && <details className="library-health-missing">
        <summary>查看 {report.missingOriginals.length} 项缺失素材</summary>
        <ul>{report.missingOriginals.map(({ assetId, filename }) => <li key={assetId}>{filename}</li>)}</ul>
      </details>}
    </div>}
    {message && <p className="library-transfer-notice" role="status">{message}</p>}
    {error && <p className="settings-error" role="alert">{error}</p>}
  </section>
}
