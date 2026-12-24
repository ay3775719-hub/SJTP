import { Pause, Play, WarningCircle, X } from '@phosphor-icons/react'
import type { AIQueueStatus } from '@shared/types/domain'
import { useAIStore } from '../../stores/useAIStore'
import { showNotice } from '../../stores/useNoticeStore'
import { useVisualSimilarityStore } from '../../stores/useVisualSimilarityStore'

export const PAUSE_REASON: Record<NonNullable<AIQueueStatus['pauseReason']>, string> = {
  manual: '已手动暂停',
  restart_checkpoint: '重启后已自动暂停',
  usage_limit: '达到额度限制',
  auth_required: '需要登录',
  service_unavailable: 'AI 服务暂时不可用',
  engine_login: '当前账号需要重新登录',
  engine_missing: '未安装对应 CLI，请安装后继续',
  engine_quota: '当前账号额度已用完，额度恢复后可继续',
  engine_rate_limit: '触发短时限流，请稍后继续',
  engine_permission: '引擎请求了不允许的权限，请检查配置',
  engine_vision: '当前模型不支持图片，请更换模型后重新加入队列',
  engine_timeout: 'AI 请求超时，请稍后继续',
  engine_unavailable: '引擎不可用，请检查 CLI 和模型设置',
  local_only: '当前仅允许本地推理，请允许云端服务后继续'
}

export function queueEngineName(id: AIQueueStatus['providerId']) {
  if (id === 'codex-chatgpt') return 'Codex AI'
  if (id === 'doubao-cli') return '豆包 AI'
  if (id === 'workbuddy-cli') return 'WorkBuddy AI'
  return 'AI 分析'
}

export function AIQueueStatusBar(): React.JSX.Element | null {
  const queue = useAIStore((state) => state.queue)
  const openSettings = useAIStore((state) => state.openSettings)
  const resumeQueue = useAIStore((state) => state.resumeQueue)
  const pauseQueue = useAIStore((state) => state.pauseQueue)
  const clearQueue = useAIStore((state) => state.clearQueue)
  const active = queue.queued + queue.analyzing
  if (!active && !queue.failed) return null
  const label = queueEngineName(queue.providerId)
  const title = queue.paused ? `${PAUSE_REASON[queue.pauseReason ?? 'manual']}，点击打开设置` : '点击打开 AI 设置'

  const handleClear = async (): Promise<void> => {
    await clearQueue()
    const { error } = useAIStore.getState()
    if (error) showNotice('清空 AI 分析队列失败', 'error', error)
    else showNotice('已清空 AI 分析队列', 'success')
  }

  return <div className={`ai-queue-status${queue.paused ? ' paused' : ''}${!active && queue.failed ? ' failed' : ''}`} role="status" aria-live="polite">
    <button type="button" className="status-bar-main" onClick={() => openSettings()} title={title}>
      {queue.paused
        ? <><Pause size={13} />{label} 已暂停 · 剩余 {active}</>
        : active
          ? <><span className="ai-mini-spinner" />{label} {queue.completed} / {queue.completed + active}</>
          : <><WarningCircle size={13} />{label} 失败 {queue.failed}</>}
    </button>
    <span className="status-bar-actions">
      {active > 0 && <button type="button" className="status-bar-action"
        aria-label={queue.paused ? '继续 AI 分析' : '暂停 AI 分析'} title={queue.paused ? '继续分析' : '暂停分析'}
        onClick={() => void (queue.paused ? resumeQueue() : pauseQueue())}>
        {queue.paused ? <Play size={12} weight="fill" /> : <Pause size={12} weight="fill" />}
      </button>}
      <button type="button" className="status-bar-action danger" aria-label="清空 AI 分析队列"
        title="清空待处理队列并关闭提示" onClick={() => void handleClear()}>
        <X size={12} weight="bold" />
      </button>
    </span>
  </div>
}

export function VisualIndexStatusBar(): React.JSX.Element | null {
  const status = useVisualSimilarityStore((state) => state.status)
  const loading = useVisualSimilarityStore((state) => state.loading)
  if (!status || status.modelState === 'not_installed') return null
  if (status.modelState === 'failed' || status.failed > 0) return <button type="button" className="visual-index-status failed" title={status.lastError ?? '部分素材的本地视觉索引生成失败'} onClick={() => useAIStore.getState().openSettings()}><WarningCircle size={13} />视觉索引需要处理 · 失败 {status.failed}</button>
  if (status.modelState === 'preparing') return <button type="button" className="visual-index-status"><span className="ai-mini-spinner" />准备视觉模型 {Math.round((status.preparingProgress ?? 0) * 100)}%</button>
  if (!status.queued && !status.generating && !loading) return null
  return <button type="button" className={`visual-index-status${status.paused ? ' paused' : ''}`} onClick={() => void (status.paused ? useVisualSimilarityStore.getState().resume() : useVisualSimilarityStore.getState().pause())}>{status.paused ? <Pause size={13} /> : <span className="ai-mini-spinner" />}视觉索引 {status.completed} / {status.totalEligible}</button>
}
