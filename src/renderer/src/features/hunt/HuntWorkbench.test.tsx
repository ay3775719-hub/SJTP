// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { defaultPlan, huntCreateSchema } from '@shared/schemas/hunt'
import type { HuntDetail, HuntEvent } from '@shared/types/domain'
import { useHuntStore, subscribeHunt } from './useHuntStore'
import { useAssetStore } from '../../stores/useAssetStore'
import { useVisualSimilarityStore } from '../../stores/useVisualSimilarityStore'
import { HuntWorkbench } from './HuntWorkbench'
import { labelFor } from './HuntEnginePicker'

const hunt = vi.hoisted(() => ({
  pickReferenceAssets: vi.fn(),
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
  assignGroupFolder: vi.fn(),
  deleteGroup: vi.fn(),
  trashTaskAssets: vi.fn(),
  approveGroup: vi.fn(),
  continueMoreGroups: vi.fn(),
  createAndStart: vi.fn(),
  planPrompt: vi.fn(),
  onEvent: vi.fn()
}))
const createFolder = vi.hoisted(() => vi.fn())
const openExternal = vi.hoisted(() => vi.fn())
vi.mock('../../api/client', () => ({ museApi: { hunt, folders: { create: createFolder }, desktop: { openExternal } } }))
let root: Root
let detail: HuntDetail
let initialAssets: ReturnType<typeof useAssetStore.getState>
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
  initialAssets = useAssetStore.getState()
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
  useVisualSimilarityStore.getState().closeSetup()
  useAssetStore.setState(initialAssets, true)
  localStorage.removeItem('muse:hunt-avoid-presets')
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
it.for(['ego-browser', 'opencli'] as const)('explains extension download refusal independently of %s', async (collector) => {
  detail.mode = 'current_page'
  detail.config.collector = collector
  await mount()
  const notice = document.querySelector('[data-hunt-pause="auth_or_captcha"]')
  expect(notice?.textContent).toContain('源站拒绝直接下载该媒体（可能需要登录态、防盗链限制或链接已过期），请刷新原网页后重新点击收集，或点击“继续任务”重试')
  expect(notice?.textContent).not.toMatch(/ego-browser|OpenCLI/)
  await click(button('继续任务'))
  expect(hunt.resumeTask).toHaveBeenCalledWith('task1')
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
it('opens local model setup without submitting and persists a disabled prefilter', async () => {
  await mount()
  expect(document.body.textContent).toContain('本地视觉模型未准备，当前使用常规筛选')
  await click(button('去准备模型'))
  expect(useVisualSimilarityStore.getState().setupOpen).toBe(true)
  useVisualSimilarityStore.getState().closeSetup()
  await click(button('新建找图任务'))
  const dialog = document.querySelector('[role="dialog"]')!
  const toggle = dialog.querySelector('#hunt-prefilter')!
  expect(toggle.getAttribute('aria-checked')).toBe('true')
  expect(dialog.textContent).toContain('本地视觉预筛与近似去重')
  expect(dialog.textContent).toContain('本地视觉模型尚未准备，开启后将在模型就绪时生效')
  await click(dialog.querySelector('#hunt-prefilter-hint button'))
  expect(useVisualSimilarityStore.getState()).toMatchObject({ setupOpen: true, pendingAssetIds: [] })
  expect(hunt.createAndStart).not.toHaveBeenCalled()
  useVisualSimilarityStore.getState().closeSetup()
  await click(toggle)
  await type(document.querySelector('textarea')!, '雪山')
  await click(button('一键规划并开跑'))
  expect(hunt.createAndStart).toHaveBeenCalledWith(expect.objectContaining({ localPrefilter: false }))
})

it('shows index coverage and separates locally skipped items from paid turns', async () => {
  detail.checkpoint = { localPrefilter: { policyVersion: 'v1', skipped: {
    first: { kind: 'near_duplicate', matchedAssetId: 'one' }, second: { kind: 'near_duplicate', matchedAssetId: 'one' }
  } } }
  hunt.getCapabilities.mockResolvedValue({ ...await hunt.getCapabilities(),
    visualIndex: { ready: true, modelName: 'test', completed: 8, totalEligible: 11 } })
  await mount()
  expect(document.body.textContent).toContain('本地预筛已省去 2 项 AI 精筛')
  expect(document.body.textContent).toContain('AI 轮次 7 / 40')
  expect(document.body.textContent).not.toContain('去准备模型')
  await click(button('新建找图任务'))
  expect(document.body.textContent).toContain('本地模型已就绪（已索引 8 / 11），自动跳过高度雷同图并优先评贴合样图的候选')
  await click(document.querySelector('#hunt-dedupe'))
  expect(document.body.textContent).toContain('仅优先评贴合样图的候选')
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
const samples = ['a', 'b', 'c', 'd', 'e'].map((id) => ({
  id, filename: id + '.png', thumbnailUrl: 'muse://local/thumbnail/' + id, folderIds: ['source']
}))
const changeSelect = async (label: string, value: string) => act(async () => {
  const el = input(label)
  el.value = value
  el.dispatchEvent(new Event('change', { bubbles: true }))
})
function setupFolders() {
  useAssetStore.setState({
    bootstrap: { folders: ['source', 'target', 'third'].map((id) => ({ id, name: id, parentId: null })) } as
      unknown as NonNullable<typeof initialAssets.bootstrap>
  })
}

it('opens from the gallery, limits samples to four, removes one and starts without text with remembered exclusions', async () => {
  setupFolders()
  await act(async () => {
    await useHuntStore.getState().openCreateWithReferences(samples, 'source')
    root.render(<HuntWorkbench />)
  })
  expect(useHuntStore.getState()).toMatchObject({ open: true, draftId: null, createDialogOpen: true })
  expect(document.querySelectorAll('[role="dialog"] img')).toHaveLength(4)
  expect(input('目标文件夹').value).toBe('source')
  expect(input('画面需求').required).toBe(false)
  await click(button('移除参考图 b.png'))
  expect(document.querySelectorAll('[role="dialog"] img')).toHaveLength(3)
  await click(button('纯白底商品图'))
  await click(button('纯白底商品图'))
  await click(button('多图拼接'))
  await click(button('大字封面海报'))
  expect(JSON.parse(localStorage.getItem('muse:hunt-avoid-presets')!)).toEqual(['多图拼接', '大字封面海报'])
  await click(button('一键规划并开跑'))
  expect(hunt.createAndStart).toHaveBeenCalledWith(expect.objectContaining({
    referenceAssetIds: ['a', 'c', 'd'], prompt: '', folderId: 'source', negativeCriteria: ['多图拼接', '大字封面海报'],
    rejectCollage: true, rejectTextPoster: true
  }))
  expect(useHuntStore.getState().createPreset).toBeNull()
  await click(button('新建找图任务'))
  expect(input('画面需求').required).toBe(true)
  expect(button('多图拼接').getAttribute('aria-pressed')).toBe('true')
  expect(button('纯白底商品图').getAttribute('aria-pressed')).toBe('false')
})

it('explains cover-only analysis while a video reference is selected from the gallery or a folder', async () => {
  setupFolders()
  const hint = '视频参考仅分析封面画面（主体、构图与色调），暂不分析动作或音频。'
  const video = { ...samples[1]!, mediaType: 'video' } as const
  await act(async () => {
    await useHuntStore.getState().openCreateWithReferences([samples[0]!, video, { ...samples[2]!, mediaType: 'image' }])
    root.render(<HuntWorkbench />)
  })
  const dialog = document.querySelector('[role="dialog"]')!
  expect(dialog.textContent).toContain(hint)
  await click(button('移除参考图 b.png'))
  expect(dialog.textContent).not.toContain(hint)
  hunt.pickReferenceAssets.mockResolvedValueOnce([video, { ...samples[3]!, mediaType: 'video' }])
  await changeSelect('按文件夹参考风格', 'source')
  expect(dialog.textContent?.match(new RegExp(hint, 'g'))).toHaveLength(1)
  await changeSelect('按文件夹参考风格', '')
  expect(dialog.textContent).not.toContain(hint)
})

it('ignores stale folder picks, respects manual destinations and saves the edited visual brief', async () => {
  setupFolders()
  let finish!: (assets: typeof samples) => void
  hunt.pickReferenceAssets.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    .mockResolvedValueOnce(samples.slice(0, 2))
  detail.plan!.styleBrief = '冷调雪山'
  await mount()
  await click(button('新建找图任务'))
  await changeSelect('按文件夹参考风格', 'source')
  expect(input('目标文件夹').value).toBe('source')
  expect(button('一键规划并开跑').disabled).toBe(true)
  await changeSelect('目标文件夹', 'target')
  await changeSelect('按文件夹参考风格', 'third')
  await act(async () => finish(samples.slice(2)))
  expect(hunt.pickReferenceAssets).toHaveBeenCalledWith({ folderId: 'third', limit: 4 })
  expect(input('目标文件夹').value).toBe('target')
  expect(document.querySelectorAll('[role="dialog"] img')).toHaveLength(2)
  await click(button('移除参考图 a.png'))
  await click(button('先生成方案草案'))
  expect(hunt.planPrompt).toHaveBeenCalledWith(expect.objectContaining({
    referenceFolderId: 'third', folderId: 'target', prompt: '', referenceAssetIds: ['b']
  }))
  const brief = document.querySelector<HTMLTextAreaElement>('textarea[name="styleBrief"]')!
  expect(brief.value).toBe('冷调雪山')
  await type(brief, '清晨的山脊逆光')
  await click(button('确认并启动'))
  expect(hunt.updateTaskConfig).toHaveBeenCalledWith(detail.id, expect.objectContaining({ styleBrief: '清晨的山脊逆光' }))
  expect(hunt.createAndStart).toHaveBeenCalledWith({ taskId: detail.id })
})

it('clears the reference folder after removing its last sample and does not reselect it on submit', async () => {
  setupFolders()
  hunt.pickReferenceAssets.mockResolvedValueOnce(samples.slice(0, 1))
  await mount()
  await click(button('新建找图任务'))
  await changeSelect('按文件夹参考风格', 'source')
  await click(button('移除参考图 a.png'))
  expect(input('按文件夹参考风格').value).toBe('')
  expect(input('画面需求').required).toBe(true)
  await click(button('一键规划并开跑'))
  expect(hunt.createAndStart).not.toHaveBeenCalled()
})

it('shows the historical reference strip and brief and hides a missing image', async () => {
  detail.config.referenceAssetIds = ['a', 'b']
  detail.plan!.styleBrief = '暖光，横构图的山脊'
  await mount()
  expect(document.body.textContent).toContain(detail.plan!.styleBrief)
  const first = document.querySelector<HTMLImageElement>('img[alt="参考样图 1"]')!
  expect(first.src).toBe('muse://local/thumbnail/a')
  act(() => { first.dispatchEvent(new Event('error')) })
  expect(first.hidden).toBe(true)
  expect(document.querySelector<HTMLImageElement>('img[alt="参考样图 2"]')!.hidden).toBe(false)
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
    savePolicy: 'keep_group',
    skipEvaluation: false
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

it('labels persistent effort, shows the duration hint when selected and prefixes the version once', async () => {
  const modelId = 'gpt-6.3-astra'
  const efforts = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'persistent']
  expect(labelFor({ engineId: 'codex-chatgpt', modelId, effort: 'persistent' })).toBe('Codex · gpt-6.3-astra · 持续思考')
  hunt.listEngineModels.mockResolvedValue({
    models: [{ id: modelId, name: modelId, efforts, defaultEffort: 'low', visionSupport: 'direct' }],
    status: { ...catalogStatus, version: '0.180.0-alpha.5.1' }
  })
  await mount()
  await click(button('选择 AI 引擎与模型'))
  await click(button(modelId))
  const panel = document.querySelector('[data-engine-picker]')!
  expect(panel.textContent).toContain(' · v0.180.0-alpha.5.1')
  expect(panel.textContent).not.toContain('单轮耗时更长')
  expect(panel.querySelectorAll('[aria-label="推理强度"] button')).toHaveLength(7)
  await click(button('持续思考'))
  expect(panel.textContent).toContain('持续思考适合复杂任务，单轮耗时更长')
})

it('uses the WorkBuddy model default until an explicit effort is selected and allows toggling it off', async () => {
  const engineId = 'workbuddy-cli'
  const selection = { engineId, modelId: glm.id, effort: '' } as const
  const model = { ...glm, defaultEffort: '', efforts: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] }
  hunt.listEngineModels.mockResolvedValue({ models: [model], status: catalogStatus })
  hunt.setBrainConfig.mockResolvedValue({
    engineId, selections: { [engineId]: selection }, statuses: { [engineId]: { ...catalogStatus, modelName: glm.name } }
  })
  await mount()
  const picker = button('选择 AI 引擎与模型')
  await click(picker)
  await click(button('WorkBuddy'))
  const pressed = () => document.querySelector('[aria-label="推理强度"] button[aria-pressed="true"]')
  expect(pressed()).toBeNull()
  await click(button(glm.name))
  expect(pressed()).toBeNull()
  await click(button('中'))
  expect(pressed()).toBe(button('中'))
  await click(button('高'))
  expect(pressed()).toBe(button('高'))
  await click(button('刷新模型'))
  expect(pressed()).toBe(button('高'))
  await click(button('高'))
  expect(pressed()).toBeNull()
  await click(button('应用设置'))
  expect(hunt.setBrainConfig).toHaveBeenCalledWith(selection)
  expect(picker.textContent).toBe('WorkBuddy · GLM-5.3')
  expect(labelFor(selection, glm.name)).toBe('WorkBuddy · GLM-5.3')
})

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
  expect(document.body.textContent).not.toContain('整组入库')
  await click(button('第 01 组更多操作'))
  await click(button('整组入库（1）'))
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

it('selects single best independently of first-only and recalculates estimated turns immediately', async () => {
  await mount()
  await click(button('新建找图任务'))
  const policy = input('保存策略')
  const firstOnly = button('每帖仅抓首图（1 张）')
  expect(firstOnly.getAttribute('aria-checked')).toBe('false')
  expect(policy.textContent).toContain('单张精选（每帖最佳 1 张）')
  await act(async () => {
    policy.value = 'single_best'
    policy.dispatchEvent(new Event('change', { bubbles: true }))
  })
  expect(document.body.textContent).toContain('约需 18 轮')
  await click(firstOnly)
  expect(document.body.textContent).toContain('约需 5 轮')
  expect(policy.value).toBe('single_best')
  await type(document.querySelector('textarea')!, '山间日出')
  await click(button('一键规划并开跑'))
  expect(hunt.createAndStart).toHaveBeenCalledWith(expect.objectContaining({ savePolicy: 'single_best', perGroupLimit: 1 }))
})

const manualPolicy = { savePolicy: 'stage_all', skipEvaluation: true } as const
function setManualTask() {
  detail = { ...detail, savePolicy: 'stage_all', config: { ...detail.config, ...manualPolicy } }
}

it('creates a manual keyword hunt with one planning turn and no synthetic policy on the wire', async () => {
  await mount()
  await click(button('新建找图任务'))
  const dialog = document.querySelector('[role=dialog]')!
  expect([...input('保存策略').querySelectorAll('option')].map((option) => option.textContent)).toEqual([
    '整组保留', '单张精选（每帖最佳 1 张）', '智能精选', '全部暂存', '人工审核（跳过 AI 识别）'
  ])
  await changeSelect('保存策略', 'manual_review')
  await type(input('画面需求'), '雪山')
  expect(dialog.textContent).toContain('AI 只负责规划搜索，采集完成后由你挑选入库。')
  expect(dialog.textContent).toContain('约需 1 轮')
  await click(button('一键规划并开跑'))
  expect(hunt.createAndStart).toHaveBeenCalledWith(expect.objectContaining({ ...manualPolicy, mode: 'keyword' }))
})

it('estimates only planning for manual link hunts, including zero turns without extra criteria', async () => {
  await mount()
  await click(button('新建找图任务'))
  await act(async () => {
    button('多链接批量抓整组').dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }))
  })
  await type(input('作品链接'), 'https://example.com/post')
  await changeSelect('保存策略', 'manual_review')
  const dialog = document.querySelector('[role=dialog]')!
  expect(dialog.textContent).toContain('跳过 AI 识别，下载后直接待审核。')
  expect(dialog.textContent).toContain('约需 0 轮')
  await type(input('补充筛选要求'), '仅横图')
  expect(dialog.textContent).toContain('约需 1 轮')
  await click(button('先生成方案草案'))
  expect(hunt.planPrompt).toHaveBeenCalledWith(expect.objectContaining({ ...manualPolicy, mode: 'links' }))
})

it('restores the manual draft selection and explicitly re-enables evaluation for ordinary staging', async () => {
  detail.state = 'draft'
  setManualTask()
  await mount()
  await click(button('查看草案'))
  expect(input('保存策略').value).toBe('manual_review')
  await changeSelect('保存策略', 'stage_all')
  expect(document.querySelector('[role=dialog]')?.textContent).toContain('约需 18 轮')
  await click(button('确认并启动'))
  expect(hunt.updateTaskConfig).toHaveBeenCalledWith(detail.id, expect.objectContaining({
    savePolicy: 'stage_all', skipEvaluation: false
  }))
  expect(hunt.createAndStart).toHaveBeenCalledWith({ taskId: detail.id })
})

it.each(['running', 'paused'] as const)('switches a planned %s task in a single update without adding turns', async (state) => {
  detail.state = state
  detail.pauseReason = state === 'paused' ? 'turn_cap' : null
  detail.turnsUsed = detail.turnCap
  detail.savePolicy = detail.config.savePolicy = 'stage_all'
  hunt.updateTaskConfig.mockImplementationOnce(async () => {
    setManualTask()
    detail.state = 'running'
    detail.pauseReason = null
    return detail
  })
  await mount()
  await click(button('性能与策略'))
  expect(input('保存策略').value).toBe('stage_all')
  const action = button(state === 'running' ? '跳过 AI，转人工审核' : '转人工并继续')
  if (state === 'paused') expect(action.closest('[data-hunt-pause]')).toBeTruthy()
  else expect(action.parentElement?.textContent).toContain('AI 轮次')
  await click(action)
  expect(hunt.updateTaskConfig).toHaveBeenCalledTimes(1)
  expect(hunt.updateTaskConfig).toHaveBeenCalledWith(detail.id, manualPolicy)
  expect(hunt.resumeTask).not.toHaveBeenCalled()
  expect(document.querySelector('nav')?.textContent).toContain('人工审核 · 跳过 AI')
  expect(document.querySelector('section')?.textContent).toContain('人工审核 · 跳过 AI')
  expect(document.body.textContent).toContain('已跳过 AI，直接人工审核')
  expect(document.body.textContent).not.toMatch(/跳过 AI，转人工审核|转人工并继续/)
  expect(input('保存策略').value).toBe('manual_review')
  expect(input('保存策略').disabled).toBe(true)
  await type(input('并发数'), '1')
  await click(button('应用设置'))
  expect(hunt.updateTaskConfig).toHaveBeenLastCalledWith(detail.id, expect.objectContaining({
    ...manualPolicy, concurrency: 1
  }))
})

it('does not offer the resume shortcut before planning but remembers a manual preference in settings', async () => {
  detail.plan = null
  await mount()
  expect(document.body.textContent).not.toMatch(/跳过 AI，转人工审核|转人工并继续/)
  await click(button('性能与策略'))
  await changeSelect('保存策略', 'manual_review')
  await click(button('应用设置'))
  expect(hunt.updateTaskConfig).toHaveBeenCalledWith(detail.id, expect.objectContaining(manualPolicy))
  expect(hunt.resumeTask).not.toHaveBeenCalled()
})

it('makes a paused task restart explicit before applying manual review from settings', async () => {
  await mount()
  await click(button('性能与策略'))
  await changeSelect('保存策略', 'manual_review')
  await click(button('应用并继续'))
  expect(hunt.updateTaskConfig).toHaveBeenCalledTimes(1)
  expect(hunt.updateTaskConfig).toHaveBeenCalledWith(detail.id, expect.objectContaining(manualPolicy))
  expect(hunt.resumeTask).not.toHaveBeenCalled()
})

it('keeps the manual indicator and local similarity count visible after the task finishes', async () => {
  setManualTask()
  detail.state = 'completed'
  detail.checkpoint = { localPrefilter: { policyVersion: 'v1', skipped: { vid1: { kind: 'near_duplicate' } } } }
  await mount()
  expect(document.body.textContent).toContain('已跳过 AI，直接人工审核')
  expect(document.body.textContent).toContain('本地预筛发现 1 项近似素材')
  expect(document.body.textContent).not.toMatch(/跳过 AI，转人工审核|转人工并继续|已省去 1 项 AI 精筛/)
})

it('keeps video controls, dimensions and local notes without empty AI panels for unscored reviews', async () => {
  detail.items = [{ ...detail.items[0]!, state: 'review', score: null, analysis: null, flags: null,
    width: 1920, height: 1080, reason: '本机无法预览，原件已暂存，请手动确认' }]
  await mount()
  await click(button('一键审核'))
  const sheet = document.querySelector('[role=dialog]')!
  expect(sheet.textContent).not.toMatch(/AI 匹配理由|暂无评分|风险标记|尚未评估|AI 描述|暂无分析结果/)
  expect(sheet.textContent).toContain('本机无法预览，原件已暂存，请手动确认')
  expect(sheet.textContent).toContain('1920 × 1080 · 0:15')
  expect(sheet.querySelector('video[controls]')?.getAttribute('src')).toBe('muse://local/hunt-media/vid1')
  await click(button('立即入库'))
  expect(hunt.rescueItems).toHaveBeenCalledWith(['vid1'])
  await click(button('展开第 01 组'))
  expect(document.querySelector('[data-hunt-item="vid1"]')?.textContent).not.toContain('暂无评分')
})

it('counts only pending reviews for a manual group while retaining individual recovery', async () => {
  setManualTask()
  detail.items.push({ ...detail.items[0]!, id: 'pending', state: 'review' })
  await mount()
  expect(button('整组入库').title).toContain('待审核')
  expect(button('整组入库').title).not.toContain('已淘汰')
  await click(button('第 01 组更多操作'))
  await click(button('整组入库（1）'))
  expect(hunt.approveGroup).toHaveBeenCalledWith('group1')
  detail = { ...detail, items: [detail.items[0]!] }
  await act(async () => { await useHuntStore.getState().refreshTasks() })
  await click(button('第 01 组更多操作'))
  expect(document.body.textContent).not.toContain('整组入库')
  await escape()
  await click(button('展开第 01 组'))
  await click(button('单独入库 #01'))
  expect(hunt.rescueItems).toHaveBeenCalledWith(['vid1'])
})

it.each([
  ['该作品仅含视频，已按仅图片过滤', '已跳过 · 仅含视频'],
  ['该作品仅含图片，已按仅视频过滤', '已跳过 · 仅含图片']
])('keeps only post and delete actions for a filtered empty group (%s)', async (errorMessage, hint) => {
  const pageUrl = 'https://example.com/post'
  detail.groups = [{ ...detail.groups[0]!, state: 'rejected', pageUrl, errorMessage }]
  detail.items = []
  hunt.deleteGroup.mockResolvedValue({ taskId: detail.id, trashedAssetIds: [] })
  await mount()
  expect(document.body.textContent).toContain(hint)
  expect(document.body.textContent).toContain('日照金山')
  expect(document.querySelector('[aria-label="展开第 01 组"], [aria-label="第 01 组更多操作"]')).toBeNull()
  await click(button('打开原帖'))
  expect(openExternal).toHaveBeenCalledWith(pageUrl)
  await click(button('删除第 01 组'))
  expect(hunt.deleteGroup).toHaveBeenCalledWith('group1', false)
})

it('keeps real failures, other rejections and nonempty groups expandable', async () => {
  const filtered = '该作品仅含视频，已按仅图片过滤'
  const group = detail.groups[0]!
  detail.groups = [
    { ...group, state: 'rejected', errorMessage: filtered },
    { ...group, id: 'failed', ordinal: 1, state: 'failed', errorMessage: '下载失败' },
    { ...group, id: 'rejected', ordinal: 2, state: 'rejected', errorMessage: '历史去重' }
  ]
  await mount()
  expect(document.body.textContent).not.toContain('已跳过 ·')
  await click(button('展开第 01 组'))
  expect(document.querySelector('[data-hunt-item="vid1"]')).toBeTruthy()
  await click(button('展开第 02 组'))
  expect(document.body.textContent).toContain('下载失败')
  await click(button('展开第 03 组'))
  expect(document.body.textContent).toContain('历史去重')
})

it('keeps draft group limits and the first-only switch in sync without changing the policy', async () => {
  await mount()
  await click(button('新建找图任务'))
  await type(document.querySelector('textarea')!, '雪山')
  await click(button('先生成方案草案'))
  const limit = document.querySelector<HTMLInputElement>('input[name="perGroupLimit"]')!
  const firstOnly = button('每帖仅抓首图（1 张）')
  await type(limit, '6')
  await click(firstOnly)
  expect(limit.value).toBe('1')
  await click(firstOnly)
  expect(limit.value).toBe('6')
  await type(limit, '1')
  expect(firstOnly.getAttribute('aria-checked')).toBe('true')
  await click(button('确认并启动'))
  expect(hunt.updateTaskConfig).toHaveBeenCalledWith('task1', expect.objectContaining({ perGroupLimit: 1, savePolicy: 'keep_group' }))
})

it('offers an explicit per-task first-only channel for OpenCLI bulk download sites', async () => {
  hunt.getCapabilities.mockResolvedValue({ ...(await hunt.getCapabilities()), collector: 'opencli' })
  await mount()
  await click(button('新建找图任务'))
  await click(button('每帖仅抓首图（1 张）'))
  expect(document.body.textContent).toContain('OpenCLI 会临时下载')
  await click(button('本次用 ego-browser 只下载首图'))
  expect(document.body.textContent).not.toContain('OpenCLI 会临时下载')
  await type(document.querySelector('textarea')!, '云海')
  await click(button('一键规划并开跑'))
  expect(hunt.createAndStart).toHaveBeenCalledWith(expect.objectContaining({
    collector: 'ego-browser', savePolicy: 'keep_group', perGroupLimit: 1
  }))
  expect(hunt.setCollectorConfig).not.toHaveBeenCalled()
})

it('imports selected items in order, skips ineligible cards in Shift ranges and supports single-click import', async () => {
  detail.items = (['review', 'imported', 'rejected', 'review', 'failed'] as const).map((state, position) => ({
    ...detail.items[0]!, position, state, id: 'card' + position
  }))
  await mount()
  await click(button('展开第 01 组'))
  expect(document.querySelector('button button, button select')).toBeNull()
  expect(document.querySelectorAll('[data-hunt-item] img')).toHaveLength(5)
  expect(document.querySelectorAll('button[role="checkbox"]')).toHaveLength(3)
  const shift = async (num: string) => act(async () => {
    button('选择 #' + num).dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true }))
  })
  await click(button('选择 #01'))
  await shift('04')
  expect(button('选择 #03').getAttribute('aria-checked')).toBe('true')
  await shift('03')
  expect(button('选择 #04').getAttribute('aria-checked')).toBe('false')
  expect(document.querySelector('[aria-label="第 01 组更多操作"]')).toBeNull()
  await click(button('取消'))
  await click(button('收起第 01 组'))
  await click(button('第 01 组更多操作'))
  await click(button('全选未入库（3）'))
  await click(button('选择 #03'))
  await click(button('入库已选（2）'))
  expect(hunt.rescueItems).toHaveBeenCalledWith(['card0', 'card3'])
  expect(button('选择 #01').getAttribute('aria-checked')).toBe('false')
  await click(button('单独入库 #01'))
  expect(hunt.rescueItems).toHaveBeenLastCalledWith(['card0'])
  expect(document.querySelector('[role="dialog"]')).toBeNull()
  await click(button('选择 #03'))
  detail = { ...detail, items: detail.items.map((item) => item.id === 'card2' ? { ...item, state: 'imported' } : item) }
  await act(async () => { await useHuntStore.getState().refreshTasks() })
  expect(button('整组入库')).toBeTruthy()
  expect(document.querySelector('[aria-label="选择 #03"]')).toBeNull()
})

it('assigns a group folder while collapsed and creates a new one without changing the task default', async (t) => {
  const before = useAssetStore.getState()
  const refreshFromDatabase = vi.fn()
  useAssetStore.setState({
    refreshFromDatabase,
    bootstrap: { folders: [{ id: 'target', name: '秋冬', parentId: null }] } as unknown as NonNullable<typeof before.bootstrap>
  })
  t.onTestFinished(() => useAssetStore.setState(before, true))
  hunt.assignGroupFolder.mockImplementation(async (id, input) => {
    detail = { ...detail, checkpoint: { groupFolders: { [id]: input.folderId } } }
    return []
  })
  createFolder.mockResolvedValue({ id: 'created' })
  await mount()
  await click(button('第 01 组更多操作'))
  const select = () => document.querySelector<HTMLSelectElement>('[aria-label="第 01 组归入文件夹"]')!
  const choose = async (id: string) => act(async () => {
    select().value = id
    select().dispatchEvent(new Event('change', { bubbles: true }))
  })
  expect(select().value).toBe('inherit')
  await choose('target')
  expect(hunt.assignGroupFolder).toHaveBeenCalledWith('group1', { mode: 'folder', folderId: 'target' })
  expect(button('展开第 01 组').textContent).toContain('归入 秋冬')
  await click(button('第 01 组更多操作'))
  expect(select().value).toBe('target')
  await choose('__create__')
  expect(select()).toBeNull()
  await type(input('新文件夹名称'), '冰雪')
  await click(button('创建并选中'))
  expect(createFolder).toHaveBeenCalledWith('冰雪')
  expect(hunt.assignGroupFolder).toHaveBeenLastCalledWith('group1', { mode: 'folder', folderId: 'created' })
  expect(refreshFromDatabase).toHaveBeenCalled()
  expect(hunt.updateTaskConfig).not.toHaveBeenCalled()
})

it('summarizes a uniform rejected group and common risk once, then deletes directly without touching the gallery', async () => {
  detail.items = Array.from({ length: 8 }, (_, i) => ({
    ...detail.items[0]!, id: 'rejected-' + i, position: i, flags: { ...detail.items[0]!.flags!, watermark: false, collage: true }
  }))
  hunt.deleteGroup.mockResolvedValue({ taskId: detail.id, trashedAssetIds: [] })
  await mount()
  await click(button('展开第 01 组'))
  const header = button('收起第 01 组')
  expect(header.textContent).toContain('全部已淘汰')
  expect(header.textContent).toContain('拼图')
  expect(document.querySelectorAll('[data-hunt-item]')).toHaveLength(8)
  for (const tile of document.querySelectorAll('[data-hunt-item]')) expect(tile.textContent).not.toMatch(/已淘汰|拼图/)
  expect(document.body.textContent).not.toContain('整组入库')
  await click(button('删除第 01 组'))
  expect(document.querySelector('[role=dialog]')).toBeNull()
  expect(hunt.deleteGroup).toHaveBeenCalledWith('group1', false)
})

it.for([false, true])('confirms group removal and the requested trash choice (%s) for active assets only', async (trashAssets) => {
  detail.activeAssetIds = ['active']
  detail.items = ['active', 'trashed'].map((assetId, i) => ({
    ...detail.items[0]!, id: 'asset-' + i, position: i, state: 'imported', assetId
  }))
  hunt.deleteGroup.mockResolvedValue({ taskId: detail.id, trashedAssetIds: trashAssets ? ['active'] : [] })
  await mount()
  await click(button('删除第 01 组'))
  expect(document.querySelector('[role=dialog]')?.textContent).toContain('删除第 01 组？')
  await escape()
  expect(hunt.deleteGroup).not.toHaveBeenCalled()
  await click(button('删除第 01 组'))
  await click(button(trashAssets ? '连同已入库素材移入回收站（1）' : '仅移除分组记录（保留图库素材）'))
  expect(hunt.deleteGroup).toHaveBeenCalledWith('group1', trashAssets)
})

it('disables removal while running and clears stale sheet and queue IDs after group deletion', async () => {
  detail.state = 'running'
  await mount()
  expect(button('删除第 01 组').disabled).toBe(true)
  expect(button('删除第 01 组').title).toBe('请先暂停任务再删除分组')
  detail = { ...detail, state: 'paused' }
  await act(async () => { await useHuntStore.getState().refreshTasks() })
  await click(button('一键审核'))
  expect(useHuntStore.getState().reviewItemId).toBe('vid1')
  hunt.deleteGroup.mockImplementationOnce(async () => {
    detail = { ...detail, groups: [], items: [] }
    return { taskId: detail.id, trashedAssetIds: [] }
  })
  await act(async () => { await useHuntStore.getState().deleteGroup('group1') })
  expect(useHuntStore.getState()).toMatchObject({ activeTaskId: detail.id, reviewItemId: null, queueIds: [] })
  expect(document.querySelector('[role=dialog]')).toBeNull()
})
