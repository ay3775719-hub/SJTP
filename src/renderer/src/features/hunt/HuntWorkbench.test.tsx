// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { defaultPlan, huntCreateSchema } from '@shared/schemas/hunt'
import type { HuntDetail, HuntEvent } from '@shared/types/domain'
import { useHuntStore, subscribeHunt } from './useHuntStore'
import { useAssetStore } from '../../stores/useAssetStore'
import { HuntWorkbench } from './HuntWorkbench'

const hunt = vi.hoisted(() => ({
  listTasks: vi.fn(),
  getTaskDetail: vi.fn(),
  getCapabilities: vi.fn(),
  setCollectorConfig: vi.fn(),
  refreshCollectors: vi.fn(),
  listEngineModels: vi.fn(),
  setBrainConfig: vi.fn(),
  testEngineVision: vi.fn(),
  resumeTask: vi.fn(),
  updateTaskConfig: vi.fn(),
  rescueItems: vi.fn(),
  rejectItems: vi.fn(),
  assignTaskFolder: vi.fn(),
  trashTaskAssets: vi.fn(),
  approveGroup: vi.fn(),
  continueMoreGroups: vi.fn(),
  createAndStart: vi.fn(),
  planPrompt: vi.fn(),
  onEvent: vi.fn()
}))
vi.mock('../../api/client', () => ({ museApi: { hunt } }))
let root: Root
let detail: HuntDetail
const click = async (el: Element | null) => {
  expect(el).toBeTruthy()
  await act(async () => {
    ;(el as HTMLElement).click()
  })
}
function button(label: string) {
  const el = Array.from(document.querySelectorAll('button')).find(
    (e) => e.textContent?.trim() === label || e.getAttribute('aria-label') === label
  )
  if (!el) throw Error('Missing button ' + label)
  return el
}
const escape = async () =>
  act(async () => {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
  })
const mount = async () =>
  act(async () => {
    await useHuntStore.getState().openWorkbench()
    root.render(<HuntWorkbench />)
  })
const input = (label: string) => document.querySelector<HTMLInputElement>('[aria-label="' + label + '"]')!
const type = async (field: HTMLTextAreaElement | HTMLInputElement, value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value')!.set!.call(field, value)
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  )
  const box = document.createElement('div')
  document.body.append(box)
  root = createRoot(box)
  detail = {
    activeAssetIds: [] as string[],
    requestKey: 'request1',
    mediaFilter: 'all',
    folderId: null,
    createGroupSubfolders: false,
    bytesUsed: 0,
    checkpoint: null,
    createdAt: '2026-01-01',
    updatedAt: '2026-01-01',
    errorMessage: null,
    id: 'task1',
    state: 'paused',
    title: '雪山取景',
    prompt: '雪山',
    mode: 'keyword',
    pauseReason: 'auth_or_captcha',
    savePolicy: 'keep_group',
    platforms: ['xiaohongshu'],
    turnCap: 40,
    turnsUsed: 7,
    config: huntCreateSchema.parse({ prompt: '雪山' }),
    plan: defaultPlan('雪山'),
    stats: { discoveredGroups: 1, completedGroups: 0, imported: 0, review: 0, rejected: 1, failed: 0 },
    groups: [
      {
        id: 'group1',
        ordinal: 0,
        title: '日照金山',
        provider: 'xiaohongshu',
        mediaKind: 'video',
        coverage: 'complete',
        expectedCount: 1
      }
    ],
    items: [
      {
        groupId: 'group1',
        id: 'vid1',
        role: 'media',
        mediaType: 'video',
        durationMs: 15000,
        previewCacheKey: 'p',
        state: 'rejected',
        reason: '有水印',
        flags: { watermark: true },
        score: 0.8
      }
    ]
  } as HuntDetail
  vi.clearAllMocks()
  hunt.listTasks.mockImplementation(async () => [detail])
  hunt.getTaskDetail.mockImplementation(async () => detail)
  hunt.getCapabilities.mockResolvedValue({
    egoBrowserAvailable: true,
    collector: 'ego-browser',
    collectors: {
      'ego-browser': { id: 'ego-browser', available: true, connected: true },
      opencli: { id: 'opencli', available: true, connected: true, version: '2.1.0', warning: 'opencli daemon restart' }
    },
    codexConnected: true,
    schedulerStatus: { running: 1, maxConcurrency: 2, queued: 0 }
  })
  hunt.resumeTask.mockResolvedValue(detail)
  hunt.updateTaskConfig.mockResolvedValue(detail)
  hunt.createAndStart.mockResolvedValue(detail)
  hunt.planPrompt.mockImplementation(async () => ({ ...detail, state: 'draft' }))
  useHuntStore.setState(useHuntStore.getInitialState(), true)
})
afterEach(async () => {
  await act(async () => root.unmount())
  document.body.replaceChildren()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('shows a challenge and video duration, resumes by ID, opens a sheet, rescues an item and handles Escape', { timeout: 15000 }, async () => {
  await mount()
  expect(document.body.textContent).toContain('雪山取景')
  expect(document.body.textContent).toContain('目标平台需要登录或人机验证')
  await click(button('继续任务'))
  expect(hunt.resumeTask).toHaveBeenCalledWith('task1')
  const trigger = button('展开第 01 组')
  await click(trigger)
  expect(document.body.textContent).toContain('0:15')
  expect(document.querySelector('img')?.getAttribute('src')).toBe('muse://local/hunt-preview/vid1')
  await click(document.querySelector('[data-hunt-item="vid1"]'))
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain('有水印')
  await escape()
  expect(document.querySelector('[role="dialog"]')).toBeNull()
  await click(document.querySelector('[data-hunt-item="vid1"]'))
  await click(button('捞回入库'))
  expect(hunt.rescueItems).toHaveBeenCalledWith(['vid1'])
})
it.each(['budget_reached', 'turn_cap'])('raises the budget before resuming %s', async (reason) => {
  detail.pauseReason = reason
  await mount()
  expect(document.body.textContent).toContain('已达到本任务轮次预算上限')
  await click(button('+20 轮并继续'))
  expect(hunt.updateTaskConfig).toHaveBeenCalledWith('task1', { turnCap: 60 })
  expect(hunt.resumeTask).toHaveBeenCalledWith('task1')
  expect(hunt.updateTaskConfig.mock.invocationCallOrder[0]!).toBeLessThan(hunt.resumeTask.mock.invocationCallOrder[0]!)
})
it('defaults to full auto, supports Escape and starts directly with explicit high performance settings', async () => {
  await mount()
  await click(button('新建找图任务'))
  expect(['每批数量', '并发数', '目标组数', '轮次上限', '保存策略'].map((label) => input(label).value)).toEqual([
    '8',
    '2',
    '10',
    '40',
    'keep_group'
  ])
  await escape()
  expect(document.querySelector('[role="dialog"]')).toBeNull()
  await click(button('新建找图任务'))
  const syncTags = document.querySelector<HTMLButtonElement>('#hunt-ai-tags')!
  expect(syncTags.getAttribute('aria-checked')).toBe('false')
  await click(syncTags)
  await type(document.querySelector('textarea')!, '雪山')
  await click(button('一键规划并开跑'))
  expect(hunt.createAndStart).toHaveBeenCalledWith(
    expect.objectContaining({
      prompt: '雪山',
      writeAiTags: true,
      platforms: ['xiaohongshu'],
      batchSize: 8,
      concurrency: 2,
      targetGroups: 10,
      turnCap: 40,
      savePolicy: 'keep_group',
      autoRun: true
    })
  )
})
it('edits keywords in the generated draft then starts that same task', async () => {
  await mount()
  await click(button('新建找图任务'))
  await type(document.querySelector('textarea')!, '山')
  await click(button('先生成方案草案'))
  expect(hunt.planPrompt).toHaveBeenCalledTimes(1)
  expect(hunt.createAndStart).not.toHaveBeenCalled()
  await type(document.querySelector('textarea[aria-label="搜索关键词"]')!, '日照金山，雪峰')
  const minimum = document.querySelector<HTMLInputElement>('input[name="minLikes"]')!
  await type(minimum, '800')
  document.querySelector<HTMLSelectElement>('select[name="publishTime"]')!.value = 'half-year'
  document.querySelector<HTMLSelectElement>('select[name="sort"]')!.value = 'most-liked'
  await click(button('确认并启动'))
  expect(hunt.updateTaskConfig).toHaveBeenCalledWith(
    'task1',
    expect.objectContaining({
      searchKeywords: ['日照金山', '雪峰'],
      minLikes: 800,
      publishTime: 'half-year',
      sort: 'most-liked',
      dedupeAcrossTasks: true
    })
  )
  expect(hunt.createAndStart).toHaveBeenCalledWith({ taskId: 'task1' })
})
it('coalesces events and clears a deleted selection and its sheet', async () => {
  vi.useFakeTimers()
  let emit!: (e: HuntEvent) => void
  hunt.onEvent.mockImplementation((callback) => {
    emit = callback
    return () => {}
  })
  const off = subscribeHunt()
  await useHuntStore.getState().openWorkbench()
  hunt.getTaskDetail.mockClear()
  for (let i = 0; i < 10; i++) emit({ type: 'item', taskId: 'task1' })
  await vi.advanceTimersByTimeAsync(300)
  expect(hunt.getTaskDetail).toHaveBeenCalledTimes(1)
  useHuntStore.setState({ reviewItemId: 'vid1' })
  hunt.listTasks.mockResolvedValue([])
  emit({ type: 'deleted', taskId: 'task1' })
  expect(useHuntStore.getState()).toMatchObject({ activeTaskId: null, activeDetail: null, reviewItemId: null })
  off()
})

it('keeps a dismissed dialog closed when a slow draft arrives', async () => {
  await mount()
  let finish!: (task: HuntDetail) => void
  hunt.planPrompt.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve
      })
  )
  await click(button('新建找图任务'))
  await type(document.querySelector('textarea')!, '山')
  await click(button('先生成方案草案'))
  await escape()
  expect(document.querySelector('[role="dialog"]')).toBeNull()
  await act(async () => finish({ ...detail, state: 'draft' }))
  expect(hunt.createAndStart).not.toHaveBeenCalled()
  expect(document.querySelector('[role="dialog"]')).toBeNull()
})
it('shows restart recovery, lets a user tune a running task and renders cache expiry without offering import', async () => {
  detail.pauseReason = 'restart_checkpoint'
  detail.items[0]!.state = 'cache_missing'
  await mount()
  expect(document.body.textContent).toContain('重启后已自动暂停')
  await click(button('性能与策略'))
  await click(button('应用设置'))
  expect(hunt.updateTaskConfig).toHaveBeenCalledWith('task1', {
    batchSize: 8,
    concurrency: 2,
    turnCap: 40,
    savePolicy: 'keep_group'
  })
  await click(button('展开第 01 组'))
  await click(document.querySelector('[data-hunt-item="vid1"]'))
  const sheet = document.querySelector('[role="dialog"]')!
  expect(sheet.textContent).toContain('暂存缓存已清理')
  expect(sheet.textContent).not.toMatch(/立即入库|捞回入库/)
  expect(sheet.querySelector('img')).toBeNull()
})

const pro = {
  id: '5',
  name: 'Doubao 2.1 Pro',
  efforts: ['low', 'medium'],
  defaultEffort: 'medium',
  visionSupport: 'unknown'
}
const glm = { id: 'glm-5.3', name: 'GLM-5.3', efforts: ['low', 'high'], defaultEffort: 'low', visionSupport: 'direct' }
const catalogStatus = { available: true, connected: true, message: '已登录' }
const doubao = { engineId: 'doubao-cli', modelId: '5', effort: 'medium' }

it('uses a no-drag picker, preserves an existing task snapshot and isolates task overrides', async () => {
  hunt.listEngineModels.mockImplementation(async ({ engineId }) => ({
    models: engineId === 'doubao-cli' ? [pro] : [glm],
    status: catalogStatus
  }))
  hunt.setBrainConfig.mockResolvedValue({
    engineId: 'doubao-cli',
    selections: { 'doubao-cli': doubao },
    statuses: { 'doubao-cli': { ...catalogStatus, modelName: pro.name } }
  })
  detail.config.brain = { engineId: 'codex-chatgpt', modelId: 'auto', effort: 'low' }
  detail.checkpoint = { modelId: 'resolved-vision' }
  await mount()
  const picker = button('选择 AI 引擎与模型')
  expect(picker.classList.contains('no-drag')).toBe(true)
  await click(picker)
  await click(button('豆包'))
  await click(button('Doubao 2.1 Pro'))
  await click(button('应用设置'))
  expect(hunt.setBrainConfig).toHaveBeenCalledWith(doubao)
  expect(picker.textContent).toContain('豆包 · Doubao 2.1 Pro · 中')
  expect(document.body.textContent).toContain('Codex · resolved-vision · 低')
  expect(document.body.textContent).toContain('AI 轮次')
  await click(button('新建找图任务'))
  expect(document.body.textContent).toContain('沿用当前设置 · 豆包 · Doubao 2.1 Pro · 中')
  await click(button('更改'))
  await click(button('WorkBuddy'))
  await click(button('GLM-5.3'))
  await click(button('高'))
  await click(button('仅本次使用'))
  expect(document.body.textContent).toContain('仅本次 · WorkBuddy · GLM-5.3 · 高')
  await type(document.querySelector('textarea')!, '山')
  await click(button('一键规划并开跑'))
  expect(hunt.createAndStart).toHaveBeenCalledWith(
    expect.objectContaining({ brain: { engineId: 'workbuddy-cli', modelId: 'glm-5.3', effort: 'high' } })
  )
  expect(hunt.setBrainConfig).toHaveBeenCalledTimes(1)
})

it('refreshes the current catalog, checks vision only on demand and accepts a custom id without assumed effort', async () => {
  hunt.listEngineModels.mockResolvedValue({ models: [pro], status: catalogStatus })
  hunt.testEngineVision.mockResolvedValue('relay')
  await mount()
  await click(button('选择 AI 引擎与模型'))
  await click(button('豆包'))
  await click(button('刷新模型'))
  expect(hunt.listEngineModels).toHaveBeenLastCalledWith({ engineId: 'doubao-cli', forceRefresh: true })
  expect(hunt.testEngineVision).not.toHaveBeenCalled()
  await click(button('检测视觉 · 1 轮'))
  expect(hunt.testEngineVision).toHaveBeenCalledWith(doubao)
  expect(document.querySelector('[data-engine-picker]')!.textContent).toContain('支持图片')
  await type(input('搜索或输入模型 ID'), 'custom-v2')
  expect(document.querySelector('button[aria-label="Doubao 2.1 Pro"]')).toBeNull()
  await click(button('使用 custom-v2'))
  expect(document.querySelector('[aria-label="推理强度"]')).toBeNull()
  await click(button('应用设置'))
  expect(hunt.setBrainConfig).toHaveBeenCalledWith({ ...doubao, modelId: 'custom-v2', effort: '' })
})

it('closes an unconfirmed picker on Escape without changing the account', async () => {
  hunt.listEngineModels.mockResolvedValue({
    models: [],
    status: { available: false, connected: false, message: '未安装 CLI' }
  })
  await mount()
  await click(button('选择 AI 引擎与模型'))
  await click(button('WorkBuddy'))
  expect(document.body.textContent).toContain('未安装 CLI')
  expect(button('应用设置').disabled).toBe(true)
  await escape()
  expect(document.querySelector('[data-engine-picker]')).toBeNull()
  expect(hunt.setBrainConfig).not.toHaveBeenCalled()
})

it('changes only future collectors, shows the paused snapshot and allows task overrides', async () => {
  detail.config.collector = 'opencli'
  await mount()
  expect(document.body.textContent).toContain('已连接 OpenCLI 的浏览器')
  const trigger = button('选择采集通道')
  expect(trigger.classList.contains('no-drag')).toBe(true)
  await click(trigger)
  expect(document.body.textContent).toContain('opencli daemon restart')
  hunt.refreshCollectors.mockResolvedValue(await hunt.getCapabilities())
  await click(button('刷新采集通道'))
  expect(hunt.refreshCollectors).toHaveBeenCalledWith()
  hunt.setCollectorConfig.mockResolvedValue({ ...(await hunt.getCapabilities()), collector: 'opencli' })
  await click(button('使用 OpenCLI'))
  expect(hunt.setCollectorConfig).toHaveBeenCalledWith('opencli')
  expect(trigger.textContent).toContain('OpenCLI')
  await click(button('新建找图任务'))
  expect(document.body.textContent).toContain('沿用当前设置 · OpenCLI')
  await click(button('更改采集通道'))
  await click(button('使用 ego-browser'))
  await type(document.querySelector('textarea')!, '山')
  await click(button('一键规划并开跑'))
  expect(hunt.createAndStart).toHaveBeenCalledWith(expect.objectContaining({ collector: 'ego-browser' }))
  expect(hunt.setCollectorConfig).toHaveBeenCalledTimes(1)
})

const key = async (key: string) =>
  act(async () => {
    const sheet = document.querySelector<HTMLElement>('[role=dialog]')!
    sheet.focus()
    sheet.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key, cancelable: true }))
  })
it('walks a stable review queue, plays video, then accepts and rejects without affecting the gallery', async () => {
  const video = { ...detail.items[0]!, state: 'review' as const, cacheKey: 'video.webm' }
  detail.items = [{ ...video, id: 'reject', state: 'rejected' }, video, { ...video, id: 'image', mediaType: 'image' }]
  detail.stats.review = 2
  await mount()
  await click(button('一键审核'))
  expect(document.querySelector('video[controls][playsinline]')?.getAttribute('src')).toBe('muse://local/hunt-media/vid1')
  expect(document.querySelector('[role=dialog]')?.textContent).toContain('1 / 2')
  await key('ArrowRight')
  expect(document.querySelector('[role=dialog]')?.textContent).toContain('2 / 2')
  await key('ArrowLeft')
  await key('Enter')
  expect(hunt.rescueItems).toHaveBeenCalledWith(['vid1'])
  expect(document.querySelector('[role=dialog]')?.textContent).toContain('2 / 2')
  await key('Backspace')
  expect(hunt.rejectItems).toHaveBeenCalledWith(['image'])
  expect(document.querySelector('[role=dialog]')).toBeNull()
})
it('reviews rejected groups, imports only pending reviews in bulk and continues with the saved plan', async () => {
  detail.state = 'completed'
  hunt.continueMoreGroups.mockResolvedValue(detail)
  await mount()
  await click(button('整组入库'))
  expect(hunt.approveGroup).toHaveBeenCalledWith('group1')
  await click(button('一键审核'))
  expect(button('捞回入库')).toBeTruthy()
  await escape()
  await click(button('再抓 10 组新帖'))
  expect(hunt.continueMoreGroups).toHaveBeenCalledWith('task1')
  detail = {
    ...detail,
    items: [...detail.items, { ...detail.items[0]!, id: 'pending-review', state: 'review' }],
    stats: { ...detail.stats, review: 1 }
  }
  await act(async () => {
    await useHuntStore.getState().refreshTasks()
  })
  await click(button('一键全部待审核入库（1）'))
  expect(hunt.rescueItems).toHaveBeenCalledWith(['pending-review'])
})
it('assigns the task folder, requires trash confirmation and opens only the active task in the gallery', async (t) => {
  const before = useAssetStore.getState()
  const loadAssets = vi.fn()
  useAssetStore.setState({
    loadAssets,
    bootstrap: { folders: [{ id: 'target', name: '雪山', parentId: null }] } as unknown as NonNullable<
      typeof before.bootstrap
    >
  })
  t.onTestFinished(() => useAssetStore.setState(before, true))
  detail.stats.imported = 1
  detail.activeAssetIds = ['a']
  hunt.updateTaskConfig.mockImplementationOnce(async () => {
    detail = { ...detail, folderId: 'target' }
  })
  hunt.assignTaskFolder.mockResolvedValue(1)
  hunt.trashTaskAssets.mockResolvedValue(1)
  await mount()
  const select = document.querySelector<HTMLSelectElement>('[aria-label="任务目标文件夹"]')!
  await act(async () => {
    select.value = 'target'
    select.dispatchEvent(new Event('change', { bubbles: true }))
  })
  expect(hunt.updateTaskConfig).toHaveBeenCalledWith('task1', { folderId: 'target' })
  await click(button('已入库归入此分组'))
  expect(hunt.assignTaskFolder).toHaveBeenCalledWith('task1', 'target')
  await click(button('撤回已入库到回收站'))
  expect(hunt.trashTaskAssets).not.toHaveBeenCalled()
  await click(button('确认移入回收站'))
  expect(hunt.trashTaskAssets).toHaveBeenCalledWith('task1', ['a'])
  await click(button('在图库中查看（1）'))
  expect(loadAssets).toHaveBeenCalledWith(expect.objectContaining({ huntTaskId: 'task1' }))
  expect(useHuntStore.getState().open).toBe(false)
})

it('reviews an active library video after the staging files are cleaned up', async () => {
  detail.items = [{ ...detail.items[0]!, state: 'imported', assetId: 'active1', cacheKey: null, previewCacheKey: null }]
  detail.activeAssetIds = ['active1']
  detail.stats.imported = 1
  detail.stats.rejected = 0
  await mount()
  await click(button('一键审核'))
  const video = document.querySelector('video[controls]')
  expect(video?.getAttribute('src')).toBe('muse://local/preview/active1')
  expect(video?.getAttribute('poster')).toBe('muse://local/thumbnail/active1')
  await key('Delete')
  expect(hunt.rejectItems).not.toHaveBeenCalled()
  expect(hunt.trashTaskAssets).not.toHaveBeenCalled()
})

it('changes the paused task engine after a burst limit without changing the default and resumes explicitly', async () => {
  detail.pauseReason = 'engine_rate_limit'
  detail.config.brain = { engineId: 'codex-chatgpt', modelId: 'gpt-test', effort: 'high' }
  hunt.listEngineModels.mockImplementation(async ({ engineId }) => ({
    models: engineId === 'doubao-cli' ? [pro] : [],
    status: catalogStatus
  }))
  hunt.updateTaskConfig.mockImplementationOnce(async (_, patch) => {
    detail = { ...detail, config: { ...detail.config, ...patch }, checkpoint: { modelId: '5', modelName: pro.name } }
    return detail
  })
  await mount()
  expect(document.body.textContent).toContain('触发短时并发限流')
  expect(document.body.textContent).not.toContain('额度已用完')
  await click(button('切换引擎'))
  await click(button('豆包'))
  await click(button('Doubao 2.1 Pro'))
  await click(button('应用到本任务'))
  expect(hunt.updateTaskConfig).toHaveBeenCalledWith('task1', { brain: doubao })
  expect(hunt.setBrainConfig).not.toHaveBeenCalled()
  expect(hunt.resumeTask).not.toHaveBeenCalled()
  expect(document.body.textContent).toContain('豆包 · Doubao 2.1 Pro · 中')
  await click(button('继续任务'))
  expect(hunt.resumeTask).toHaveBeenCalledWith('task1')
})
it.each(['failed', 'paused', 'draft', 'running'] as const)(
  'shows the performance panel engine control only when editable (%s)',
  async (state) => {
    detail.state = state
    detail.pauseReason = state === 'paused' ? 'engine_quota' : null
    await mount()
    if (state === 'paused') expect(document.body.textContent).toContain('所选账号额度已用完，可等待恢复后继续')
    await click(button('性能与策略'))
    expect(document.querySelector('form')?.textContent?.includes('切换引擎')).toBe(state !== 'running')
  }
)
