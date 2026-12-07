// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AIQueueStatus } from '@shared/types/domain'
import { useAIStore } from '../../stores/useAIStore'
import { useNoticeStore } from '../../stores/useNoticeStore'
import { AIQueueStatusBar } from './StatusBars'

const { queueCleared } = vi.hoisted(() => ({ queueCleared: vi.fn() }))
vi.mock('../../api/client', () => ({ museApi: { ai: { clearQueue: queueCleared } } }))

const emptyQueue: AIQueueStatus = { queued: 0, analyzing: 0, completed: 0, failed: 0, paused: false, pauseReason: null }
const openSettings = vi.fn()
const resumeQueue = vi.fn(async () => {})
const pauseQueue = vi.fn(async () => {})
let container: HTMLDivElement
let root: Root

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  queueCleared.mockResolvedValue(emptyQueue)
  useAIStore.setState({ ...useAIStore.getInitialState(), openSettings, resumeQueue, pauseQueue })
  useNoticeStore.getState().dismiss()
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
})

function renderStatus(patch: Partial<AIQueueStatus> = {}): void {
  useAIStore.setState({ queue: { ...emptyQueue, ...patch } })
  act(() => root.render(<AIQueueStatusBar />))
}

function action(label: string): HTMLButtonElement {
  return container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!
}

describe('AIQueueStatusBar', () => {
  it('renders no nodes when the queue has no active or failed jobs', () => {
    renderStatus()
    expect(container.childNodes).toHaveLength(0)
  })

  it('opens settings, resumes, and clears a paused Codex queue', async () => {
    renderStatus({ queued: 1, paused: true, pauseReason: 'restart_checkpoint', providerId: 'codex-chatgpt' })
    const main = container.querySelector<HTMLButtonElement>('.status-bar-main')!
    expect(main.textContent).toBe('Codex AI 已暂停 · 剩余 1')
    expect(main.title).toContain('重启后已自动暂停')
    act(() => main.click())
    expect(openSettings).toHaveBeenCalledOnce()
    act(() => action('继续 AI 分析').click())
    expect(resumeQueue).toHaveBeenCalledOnce()

    await act(async () => action('清空 AI 分析队列').click())
    expect(queueCleared).toHaveBeenCalledOnce()
    expect(openSettings).toHaveBeenCalledOnce()
    expect(container.childNodes).toHaveLength(0)
    expect(useNoticeStore.getState().notice).toMatchObject({ message: '已清空 AI 分析队列', tone: 'success' })
  })

  it('pauses a running queue', () => {
    renderStatus({ analyzing: 1, completed: 2 })
    expect(container.querySelector('.status-bar-main')?.textContent).toBe('AI 分析 2 / 3')
    act(() => action('暂停 AI 分析').click())
    expect(pauseQueue).toHaveBeenCalledOnce()
  })

  it('shows failure count and clears failed jobs', async () => {
    renderStatus({ failed: 2 })
    expect(container.querySelector('.ai-queue-status.failed')?.textContent).toBe('AI 分析 失败 2')
    expect(action('暂停 AI 分析')).toBeNull()
    expect(action('继续 AI 分析')).toBeNull()

    await act(async () => action('清空 AI 分析队列').click())
    expect(queueCleared).toHaveBeenCalledOnce()
    expect(container.childNodes).toHaveLength(0)
  })

  it('keeps the queue visible and reports an IPC failure', async () => {
    queueCleared.mockRejectedValueOnce(new Error('数据库不可用'))
    renderStatus({ failed: 2 })

    await act(async () => action('清空 AI 分析队列').click())
    expect(container.querySelector('.ai-queue-status.failed')).not.toBeNull()
    expect(useNoticeStore.getState().notice).toMatchObject({ tone: 'error', detail: '数据库不可用' })
  })
})
