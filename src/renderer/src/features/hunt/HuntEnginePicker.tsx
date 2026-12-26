import { useEffect, useState } from 'react'
import { ArrowClockwise, CaretDown, Check, Eye, MagnifyingGlass, SlidersHorizontal } from '@phosphor-icons/react'
import { defaultBrain, defaultEngineSelection, engineNames, engineIdSchema, modelIdSchema } from '@shared/schemas/hunt'
import type { EngineCatalog, EngineId, EngineModel, EngineSelection, HuntTask } from '@shared/types/domain'
import { museApi } from '../../api/client'
import { Popover, PopoverContent, PopoverTrigger } from '../../components/ui/popover'
import { Tabs, TabsList, TabsTrigger } from '../../components/ui/tabs'
import { useHuntStore } from './useHuntStore'
import s from './hunt.module.css'

const levels: Record<string, string> = {
  none: '关闭',
  minimal: '最小',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '极高',
  max: '最高',
  ultra: '超高',
  persistent: '持续思考'
}
const labels = { direct: '支持图片', relay: '支持图片', unknown: '视觉待验证', unsupported: '仅文本' }
export function labelFor(value: EngineSelection, name?: string) {
  return [
    engineNames[value.engineId],
    name || (value.modelId === 'auto' ? '自动' : value.modelId),
    levels[value.effort] ?? value.effort
  ]
    .filter(Boolean)
    .join(' · ')
}
export function taskEngine(task: HuntTask) {
  const value = task.config.brain ?? defaultBrain
  return labelFor({ ...value, modelId: task.checkpoint?.modelId ?? value.modelId }, task.checkpoint?.modelName)
}
export function useDefaultEngine() {
  const config = useHuntStore((st) => st.capabilities?.brain)
  return config?.selections[config.engineId] ?? defaultBrain
}
type Props = {
  value?: EngineSelection
  onChoose?: (selection: EngineSelection, name?: string) => void | Promise<boolean>
  usage?: string
  editingTask?: boolean
  disabled?: boolean
}
export function HuntEnginePicker({ value, onChoose, usage, editingTask, disabled }: Props) {
  const [open, setOpen] = useState(false)
  const current = useDefaultEngine()
  const state = useHuntStore((st) => st.capabilities?.brain?.statuses?.[current.engineId])
  const selected = value ?? current
  const label = labelFor(current, state?.modelName)
  return (
    <Popover modal open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        {onChoose ? (
          <button type="button" className={'no-drag ' + s.button} disabled={disabled}>
            {editingTask ? '切换引擎' : '更改'}
          </button>
        ) : (
          <button
            type="button"
            aria-label="选择 AI 引擎与模型"
            title={label + ' · ' + (state?.message ?? '选择引擎')}
            className={'no-drag ' + s.engineButton}
            data-ready={!!state?.connected && !state.usage?.limitReached}
          >
            <span className={s.truncate}>{label}</span>
            {current.engineId === 'codex-chatgpt' && usage && <span className={s.usage}>{usage}</span>}
            <CaretDown weight="bold" size={13} />
          </button>
        )}
      </PopoverTrigger>
      {open && (
        <PopoverContent
          className={'no-drag ' + s.picker}
          align={onChoose ? 'end' : 'start'}
          data-engine-picker=""
          aria-label="AI 引擎与模型"
          onDoubleClick={(event) => event.stopPropagation()}
        >
          <Panel initial={selected} editingTask={editingTask} onChoose={onChoose} close={() => setOpen(false)} />
        </PopoverContent>
      )}
    </Popover>
  )
}
function Panel({ initial, onChoose, close, editingTask }: Props & { initial: EngineSelection; close: () => void }) {
  const config = useHuntStore((st) => st.capabilities?.brain)
  const [selected, select] = useState(initial)
  const [catalog, setCatalog] = useState<EngineCatalog>()
  const [filter, search] = useState('')
  const [refresh, reload] = useState(0)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const { engineId, modelId, effort } = selected
  const models = catalog?.models ?? []
  const model = models.find((m) => m.id === modelId)
  const vision = model?.visionSupport ?? 'unknown'
  const q = filter.trim().toLowerCase()
  const found = models.filter((m) => (m.name + ' ' + m.id).toLowerCase().includes(q))
  const custom = q && modelIdSchema.safeParse(filter.trim()).success && !models.some((m) => m.id === filter.trim())
  const selectionVisible = found.some((m) => m.id === modelId) || modelId === filter.trim() || !q
  const change = (id: EngineId) => {
    if (id === engineId) return
    setCatalog(undefined)
    search('')
    setError('')
    reload(0)
    select(id === initial.engineId ? initial : (config?.selections[id] ?? defaultEngineSelection(id)))
  }
  const choose = (m: EngineModel) => {
    select({ engineId, modelId: m.id, effort: m.defaultEffort })
    setError('')
  }
  useEffect(() => {
    let live = true
    setCatalog(undefined)
    void museApi.hunt
      .listEngineModels({ engineId, forceRefresh: refresh > 0 })
      .then((result) => {
        if (!live) return
        setCatalog(result)
        const first = result.models.find((m) => m.isDefault) ?? result.models[0]
        if (first)
          select((prev) => {
            if (prev.engineId !== engineId) return prev
            const current = prev.modelId === 'auto' ? first : result.models.find((m) => m.id === prev.modelId)
            return current
              ? {
                  engineId,
                  modelId: current.id,
                  effort: current.efforts.includes(prev.effort) ? prev.effort : current.defaultEffort
                }
              : prev
          })
      })
      .catch(() => {
        if (live) setError('模型读取失败，请刷新重试。')
      })
    return () => {
      live = false
    }
  }, [engineId, refresh])
  async function save() {
    setBusy(true)
    try {
      if (onChoose) {
        if ((await onChoose(selected, model?.name)) === false) {
          setError('任务设置未更新，请检查任务状态后重试。')
          return
        }
      } else {
        const brain = await museApi.hunt.setBrainConfig(selected)
        useHuntStore.setState(({ capabilities }) => ({ capabilities: capabilities ? { ...capabilities, brain } : null }))
      }
      close()
    } catch {
      setError('设置保存失败，请重试。')
    } finally {
      setBusy(false)
    }
  }
  async function verify() {
    setBusy(true)
    setError('')
    try {
      const support = await museApi.hunt.testEngineVision(selected)
      setCatalog(
        (prev) =>
          prev && {
            ...prev,
            models: [
              ...prev.models.filter((m) => m.id !== modelId),
              {
                ...model,
                id: modelId,
                name: model?.name ?? modelId,
                efforts: model?.efforts ?? [],
                defaultEffort: model?.defaultEffort ?? effort,
                visionSupport: support
              }
            ]
          }
      )
    } catch (e) {
      setError(e instanceof Error ? e.message : '检测失败，请检查登录状态。')
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      <div className={s.between}>
        <Tabs value={engineId} onValueChange={(id) => change(engineIdSchema.parse(id))}>
          <TabsList aria-label="选择引擎">
            {engineIdSchema.options.map((id) => (
              <TabsTrigger disabled={busy} key={id} value={id} onClick={() => change(id)}>
                {engineNames[id]}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
        <button
          type="button"
          disabled={busy}
          className={s.refresh}
          aria-label="刷新模型"
          title="刷新模型"
          onClick={() => {
            setError('')
            reload((n) => n + 1)
          }}
        >
          <ArrowClockwise size={17} />
        </button>
      </div>
      <div role="status" className={s.engineState} data-connected={catalog?.status.connected}>
        {catalog
          ? catalog.status.message +
            (catalog.status.version ? ' · v' + catalog.status.version : '') +
            ' · ' +
            models.length +
            ' 个模型'
          : '正在读取模型…'}
      </div>
      <label className={s.searchModel}>
        <MagnifyingGlass size={16} />
        <input
          aria-label="搜索或输入模型 ID"
          disabled={busy}
          placeholder="搜索模型，或输入自定义模型 ID"
          value={filter}
          onChange={(e) => search(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault()
              if (found[0]) choose(found[0])
              else if (custom) select({ engineId, modelId: filter.trim(), effort: '' })
            }
          }}
        />
      </label>
      <div className={s.models} aria-label="可用模型">
        {found.map((m) => (
          <button
            key={m.id}
            type="button"
            aria-label={m.name}
            title={m.id}
            disabled={busy}
            aria-pressed={m.id === modelId}
            onClick={() => choose(m)}
          >
            <Check weight="bold" size={15} />
            <span className={s.truncate}>{m.name}</span>
            <small data-support={m.visionSupport}>{labels[m.visionSupport]}</small>
          </button>
        ))}
        {custom && (
          <button
            type="button"
            aria-label={'使用 ' + filter.trim()}
            disabled={busy}
            aria-pressed={modelId === filter.trim()}
            onClick={() => select({ engineId, modelId: filter.trim(), effort: '' })}
          >
            <Check size={15} />
            <span className={s.truncate}>使用 {filter.trim()}</span>
            <small>自定义</small>
          </button>
        )}
        {!custom && !found.length && catalog && <p className={s.muted}>没有匹配的模型，可输入模型 ID。</p>}
      </div>
      {!!model?.efforts.length && (
        <div className={s.efforts} role="group" aria-label="推理强度">
          <span>
            <SlidersHorizontal size={15} />
            推理强度
          </span>
          {model.efforts.map((v) => (
            <button
              type="button"
              key={v}
              disabled={busy}
              aria-pressed={effort === v}
              title={model.defaultEffort === '' && effort === v ? '再次点击恢复模型默认强度' : undefined}
              onClick={() => select({ ...selected, effort: model.defaultEffort === '' && effort === v ? '' : v })}
            >
              {levels[v] ?? v}
            </button>
          ))}
        </div>
      )}
      <div className={s.between}>
        {vision === 'unknown' ? (
          <button
            type="button"
            disabled={busy || !selectionVisible || !catalog?.status.available || modelId === 'auto'}
            className={s.checkVision}
            title="只发送随机色块，可能消耗一次模型额度"
            onClick={() => void verify()}
          >
            <Eye size={16} />
            检测视觉 · 1 轮
          </button>
        ) : (
          <span className={s.muted}>{labels[vision]}</span>
        )}
        <button
          type="button"
          className={s.primary}
          disabled={
            busy ||
            !selectionVisible ||
            !catalog?.status.available ||
            (modelId === 'auto' && !models.length) ||
            vision === 'unsupported'
          }
          onClick={() => void save()}
        >
          {editingTask ? '应用到本任务' : onChoose ? '仅本次使用' : '应用设置'}
        </button>
      </div>
      {error && (
        <p role="alert" className={s.error}>
          {error}
        </p>
      )}
      <p className={s.pickerHint}>
        {effort === 'persistent' && '持续思考适合复杂任务，单轮耗时更长。'}
        {editingTask
          ? '仅更新本任务。已完成的评分会保留，剩余条目使用新设置。'
          : onChoose
            ? '本次选择仅用于新任务，不修改默认设置。'
            : '切换仅影响后续新建任务，进行中的任务保留原配置'}
      </p>
    </>
  )
}
