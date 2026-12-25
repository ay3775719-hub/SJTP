import { FolderOpen, X } from '@phosphor-icons/react'
import { useState, type KeyboardEvent } from 'react'
import type { AssetExportFormat, AssetExportNaming, AssetExportResult } from '@shared/types/domain'
import { museApi } from '../../api/client'
import './exportDialog.css'

export default function ExportDialog({ assetIds, onClose }: { assetIds: string[]; onClose(): void }): React.JSX.Element {
  const [destinationDir, setDestinationDir] = useState('')
  const [format, setFormat] = useState<AssetExportFormat>('original')
  const [quality, setQuality] = useState(90)
  const [maxLongEdge, setMaxLongEdge] = useState<number | null>(null)
  const [naming, setNaming] = useState<AssetExportNaming>('original')
  const [prefix, setPrefix] = useState('')
  const [running, setRunning] = useState(false)
  const [result, setResult] = useState<AssetExportResult | null>(null)
  const [error, setError] = useState('')
  const title = assetIds.length === 1 ? '导出素材' : '批量导出'
  const showQuality = format === 'jpg' || format === 'webp'

  const chooseFolder = async (): Promise<void> => {
    setError('')
    try {
      const selected = await museApi.desktop.openFolderDialog()
      if (selected) setDestinationDir(selected)
    } catch (error) { setError(error instanceof Error ? error.message : '无法选择导出文件夹') }
  }

  const startExport = async (): Promise<void> => {
    if (!destinationDir || running) return
    setRunning(true)
    setError('')
    setResult(null)
    try {
      setResult(await museApi.assets.export({
        assetIds, destinationDir, format, maxLongEdge, naming,
        ...(showQuality && { quality }),
        ...(naming === 'sequence' && { prefix })
      }))
    } catch (error) {
      setError(error instanceof Error ? error.message : '导出失败')
    } finally {
      setRunning(false)
    }
  }

  const openFolder = async (): Promise<void> => {
    setError('')
    try { await museApi.desktop.openLastExportFolder() }
    catch (error) { setError(error instanceof Error ? error.message : '无法打开导出文件夹') }
  }

  const onKeyDown = (event: KeyboardEvent<HTMLElement>): void => {
    if (event.nativeEvent.isComposing) return
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      if (!running) onClose()
    }
    if (event.key === 'Tab') {
      const controls = event.currentTarget.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled)')
      const first = controls[0]
      const last = controls[controls.length - 1]
      if (!first || !last) { event.preventDefault(); return }
      if (event.shiftKey && event.target === first) { event.preventDefault(); last.focus() }
      if (!event.shiftKey && event.target === last) { event.preventDefault(); first.focus() }
    }
  }

  return <div className="export-dialog-backdrop" onClick={(event) => {
    if (!running && event.target === event.currentTarget) onClose()
  }}>
    <section className="export-dialog" role="dialog" aria-modal="true" aria-label={title} onKeyDown={onKeyDown}>
      <header>
        <div><h2>{title}</h2><p>{assetIds.length === 1 ? '已选 1 项素材' : `已选 ${assetIds.length} 张图片`}</p></div>
        <button type="button" aria-label="关闭导出弹窗" disabled={running} onClick={onClose}><X size={17} /></button>
      </header>
      <form onSubmit={(event) => { event.preventDefault(); void startExport() }}>
        <fieldset disabled={running}>
          <div className="export-destination">
            <button type="button" autoFocus onClick={() => void chooseFolder()}><FolderOpen size={16} />选择目标文件夹</button>
            <span title={destinationDir || undefined}>{destinationDir || '尚未选择'}</span>
          </div>
          <label>导出格式
            <select value={format} onChange={(event) => setFormat(event.currentTarget.value as AssetExportFormat)}>
              <option value="original">原格式</option><option value="jpg">JPG</option>
              <option value="webp">WebP</option><option value="png">PNG</option>
            </select>
          </label>
          {showQuality && <label>图片质量
            <span className="export-quality"><input type="range" min={60} max={100} value={quality} aria-label="图片质量"
              onChange={(event) => setQuality(event.currentTarget.valueAsNumber)} /><output>{quality}%</output></span>
          </label>}
          <label>长边上限
            <select value={maxLongEdge ?? ''} onChange={(event) => setMaxLongEdge(Number(event.currentTarget.value) || null)}>
              <option value="">原始尺寸</option>
              {[1280, 2048, 3840].map((size) => <option key={size} value={size}>{size}px</option>)}
            </select>
          </label>
          <label>命名方式
            <select value={naming} onChange={(event) => setNaming(event.currentTarget.value as AssetExportNaming)}>
              <option value="original">原文件名</option><option value="sequence">序号重命名</option>
            </select>
          </label>
          {naming === 'sequence' && <label>文件名前缀
            <input type="text" maxLength={60} value={prefix} placeholder="可选，如参考图" onChange={(event) => setPrefix(event.currentTarget.value)} />
          </label>}
        </fieldset>
        {result && <div className="export-result" role="status">
          <p>成功 {result.exportedCount} 张，失败 {result.failedCount} 张</p>
          {result.failures.length > 0 && <ul>{result.failures.map((failure) => <li key={failure.assetId}>
            {failure.filename || failure.assetId} · {failure.message}
          </li>)}</ul>}
        </div>}
        {error && <p className="export-error" role="alert">{error}</p>}
        <footer>
          {!!result?.exportedCount && <button type="button" onClick={() => void openFolder()}><FolderOpen size={16} />打开导出文件夹</button>}
          <button type="submit" className="export-submit" disabled={!destinationDir || running}>{running ? '正在导出…' : '开始导出'}</button>
        </footer>
      </form>
    </section>
  </div>
}
