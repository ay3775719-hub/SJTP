// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AIProviderId, AIQueueStatus } from '@shared/types/domain'
import { useAIStore } from '../../stores/useAIStore'
import { useNoticeStore } from '../../stores/useNoticeStore'
import { AISettingsDialog } from './AISettingsDialog'
import { AIQueueStatusBar } from './StatusBars'

const { queueCleared, backupLibrary, getBackupInfo, mergeLibrary } = vi.hoisted(() => ({
  queueCleared: vi.fn(), backupLibrary: vi.fn(), getBackupInfo: vi.fn(), mergeLibrary: vi.fn()
}))
vi.mock('../../api/client', () => ({ museApi: {
  ai: { clearQueue: queueCleared },
  app: { onLibraryChanged: () => () => {} },
  desktop: {
    getLibraryPath: async () => 'test-library',
    getBackupInfo, backupLibrary, mergeLibrary
  },
  webCollector: { status: async () => null }
} }))

const emptyQueue: AIQueueStatus = { queued: 0, analyzing: 0, completed: 0, failed: 0, paused: false, pauseReason: null }
const openSettings = vi.fn()
const resumeQueue = vi.fn(async () => {})
const pauseQueue = vi.fn(async () => {})
let container: HTMLDivElement
let root: Root

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  getBackupInfo.mockResolvedValue({ last: null, pendingCount: 0, pendingBytes: 0, missingCount: 0 })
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

  it.each([['doubao-cli', '豆包 AI'], ['workbuddy-cli', 'WorkBuddy AI']] as const)(
    'labels the paused %s queue with its actual provider', (providerId, label) => {
      renderStatus({ queued: 1, paused: true, pauseReason: 'engine_login', providerId })
      const main = container.querySelector<HTMLButtonElement>('.status-bar-main')!
      expect(main.textContent).toBe(label + ' 已暂停 · 剩余 1')
      expect(main.title).toContain('重新登录')
    }
  )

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

async function renderSettings(providerId: AIProviderId, name: string): Promise<void> {
  useAIStore.setState({
    settingsOpen: true,
    providers: [{ id: providerId, name, kind: 'cloud', requiresApiKey: false, defaultBaseUrl: null,
      recommendedConcurrency: 1, available: true, supportsBatchImages: true }],
    settings: {
      enabled: true, autoAnalyzeOnImport: false, concurrency: 1, runMode: 'cloud-only', providerId,
      providerConfigs: { [providerId]: { modelId: 'auto', baseUrl: '' } },
      configured: false, secretConfigured: false, cloudPrivacyAccepted: false
    }
  })
  await act(async () => root.render(<AISettingsDialog />))
}

it('offers both backup actions for any destination and shows a notice for an empty increment', async () => {
  await renderSettings('doubao-cli', '豆包 CLI')
  const section = container.querySelector('.library-transfer-settings')!
  const buttons = section.querySelector('.library-transfer-actions')!.querySelectorAll('button')
  expect(Array.from(buttons, button => button.textContent)).toEqual(['备份整个 Library', '只备份新增素材'])
  expect(buttons[1]!.disabled).toBe(false)
  getBackupInfo.mockResolvedValue({ last: { targetName: 'drive', mode: 'full', createdAt: '2026-02-01' },
    pendingCount: 0, pendingBytes: 0, missingCount: 1 })
  backupLibrary.mockRejectedValueOnce(new Error("Error invoking remote method 'desktop:backup-library': Error: NO_NEW_ASSETS: 没有新增"))
  await act(async () => buttons[1]!.click())
  expect(backupLibrary).toHaveBeenCalledWith('incremental')
  expect(section.querySelector('.library-transfer-notice')?.textContent).toContain('没有可备份')
  expect(section.querySelector('.settings-error')).toBeNull()
  expect(section.textContent).toContain('上次备份至「drive」· 完整备份')
  expect(section.textContent).toContain('缺少 1 张原图')
  expect(buttons[1]!.disabled).toBe(false)
  const merge = Array.from(section.querySelectorAll('button')).find(button => button.textContent === '合并另一份 Library')!
  for (const repairedAssetCount of [1, 0]) {
    mergeLibrary.mockResolvedValueOnce({ repairedAssetCount, addedAssetCount: 0, duplicateAssetCount: 1, addedFolderCount: 0, addedTagCount: 0 })
    await act(async () => merge.click())
    expect(section.querySelector('.library-backup-result')?.textContent?.includes('修复')).toBe(repairedAssetCount > 0)
  }
})

it.each([['doubao-cli', '豆包 CLI', 'doubao login'], ['workbuddy-cli', 'WorkBuddy CLI', 'codebuddy']] as const)(
  'offers %s without API credentials or endpoints', async (providerId, name, login) => {
    await renderSettings(providerId, name)
    expect(container.querySelector('select[aria-label="AI 引擎"]')?.textContent).toContain(name)
    expect(container.querySelector<HTMLSelectElement>('select[aria-label="图片识别模型"]')?.value).toBe('auto')
    expect(container.textContent).toContain(login)
    expect(container.textContent).toContain('测试连接')
    expect(container.textContent).not.toContain('服务地址')
    expect(container.querySelector('input[type=password]')).toBeNull()
  }
)
