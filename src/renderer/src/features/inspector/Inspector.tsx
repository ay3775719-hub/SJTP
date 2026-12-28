import { Aperture, ArrowCounterClockwise, ArrowLeft, ArrowRight, ChatCircleText, ClockCounterClockwise, Copy, DotsThree, Export, Info, MagnifyingGlass, Palette, PencilSimple, Play, PushPin, Sparkle, Star, Trash, X } from '@phosphor-icons/react'
import { useEffect, useRef, useState } from 'react'
import { renameAssetSchema } from '@shared/schemas/ipc'
import { formatMediaTime } from '@shared/formatMediaTime'
import type { AIMetadata, AITermType, AIValue, Asset, AssetWebSource, ColorSwatch } from '@shared/types/domain'
import { useAssetStore } from '../../stores/useAssetStore'
import { museApi } from '../../api/client'
import { WindowControls } from '../../components/WindowControls'
import { useAIStore } from '../../stores/useAIStore'
import { useNaturalSearchStore } from '../../stores/useNaturalSearchStore'
import { showNotice } from '../../stores/useNoticeStore'
import { InspectorOrganization } from './InspectorOrganization'
import { useExportDialogStore } from '../export/useExportDialogStore'
import { useHuntStore } from '../hunt/useHuntStore'
import { usePromptStudioStore } from '../studio/usePromptStudioStore'
import { copyAssets, dragToChat } from '../gallery/assetTransfer'
import { pinAsset } from '../pin/pinAsset'

const formatBytes = (bytes: number): string => bytes < 1_000_000 ? `${(bytes / 1000).toFixed(0)} KB` : `${(bytes / 1_000_000).toFixed(1)} MB`
const formatDate = (value: string | null): string => value ? new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' }).format(new Date(value)) : '—'

function AssetFilename({ asset }: { asset: Asset }): React.JSX.Element {
  const renameAsset = useAssetStore((state) => state.renameAsset)
  const [draft, setDraft] = useState<string | null>(null)

  const submit = (filename: string, keepEditing: boolean): void => {
    if (filename.trim() === asset.filename) { setDraft(null); return }
    const result = renameAssetSchema.safeParse({ id: asset.id, filename })
    if (!result.success) {
      const trimmed = filename.trim()
      const message = !trimmed ? '请输入文件名' : trimmed.length > 255 ? '文件名不能超过 255 个字符' : result.error.issues[0]?.message
      showNotice('重命名失败', 'error', message)
      if (!keepEditing) setDraft(null)
      return
    }
    setDraft(null)
    void renameAsset(asset.id, result.data.filename)
  }

  const startEditing = (): void => setDraft(asset.filename)
  return <div className="file-name-editor">
    {draft === null ? <>
      <h2 onDoubleClick={startEditing} title={asset.filename}>{asset.filename}</h2>
      <button type="button" className="file-rename-button" title="重命名" aria-label="重命名" onClick={startEditing}><PencilSimple size={14} /></button>
    </> : <input
      aria-label="文件名"
      autoFocus
      value={draft}
      onFocus={(event) => {
        const input = event.currentTarget
        const extensionStart = input.value.lastIndexOf('.')
        input.setSelectionRange(0, extensionStart > 0 ? extensionStart : input.value.length)
      }}
      onChange={(event) => setDraft(event.currentTarget.value)}
      onBlur={(event) => submit(event.currentTarget.value, false)}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing) return
        if (event.key === 'Enter' || event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          if (event.key === 'Enter') submit(event.currentTarget.value, true)
          else setDraft(null)
        }
      }}
    />}
  </div>
}

function AssetNotes({ asset, inTrash, singleSelection }: { asset: Asset; inTrash: boolean; singleSelection: boolean }): React.JSX.Element {
  const setNotes = useAssetStore((state) => state.setNotes)
  const [draft, setDraft] = useState<string | null>(null)
  const [savedCount, setSavedCount] = useState(0)
  const pending = useRef<{ value: string; promise: Promise<boolean> } | null>(null)
  const cancelBlur = useRef(false)
  const saved = asset.notes ?? ''

  useEffect(() => {
    if (!savedCount) return
    const timer = window.setTimeout(() => setSavedCount(0), 1600)
    return () => window.clearTimeout(timer)
  }, [savedCount])

  const save = (value: string): Promise<boolean> => {
    const previous = pending.current
    if (inTrash) return Promise.resolve(false)
    if (value === (previous?.value ?? saved)) return previous?.promise ?? Promise.resolve(true)
    const promise = (previous?.promise ?? Promise.resolve()).then(async () => {
      const updated = await setNotes(asset.id, value)
      if (pending.current?.promise === promise) pending.current = null
      if (!updated) return false
      setDraft((current) => current === value ? null : current)
      setSavedCount((count) => count + 1)
      return true
    })
    pending.current = { value, promise }
    return promise
  }

  const openStudio = async () => {
    if (!await save(draft ?? pending.current?.value ?? saved)) return
    const { selectedIds, query } = useAssetStore.getState()
    if (!pending.current && !query.deleted && selectedIds.size === 1 && selectedIds.has(asset.id)) {
      usePromptStudioStore.getState().open([asset.id])
    }
  }

  return <section className="inspector-section asset-notes">
    <div className="section-heading">
      <h3>备注 / 提示词</h3>{savedCount > 0 && <span role="status">已保存</span>}
      {!inTrash && singleSelection && asset.mediaType === 'image' && (
        <button type="button" className="palette-find" onClick={() => void openStudio()}>
          <Sparkle size={14} weight="duotone" />AI 反推
        </button>
      )}
    </div>
    <textarea aria-label="备注" placeholder="记录生图提示词、机位或参考要点…" maxLength={4000} rows={3}
      value={draft ?? saved} disabled={inTrash} onChange={(event) => setDraft(event.currentTarget.value)}
      onBlur={(event) => { if (!cancelBlur.current) save(event.currentTarget.value) }}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing) return
        if (event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          cancelBlur.current = true
          setDraft(null)
          event.currentTarget.blur()
          cancelBlur.current = false
        } else if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
          event.preventDefault()
          event.stopPropagation()
          save(event.currentTarget.value)
        }
      }} />
  </section>
}

function AssetPalette({ colors }: { colors: ColorSwatch[] }): React.JSX.Element {
  const setQuery = useAssetStore((state) => state.setQuery)
  const primaryHex = colors[0]?.hex.toUpperCase()
  const copyColor = async (hex: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(hex)
      showNotice(`已复制颜色 ${hex}`, 'success')
    } catch (error) { showNotice('复制颜色失败', 'error', error instanceof Error ? error.message : String(error)) }
  }

  return <section className="inspector-section palette-section">
    <div className="section-heading"><h3>主色调</h3>
      {primaryHex && <button type="button" className="palette-find" aria-label="按主色调找同色系"
        onClick={() => void setQuery({ similarColorHex: primaryHex })}><Palette size={13} weight="duotone" />找同色系</button>}
    </div>
    <div className="palette">{colors.map((color, index) => {
      const hex = color.hex.toUpperCase()
      return <button type="button" key={`${hex}-${index}`} style={{ backgroundColor: color.hex }}
        title={`${hex}（点击复制 · 右键找同色系）`} aria-label={`复制颜色 ${hex}`} onClick={() => void copyColor(hex)}
        onContextMenu={(event) => { event.preventDefault(); void setQuery({ similarColorHex: hex }) }} />
    })}</div>
  </section>
}

function PrimaryRow({ label, item, assetId, type }: { label: string; item: AIValue | null; assetId: string; type: Extract<AITermType, 'object' | 'scene' | 'style'> }): React.JSX.Element {
  return <div className="analysis-row minimal-analysis-row"><span className="analysis-label">{label}</span>{item ? <button className="minimal-primary-value" title={`${item.source === 'manual' ? '手动' : 'AI'} · confidence ${item.confidence.toFixed(2)}`}>{item.value}<X size={10} onClick={(event) => { event.stopPropagation(); void museApi.ai.removeTerm(assetId, type, item.value) }} /></button> : <span className="muted-copy">—</span>}</div>
}

const providerLabel = (provider: string | null): string => ({
  'codex-chatgpt': 'Codex',
  ollama: 'Ollama',
  lmstudio: 'LM Studio',
  openai: 'OpenAI',
  'openai-compatible': '自定义 API'
})[provider ?? ''] ?? provider ?? '未知'

function AIAnalysis({ assetId, metadata }: { assetId: string; metadata: AIMetadata | null }): React.JSX.Element {
  const settings = useAIStore((state) => state.settings)
  const analyze = useAIStore((state) => state.analyze)
  const openSettings = useAIStore((state) => state.openSettings)
  const status = metadata?.status ?? 'not_analyzed'
  if (!settings?.configured) return <section className="inspector-section ai-section"><div className="section-heading"><h3>AI 分析</h3><span className="phase-badge">未配置</span></div><p className="muted-copy">尚未配置 AI 服务。Muse 不会生成模拟分析结果。</p><button className="ai-action-button" onClick={openSettings}><Sparkle size={15} weight="fill" />配置 AI 服务</button></section>
  if (status === 'queued' || status === 'analyzing') return <section className="inspector-section ai-section"><div className="section-heading"><h3>AI 分析</h3><span className="phase-badge active"><span className="ai-mini-spinner" />{status === 'queued' ? '排队中' : '分析中'}</span></div><p className="muted-copy">图片已经可以继续浏览，分析结果完成后会自动出现。</p></section>
  if (status === 'failed') return <section className="inspector-section ai-section"><div className="section-heading"><h3>AI 分析</h3><span className="phase-badge failed">分析失败</span></div><p className="muted-copy">{metadata?.errorMessage ?? 'AI 服务返回错误'}</p><button className="ai-action-button" onClick={() => void analyze([assetId], true)}><Sparkle size={15} weight="fill" />重新分析</button></section>
  if (!metadata || status === 'not_analyzed') return <section className="inspector-section ai-section"><div className="section-heading"><h3>AI 分析</h3><span className="phase-badge">尚未分析</span></div><p className="muted-copy">分析结果将来自已配置的真实 AI Provider。</p><button className="ai-action-button" onClick={() => void analyze([assetId])}><Sparkle size={15} weight="fill" />AI 分析</button></section>
  return <section className="inspector-section ai-section"><div className="section-heading"><h3>AI 分析</h3><button onClick={() => void analyze([assetId], true)}>重新分析</button></div>
    <div className="ai-analysis-source"><span>来源</span><strong title={metadata.model ?? undefined}>{providerLabel(metadata.provider)}</strong></div>
    <PrimaryRow label="对象" item={metadata.primaryObject} assetId={assetId} type="object" />
    <PrimaryRow label="场景" item={metadata.primaryScene} assetId={assetId} type="scene" />
    <PrimaryRow label="风格" item={metadata.primaryStyle} assetId={assetId} type="style" />
    <div className="minimal-description"><span>描述</span><p>{metadata.description ?? '—'}</p></div>
  </section>
}

export function Inspector(): React.JSX.Element {
  const assets = useAssetStore((state) => state.assets)
  const total = useAssetStore((state) => state.total)
  const focusedId = useAssetStore((state) => state.focusedId)
  const moveFocus = useAssetStore((state) => state.moveFocus)
  const toggleFavorite = useAssetStore((state) => state.toggleFavorite)
  const setRating = useAssetStore((state) => state.setRating)
  const removeSelected = useAssetStore((state) => state.removeSelected)
  const restoreSelected = useAssetStore((state) => state.restoreSelected)
  const singleSelection = useAssetStore((state) => state.selectedIds.size === 1)
  const inTrash = useAssetStore((state) => state.query.deleted === true)
  const setPreviewOpen = useAssetStore((state) => state.setPreviewOpen)
  const search = useNaturalSearchStore((state) => state.input)
  const setSearch = useNaturalSearchStore((state) => state.setInput)
  const submitSearch = useNaturalSearchStore((state) => state.submit)
  const clearSearch = useNaturalSearchStore((state) => state.clear)
  const parsing = useNaturalSearchStore((state) => state.parsing)
  const history = useNaturalSearchStore((state) => state.history)
  const loadHistory = useNaturalSearchStore((state) => state.loadHistory)
  const runHistory = useNaturalSearchStore((state) => state.runHistory)
  const [searchFocused, setSearchFocused] = useState(false)
  const [moreOpen, setMoreOpen] = useState(false)
  const asset = assets.find((item) => item.id === focusedId) ?? null
  const [sources, setSources] = useState<AssetWebSource[]>([])
  const [showAllSources, setShowAllSources] = useState(false)
  useEffect(() => {
    if (!asset) { setSources([]); return }
    const load = (): void => { void museApi.assets.sources(asset.id).then(setSources) }
    load()
    return museApi.app.onLibraryChanged((event) => { if (event.kind !== 'asset:opened' && (!event.assetIds || event.assetIds.includes(asset.id))) load() })
  }, [asset?.id])
  const index = Math.max(0, assets.findIndex((item) => item.id === focusedId))

  return (
    <aside className="inspector">
      <div
        className="inspector-search app-drag-region"
        onDoubleClick={(event) => {
          if (!(event.target instanceof Element && event.target.closest('.no-drag'))) museApi.window.toggleMaximize()
        }}
      >
        <div className="search-shell no-drag">
          <label className="search-field"><MagnifyingGlass size={16} weight="duotone" />
            <input id="asset-search" value={search} onChange={(event) => setSearch(event.target.value)}
              onFocus={() => { setSearchFocused(true); void loadHistory() }} onBlur={() => window.setTimeout(() => setSearchFocused(false), 120)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') { event.preventDefault(); setSearchFocused(false); void submitSearch() }
                if (event.key === 'Escape') { event.preventDefault(); search ? void clearSearch() : event.currentTarget.blur() }
              }}
              placeholder="搜索素材，或试试“绿色的户外背包”" />
            {parsing ? <span className="search-spinner" /> : search && <button type="button" aria-label="清空搜索" onMouseDown={(event) => event.preventDefault()} onClick={() => void clearSearch()}><X size={11} /></button>}
          </label>
          {searchFocused && history.length > 0 && !search && <div className="search-history-popover">
            <div><ClockCounterClockwise size={12} />最近搜索</div>
            {history.map((item) => <button key={item.id} onMouseDown={(event) => event.preventDefault()} onClick={() => { setSearchFocused(false); void runHistory(item) }}><span>{item.queryText}</span><small>{item.intent ? '结构化' : '关键词'}</small></button>)}
          </div>}
        </div>
        <WindowControls />
      </div>
      {!asset ? <div className="inspector-empty"><Info size={28} /><strong>未选择素材</strong><span>选择一项素材以查看详细信息</span></div> : (
        <div className="inspector-scroll">
          <div className="inspector-nav">
            <div><button onClick={() => moveFocus(-1)} aria-label="上一张"><ArrowLeft size={16} /></button><span>{index + 1} / {total.toLocaleString('zh-CN')}</span><button onClick={() => moveFocus(1)} aria-label="下一张"><ArrowRight size={16} /></button></div>
            <div className="inspector-action-buttons">
              <button title="查看信息" onClick={() => document.getElementById('asset-metadata')?.scrollIntoView({ behavior: 'smooth' })}><Info size={17} /></button>
              <button title="复制图片 (Ctrl+C)" aria-label="复制图片" onClick={() => void copyAssets([asset.id])}><Copy size={17} weight="duotone" className="icon-copy" /></button>
              <button title="导出" aria-label="导出" onClick={() => useExportDialogStore.getState().open([asset.id])}><Export size={17} weight="duotone" className="icon-export" /></button>
              <button title="拖到聊天" aria-label="拖到聊天" onClick={() => dragToChat([asset.id])}><ChatCircleText size={17} weight="duotone" className="icon-chat" /></button>
              <button title="置顶参考小窗" aria-label="置顶参考小窗" onClick={() => void pinAsset(asset.id)}><PushPin size={17} weight="duotone" className="icon-pin" /></button>
              {!inTrash && singleSelection && (
                <button type="button" title="按此图风格发起 AI 找图" aria-label="按此图找图" onClick={() => {
                  const { id, filename, mediaType, thumbnailUrl, folderIds } = asset
                  const current = useAssetStore.getState().query.folderId
                  const folder = current && folderIds.includes(current) ? current : folderIds[0]
                  void useHuntStore.getState().openCreateWithReferences([{ id, filename, mediaType, thumbnailUrl, folderIds }], folder ?? null)
                }}><Aperture size={17} weight="duotone" className="icon-hunt" /></button>
              )}
              <button title="更多" aria-expanded={moreOpen} onClick={() => setMoreOpen((open) => !open)}><DotsThree size={19} /></button>
              {moreOpen && <div className="inspector-more-menu"><button onClick={() => { setPreviewOpen(true); setMoreOpen(false) }}>打开预览</button><button onClick={() => { void museApi.desktop.showItemInFolder(asset.id); setMoreOpen(false) }}>在文件夹中显示</button>{inTrash ? <button onClick={() => { void restoreSelected(); setMoreOpen(false) }}><ClockCounterClockwise size={14} />恢复所选</button> : <button className="danger" onClick={() => { void removeSelected(); setMoreOpen(false) }}><Trash size={14} />移到回收站</button>}</div>}
            </div>
          </div>
          {inTrash && singleSelection && <button className="inspector-restore" onClick={() => void restoreSelected()}>
            <ArrowCounterClockwise size={17} weight="duotone" />恢复
          </button>}
          <button className="inspector-preview" onClick={() => setPreviewOpen(true)}
            aria-label={asset.mediaType === 'video' ? '播放视频预览' : '打开大图预览'}>
            <img src={asset.mediaType === 'video' ? asset.thumbnailUrl : asset.previewUrl} alt={asset.filename} />
            {asset.mediaType === 'video' && <span className="inspector-video-play" aria-hidden="true"><Play size={24} weight="fill" /></span>}
          </button>
          <div className="file-title-row"><AssetFilename key={asset.id} asset={asset} /><button className={asset.favorite ? 'favorite active' : 'favorite'} onClick={() => void toggleFavorite(asset.id)} aria-label="收藏"><Star size={19} weight={asset.favorite ? 'fill' : 'regular'} /></button></div>
          <div id="asset-metadata" className="metadata-line">
            <span>{asset.extension.toUpperCase()}</span><span>{asset.width} × {asset.height}</span><span>{formatBytes(asset.size)}</span>
            {asset.mediaType === 'video' && <span title="视频时长">{asset.durationMs ? formatMediaTime(asset.durationMs) : '—'}</span>}
          </div>
          <div className="inspector-rating" role="group" aria-label="星级评分">
            {[1, 2, 3, 4, 5].map((rating) => <button
              type="button"
              key={rating}
              className={rating <= asset.rating ? 'active' : ''}
              aria-label={`评分 ${rating} 星`}
              aria-pressed={rating === asset.rating}
              title={rating === asset.rating ? '清除评分' : `评分 ${rating} 星`}
              disabled={inTrash}
              onClick={() => void setRating([asset.id], rating === asset.rating ? 0 : rating)}
            ><Star size={16} weight={rating <= asset.rating ? 'fill' : 'regular'} /></button>)}
          </div>
          <section className="inspector-section"><h3>文件信息</h3><p>创建：{formatDate(asset.createdAt)}<br />导入：{formatDate(asset.importedAt)}{asset.lastOpenedAt ? <><br />最近使用：{formatDate(asset.lastOpenedAt)}</> : null}</p></section>
          <AssetNotes key={asset.id} asset={asset} inTrash={inTrash} singleSelection={singleSelection} />
          {asset.colors.length > 0 && <AssetPalette colors={asset.colors} />}
          <AIAnalysis assetId={asset.id} metadata={asset.ai} />
          <section className="inspector-section source-section"><div className="source-heading"><h3>来源</h3>{sources.length > 1 && <span>{sources.length}</span>}</div>
            {sources.length ? (showAllSources ? sources : sources.slice(0, 1)).map((source) => <div className="web-source" key={source.id}>
              <strong>{source.siteName || source.domain}</strong>
              {source.pageTitle && <p>{source.pageTitle}</p>}
              <div><span>{source.domain}</span><span>{formatDate(source.collectedAt)}</span></div>
              <div className="source-actions"><button onClick={() => void museApi.desktop.openExternal(source.pageUrl)}>打开原网页</button><button onClick={() => void navigator.clipboard.writeText(source.pageUrl)}>复制链接</button></div>
            </div>) : asset.sourceUrl ? <button className="source-link" onClick={() => void museApi.desktop.openExternal(asset.sourceUrl!)}>{asset.sourceUrl}</button> : <p>本地导入</p>}
            {sources.length > 1 && <button className="source-toggle" onClick={() => setShowAllSources((value) => !value)}>{showAllSources ? '收起' : '查看全部来源'}</button>}
            {!sources.length && <div><span>{asset.sourceDomain ?? (asset.importSource === 'local' ? '本地文件' : asset.importSource)}</span><span>{formatDate(asset.sourceSavedAt)}</span></div>}
          </section>
          <InspectorOrganization key={`organization-${asset.id}`} asset={asset} />
        </div>
      )}
    </aside>
  )
}
