import { useEffect, useMemo, useState } from 'react'
import { Archive, ArrowClockwise, CheckCircle, Cloud, Cpu, FolderOpen, HardDrives, Key, LockKey, Pause, Play, PlugsConnected, SignOut, Sparkle, X } from '@phosphor-icons/react'
import { PAUSE_REASON, queueEngineName } from './StatusBars'
import type { AIQueueStatus, AIProviderId, AIRunMode, LibraryBackupInfo, LibraryBackupMode, LibraryBackupResult, LibraryMergeResult, WebCollectorStatus } from '@shared/types/domain'
import { useAIStore } from '../../stores/useAIStore'
import { useVisualSimilarityStore } from '../../stores/useVisualSimilarityStore'
import { museApi } from '../../api/client'
import { LibraryHealthSettings } from './LibraryHealthSettings'

export { AIQueueStatusBar, VisualIndexStatusBar } from './StatusBars'

const MODE_COPY: Record<AIRunMode, { label: string; provider: AIProviderId }> = {
  'local-only': { label: '本地', provider: 'ollama' },
  'cloud-only': { label: '云端', provider: 'codex-chatgpt' },
  manual: { label: '自定义', provider: 'openai-compatible' }
}

export function AISettingsDialog(): React.JSX.Element | null {
  const store = useAIStore()
  const visual = useVisualSimilarityStore()
  const [secret, setSecret] = useState('')
  useEffect(() => { if (!store.settingsOpen) setSecret('') }, [store.settingsOpen])
  const settings = store.settings
  const provider = store.providers.find((item) => item.id === settings?.providerId)
  const config = settings?.providerConfigs[settings.providerId]
  const health = settings ? store.health[settings.providerId] : undefined
  const models = useMemo(() => settings ? (store.models[settings.providerId] ?? []).filter((model) => model.capabilities.vision) : [], [settings, store.models])
  if (!store.settingsOpen || !settings || !provider || !config) return null

  const isCodex = settings.providerId === 'codex-chatgpt'
  const isCli = settings.providerId === 'doubao-cli' || settings.providerId === 'workbuddy-cli'
  const cliLogin = settings.providerId === 'doubao-cli' ? 'doubao login' : 'codebuddy'
  const selectMode = (runMode: AIRunMode): void => {
    const providerId = MODE_COPY[runMode].provider
    void store.updateSettings({ runMode, providerId, concurrency: 1 })
    void store.refreshModels(providerId)
    if (providerId === 'codex-chatgpt') void store.refreshCodex()
  }
  const selectProvider = (providerId: AIProviderId): void => {
    void store.updateSettings({ providerId, concurrency: allowedProviders.find((p) => p.id === providerId)?.recommendedConcurrency === 1 ? 1 : settings.concurrency })
    void store.refreshModels(providerId)
    if (providerId === 'codex-chatgpt') void store.refreshCodex()
  }
  const updateConfig = (patch: Partial<typeof config>): void => { void store.updateSettings({ providerConfigs: { [settings.providerId]: { ...config, ...patch } } }) }
  const allowedProviders = store.providers.filter((item) => settings.runMode === 'local-only' ? item.kind === 'local' : settings.runMode === 'cloud-only' ? item.kind === 'cloud' : item.kind === 'custom')
  const needsSecret = !isCodex && (provider.requiresApiKey || provider.kind === 'custom')
  const statusTone = isCodex ? (store.codexAccount?.connected ? 'connected' : 'disconnected') : health?.status === 'connected' ? 'connected' : health ? 'disconnected' : 'unknown'
  const activeQueue = store.queue.queued + store.queue.analyzing

  return <div className="smart-modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) store.closeSettings() }}>
    <section className="ai-settings-modal ai-provider-settings" role="dialog" aria-modal="true" aria-labelledby="ai-settings-title">
      <header><div><h2 id="ai-settings-title">Muse 设置</h2><p>管理 Library 迁移、本地索引和可选 AI 能力。</p></div><button onClick={store.closeSettings} aria-label="关闭"><X size={18} /></button></header>
      <div className="ai-settings-content">
        <LibraryTransferSettings />
        <LibraryHealthSettings />
        <div className="settings-group"><span className="settings-group-label">AI 模式</span><div className="ai-mode-switch">{(Object.keys(MODE_COPY) as AIRunMode[]).map((mode) => <button key={mode} className={settings.runMode === mode ? 'active' : ''} onClick={() => selectMode(mode)}>{mode === 'local-only' ? <Cpu size={15} /> : mode === 'cloud-only' ? <Cloud size={15} /> : <PlugsConnected size={15} />}{MODE_COPY[mode].label}</button>)}</div></div>
        <div className="settings-field"><span>AI 引擎</span><select aria-label="AI 引擎" value={settings.providerId} onChange={(event) => selectProvider(event.target.value as AIProviderId)}>{allowedProviders.map((item) => <option key={item.id} value={item.id}>{item.name}{item.id === 'codex-chatgpt' ? ' · 推荐' : ` · ${item.kind === 'local' ? '本地' : item.kind === 'cloud' ? '云端' : '自定义'}`}</option>)}</select></div>

        {isCodex && <div className="credential-panel codex-account-panel">
          <div className="credential-status">{store.codexAccount?.connected ? <><CheckCircle size={17} weight="fill" />Codex 已连接</> : <><Sparkle size={17} />Codex 未登录</>}</div>
          {store.codexAccount?.connected ? <>
            <div className="codex-account-details"><span>账号</span><strong>{store.codexAccount.email ?? 'ChatGPT'}</strong><span>计划</span><strong>{store.codexAccount.planType ?? '未知'}</strong></div>
            <button className="clear-key" onClick={() => void store.logoutCodex()}><SignOut size={14} />退出登录</button>
          </> : <div className="codex-login-actions">
            <button className="primary" onClick={() => void store.loginCodex(false)}>使用 ChatGPT 登录</button>
            <button onClick={() => void store.loginCodex(true)}>使用设备代码登录</button>
          </div>}
          {store.codexLogin?.type === 'chatgptDeviceCode' && <p className="codex-device-code">设备代码：<strong>{store.codexLogin.userCode}</strong><br />浏览器已打开官方登录页面。</p>}
          {store.codexUsage?.primary && <div className="codex-usage"><span>Codex 使用额度</span><strong>{Math.round(store.codexUsage.primary.usedPercent)}%</strong><div><i style={{ width: `${Math.min(100, store.codexUsage.primary.usedPercent)}%` }} /></div></div>}
        </div>}

        {!isCodex && (provider.kind !== 'cloud' || settings.providerId === 'openai-compatible') && <div className="settings-field"><span>服务地址</span><input value={config.baseUrl} spellCheck={false} onChange={(event) => updateConfig({ baseUrl: event.target.value })} /></div>}
        {settings.providerId === 'openai-compatible' && <div className="settings-field"><span>名称</span><input value={config.displayName ?? ''} placeholder="自定义视觉服务" onChange={(event) => updateConfig({ displayName: event.target.value })} /></div>}
        {!isCodex && <div className="provider-status-row"><div className={`provider-health ${statusTone}`}><span />{health?.message ?? (provider.kind === 'local' ? '正在检测本地服务…' : isCli ? '请在终端运行 ' + cliLogin + ' 登录' : '尚未测试连接')}</div><button disabled={store.loadingProvider} onClick={() => void store.testConnection(settings.providerId)}><PlugsConnected size={15} />测试连接</button></div>}
        {isCodex && <div className={`provider-health ${statusTone}`}><span />{store.codexAccount?.connected ? '官方 ChatGPT managed authentication' : '登录后可读取支持图片输入的 Codex 模型'}</div>}

        <div className="settings-field"><span>图片识别模型</span><select aria-label="图片识别模型" value={config.modelId || 'auto'} onChange={(event) => updateConfig({ modelId: event.target.value })}><option value="auto">自动选择推荐模型</option>{models.map((model) => <option key={model.id} value={model.id}>{model.name}{model.isDefault ? ' · 推荐' : ''}</option>)}</select></div>
        <div className="provider-actions"><button disabled={store.loadingProvider || (isCodex && !store.codexAccount?.connected)} onClick={() => void store.refreshModels(settings.providerId)}><ArrowClockwise size={14} className={store.loadingProvider ? 'spinning' : ''} />刷新模型</button><small>{isCli ? '每批最多 4 张，列表包含视觉能力待验证的模型。' : isCodex ? '只显示支持图片输入的模型，批量识别使用低推理强度。' : '只显示支持图片输入的模型。'}</small></div>

        {needsSecret && <div className="credential-panel"><div className="credential-status">{settings.secretConfigured ? <><CheckCircle size={17} weight="fill" />凭据已安全保存</> : <><Key size={17} />{provider.requiresApiKey ? '需要 API Key' : 'API Key 可选'}</>}</div>{!settings.secretConfigured ? <div className="credential-input"><input type="password" autoComplete="off" value={secret} onChange={(event) => setSecret(event.target.value)} placeholder="输入此 Provider 的 Key" /><button disabled={!secret.trim()} onClick={() => void store.setProviderSecret(settings.providerId, secret)}>安全保存</button></div> : <button className="clear-key" onClick={() => void store.clearProviderSecret(settings.providerId)}>移除此 Provider 的 Key</button>}<small><LockKey size={13} />不同 Provider 的凭据独立加密保存，不会进入 Renderer 或 localStorage。</small></div>}

        <label className="settings-toggle"><span><strong>启用 AI 分析</strong><small>允许手动把素材加入现有分析队列</small></span><input type="checkbox" checked={settings.enabled} onChange={(event) => void store.updateSettings({ enabled: event.target.checked })} /></label>
        <label className="settings-toggle"><span><strong>导入新素材后自动识别</strong><small>默认关闭，避免批量导入时自动消耗分析额度</small></span><input type="checkbox" checked={settings.autoAnalyzeOnImport} onChange={(event) => void store.updateSettings({ autoAnalyzeOnImport: event.target.checked })} /></label>

        {(activeQueue > 0 || store.queue.failed > 0) && <div className="codex-queue-panel">
          <div className="codex-queue-summary">
            <strong>{queueEngineName(store.queue.providerId) + ' 队列'}</strong>
            <span>完成 {store.queue.completed} · 分析中 {store.queue.analyzing} · 等待 {store.queue.queued} · 失败 {store.queue.failed}</span>
          </div>
          <div className="codex-queue-actions">
            {activeQueue > 0 && <button type="button" onClick={() => void (store.queue.paused ? store.resumeQueue() : store.pauseQueue())}>
              {store.queue.paused ? <Play size={14} /> : <Pause size={14} />}{store.queue.paused ? '继续' : '暂停'}
            </button>}
            <button type="button" onClick={() => void store.clearQueue()}>清空队列</button>
          </div>
          {store.queue.paused && <p>{queuePauseCopy(store.queue.pauseReason)}</p>}
        </div>}

        {provider.kind === 'cloud' ? <label className="privacy-consent"><input type="checkbox" checked={settings.cloudPrivacyAccepted} onChange={(event) => void store.updateSettings({ cloudPrivacyAccepted: event.target.checked })} /><span><strong>云端 AI</strong><br />分析时，Muse 会将缩放后的图片发送给 {provider.name}，使用该账号的额度。不会自动切换到其他服务。</span></label> : <div className="local-privacy"><Cpu size={16} /><span><strong>{provider.kind === 'local' ? '本地 AI' : '自定义 Endpoint'}</strong><br />{provider.kind === 'local' ? 'Muse 将分析图片发送到你配置的本机服务，不会自动回退到收费云端 Provider。' : '图片将发送到你填写的 Endpoint；请确认该服务由你信任。'}</span></div>}
        <VisualIndexSettings />
        <WebCollectorSettings />
        {store.error && <p className="settings-error">{store.error}</p>}
        {visual.error && <p className="settings-error">{visual.error}</p>}
      </div>
      <footer><button className="primary" onClick={store.closeSettings}>完成</button></footer>
    </section>
  </div>
}

function LibraryTransferSettings(): React.JSX.Element {
  const [libraryPath, setLibraryPath] = useState('')
  const [busy, setBusy] = useState<LibraryBackupMode | 'merge' | 'switch' | null>(null)
  const [result, setResult] = useState<LibraryBackupResult | null>(null)
  const [mergeResult, setMergeResult] = useState<LibraryMergeResult | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  useEffect(() => { void museApi.desktop.getLibraryPath().then(setLibraryPath) }, [])
  const [info, setInfo] = useState<LibraryBackupInfo | null>(null)
  const [revision, setRevision] = useState(0)
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>
    const unsubscribe = museApi.app.onLibraryChanged(({ kind }) => {
      if (!['asset:created', 'asset:deleted', 'asset:restored'].includes(kind)) return
      clearTimeout(timer)
      timer = setTimeout(() => setRevision(value => value + 1), 500)
    })
    return () => { clearTimeout(timer); unsubscribe() }
  }, [])
  useEffect(() => {
    if (busy) return
    let active = true
    void museApi.desktop.getBackupInfo().then(value => { if (active) setInfo(value) })
      .catch(() => { if (active) setError('无法读取备份记录，请检查当前图库是否可访问。') })
    return () => { active = false }
  }, [busy, revision])
  const backup = async (mode: LibraryBackupMode): Promise<void> => {
    setBusy(mode); setError(null); setNotice(null); setResult(null); setMergeResult(null)
    try {
      const response = await museApi.desktop.backupLibrary(mode)
      if (response) setResult(response)
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : String(reason)
      if (message.includes('NO_NEW_ASSETS')) setNotice('此位置没有可备份的新增素材。')
      else setError(message.replace(/^Error invoking remote method '[^']+': Error: /, '').replace(/^[A-Z_]+: /, ''))
    } finally { setBusy(null) }
  }
  const openExisting = async (): Promise<void> => {
    setBusy('switch'); setError(null); setNotice(null)
    try {
      const response = await museApi.desktop.openExistingLibrary()
      if (!response.switched && response.path) setNotice('当前已经在使用这个 Library。')
    }
    catch (reason) {
      const message = reason instanceof Error ? reason.message : String(reason)
      setError(message.replace(/^Error invoking remote method '[^']+': Error: /, ''))
    }
    finally { setBusy(null) }
  }
  const mergeLibrary = async (): Promise<void> => {
    setBusy('merge'); setResult(null); setError(null); setNotice(null); setMergeResult(null)
    try {
      const response = await museApi.desktop.mergeLibrary()
      if (response) setMergeResult(response)
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : String(reason)
      setError(message.replace(/^Error invoking remote method '[^']+': Error: /, ''))
    } finally { setBusy(null) }
  }
  return <section className="library-transfer-settings">
    <div className="visual-index-settings-title"><div><HardDrives size={17} /><span><strong>Library 备份与同步</strong><small>首次完整备份，以后可以只导出新增图片</small></span></div><em className="ready">本地保存</em></div>
    <div className="library-current-path" title={libraryPath}><span>当前 Library</span><strong>{libraryPath || '正在读取…'}</strong></div>
    <div className="library-transfer-actions">
      <button className="visual-index-primary" disabled={busy !== null} onClick={() => void backup('full')}><Archive size={15} />{busy === 'full' ? '正在完整备份…' : '备份整个 Library'}</button>
      <button disabled={busy !== null} onClick={() => void backup('incremental')}><Archive size={15} />{busy === 'incremental' ? '正在备份新增素材…' : '只备份新增素材'}</button>
    </div>
    <div aria-live="polite">
      <p className="library-transfer-hint">{!info ? '正在统计素材…' : !info.last
        ? '点击「只备份新增素材」，Muse 会在所选位置自动查找已有完整备份。'
        : <>上次备份至「{info.last.targetName}」· {info.last.mode === 'reference' ? '参考备份' : info.last.mode === 'full' ? '完整备份' : '新增备份'} · {new Date(info.last.createdAt).toLocaleString('zh-CN')}<br />
          <strong>{info.pendingCount ? `可备份 ${info.pendingCount} 张新增图片 · 原图约 ${formatBytes(info.pendingBytes)}` : '暂无可备份的新增图片'}</strong></>}</p>
      {!!info?.missingCount && <p className="library-transfer-hint">缺少 {info.missingCount} 张原图，找回后可补备份。</p>}
    </div>
    <p className="library-transfer-hint">新增备份只包含新图及其资料，不包含旧图的修改。各位置独立统计，缺失的备份包会在下次备份时补齐素材。请保留完整备份和之后的每一份新增备份。恢复时先打开完整库，再按顺序合并新增备份。</p>
    <div className="library-transfer-actions">
      <button disabled={busy !== null} onClick={() => void mergeLibrary()}><ArrowClockwise size={15} />{busy === 'merge' ? '正在合并…' : '合并另一份 Library'}</button>
      <button disabled={busy !== null} onClick={() => void openExisting()}><FolderOpen size={15} />{busy === 'switch' ? '正在选择…' : '打开已有 Library'}</button>
      <button onClick={() => void museApi.desktop.openLibraryFolder()}><FolderOpen size={15} />打开当前文件夹</button>
    </div>
    {result && <div className="library-backup-result"><CheckCircle size={16} weight="fill" /><span><strong>{result.mode === 'full' ? '完整备份' : '新增备份'}完成 · {(result.assetCount - (result.mode === 'full' ? result.missingCount : 0)).toLocaleString('zh-CN')} 项素材 · {result.folderCount.toLocaleString('zh-CN')} 个分组{result.missingCount > 0 && ` · 缺少 ${result.missingCount} 张原图`}</strong><small>{formatBytes(result.bytes)} · {result.path}</small></span></div>}
    {mergeResult && <div className="library-backup-result"><CheckCircle size={16} weight="fill" /><span><strong>合并完成 · 新增 {mergeResult.addedAssetCount.toLocaleString('zh-CN')} 张 · 重复 {mergeResult.duplicateAssetCount.toLocaleString('zh-CN')} 张{mergeResult.repairedAssetCount > 0 && ` · 修复 ${mergeResult.repairedAssetCount} 张缺失原图`}</strong><small>新增 {mergeResult.addedFolderCount} 个分组、{mergeResult.addedTagCount} 个标签{mergeResult.failureCount ? ` · ${mergeResult.failureCount} 张原图缺失` : ''}</small></span></div>}
    {notice && <p className="library-transfer-notice">{notice}</p>}
    {error && <p className="settings-error">{error}</p>}
    <div className="local-privacy"><LockKey size={16} /><span>合并按原图内容识别重复项，并保留两边的收藏、标签、分组、来源与 AI 数据。开始前会自动保存当前数据库恢复点；不会上传到云端。</span></div>
  </section>
}

function WebCollectorSettings(): React.JSX.Element {
  const [status, setStatus] = useState<WebCollectorStatus | null>(null)
  const refresh = (): void => { void museApi.webCollector.status().then(setStatus) }
  useEffect(refresh, [])
  return <section className="visual-index-settings">
    <div className="visual-index-settings-title"><div><PlugsConnected size={17} /><span><strong>浏览器采集</strong><small>Chrome / Edge · 本机安全连接</small></span></div><em className={status?.running ? 'ready' : ''}>{status?.running ? '已就绪' : '未连接'}</em></div>
    <div className="visual-index-model"><span>桥接</span><strong>127.0.0.1:{status?.port ?? 47831}</strong><span>协议</span><strong>v{status?.protocolVersion ?? 1}</strong><span>已配对</span><strong>{status?.pairedBrowsers.length ?? 0}</strong></div>
    {status?.pairedBrowsers.map((browser) => <div className="provider-status-row" key={browser.extensionId}><div className="provider-health connected"><span />{browser.browserName} · {browser.extensionId.slice(0, 8)}…</div><button onClick={async () => { await museApi.webCollector.revoke(browser.extensionId); refresh() }}>撤销</button></div>)}
    <div className="provider-actions"><button onClick={refresh}><ArrowClockwise size={14} />刷新连接</button></div>
    <div className="local-privacy"><LockKey size={16} /><span>手动保存视频或采集整组时，Muse 会直接入库，不消耗 AI 识别额度。指定找图任务时沿用任务设置。</span></div>
  </section>
}

function VisualIndexSettings(): React.JSX.Element {
  const visual = useVisualSimilarityStore(), status = visual.status
  if (!status) return <section className="visual-index-settings"><strong>视觉索引</strong><span>正在读取状态…</span></section>
  const preparing = status.modelState === 'preparing'
  const active = status.queued + status.generating
  return <section className="visual-index-settings">
    <div className="visual-index-settings-title"><div><HardDrives size={17} /><span><strong>视觉索引</strong><small>用于“查找相似图片”，100% 本地运行</small></span></div><em className={status.modelState === 'ready' ? 'ready' : ''}>{status.modelState === 'ready' ? '已就绪' : status.modelState === 'preparing' ? '准备中' : status.modelState === 'failed' ? '需要重试' : '未准备'}</em></div>
    <div className="visual-index-model"><span>模型</span><strong>{status.modelName}</strong><span>索引</span><strong>{status.completed} / {status.totalEligible}</strong><span>占用</span><strong>{formatBytes(status.modelBytes + status.completed * status.embeddingDimension * 4)}</strong></div>
    {preparing && <div className="visual-model-progress"><div><i style={{ width: `${Math.round((status.preparingProgress ?? 0) * 100)}%` }} /></div><span>正在准备模型… {Math.round((status.preparingProgress ?? 0) * 100)}%</span></div>}
    {status.modelState !== 'ready' ? <button className="visual-index-primary" disabled={preparing || visual.loading} onClick={() => void visual.prepare()}>{preparing ? '正在准备…' : '准备本地视觉模型'}</button> : <>
      <label className="settings-toggle"><span><strong>导入后自动生成视觉索引</strong><small>本地后台计算，不消耗 Codex 或 API 额度</small></span><input type="checkbox" checked={status.autoIndexOnImport} onChange={(event) => void visual.updateAutoIndex(event.target.checked)} /></label>
      <div className="provider-actions"><button disabled={!active} onClick={() => void (status.paused ? visual.resume() : visual.pause())}>{status.paused ? <Play size={14} /> : <Pause size={14} />}{status.paused ? '继续' : '暂停'}</button><button disabled={visual.loading} onClick={() => void visual.rebuild()}><ArrowClockwise size={14} />重新建立全部索引</button></div>
    </>}
    <div className="local-privacy"><Cpu size={16} /><span>视觉相似搜索在本机运行。图片不会为了此功能上传到 Codex 或其他云端 Provider。</span></div>
  </section>
}

function formatBytes(bytes: number): string { return bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.round(bytes / 1024)} KB` }

function queuePauseCopy(reason: AIQueueStatus['pauseReason']): string {
  if (reason === 'restart_checkpoint') return '上次识别尚未完成，请确认后继续使用额度。'
  if (reason && reason !== 'manual') return PAUSE_REASON[reason] + '。'
  return '队列已暂停，当前批次完成后不会启动新批次。'
}
