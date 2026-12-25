import { useEffect, useLayoutEffect, useState } from 'react'
import { CaretDown, Copy, DownloadSimple, FolderPlus, NotePencil, Sparkle } from '@phosphor-icons/react'
import type { BoardData, EngineSelection, PromptBrief } from '@shared/types/domain'
import { museApi } from '../../api/client'
import { Dialog, DialogContent, DialogTitle } from '../../components/ui/dialog'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../../components/ui/collapsible'
import { useAssetStore } from '../../stores/useAssetStore'
import { useAIStore } from '../../stores/useAIStore'
import { showNotice } from '../../stores/useNoticeStore'
import { HuntEnginePicker, labelFor } from '../hunt/HuntEnginePicker'
import { flattenFolderTree } from '../sidebar/folderTree'
import { boardPng, localKeywords, renderBoardCaption, renderMoodboardCanvas } from './moodboardCanvas'
import { usePromptStudioStore } from './usePromptStudioStore'
import s from './studio.module.css'

const fields = [
  ['promptZh', '中文提示词', '即梦 / 豆包 / Seedream', '复制中文'],
  ['promptEn', '英文提示词', 'Midjourney / Flux', '复制英文'],
  ['negativePrompt', '负向避雷词', '', '复制']
] as const
const dimensions = [
  ['subject', '主体与气质'], ['outfitMaterial', '服装与材质'], ['compositionCamera', '构图与机位'],
  ['lightingColor', '光影与色调'], ['moodStyle', '氛围与风格']
] as const
const blank = { promptZh: '', promptEn: '', negativePrompt: '' }
const message = (error: unknown) => error instanceof Error
  ? error.message.replace(/^.*?(?:Error: )?[A-Z][A-Z_]+: /, '') : '操作失败，请稍后重试。'

export default function PromptStudioDialog({ assetIds }: { assetIds: string[] }) {
  const close = usePromptStudioStore(state => state.close)
  const folders = useAssetStore(state => state.bootstrap?.folders)
  const settings = useAIStore(state => state.settings)
  const settingsOpen = useAIStore(state => state.settingsOpen)
  const local = settings?.runMode === 'local-only'
  const allowed = !local && settings?.cloudPrivacyAccepted
  const single = assetIds.length === 1
  const [canvas, setCanvas] = useState<HTMLCanvasElement | null>(null)
  const [board, setBoard] = useState<BoardData>()
  const [boardError, setBoardError] = useState('')
  const [ready, setReady] = useState(false)
  const [title, setTitle] = useState('')
  const [keywords, setKeywords] = useState('')
  const [folderId, setFolder] = useState('')
  const [brain, setBrain] = useState<EngineSelection>()
  const [modelName, setModelName] = useState<string>()
  const [focus, setFocus] = useState('')
  const [prompts, setPrompts] = useState(blank)
  const [breakdown, setBreakdown] = useState<PromptBrief['breakdown']>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState<'ai' | 'append' | 'copy' | 'export' | 'save' | null>(null)
  const label = title.trim() || board?.defaultTitle || '风格参考板'
  const notes = fields.filter(([key]) => prompts[key].trim())
    .map(([key, name]) => '【' + name + '】\n' + prompts[key].trim()).join('\n\n')

  useEffect(() => {
    let live = true
    void museApi.studio.getBoardData({ assetIds }).then(data => {
      if (!live) return
      setBoard(data)
      setTitle(data.defaultTitle)
      setKeywords(localKeywords(data))
      setFolder(data.defaultFolderId ?? '')
    }).catch(err => { if (live) setBoardError(message(err)) })
    void museApi.hunt.getBrainConfig().then(config => {
      if (!live) return
      setBrain(config.selections[config.engineId])
      setModelName(config.statuses[config.engineId].modelName)
    }).catch(() => { if (live) setError('读取默认引擎失败，请在 AI 设置中检查配置。') })
    return () => { live = false }
  }, [assetIds])

  useLayoutEffect(() => {
    setReady(false)
    if (!board || !canvas) return
    const controller = new AbortController()
    void renderMoodboardCanvas(canvas, board, controller.signal).then(() => {
      if (!controller.signal.aborted) setReady(true)
    }).catch(() => {
      if (!controller.signal.aborted) setBoardError('无法绘制参考板，请检查样图后重试。')
    })
    return () => controller.abort()
  }, [board, canvas])

  useLayoutEffect(() => {
    if (ready && board && canvas) renderBoardCaption(canvas, board, label, keywords)
  }, [board, canvas, label, keywords, ready])

  async function generate() {
    if (busy || !allowed || !brain) return
    setBusy('ai')
    setError('')
    try {
      const result = await museApi.studio.generatePromptBrief({ assetIds, focus, brain })
      setPrompts({ promptZh: result.promptZh, promptEn: result.promptEn, negativePrompt: result.negativePrompt })
      setBreakdown(result.breakdown)
      setTitle(result.title)
      setKeywords(result.styleKeywords.join('、'))
    } catch (err) {
      setError(message(err))
    } finally {
      setBusy(null)
    }
  }

  async function copyText(text: string) {
    try {
      await navigator.clipboard.writeText(text)
      showNotice('已复制到剪贴板', 'success')
    } catch {
      setError('复制失败，请选中文本后手动复制。')
    }
  }

  async function output(action: 'append' | 'copy' | 'export' | 'save') {
    if (busy || !ready || !canvas) return
    setBusy(action)
    setError('')
    try {
      if (action === 'append') {
        await museApi.assets.appendNotes(assetIds[0]!, notes)
        showNotice('已安全追加到备注', 'success')
        return
      }
      if (action === 'save' && notes.length > 4000) {
        throw new Error('提示词超过 4000 字备注上限，请精简后再保存到 Muse。')
      }
      const pngBytes = await boardPng(canvas)
      if (action === 'copy') {
        await museApi.studio.copyBoardImage({ pngBytes })
        showNotice('参考板已复制，可直接粘贴', 'success')
      } else if (action === 'export') {
        const result = await museApi.studio.exportBoardPng({ pngBytes, defaultFilename: label + '.png' })
        if (!result.canceled) showNotice('已导出 PNG', 'success', result.filePath)
      } else {
        const asset = await museApi.studio.saveBoardToLibrary({
          pngBytes, title: label, notes, folderId: folderId || null, sourceAssetIds: assetIds
        })
        showNotice('参考板已保存到 Muse', 'success', asset.filename)
      }
    } catch (err) {
      setError(message(err))
    } finally {
      setBusy(null)
    }
  }

  // Suspend the modal focus trap while settings is open, retaining all edits.
  return <Dialog open={!settingsOpen} onOpenChange={open => { if (!open) close() }}>
    <DialogContent className={s.studio} aria-describedby={undefined} data-studio=""
      onOpenAutoFocus={event => {
        event.preventDefault()
        if (event.currentTarget instanceof HTMLElement) event.currentTarget.focus()
      }}>
      <header className={s.header}>
        <DialogTitle>{single ? '提示词反推与风格参考卡' : '组图风格提炼与参考板（' + assetIds.length + ' 张）'}</DialogTitle>
      </header>
      {error && <div role="alert" className={s.error}>{error}</div>}
      <div className={s.columns}>
        <section className={s.board} aria-label="本地参考板">
          <div className={s.row}><h3>本地参考板</h3><span className={s.meta}>2400 × 1800　PNG</span></div>
          <div className={s.preview}>
            <canvas ref={setCanvas} width={2400} height={1800} aria-label="参考板预览" data-ready={ready} />
            {!ready && <span role={boardError ? 'alert' : 'status'}>{boardError || '正在本地生成参考板…'}</span>}
          </div>
          <div className={s.inputs}>
            <label>板面标题<input value={title} maxLength={48} disabled={!ready || !!busy}
              onChange={e => setTitle(e.target.value)} placeholder={board?.defaultTitle} /></label>
            <label>风格关键词<input value={keywords} maxLength={120} disabled={!ready || !!busy}
              onChange={e => setKeywords(e.target.value)} placeholder="用逗号或顿号分隔，最多显示 6 个" /></label>
          </div>
          <div className={s.actions}>
            <button disabled={!ready || !!busy} onClick={() => void output('copy')}><Copy size={16} />复制图片</button>
            <button disabled={!ready || !!busy} onClick={() => void output('export')}><DownloadSimple size={16} />导出 PNG</button>
            <select aria-label="目标文件夹" value={folderId} disabled={!ready || !!busy} onChange={e => setFolder(e.target.value)}>
              <option value="">未分类</option>
              {flattenFolderTree(folders ?? []).map(({ folder, pathLabel }) =>
                <option key={folder.id} value={folder.id}>{pathLabel}</option>)}
            </select>
            <button disabled={!ready || !!busy} onClick={() => void output('save')}><FolderPlus size={16} />{busy === 'save' ? '保存中…' : '保存到 Muse'}</button>
          </div>
        </section>
        <section className={s.prompts} aria-label="AI 提示词">
          <div className={s.row}>
            <span className={s.engine}>{brain ? labelFor(brain, modelName) : '默认引擎'}</span>
            <HuntEnginePicker value={brain} disabled={!allowed || !!busy || !brain}
              onChoose={(selection, name) => { setBrain(selection); setModelName(name) }} />
          </div>
          {!allowed && <div className={s.hint}>
            <p>{local ? '当前为仅本地模式，左侧参考板可正常生成与导出。AI 提示词反推暂需云端视觉模型，你的图片尚未发送。'
              : '请先确认云端图像分析隐私说明。左侧参考板仍可离线使用。'}</p>
            <button onClick={() => useAIStore.getState().openSettings()}>{local ? '打开 AI 设置' : '前往 AI 设置确认'}</button>
          </div>}
          <input aria-label="侧重点" maxLength={300} value={focus} disabled={!!busy}
            placeholder="侧重点（可选），如突出面料质感、电影感逆光" onChange={e => setFocus(e.target.value)} />
          <button className={s.primary} disabled={!allowed || !!busy || !brain || !ready} onClick={() => void generate()}>
            <Sparkle size={17} weight="duotone" />{busy === 'ai' ? '正在提炼…' : breakdown ? '重新提炼' : 'AI 提炼提示词'}
          </button>
          {allowed && <p className={s.meta}>点击后发送 {assetIds.length} 张缩放样图至所选引擎，使用 1 轮视觉推理。</p>}
          {fields.map(([key, name, tools, copy]) => <div className={s.field} key={key}>
            <div className={s.row}>
              <label htmlFor={'studio-' + key}>{name} <small>{tools}</small></label>
              <button disabled={!prompts[key].trim()} onClick={() => void copyText(prompts[key])}>{copy}</button>
            </div>
            <textarea id={'studio-' + key} aria-label={name} rows={tools ? 3 : 2} value={prompts[key]} disabled={!!busy}
              placeholder={tools ? '提炼后可编辑，也可直接输入' : '希望画面避免的元素'}
              onChange={e => setPrompts({ ...prompts, [key]: e.target.value })} />
          </div>)}
          {single && !!notes && <button className={s.append} disabled={!!busy || !ready} onClick={() => void output('append')}>
            <NotePencil size={16} />追加到备注
          </button>}
          {breakdown && <Collapsible className={s.details}>
            <CollapsibleTrigger>五维视觉拆解<CaretDown size={14} /></CollapsibleTrigger>
            <CollapsibleContent><dl>{dimensions.map(([key, name]) =>
              <div key={key}><dt>{name}</dt><dd>{breakdown[key]}</dd></div>)}</dl></CollapsibleContent>
          </Collapsible>}
        </section>
      </div>
    </DialogContent>
  </Dialog>
}
