import { useState } from 'react'
import { ArrowClockwise, Browser, CaretDown, Check, TerminalWindow } from '@phosphor-icons/react'
import { collectorNames, defaultCollector } from '@shared/schemas/hunt'
import type { CollectorId, CollectorStatus } from '@shared/types/domain'
import { Popover, PopoverTrigger, PopoverContent } from '../../components/ui/popover'
import { museApi } from '../../api/client'
import { useHuntStore } from './useHuntStore'
import s from './hunt.module.css'

function connection(channel?: CollectorStatus) {
  if (!channel) return '检测中'
  if (!channel.available) return '未安装'
  if (channel.id === 'opencli') return channel.connected ? '已连接' : '扩展未连接'
  return channel.connected ? '就绪' : '未就绪'
}

type Props = { value?: CollectorId; onChoose?: (id?: CollectorId) => void }
export function HuntCollectorPicker({ value, onChoose }: Props) {
  const capabilities = useHuntStore((st) => st.capabilities)
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const current = value ?? capabilities?.collector ?? defaultCollector
  const selected = capabilities?.collectors?.[current]
  async function change(id?: CollectorId) {
    if (busy) return
    if (onChoose && id) {
      onChoose(id)
      setOpen(false)
      return
    }
    setBusy(true)
    setError('')
    try {
      const next = id ? await museApi.hunt.setCollectorConfig(id) : await museApi.hunt.refreshCollectors()
      useHuntStore.setState({ capabilities: next })
      if (id) setOpen(false)
    } catch (err) {
      setError(err instanceof Error ? err.message : '无法获取采集通道，请重试')
    } finally {
      setBusy(false)
    }
  }
  return (
    <Popover
      modal
      open={open}
      onOpenChange={(next) => {
        setOpen(next)
        setError('')
      }}
    >
      <PopoverTrigger asChild>
        {onChoose ? (
          <button type="button" className={s.button} aria-label="更改采集通道">
            切换
          </button>
        ) : (
          <button
            type="button"
            className={'no-drag ' + s.engineButton + ' ' + s.collectorButton}
            data-ready={!!selected?.connected}
            aria-label="选择采集通道"
            title={selected?.message ?? '选择采集通道'}
          >
            <span>{collectorNames[current]}</span>
            <span className={s.connectionLabel}>· {connection(selected)}</span>
            <CaretDown weight="bold" size={13} />
          </button>
        )}
      </PopoverTrigger>
      {open && (
        <PopoverContent
          className={'no-drag ' + s.picker}
          data-collector-picker=""
          align={onChoose ? 'end' : 'start'}
          aria-label="采集通道"
          onDoubleClick={(event) => event.stopPropagation()}
        >
          <div className={s.between}>
            <strong>{onChoose ? '本次任务的采集通道' : '采集通道'}</strong>
            <button
              type="button"
              className={s.refresh}
              aria-label="刷新采集通道"
              title="刷新采集通道"
              disabled={busy}
              onClick={() => void change()}
            >
              <ArrowClockwise size={16} />
            </button>
          </div>
          {(['ego-browser', 'opencli'] as const).map((id) => {
            const info = capabilities?.collectors?.[id]
            const Icon = id === 'opencli' ? TerminalWindow : Browser
            return (
              <button
                key={id}
                type="button"
                aria-label={'使用 ' + collectorNames[id]}
                aria-pressed={current === id}
                className={s.collectorCard}
                disabled={busy}
                onClick={() => void change(id)}
              >
                <Icon size={22} weight="duotone" />
                <span className={s.collectorInfo}>
                  <span className={s.collectorName}>
                    <strong>{collectorNames[id]}</strong>
                    {info?.version && <small>v{info.version}</small>}
                    <span data-connected={!!info?.connected}>{connection(info)}</span>
                  </span>
                  <span>
                    {id === 'opencli' ? '小红书 · 抖音 · Instagram（仅链接）' : '小红书 · 抖音 · Instagram · 网页'}
                  </span>
                  {info?.warning && <span className={s.collectorWarning}>{info.warning}</span>}
                  {info?.message && !info.connected && <span className={s.collectorWarning}>{info.message}</span>}
                </span>
                {current === id && <Check size={16} weight="bold" />}
              </button>
            )
          })}
          {error && (
            <span role="alert" className={s.error}>
              {error}
            </span>
          )}
          {onChoose ? (
            <button
              type="button"
              className={s.button}
              onClick={() => {
                onChoose()
                setOpen(false)
              }}
            >
              沿用当前设置
            </button>
          ) : (
            <div className={s.pickerHint} role="status">
              {busy ? '正在检查连接…' : '切换仅影响后续新建任务'}
            </div>
          )}
        </PopoverContent>
      )}
    </Popover>
  )
}
