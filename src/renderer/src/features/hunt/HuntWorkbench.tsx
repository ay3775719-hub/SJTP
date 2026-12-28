import { HuntCollectorPicker } from './HuntCollectorPicker'
import { collectorNames, defaultCollector, defaultBrain } from '@shared/schemas/hunt'
import { manualReviewOnly } from '@shared/huntPolicy'
import { HuntEnginePicker, labelFor, taskEngine } from './HuntEnginePicker'
import { useEffect, useState } from 'react'
import {
  Aperture,
  Archive,
  Broom,
  CaretRight,
  Clock,
  Pause,
  Play,
  Plus,
  SlidersHorizontal,
  Stop,
  Trash,
  WarningCircle
} from '@phosphor-icons/react'
import type { HuntCapabilities, HuntDetail, HuntSummary } from '@shared/types/domain'
import { WindowControls } from '../../components/WindowControls'
import { Dialog, DialogContent, DialogTitle, DialogDescription } from '../../components/ui/dialog'
import { Badge } from '../../components/ui/badge'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../components/ui/tabs'
import { Collapsible, CollapsibleTrigger, CollapsibleContent } from '../../components/ui/collapsible'
import { ScrollArea } from '../../components/ui/scroll-area'
import { Progress } from '../../components/ui/progress'
import { museApi } from '../../api/client'
import { showNotice } from '../../stores/useNoticeStore'
import { useVisualSimilarityStore } from '../../stores/useVisualSimilarityStore'
import { taskTab, useHuntStore, type HuntTab } from './useHuntStore'
import { platforms, policies, policyChoice, policyPatch } from './huntPresentation'
import { PerformanceFields, SavePolicyField, type Tuning } from './HuntFields'
import { HuntBatchActions, useHuntFolders } from './HuntBatchActions'
import { HuntReviewSheet } from './HuntReviewSheet'
import { HuntGroupCard } from './HuntGroupCard'
import { HuntCreateDialog } from './HuntCreateDialog'
import s from './hunt.module.css'

const tabs = { ongoing: '进行中', review: '待审核', completed: '已完成', archived: '已归档' }
const states = {
  draft: '草案',
  planning: '规划中',
  running: '运行中',
  paused: '已暂停',
  completed: '已完成',
  stopped: '已停止',
  failed: '失败',
  archived: '已归档'
}
const modes = { keyword: '关键词', links: '多链接', current_page: '扩展整组' }
function Status({ task }: { task: HuntSummary }) {
  const state = task.state
  return (
    <Badge
      variant={
        state === 'paused'
          ? 'warning'
          : state === 'completed'
            ? 'success'
            : state === 'failed'
              ? 'destructive'
              : ['archived', 'stopped'].includes(state)
                ? 'secondary'
                : 'default'
      }
    >
      {states[state]}
    </Badge>
  )
}
function Capabilities({ data }: { data: HuntCapabilities | null }) {
  if (!data) return <span className={s.muted}>正在检查连接…</span>
  const { codexUsage, schedulerStatus: q } = data
  const usage = [codexUsage?.primary, codexUsage?.secondary]
    .map((win, i) => {
      if (!win) return ''
      const m = win.windowDurationMins
      const label = m
        ? m % 1440 === 0
          ? m / 1440 + ' 天'
          : m % 60 === 0
            ? m / 60 + ' 小时'
            : m + ' 分钟'
        : i
          ? '次窗口'
          : '主窗口'
      return label + '已用 ' + Math.round(win.usedPercent) + '%'
    })
    .filter(Boolean)
    .join(' · ')
  return (
    <div className={s.capabilities} aria-label="服务状态">
      <HuntCollectorPicker />
      <HuntEnginePicker usage={usage} />
      <span>
        <Clock size={14} />
        并发 {q.running}/{q.maxConcurrency} · 排队 {q.queued}
      </span>
    </div>
  )
}
function TaskEnginePicker({ task }: { task: HuntDetail }) {
  const { loading, updateTaskConfig } = useHuntStore()
  const brain = task.config.brain ?? defaultBrain
  return (
    <HuntEnginePicker
      value={{ ...brain, modelId: task.checkpoint?.modelId ?? brain.modelId }}
      editingTask
      disabled={loading}
      onChoose={async (selection, name) => {
        if (!(await updateTaskConfig(task.id, { brain: selection }))) return false
        showNotice('本任务已切换到 ' + labelFor(selection, name), 'success')
        return true
      }}
    />
  )
}
function ManualReviewAction({ task }: { task: HuntDetail }) {
  const { loading, updateTaskConfig } = useHuntStore()
  if (!task.plan) return null
  if (manualReviewOnly(task)) return <span className={s.muted}>已跳过 AI，直接人工审核</span>
  const paused = task.state === 'paused'
  if (!paused && task.state !== 'running') return null
  return (
    <button type="button" className={paused ? s.button : s.setupLink} disabled={loading}
      onClick={() => void updateTaskConfig(task.id, policyPatch('manual_review'))}>
      {paused ? '转人工并继续' : '跳过 AI，转人工审核'}
    </button>
  )
}
function PauseNotice({ task }: { task: HuntDetail }) {
  const { loading, updateTaskConfig, resumeTask } = useHuntStore()
  const budget = ['budget_reached', 'turn_cap'].includes(task.pauseReason ?? '')
  const authMessage =
    task.mode === 'current_page'
      ? '源站拒绝直接下载该媒体（可能需要登录态、防盗链限制或链接已过期），请刷新原网页后重新点击收集，或点击“继续任务”重试'
      : task.config.collector === 'opencli'
        ? '请在已连接 OpenCLI 的浏览器中完成登录或验证后点击“继续任务”'
        : '目标平台需要登录或人机验证，请在 ego-browser 窗口完成验证后点击“继续任务”'
  const reasons: Record<string, string> = {
    engine_missing: '未安装所选引擎的 CLI，请先安装后继续。',
    engine_login:
      task.config.brain?.engineId === 'doubao-cli'
        ? '请在终端运行 doubao login 登录后继续。'
        : task.config.brain?.engineId === 'workbuddy-cli'
          ? '请在终端运行 codebuddy 登录后继续。'
          : '请在设置中连接 Codex 后继续。',
    engine_rate_limit: '触发短时并发限流（当前总配额未用尽），可稍等片刻点击“继续任务”，或将并发调为 1 / 切换其他引擎继续。',
    engine_quota: '所选账号额度已用完，可等待恢复后继续，或直接切换其他引擎继续完成剩余条目。',
    engine_changed: '已更新本任务的引擎设置。点击“继续任务”即可接着处理剩余条目。',
    engine_permission: '引擎请求的权限超出本批图片只读范围，已拒绝。',
    engine_vision: '模型不支持图片，请切换到支持图片的模型后继续。',
    engine_invalid: '未收到有效的结构化结果，请检查模型后重试。',
    engine_unavailable: '引擎不可用，请检查 CLI 或模型设置后重试。',
    engine_timeout: '引擎响应超时，请稍后重试。',
    opencli_missing: '未检测到 OpenCLI，请安装 @jackwener/opencli 和 Node.js 后继续任务。',
    opencli_disconnected: '请在浏览器中确认 OpenCLI 扩展已连接，然后点击“继续任务”。',
    local_only: '当前仅允许本地推理，请在 AI 设置中允许云端服务后继续。'
  }
  const text =
    reasons[task.pauseReason ?? ''] ??
    (task.pauseReason === 'auth_or_captcha'
      ? authMessage
      : budget
        ? '已达到本任务轮次预算上限'
        : task.pauseReason === 'restart_checkpoint'
          ? '重启后已自动暂停，确认后可继续执行'
          : task.pauseReason === 'codex_usage_limit'
            ? 'Codex 额度已用完，请等额度恢复后继续任务。'
            : ['codex_unavailable', 'codex_auth_required'].includes(task.pauseReason ?? '')
              ? '请先在设置中连接 Codex，再继续任务。'
              : '任务已暂停，可从当前进度继续。')
  async function resume() {
    if (budget && !(await updateTaskConfig(task.id, { turnCap: Math.min(task.turnCap + 20, 100) }))) return
    await resumeTask(task.id)
  }
  return (
    <div role="status" className={s.alert} data-hunt-pause={task.pauseReason}>
      <WarningCircle size={19} />
      <span>{text}</span>
      {/^(engine_|codex_|user$)/.test(task.pauseReason ?? '') && <TaskEnginePicker task={task} />}
      <ManualReviewAction task={task} />
      {budget && task.turnsUsed < task.turnCap && (
        <button className={s.button} disabled={loading} onClick={() => void resumeTask(task.id)}>
          继续任务
        </button>
      )}
      {budget && task.turnCap >= 100 ? (
        <strong>已达 100 轮上限</strong>
      ) : (
        <button className={s.primary} disabled={loading} onClick={() => void resume()}>
          {budget ? '+' + Math.min(20, 100 - task.turnCap) + ' 轮并继续' : '继续任务'}
        </button>
      )}
    </div>
  )
}
function Settings({ task }: { task: HuntDetail }) {
  const { batchSize, concurrency, targetGroups } = task.config
  const [fields, update] = useState<Tuning>({ batchSize, concurrency, targetGroups, turnCap: task.turnCap })
  const [policy, setPolicy] = useState(() => policyChoice(task))
  const manual = manualReviewOnly(task)
  const willResume = task.state === 'paused' && task.plan && !manual && policy === 'manual_review'
  const { updateTaskConfig, loading } = useHuntStore()
  return (
    <form
      className={s.live}
      onSubmit={async (e) => {
        e.preventDefault()
        if (
          await updateTaskConfig(task.id, {
            batchSize: fields.batchSize,
            concurrency: fields.concurrency,
            turnCap: fields.turnCap,
            ...policyPatch(policy, task)
          })
        )
          showNotice('任务设置已更新', 'success')
      }}
    >
      {['draft', 'paused', 'failed'].includes(task.state) && (
        <div className={s.taskEngine}>
          <span className={s.muted}>本任务引擎</span>
          <strong className={s.truncate} title={taskEngine(task)}>
            {taskEngine(task)}
          </strong>
          <TaskEnginePicker task={task} />
        </div>
      )}
      <PerformanceFields live value={fields} onChange={update} />
      <SavePolicyField value={policy} onChange={setPolicy} disabled={task.state !== 'draft' && manual} />
      <button className={s.button} type="submit" disabled={loading}>
        {willResume ? '应用并继续' : '应用设置'}
      </button>
    </form>
  )
}
function TaskActions({ task }: { task: HuntDetail }) {
  const [confirm, setConfirm] = useState(false)
  const { pauseTask, resumeTask, stopTask, deleteTask, archiveTask, setCreateDialog, loading } = useHuntStore()
  const { id, state } = task
  const active = state === 'planning' || state === 'running'
  return (
    <div className={s.row}>
      {state === 'draft' && task.plan && task.mode !== 'current_page' && (
        <button className={s.primary} onClick={() => setCreateDialog(true, id)}>
          <Play />
          查看草案
        </button>
      )}
      {active && (
        <button className={s.button} disabled={loading} onClick={() => void pauseTask(id)}>
          <Pause />
          暂停
        </button>
      )}
      {state === 'failed' && (
        <button className={s.button} disabled={loading} onClick={() => void resumeTask(id)}>
          <Play />
          继续任务
        </button>
      )}
      {(active || state === 'paused' || state === 'failed') && (
        <button className={s.button} disabled={loading} onClick={() => void stopTask(id)}>
          <Stop />
          停止
        </button>
      )}
      {!active && state !== 'archived' && (
        <button className={s.button} disabled={loading} onClick={() => void archiveTask(id)}>
          <Archive />
          归档
        </button>
      )}
      <button
        className={s.ghost}
        aria-label="删除任务"
        title="仅删任务不删已入库素材"
        disabled={loading}
        onClick={() => setConfirm(true)}
      >
        <Trash size={16} />
      </button>
      <Dialog open={confirm} onOpenChange={setConfirm}>
        <DialogContent className={s.confirm}>
          <header className={s.dialogHeader}>
            <DialogTitle>删除找图任务？</DialogTitle>
            <DialogDescription>将删除「{task.title}」及其暂存文件，已入库素材不会被删除。此操作无法撤销。</DialogDescription>
          </header>
          <footer className={s.footer}>
            <button className={s.button} onClick={() => setConfirm(false)}>
              取消
            </button>
            <button
              className={s.danger}
              disabled={loading}
              onClick={() => {
                setConfirm(false)
                void deleteTask(id)
              }}
            >
              删除任务
            </button>
          </footer>
        </DialogContent>
      </Dialog>
    </div>
  )
}
function Detail({ task }: { task: HuntDetail }) {
  const folders = useHuntFolders()
  const visualReady = useHuntStore((state) => state.capabilities?.visualIndex?.ready)
  const savedCount = Object.keys(task.checkpoint?.localPrefilter?.skipped ?? {}).length
  const activeAssetSet = new Set(task.activeAssetIds)
  const manual = manualReviewOnly(task)
  const a = task.stats
  const metrics = [
    ['已发现', a.discoveredGroups + ' 组'],
    ['已处理', a.completedGroups + ' 组'],
    ['已入库', a.imported],
    ['待审核', a.review],
    ['淘汰', a.rejected],
    ['失败', a.failed]
  ]
  return (
    <div className={s.detail}>
      <section className={s.summary}>
        <div className={s.between}>
          <div className={s.row}>
            <Status task={task} />
            <Badge variant="secondary">{modes[task.mode]}</Badge>
            {manual && <Badge variant="secondary">人工审核 · 跳过 AI</Badge>}
            {task.mode !== 'current_page' && (
              <Badge variant="secondary">{collectorNames[task.config.collector ?? defaultCollector]}</Badge>
            )}
            {(task.mode === 'current_page' && task.groups.length
              ? [...new Set(task.groups.map((g) => g.provider))]
              : task.platforms
            ).map((key) => (
              <Badge variant="outline" key={key}>
                {platforms[key]}
              </Badge>
            ))}
          </div>
          <TaskActions task={task} />
        </div>
        <h2>{task.title}</h2>
        {!!task.config.referenceAssetIds?.length && (
          <div className={s.referenceStrip}>
            <span className={s.muted}>参考样图</span>
            {task.config.referenceAssetIds.map((id, index) => (
              <img key={id} src={`muse://local/thumbnail/${encodeURIComponent(id)}`} alt={`参考样图 ${index + 1}`}
                width={36} height={36} onError={(e) => { e.currentTarget.hidden = true }} />
            ))}
            {task.plan?.styleBrief && (
              <span className={s.brief} title={task.plan.styleBrief}>{task.plan.styleBrief}</span>
            )}
          </div>
        )}
        <span className={s.snapshot} title={taskEngine(task)}>
          {taskEngine(task)}
        </span>
        {task.state === 'paused' && <PauseNotice task={task} />}
        {task.errorMessage && (
          <p role="alert" className={s.error}>
            {task.errorMessage}
          </p>
        )}
        <dl className={s.metrics}>
          {metrics.map(([label, value]) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
        <Progress value={a.completedGroups} max={a.discoveredGroups || task.config.targetGroups} aria-label="已处理组数" />
        <div className={s.between + ' ' + s.muted}>
          <span>
            AI 轮次{' '}
            <strong>
              {task.turnsUsed} / {task.turnCap}
            </strong>
          </span>
          <span>
            {!manual && policies[task.savePolicy] + ' · '}每批 {task.config.batchSize} 项 · 并发 {task.config.concurrency}
          </span>
          {task.state !== 'paused' && <ManualReviewAction task={task} />}
        </div>
        {savedCount > 0 && (
          <div className={s.row}>
            <Badge variant="secondary">
              {manual ? `本地预筛发现 ${savedCount} 项近似素材` : `本地预筛已省去 ${savedCount} 项 AI 精筛`}
            </Badge>
          </div>
        )}
        {task.config.localPrefilter !== false && !visualReady && (
          <span className={s.muted}>
            本地视觉模型未准备，当前使用常规筛选 · <button type="button" className={s.setupLink}
              onClick={() => useVisualSimilarityStore.getState().openSetup()}>去准备模型</button>
          </span>
        )}
        <HuntBatchActions task={task} folders={folders} />
        {['draft', 'planning', 'running', 'paused', 'failed'].includes(task.state) && (
          <Collapsible className={s.settings}>
            <CollapsibleTrigger className={s.ghost}>
              <SlidersHorizontal size={16} />
              性能与策略
              <CaretRight className={s.caret} />
            </CollapsibleTrigger>
            <CollapsibleContent>
              <Settings
                key={[task.config.batchSize, task.config.concurrency, task.turnCap, policyChoice(task)].join('-')}
                task={task}
              />
            </CollapsibleContent>
          </Collapsible>
        )}
      </section>
      <div className={s.row}>
        <h3>采集结果</h3>
        <span className={s.muted}>{task.groups.length} 组</span>
      </div>
      {task.groups.length ? (
        task.groups.map((group) => (
          <HuntGroupCard
            key={group.id}
            group={group}
            activeAssetSet={activeAssetSet}
            task={task}
            folders={folders}
            items={task.items.filter((i) => i.groupId === group.id && i.role === 'media')}
          />
        ))
      ) : (
        <div className={s.noGroups}>
          {task.state === 'draft' ? '任务启动后，采集到的图文与视频会按原帖分组。' : '暂无采集结果'}
        </div>
      )}
    </div>
  )
}
function Empty({ tab }: { tab: HuntTab }) {
  const create = useHuntStore((state) => state.setCreateDialog)
  return (
    <div className={s.empty}>
      <svg width="164" height="112" viewBox="0 0 164 112" fill="none" aria-hidden>
        <g transform="rotate(-12 55 60)">
          <rect x="14" y="20" width="87" height="68" rx="9" fill="#222c41" stroke="#48639a" />
          <path d="M22 72 43 43 67 62 78 50 94 67v13H22Z" fill="#3e5eaa" />
          <circle cx="69" cy="37" r="8" fill="#91adff" />
        </g>
        <g transform="rotate(9 108 68)">
          <rect x="66" y="36" width="82" height="59" rx="9" fill="#242934" stroke="#63769d" />
          <rect x="74" y="44" width="66" height="43" rx="4" fill="#353d4d" />
          <path d="M102 56 117 65 102 75Z" fill="#ff9b71" stroke="#ff9b71" strokeWidth="3" strokeLinejoin="round" />
        </g>
        <path d="M120 7Q120 20 132 20Q120 20 120 32Q120 20 107 20Q120 20 120 7" fill="#a7bcff" />
      </svg>
      <h2>{tab === 'ongoing' ? '开始一次 AI 找图' : '暂无' + tabs[tab] + '的任务'}</h2>
      <p>
        用一句话描述画面，或粘贴作品链接。
        <br />
        图片和视频按原帖分组，方便逐组审核。
      </p>
      <button className={s.button} onClick={() => create(true)}>
        <Plus />
        创建任务
      </button>
    </div>
  )
}
export function HuntWorkbench() {
  const modelReady = useVisualSimilarityStore((state) => state.status?.modelState === 'ready')
  const {
    tab,
    setTab,
    tasks,
    activeDetail,
    activeTaskId,
    selectTask,
    error,
    capabilities,
    loading,
    refreshCapabilities,
    cleanupExpiredCache,
    createDialogOpen,
    draftId,
    setCreateDialog,
    reviewItemId,
    queueIds
  } = useHuntStore()
  useEffect(() => {
    if (modelReady && !capabilities?.visualIndex?.ready) void refreshCapabilities()
  }, [modelReady, capabilities?.visualIndex?.ready, refreshCapabilities])
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (!document.hidden) void refreshCapabilities()
    }, 15000)
    return () => window.clearInterval(timer)
  }, [refreshCapabilities])
  const selected = tasks.filter((t) => taskTab(t) === tab)
  const review = activeDetail?.items.find((i) => i.id === reviewItemId)
  const group = review && activeDetail?.groups.find((g) => g.id === review.groupId)
  return (
    <main data-hunt-root="" className={s.root}>
      <header
        className={'app-drag-region ' + s.header}
        onDoubleClick={(e) => {
          if (!(e.target as Element).closest('.no-drag')) void museApi.window.toggleMaximize()
        }}
      >
        <h1>
          <Aperture size={22} weight="duotone" />
          AI 找图
        </h1>
        <div className={s.connection}>
          <Capabilities data={capabilities} />
        </div>
        <WindowControls />
      </header>
      <Tabs className={s.workspace} value={tab} onValueChange={(value) => setTab(value as HuntTab)}>
        <div className={s.toolbar}>
          <TabsList aria-label="任务状态">
            {Object.entries(tabs).map(([key, label]) => (
              <TabsTrigger value={key} key={key}>
                {label}
                <span>{tasks.filter((t) => taskTab(t) === key).length}</span>
              </TabsTrigger>
            ))}
          </TabsList>
          <div className={'no-drag ' + s.row}>
            <button
              className={s.ghost}
              title="清理过期缓存"
              aria-label="清理过期缓存"
              disabled={loading}
              onClick={async () => {
                const n = await cleanupExpiredCache()
                if (n != null) showNotice('已清理 ' + n + ' 项过期缓存', 'success')
              }}
            >
              <Broom size={17} />
              <span>清理过期缓存</span>
            </button>
            <button className={s.primary} aria-label="新建找图任务" onClick={() => setCreateDialog(true)}>
              <Plus size={16} weight="bold" />
              新建找图任务
            </button>
          </div>
        </div>
        {error && !createDialogOpen && !review && (
          <p role="alert" className={s.error}>
            {error}
          </p>
        )}
        {Object.keys(tabs).map((value) => (
          <TabsContent key={value} value={value} className={s.panel}>
            {selected.length ? (
              <div className={s.split}>
                <ScrollArea className={s.rail}>
                  <nav aria-label="找图任务列表">
                    {selected.map((t) => (
                      <button
                        className={s.task}
                        aria-current={t.id === activeTaskId}
                        key={t.id}
                        onClick={() => void selectTask(t.id)}
                      >
                        <span className={s.between}>
                          <Status task={t} />
                          <span className={s.muted}>{modes[t.mode]}</span>
                        </span>
                        <strong title={t.title}>{t.title}</strong>
                        {manualReviewOnly(t) && <span className={s.muted}>人工审核 · 跳过 AI</span>}
                        <span className={s.snapshot} title={taskEngine(t)}>
                          {taskEngine(t)}
                        </span>
                        <span className={s.meta}>
                          处理 {t.stats.completedGroups}/{t.stats.discoveredGroups} 组<span>待审核 {t.stats.review}</span>
                        </span>
                      </button>
                    ))}
                  </nav>
                </ScrollArea>
                {activeDetail && taskTab(activeDetail) === tab ? (
                  <ScrollArea key={activeDetail.id}>
                    <Detail task={activeDetail} />
                  </ScrollArea>
                ) : (
                  <div className={s.empty} role="status">
                    {error ? (
                      <button className={s.button} onClick={() => void selectTask(activeTaskId)}>
                        重新读取任务
                      </button>
                    ) : (
                      '正在读取任务…'
                    )}
                  </div>
                )}
              </div>
            ) : (
              <Empty tab={tab} />
            )}
          </TabsContent>
        ))}
      </Tabs>
      {createDialogOpen && <HuntCreateDialog initial={draftId && activeDetail?.id === draftId ? activeDetail : undefined} />}
      {review && group && (
        <HuntReviewSheet item={review} group={group} queueIds={queueIds} currentIndex={queueIds.indexOf(review.id)} />
      )}
    </main>
  )
}
