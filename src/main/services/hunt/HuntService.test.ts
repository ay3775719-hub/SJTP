import { CodexAppServerManager } from '../ai/codex/CodexAppServerManager'
import { tmpdir } from 'node:os'
import { expect, it, vi } from 'vitest'
import { stat, unlink } from 'node:fs/promises'
import { CodexTurnScheduler } from '../ai/codex/CodexTurnScheduler'
import { evaluation, groupPayload, huntFixture } from './huntFixture'
import { defaultPlan, huntCreateSchema } from '@shared/schemas/hunt'

it('bounds defaults and rejects untrusted links and excessive limits', () => {
  expect(huntCreateSchema.parse({ prompt: '山' })).toMatchObject({
    batchSize: 8,
    concurrency: 2,
    turnCap: 40,
    targetGroups: 10,
    maxTotalItems: 120,
    perGroupLimit: 12,
    autoRun: true,
    savePolicy: 'keep_group'
  })
  for (const invalid of [
    { batchSize: 9 },
    { concurrency: 0 },
    { turnCap: 101 },
    { targetGroups: 31 },
    { perGroupLimit: 31 },
    { maxTotalItems: 301 },
    { links: ['file:///a'] }
  ])
    expect(huntCreateSchema.safeParse({ prompt: '山', ...invalid }).success).toBe(false)
})

it.for(['keep_group', 'smart_pick', 'stage_all'] as const)(
  'evaluates eight at a time, handles missing IDs and flags under %s',
  async (savePolicy, t) => {
    const f = await huntFixture(t)
    f.batch.mockImplementationOnce(async (input) => {
      input.beforeTurn?.()
      return f.result({
        results: input.images.slice(0, 7).map(({ assetId }, i) => ({
          ...evaluation,
          itemId: assetId,
          decision: i === 1 ? 'reject' : 'accept',
          flags: { ...evaluation.flags, watermark: i === 2, advertisement: i === 3 }
        }))
      })
    })
    const draft = await f.service.createAndStart({ prompt: '山', savePolicy, rejectWatermark: true, autoRun: false })
    expect(draft.state).toBe('draft')
    const r = f.service.submitExtensionGroup('eight', { ...groupPayload('eight', 8), taskId: draft.id })
    await f.service.idle(r.taskId)
    expect(f.batch).toHaveBeenCalledTimes(1)
    expect(f.batch.mock.calls[0]![0].images).toHaveLength(8)
    const states = f.service.getTaskDetail(r.taskId).items.map((i) => i.state)
    expect(states[7]).toBe('review')
    if (savePolicy === 'stage_all') expect(new Set(states)).toEqual(new Set(['review']))
    else
      expect(states.slice(0, 4)).toEqual([
        'imported',
        savePolicy === 'smart_pick' ? 'rejected' : 'imported',
        'rejected',
        'rejected'
      ])
  }
)

it.for(['mp4', 'webm'])('streams %s and analyzes its extracted poster before video import', async (ext, t) => {
  const f = await huntFixture(t)
  const r = f.service.submitExtensionGroup('video', {
    ...groupPayload('video'),
    taskId: (await f.service.createAndStart({ mode: 'current_page' })).id,
    items: [{ mediaType: 'video', position: 0, mediaUrl: f.origin + '/clip.' + ext }]
  })
  await f.service.idle(r.taskId)
  const item = f.service.getTaskDetail(r.taskId).items[0]!
  expect(item).toMatchObject({ state: 'imported', durationMs: 3210, width: 1920, height: 1080 })
  expect(f.assets.get(item.assetId!)?.mediaType).toBe('video')
  expect(await f.service.mediaPath(item.id)).toMatch(new RegExp('\\.' + ext + '$'))
  f.db.prepare("UPDATE hunt_items SET expires_at='2000-01-01' WHERE id=?").run(item.id)
  expect(await f.service.mediaPath(item.id)).toBeNull()
  expect(f.extractVideo).toHaveBeenCalled()
  expect(f.batch).toHaveBeenCalledTimes(1)
})

it('pauses at a challenge, retains the space and continues three platforms without replaying planning or covers', async (t) => {
  const f = await huntFixture(t)
  const fetch = vi.spyOn(f.provider, 'fetchGroupByUrl').mockResolvedValueOnce({
    paused: true,
    reason: 'auth_or_captcha',
    spaceName: 'test',
    pageUrl: 'https://example.com/instagram'
  })
  const task = await f.service.createAndStart({ prompt: '山', platforms: ['xiaohongshu', 'douyin', 'instagram'] })
  await f.service.idle(task.id)
  expect(f.service.getTaskDetail(task.id)).toMatchObject({
    state: 'paused',
    pauseReason: 'auth_or_captcha',
    checkpoint: { spaceName: 'test' }
  })
  expect(fetch).toHaveBeenCalledTimes(1)
  await f.service.resumeTask(task.id)
  await f.service.idle(task.id)
  expect(f.service.getTaskDetail(task.id)).toMatchObject({ state: 'completed', stats: { imported: 3 } })
  expect(f.codex.runStructuredTextTurn).toHaveBeenCalledTimes(1)
  expect(fetch.mock.calls[1]![0].spaceName).toBe('test')
})

it('stops late completions before any library writes', async (t) => {
  const f = await huntFixture(t)
  let release!: () => void
  f.batch.mockImplementationOnce(async (input) => {
    input.beforeTurn?.()
    await new Promise<void>((resolve) => {
      release = resolve
    })
    return f.result({ results: [{ itemId: input.images[0]!.assetId, ...evaluation }] })
  })
  const r = f.service.submitExtensionGroup('stop', {
    ...groupPayload('stop'), taskId: (await f.service.createAndStart({ mode: 'current_page' })).id
  })
  await vi.waitFor(() => expect(release).toBeDefined())
  f.service.stopTask(r.taskId)
  release()
  await f.service.idle(r.taskId)
  expect(f.service.getTaskDetail(r.taskId).state).toBe('stopped')
  expect(f.assets.stats().total).toBe(0)
})

it('rescues rejects, detects missing cache and never exposes traversal paths', async (t) => {
  const f = await huntFixture(t)
  const draft = await f.service.planPrompt({ prompt: '山', savePolicy: 'stage_all' })
  const r = f.service.submitExtensionGroup('review', { ...groupPayload('review', 2), taskId: draft.id })
  await f.service.idle(r.taskId)
  const [first, second] = f.service.getTaskDetail(r.taskId).items
  f.service.rejectItems([first!.id, second!.id])
  await f.service.rescueItems([first!.id])
  expect(f.assets.stats().total).toBe(1)
  await unlink((await f.service.previewPath(second!.id))!)
  await f.service.detectMissingCache()
  await expect(f.service.rescueItems([second!.id])).rejects.toThrow(/暂存.*(缺失|失效)/)
  f.db.prepare("UPDATE hunt_items SET preview_cache_key='../database.sqlite' WHERE id=?").run(first!.id)
  expect(await f.service.previewPath(first!.id)).toBeNull()
})

it('enforces turn budget including planning and resumes a staged batch after raising it', async (t) => {
  const f = await huntFixture(t)
  const task = await f.service.createAndStart({ prompt: '山', links: ['https://example.com/a'], turnCap: 1 })
  await f.service.idle(task.id)
  expect(f.service.getTaskDetail(task.id)).toMatchObject({ turnsUsed: 1, state: 'paused', pauseReason: 'turn_cap' })
  f.service.updateTaskConfig(task.id, { turnCap: 2 })
  await f.service.resumeTask(task.id)
  await f.service.idle(task.id)
  expect(f.service.getTaskDetail(task.id)).toMatchObject({ turnsUsed: 2, state: 'completed' })
})

it('prioritizes queued work, supports 1..3 slots and rejects cancelled or timed out work', async () => {
  const queue = new CodexTurnScheduler()
  for (const n of [2, 3, 1]) {
    queue.setMaxConcurrency(n)
    expect(queue.status().maxConcurrency).toBe(n)
  }
  expect(() => queue.setMaxConcurrency(4)).toThrow()
  const order: string[] = []
  const jobs = (['background', 'background', 'hunt', 'agent', 'search'] as const).map((p) =>
    queue.schedule(p, async () => {
      order.push(p)
    })
  )
  await Promise.all(jobs)
  expect(order).toEqual(['background', 'agent', 'search', 'hunt', 'background'])
  const cb = vi.fn(async () => 0)
  await expect(queue.schedule('hunt', cb, { signal: AbortSignal.abort() })).rejects.toThrow()
  expect(cb).not.toHaveBeenCalled()
  await expect(queue.schedule('agent', () => new Promise(() => {}), { timeoutMs: 10 })).rejects.toThrow()
  expect(await queue.schedule('hunt', cb)).toBe(0)
})

it('does not send locally excluded candidates to Codex and expires both cache files', async (t) => {
  const f = await huntFixture(t)
  const draft = await f.service.planPrompt({ prompt: '山', minLongEdge: 500 })
  const r = f.service.submitExtensionGroup('size', { ...groupPayload('size'), taskId: draft.id })
  await f.service.idle(r.taskId)
  const [item] = f.service.getTaskDetail(r.taskId).items
  expect(item).toMatchObject({ state: 'rejected', reason: '尺寸过小' })
  expect(f.batch).not.toHaveBeenCalled()
  f.db.prepare("UPDATE hunt_items SET expires_at='2000-01-01T00:00:00Z'").run()
  expect(await f.service.cleanupExpiredCache()).toBe(1)
  expect(await f.service.previewPath(item!.id)).toBeNull()
  await expect(f.service.rescueItems([item!.id])).rejects.toThrow(/暂存文件缺失/)
})

it('rejects a mismatched video and pauses immediately on a CDN access wall', async (t) => {
  const f = await huntFixture(t)
  const bad = f.service.submitExtensionGroup('bad', {
    ...groupPayload('bad'),
    items: [{ position: 0, mediaUrl: f.origin + '/bad.png', mediaType: 'video' }]
  })
  await f.service.idle(bad.taskId)
  expect(f.service.getTaskDetail(bad.taskId).items[0]?.state).toBe('failed')
  const denied = f.service.submitExtensionGroup('denied', {
    ...groupPayload('denied'),
    items: [{ position: 0, mediaUrl: f.origin + '/media.denied', mediaType: 'video' }]
  })
  await f.service.idle(denied.taskId)
  expect(f.service.getTaskDetail(denied.taskId)).toMatchObject({ state: 'paused', pauseReason: 'auth_or_captcha' })
  expect(f.batch).not.toHaveBeenCalled()
})

it('uses the confirmed plan once, honors missing cover review and preserves decisions across resume', async (t) => {
  const f = await huntFixture(t)
  f.batch.mockImplementationOnce(async (input) => {
    input.beforeTurn?.()
    return f.result({ results: [] })
  })
  const draft = await f.service.planPrompt({ prompt: '山', platforms: ['douyin'] })
  expect(f.batch).not.toHaveBeenCalled()
  await f.service.createAndStart({ taskId: draft.id })
  await f.service.idle(draft.id)
  const detail = f.service.getTaskDetail(draft.id)
  expect(detail.groups[0]?.coverDecision).toEqual('review')
  expect(detail.stats.review).toBe(1)
  expect(f.codex.runStructuredTextTurn).toHaveBeenCalledTimes(1)
  await f.service.approveGroup(detail.groups[0]!.id)
  expect(f.service.getTaskDetail(draft.id).stats.imported).toBe(1)
})

it('releases cancelled queue entries before dispatch and observes the concurrency ceiling', async () => {
  const q = new CodexTurnScheduler()
  q.setMaxConcurrency(1)
  let release!: () => void
  const wait = q.schedule(
    'background',
    () =>
      new Promise<void>((resolve) => {
        release = resolve
      })
  )
  const controller = new AbortController()
  const job = vi.fn(async () => 1)
  const next = q.schedule('hunt', job, { signal: controller.signal })
  controller.abort()
  await expect(next).rejects.toThrow()
  expect(q.status()).toMatchObject({ running: 1, queued: 0 })
  release()
  await wait
  expect(job).not.toHaveBeenCalled()
})

it('interrupts a turn even when the abort precedes the turn/start response', async () => {
  const manager = new CodexAppServerManager({ userDataPath: tmpdir(), resourcesPath: tmpdir() })
  vi.spyOn(manager, 'account').mockResolvedValue({
    connected: true,
    email: null,
    authMode: 'chatgpt',
    planType: null,
    runtimeVersion: null
  })
  vi.spyOn(manager, 'usage').mockResolvedValue({ limitReached: false } as Awaited<ReturnType<typeof manager.usage>>)
  const controller = new AbortController()
  const request = vi.fn(async (method: string, _params?: unknown) => {
    if (method === 'thread/start') return { thread: { id: 'thread' } }
    if (method === 'turn/start') {
      controller.abort()
      return { turn: { id: 'late' } }
    }
  })
  Object.assign(manager, { request })
  await expect(
    manager.runStructuredTextTurn({
      modelId: 'test',
      effort: 'low',
      workspacePath: tmpdir(),
      baseInstructions: 'Test',
      purpose: 'Plan a search.',
      prompt: 'data',
      outputSchema: {},
      signal: controller.signal
    })
  ).rejects.toThrow()
  await vi.waitFor(() => expect(request).toHaveBeenCalledWith('turn/interrupt', { threadId: 'thread', turnId: 'late' }))
})

it('persists edited draft keywords, criteria and preset tags before starting without planning twice', async (t) => {
  const f = await huntFixture(t)
  const discover = vi.spyOn(f.provider, 'discoverByKeyword')
  const draft = await f.service.planPrompt({ prompt: '山', platforms: ['xiaohongshu'], presetTags: ['冬季'] })
  f.service.updateTaskConfig(draft.id, {
    searchKeywords: ['雪山'],
    positiveCriteria: ['雪景'],
    negativeCriteria: ['室内'],
    rejectAd: true
  })
  await f.service.createAndStart({ taskId: draft.id })
  await f.service.idle(draft.id)
  expect(f.service.getTaskDetail(draft.id).plan).toMatchObject({
    searchKeywords: ['雪山'],
    positiveCriteria: ['雪景'],
    negativeCriteria: ['室内']
  })
  expect(discover.mock.calls[0]?.[0].keyword).toBe('雪山')
  expect(f.codex.runStructuredTextTurn).toHaveBeenCalledTimes(1)
  expect(f.db.prepare("SELECT id FROM tags WHERE name='冬季'").get()).toBeDefined()
})

it.for(['redirect', 'nomime'])(
  'sends only the public origin, accepts verified MP4 over %s and omits cookies',
  async (path, t) => {
    const f = await huntFixture(t)
    const receipt = f.service.submitExtensionGroup('cdn', {
      ...groupPayload('cdn'),
      pageUrl: 'https://www.xiaohongshu.com/explore/abc?token=private#details',
      items: [{ position: 0, mediaType: 'video', mediaUrl: 'https://v.xhscdn.com/' + path }]
    })
    await f.service.idle(receipt.taskId)
    expect(f.requests).toHaveLength(path === 'redirect' ? 2 : 1)
    for (const headers of f.requests) {
      expect(headers.referer).toBe('https://www.xiaohongshu.com/')
      expect(headers.accept).toBe('video/mp4,video/quicktime,video/webm,*/*;q=0.8')
      expect(headers.cookie).toBeUndefined()
    }
    const item = f.service.getTaskDetail(receipt.taskId).items[0]!
    expect(item.state).toBe('imported')
    expect(item.cacheKey).toMatch(/\.mp4$/)
    expect(f.assets.get(item.assetId!)?.mediaType).toBe('video')
  }
)

it('does not forward private page origins or accept arbitrary binary data as MP4', async (t) => {
  const f = await huntFixture(t)
  const receipt = f.service.submitExtensionGroup('fake', {
    ...groupPayload('fake'),
    pageUrl: 'http://192.168.1.4/private',
    items: [{ position: 0, mediaType: 'video', mediaUrl: 'https://v.douyinvod.com/fake' }]
  })
  await f.service.idle(receipt.taskId)
  expect(f.requests[0]?.referer).toBeUndefined()
  expect(f.service.getTaskDetail(receipt.taskId).items[0]).toMatchObject({ state: 'failed' })
  expect(f.extractVideo).not.toHaveBeenCalled()
})

it('also sends a Douyin origin without query data for group images', async (t) => {
  const f = await huntFixture(t)
  const receipt = f.service.submitExtensionGroup('photo', {
    ...groupPayload('photo'),
    pageUrl: 'https://www.douyin.com/note/731?source=private'
  })
  await f.service.idle(receipt.taskId)
  expect(f.requests[0]?.referer).toBe('https://www.douyin.com/')
  expect(f.requests[0]?.cookie).toBeUndefined()
  expect(f.service.getTaskDetail(receipt.taskId).stats.imported).toBe(1)
})

it.for(['doubao-cli', 'workbuddy-cli'] as const)(
  'snapshots %s for extensions and attributes the real model without switching',
  async (engineId, t) => {
    const f = await huntFixture(t)
    const run = vi.fn(async (input: Parameters<typeof f.batch>[0]) => ({
      ...(await f.batch(input)),
      modelId: 'resolved-v2'
    }))
    const brain = { engineId, modelId: 'chosen', effort: 'high' }
    f.service.engines.register({
      id: engineId,
      models: async () => [],
      runBatchTurn: run,
      runStructuredTextTurn: f.codex.runStructuredTextTurn
    })
    f.service.setBrainConfig(brain)
    const receipt = f.service.submitExtensionGroup('snap', {
      ...groupPayload('snap'), taskId: (await f.service.createAndStart({ mode: 'current_page' })).id
    })
    f.service.setBrainConfig({ engineId: 'codex-chatgpt', modelId: 'auto', effort: 'low' })
    await f.service.idle(receipt.taskId)
    const task = f.service.getTaskDetail(receipt.taskId)
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ modelId: 'chosen', effort: 'high' }))
    expect(task.config.brain).toEqual(brain)
    expect(task.checkpoint?.modelId).toBe('resolved-v2')
    expect(
      f.db.prepare('SELECT provider,model FROM asset_ai_analysis WHERE asset_id=?').get(task.items[0]!.assetId!)
    ).toMatchObject({ provider: engineId, model: 'resolved-v2' })
    expect(f.service.getBrainConfig().selections[engineId]).toEqual(brain)
    run.mockRejectedValueOnce(Object.assign(Error('permission denied'), { code: 'engine_permission' }))
    const next = await f.service.createAndStart({ mode: 'current_page', brain, dedupeAcrossTasks: false })
    f.service.submitExtensionGroup('deny', { ...groupPayload('deny'), taskId: next.id })
    await f.service.idle(next.id)
    expect(f.service.getTaskDetail(next.id)).toMatchObject({ state: 'paused', pauseReason: 'engine_permission' })
    expect(f.batch).toHaveBeenCalledTimes(1)
  }
)
it('blocks cloud turns in local-only before spending budget and preserves legacy engine', async (t) => {
  const f = await huntFixture(t)
  f.db
    .prepare("INSERT OR REPLACE INTO settings(key,value,updated_at) VALUES ('ai.settings',?,datetime('now'))")
    .run(JSON.stringify({ runMode: 'local-only', providerId: 'codex-chatgpt' }))
  const task = await f.service.planPrompt({ prompt: '山' })
  expect(task).toMatchObject({
    state: 'paused',
    pauseReason: 'local_only',
    turnsUsed: 0,
    config: { brain: { engineId: 'codex-chatgpt', effort: 'low' } }
  })
  expect(f.codex.runStructuredTextTurn).not.toHaveBeenCalled()
})

it('coalesces model requests, honors forced refresh and never launches a CLI on status polls', async (t) => {
  const f = await huntFixture(t)
  const models = vi.fn(async () => [
    { id: '5', name: 'Doubao 2.1 Pro', efforts: ['medium'], defaultEffort: 'medium', visionSupport: 'unknown' as const }
  ])
  const plan = vi.fn(async (input: Parameters<typeof f.codex.runStructuredTextTurn>[0]) => {
    input.beforeTurn?.()
    return { ...f.result(defaultPlan('山')), modelId: input.modelId }
  })
  f.service.engines.register({ id: 'doubao-cli', models, runBatchTurn: f.batch, runStructuredTextTurn: plan })
  const brain = { engineId: 'doubao-cli' as const, modelId: '5', effort: 'medium' }
  f.service.setBrainConfig(brain)
  await Promise.all([f.service.listEngineModels('doubao-cli'), f.service.listEngineModels('doubao-cli')])
  await f.service.getCapabilities()
  await f.service.listEngineModels('doubao-cli')
  expect(models).toHaveBeenCalledTimes(1)
  await f.service.listEngineModels('doubao-cli', true)
  expect(models).toHaveBeenCalledTimes(2)
  const task = await f.service.planPrompt({ prompt: '山' })
  expect(task.config.brain).toEqual(brain)
  expect(task.checkpoint?.modelName).toBe('Doubao 2.1 Pro')
  expect(plan).toHaveBeenCalledWith(expect.objectContaining({ modelId: '5', effort: 'medium' }))
  expect(f.codex.runStructuredTextTurn).not.toHaveBeenCalled()
  expect(task.turnsUsed).toBe(1)
})
it('pauses on the selected CLI quota even when auto model discovery fails', async (t) => {
  const f = await huntFixture(t)
  f.service.engines.register({
    id: 'doubao-cli',
    models: async () => {
      throw Error('quota exhausted')
    },
    runBatchTurn: f.batch,
    runStructuredTextTurn: f.codex.runStructuredTextTurn
  })
  const task = await f.service.planPrompt({
    prompt: '山',
    brain: { engineId: 'doubao-cli', modelId: 'auto', effort: 'medium' }
  })
  expect(task).toMatchObject({ state: 'paused', pauseReason: 'engine_quota', turnsUsed: 0 })
  expect(f.codex.runStructuredTextTurn).not.toHaveBeenCalled()
})

it('keeps legacy tasks on Codex and demotes duplicate IDs to review', async (t) => {
  const f = await huntFixture(t)
  const task = await f.service.createAndStart({ mode: 'current_page' })
  f.db.prepare("UPDATE hunt_tasks SET config_json=json_remove(config_json,'$.brain') WHERE id=?").run(task.id)
  f.service.setBrainConfig({ engineId: 'workbuddy-cli', modelId: 'glm-5.3', effort: 'high' })
  f.batch.mockImplementationOnce(async (input) => {
    input.beforeTurn?.()
    const row = { ...evaluation, itemId: input.images[0]!.assetId }
    return f.result({ results: [row, row] })
  })
  f.service.submitExtensionGroup('legacy', { ...groupPayload('leg'), taskId: task.id })
  await f.service.idle(task.id)
  expect(f.batch).toHaveBeenCalledWith(expect.objectContaining({ modelId: 'test', effort: 'low' }))
  expect(f.service.getTaskDetail(task.id).stats.review).toBe(1)
})

it('persists collector defaults but pins drafts, retries, extension tasks and legacy snapshots', async (t) => {
  const f = await huntFixture(t)
  const s = f.service
  expect(s.getDefaultCollector()).toBe('ego-browser')
  expect(() => s.setCollectorConfig('shell' as never)).toThrow()
  const ego = vi.spyOn(f.provider, 'fetchGroupByUrl')
  const open = vi.spyOn(f.opencli, 'fetchGroupByUrl').mockResolvedValueOnce({
    paused: true,
    reason: 'auth_or_captcha',
    spaceName: 'opencli',
    pageUrl: 'https://www.douyin.com/video/123'
  })
  const links = ['https://www.douyin.com/video/123']
  s.setCollectorConfig('opencli')
  expect(f.db.prepare("SELECT value FROM settings WHERE key='hunt.collector'").get()?.value).toContain('opencli')
  const draft = await s.createAndStart({ links, autoRun: false })
  expect(draft.config.collector).toBe('opencli')
  const ext = s.submitExtensionGroup('collector-ext', groupPayload('ext'))
  await s.idle(ext.taskId)
  expect(s.getTaskDetail(ext.taskId).config.collector).toBe('opencli')
  const manual = await s.createAndStart({ links, collector: 'ego-browser' })
  await s.idle(manual.id)
  expect(ego).toHaveBeenCalledTimes(1)
  s.setCollectorConfig('ego-browser')
  await s.createAndStart({ taskId: draft.id })
  await s.idle(draft.id)
  expect(s.getTaskDetail(draft.id)).toMatchObject({ state: 'paused', pauseReason: 'auth_or_captcha' })
  s.resumeTask(draft.id)
  await s.idle(draft.id)
  expect(s.getTaskDetail(draft.id).state).toBe('completed')
  expect(open).toHaveBeenCalledTimes(2)
  expect(ego).toHaveBeenCalledTimes(1)
  const old = await s.createAndStart({ links, autoRun: false })
  f.db.prepare("UPDATE hunt_tasks SET config_json=json_remove(config_json,'$.collector') WHERE id=?").run(old.id)
  s.setCollectorConfig('opencli')
  await s.createAndStart({ taskId: old.id })
  await s.idle(old.id)
  expect(ego).toHaveBeenCalledTimes(2)
})
it('rejects unsupported OpenCLI jobs before a paid planning turn', async (t) => {
  const f = await huntFixture(t)
  f.service.setCollectorConfig('opencli')
  await expect(f.service.createAndStart({ prompt: '湖', platforms: ['instagram'] })).rejects.toThrow(/多链接/)
  await expect(f.service.createAndStart({ links: ['https://example.com/a'] })).rejects.toThrow(/ego-browser/)
  expect(f.codex.runStructuredTextTurn).not.toHaveBeenCalled()
  const implicit = await f.service.planPrompt({ prompt: '湖' })
  expect(implicit.platforms).toEqual(['xiaohongshu', 'douyin'])
  expect(implicit.config.collector).toBe('opencli')
})

it('balances fresh discoveries, filters known counts and dates before fetch, and continues without replanning', async (t) => {
  const f = await huntFixture(t)
  const discover = vi.spyOn(f.provider, 'discoverByKeyword').mockImplementation(async ({ provider }) =>
    ['low', 'old', 'one', 'two', 'three', 'four'].map((postKey, index) => ({
      postKey,
      provider,
      title: postKey,
      coverage: 'unknown' as const,
      likes: index === 0 ? 799 : index === 2 ? undefined : 12000,
      publishedAt: index === 1 ? '2018-01-01' : undefined,
      pageUrl:
        provider === 'douyin' ? 'https://www.douyin.com/video/' + postKey : 'https://www.xiaohongshu.com/explore/' + postKey
    }))
  )
  const fetch = vi.spyOn(f.provider, 'fetchGroupByUrl')
  const folderId = f.folders.create('春').id
  const task = await f.service.createAndStart({
    prompt: '半年内点赞高于800',
    targetGroups: 4,
    platforms: ['xiaohongshu', 'douyin'],
    minLikes: 800,
    publishTime: 'half-year',
    folderId,
    presetTags: ['山']
  })
  await f.service.idle(task.id)
  const detail = f.service.getTaskDetail(task.id)
  expect(detail.groups.map((g) => g.provider)).toEqual(['xiaohongshu', 'douyin', 'xiaohongshu', 'douyin'])
  expect(detail.groups.map((g) => g.postKey)).toEqual(['one', 'one', 'two', 'two'])
  expect(fetch).toHaveBeenCalledTimes(4)
  expect(discover.mock.calls[0]![0]).toMatchObject({ minLikes: 800, publishTime: 'half-year' })
  f.service.setCollectorConfig('opencli')
  const more = f.service.continueMoreGroups(task.id)
  await f.service.idle(more.id)
  const next = f.service.getTaskDetail(more.id)
  expect(next.groups.map((g) => g.postKey)).toEqual(['three', 'three', 'four', 'four'])
  expect(next.config).toMatchObject({
    brain: detail.config.brain,
    collector: 'ego-browser',
    presetTags: ['山'],
    dedupeAcrossTasks: true
  })
  expect(next.plan).toEqual(detail.plan)
  expect(next.folderId).toBe(folderId)
  expect(f.codex.runStructuredTextTurn).toHaveBeenCalledTimes(1)
  expect(next.turnsUsed).toBe(0)
  const empty = f.service.continueMoreGroups(more.id)
  await f.service.idle(empty.id)
  expect(f.service.getTaskDetail(empty.id).errorMessage).toMatch(/此前均已采集/)
})
it('reuses active hashes without a turn, attaches tags and folders, and checks the exact trash selection', async (t) => {
  const f = await huntFixture(t)
  const a = f.service.submitExtensionGroup('known', groupPayload('known'))
  await f.service.idle(a.taskId)
  const id = f.service.getTaskDetail(a.taskId).items[0]!.assetId!
  const folderId = f.folders.create('雪').id
  const second = await f.service.createAndStart({ links: ['https://example.com/new'], presetTags: ['夏'] })
  await f.service.idle(second.id)
  expect(f.service.getTaskDetail(second.id)).toMatchObject({
    turnsUsed: 0,
    items: [{ assetId: id, state: 'imported', reason: expect.stringContaining('跳过重复 AI') }]
  })
  expect(f.batch).not.toHaveBeenCalled()
  expect(f.service.assignTaskFolder(second.id, folderId)).toBe(1)
  expect(f.service.assignTaskFolder(second.id, folderId)).toBe(0)
  expect(f.assets.list({ folderId }).items.map((a) => a.id)).toEqual([id])
  expect(f.assets.list({ huntTaskId: second.id }).total).toBe(1)
  expect(f.service.getTaskDetail(second.id).activeAssetIds).toEqual([id])
  expect(() => f.service.trashTaskAssets(second.id, ['other'])).toThrow(/变化/)
  expect(f.service.trashTaskAssets(second.id, [id])).toBe(1)
  expect(f.assets.isTrashed(id)).toBe(true)
  expect(f.service.getTaskDetail(second.id).activeAssetIds).toEqual([])
  expect(f.service.assignTaskFolder(second.id, folderId)).toBe(0)
  f.assets.restore([id])
  expect(f.assets.list({ huntTaskId: second.id }).total).toBe(1)
})
it('normalizes manual sources, skips failed groups and permits explicit duplicate evaluation', async (t) => {
  const f = await huntFixture(t)
  const r = f.service.submitExtensionGroup('manual', groupPayload('past'))
  await f.service.idle(r.taskId)
  f.db.prepare('UPDATE asset_sources SET page_url=?').run('https://www.xiaohongshu.com/search_result/abc?xsec_token=old')
  f.db.prepare("UPDATE hunt_groups SET state='failed'").run()
  const { HuntRepository } = await import('../../database/repositories/HuntRepository')
  const keys = new HuntRepository(f.db).listKnownPostKeys('new')
  expect(keys.has('xiaohongshu:abc')).toBe(true)
  expect(keys.has('web:past')).toBe(false)
  f.db.prepare('UPDATE asset_sources SET page_url=?').run('https://example.com/inspiration#media')
  expect(new HuntRepository(f.db).listKnownPostKeys('new').has('web:https://example.com/inspiration')).toBe(true)
  const task = await f.service.createAndStart({ links: ['https://example.com/past'], dedupeAcrossTasks: false })
  await f.service.idle(task.id)
  expect(f.batch).toHaveBeenCalledTimes(1)
})

it('orders eligible posts by the requested metric, even when the provider returns unsorted cards', async (t) => {
  const f = await huntFixture(t)
  vi.spyOn(f.provider, 'discoverByKeyword').mockImplementation(async ({ provider, limit }) =>
    ['first', 'newest', 'popular', 'saved'].slice(0, limit).map((postKey, index) => ({
      postKey,
      provider,
      title: postKey,
      coverage: 'unknown' as const,
      likes: index === 2 ? 12000 : 800,
      collections: index === 3 ? 590 : 3,
      publishedAt: index === 1 ? '2026-06-01' : '2025-01-01',
      pageUrl: 'https://www.douyin.com/video/' + postKey
    }))
  )
  for (const [sort, preferred] of [
    ['latest', 'newest'],
    ['most-liked', 'popular'],
    ['most-collected', 'saved']
  ] as const) {
    const task = await f.service.createAndStart({
      prompt: '春',
      platforms: ['douyin'],
      targetGroups: 2,
      sort,
      dedupeAcrossTasks: false
    })
    await f.service.idle(task.id)
    expect(f.service.getTaskDetail(task.id).groups[0]?.postKey).toBe(preferred)
  }
})
it('uses the newly selected parent for later imports with automatic subfolders', async (t) => {
  const f = await huntFixture(t)
  const folderId = f.folders.create('原分组').id
  const target = f.folders.create('新分组').id
  const task = await f.service.createAndStart({
    mode: 'current_page',
    folderId,
    createGroupSubfolders: true,
    savePolicy: 'stage_all'
  })
  f.service.submitExtensionGroup('changed', { ...groupPayload('changed', 2), taskId: task.id })
  await f.service.idle(task.id)
  const [a, b] = f.service.getTaskDetail(task.id).items
  await f.service.rescueItems([a!.id])
  f.service.updateTaskConfig(task.id, { folderId: target })
  await f.service.rescueItems([b!.id])
  const group = f.service.getTaskDetail(task.id).groups[0]!
  expect(f.db.prepare('SELECT parent_id FROM folders WHERE id=?').get(group.folderId)?.parent_id).toBe(target)
})

const throttle = () => Object.assign(Error('HTTP 429'), { code: 'CODEX_RATE_LIMITED' })
const switchedBrain = { engineId: 'doubao-cli' as const, modelId: '5', effort: 'medium' }
it('retries a temporary throttle once, using auto image detail on hunt covers and media only', async (t) => {
  const f = await huntFixture(t)
  f.batch.mockImplementationOnce(async (input) => {
    input.beforeTurn?.()
    throw throttle()
  })
  const task = await f.service.createAndStart({ prompt: '山', platforms: ['xiaohongshu'] })
  await f.service.idle(task.id)
  expect(f.service.getTaskDetail(task.id)).toMatchObject({ state: 'completed', turnsUsed: 4, stats: { imported: 1 } })
  expect(f.batch.mock.calls.map(([input]) => [input.purpose, input.imageDetail])).toEqual([
    ['hunt-cover', 'auto'],
    ['hunt-cover', 'auto'],
    ['hunt-evaluate', 'auto']
  ])
})
it('stops after one throttle retry and does not retry exhausted quota or spend beyond the cap', async (t) => {
  const f = await huntFixture(t)
  f.batch.mockImplementation(async (input) => {
    input.beforeTurn?.()
    throw throttle()
  })
  const { taskId } = f.service.submitExtensionGroup('limited', {
    ...groupPayload('limited'), taskId: (await f.service.createAndStart({ mode: 'current_page' })).id
  })
  await f.service.idle(taskId)
  expect(f.service.getTaskDetail(taskId)).toMatchObject({ state: 'paused', pauseReason: 'engine_rate_limit', turnsUsed: 2 })
  expect(f.batch).toHaveBeenCalledTimes(2)
  f.service.updateTaskConfig(taskId, { turnCap: 3 })
  f.service.resumeTask(taskId)
  await f.service.idle(taskId)
  expect(f.service.getTaskDetail(taskId)).toMatchObject({ state: 'paused', pauseReason: 'turn_cap', turnsUsed: 3 })
  expect(f.batch).toHaveBeenCalledTimes(3)
  f.service.updateTaskConfig(taskId, { turnCap: 6 })
  f.batch.mockImplementationOnce(async (input) => {
    input.beforeTurn?.()
    throw Object.assign(Error('429'), { code: 'CODEX_USAGE_LIMIT' })
  })
  f.service.resumeTask(taskId)
  await f.service.idle(taskId)
  expect(f.service.getTaskDetail(taskId)).toMatchObject({ pauseReason: 'engine_quota', turnsUsed: 4 })
  expect(f.batch).toHaveBeenCalledTimes(4)
  expect(f.requests).toHaveLength(1)
})
it('cancels the retry timer and rejects changing a live task', async (t) => {
  const f = await huntFixture(t, 10000)
  f.batch.mockImplementationOnce(async (input) => {
    input.beforeTurn?.()
    throw throttle()
  })
  const { taskId } = f.service.submitExtensionGroup('cancel-retry', {
    ...groupPayload('cancel'), taskId: (await f.service.createAndStart({ mode: 'current_page' })).id
  })
  await vi.waitFor(() => expect(f.batch).toHaveBeenCalledTimes(1))
  expect(() => f.service.updateTaskConfig(taskId, { brain: switchedBrain })).toThrow('请先暂停任务再切换 AI 引擎')
  f.service.pauseTask(taskId)
  await f.service.idle(taskId)
  expect(f.service.getTaskDetail(taskId)).toMatchObject({ state: 'paused', pauseReason: 'user', turnsUsed: 1 })
  expect(f.batch).toHaveBeenCalledTimes(1)
})
it('publishes a completed batch while its sibling is running and switches engines only for remaining cached items', async (t) => {
  const f = await huntFixture(t)
  const { service } = f
  const task = await service.createAndStart({
    mode: 'current_page',
    batchSize: 1,
    concurrency: 2,
    createGroupSubfolders: true
  })
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  f.batch.mockImplementation(async (input) => {
    input.beforeTurn?.()
    const id = input.images[0]!.assetId
    if (service.getTaskDetail(task.id).items[0]!.id !== id) {
      await gate
      throw throttle()
    }
    return { ...f.result({ results: [{ ...evaluation, itemId: id }] }), modelId: 'actual-codex' }
  })
  const second = vi.fn(async (input: Parameters<typeof f.batch>[0]) => {
    input.beforeTurn?.()
    return { ...f.result({ results: [{ ...evaluation, itemId: input.images[0]!.assetId }] }), modelId: 'actual-doubao' }
  })
  service.engines.register({
    id: 'doubao-cli',
    models: async () => [],
    runBatchTurn: second,
    runStructuredTextTurn: f.codex.runStructuredTextTurn
  })
  const first = groupPayload('first')
  service.submitExtensionGroup('first', { ...first, taskId: task.id })
  service.submitExtensionGroup('second', {
    ...groupPayload('second'),
    taskId: task.id,
    items: [{ position: 0, mediaType: 'video', mediaUrl: f.origin + '/clip.mp4' }]
  })
  try {
    await vi.waitFor(
      () =>
        expect(service.getTaskDetail(task.id)).toMatchObject({
          state: 'running',
          stats: { imported: 1, completedGroups: 1 }
        }),
      { timeout: 3000 }
    )
  } finally {
    release()
    await service.idle(task.id)
  }
  const paused = service.getTaskDetail(task.id)
  expect(paused).toMatchObject({ state: 'paused', pauseReason: 'engine_rate_limit', turnsUsed: 3 })
  expect(paused.items.map((i) => i.state)).toEqual(['imported', 'staged'])
  const changed = service.updateTaskConfig(task.id, { brain: switchedBrain })
  expect(changed.checkpoint).toMatchObject({ modelId: '5', requests: paused.checkpoint!.requests })
  service.resumeTask(task.id)
  await service.idle(task.id)
  const done = service.getTaskDetail(task.id)
  expect(done).toMatchObject({ state: 'completed', turnsUsed: 4, stats: { imported: 2, completedGroups: 2 } })
  expect(second).toHaveBeenCalledTimes(1)
  expect(second).toHaveBeenCalledWith(
    expect.objectContaining({
      modelId: '5',
      effort: 'medium',
      images: [expect.objectContaining({ assetId: paused.items[1]!.id })]
    })
  )
  expect(f.batch).toHaveBeenCalledTimes(3)
  expect(f.requests).toHaveLength(2)
  const ai = f.db.prepare('SELECT provider, model FROM asset_ai_analysis WHERE asset_id=?')
  expect(done.items.map((i) => ai.get(i.assetId!))).toEqual([
    { provider: 'codex-chatgpt', model: 'actual-codex' },
    { provider: 'doubao-cli', model: 'actual-doubao' }
  ])
  expect(service.getDefaultBrain().engineId).toBe('codex-chatgpt')
  expect(() => service.updateTaskConfig(task.id, { brain: switchedBrain })).toThrow()
})
it('publishes a legacy scored item at resume without another turn and preserves its old attribution', async (t) => {
  const f = await huntFixture(t)
  const { service } = f
  const task = await service.createAndStart({
    mode: 'current_page',
    savePolicy: 'stage_all',
    brain: { engineId: 'codex-chatgpt', modelId: 'codex-old', effort: 'high' }
  })
  service.submitExtensionGroup('old', { ...groupPayload('old'), taskId: task.id })
  await service.idle(task.id)
  f.db
    .prepare("UPDATE hunt_tasks SET state='paused',pause_reason='engine_quota',turn_cap=turns_used WHERE id=?")
    .run(task.id)
  f.db
    .prepare("UPDATE hunt_items SET state='staged',analysis_json=? WHERE task_id=?")
    .run(JSON.stringify(evaluation.analysis), task.id)
  const changed = service.updateTaskConfig(task.id, {
    brain: { ...switchedBrain, modelId: 'auto' },
    savePolicy: 'keep_group'
  })
  expect(changed.checkpoint?.modelId).toBeUndefined()
  service.resumeTask(task.id)
  await service.idle(task.id)
  expect(service.getTaskDetail(task.id)).toMatchObject({ state: 'completed', stats: { imported: 1 }, turnsUsed: 1 })
  expect(f.db.prepare('SELECT provider,model FROM asset_ai_analysis').get()).toMatchObject({
    provider: 'codex-chatgpt',
    model: 'test'
  })
  expect(f.batch).toHaveBeenCalledTimes(1)
  expect(f.requests).toHaveLength(1)
})

it('keeps response-specific model IDs when parallel batches share one group and an auto import folder', async (t) => {
  const f = await huntFixture(t)
  const { service } = f
  const task = await service.createAndStart({
    mode: 'current_page',
    batchSize: 1,
    concurrency: 2,
    createGroupSubfolders: true
  })
  let unblock!: () => void
  const both = new Promise<void>((resolve) => {
    unblock = resolve
  })
  f.batch.mockImplementation(async (input) => {
    input.beforeTurn?.()
    const itemId = input.images[0]!.assetId
    if (f.batch.mock.calls.length === 2) unblock()
    await both
    return { ...f.result({ results: [{ ...evaluation, itemId }] }), modelId: 'actual-' + itemId }
  })
  const group = groupPayload('parallel')
  service.submitExtensionGroup('parallel', {
    ...group,
    taskId: task.id,
    items: [group.items[0]!, { position: 1, mediaType: 'video', mediaUrl: f.origin + '/clip.mp4' }]
  })
  await service.idle(task.id)
  const detail = service.getTaskDetail(task.id)
  expect(detail.stats).toMatchObject({ imported: 2, completedGroups: 1 })
  expect(f.folders.list()).toHaveLength(1)
  for (const item of detail.items) {
    expect(f.db.prepare('SELECT model FROM asset_ai_analysis WHERE asset_id=?').get(item.assetId!)?.model).toBe(
      'actual-' + item.id
    )
  }
})
it('allows only explicit task overrides, preserves auto resolution and checks model attribution on later rescue', async (t) => {
  const f = await huntFixture(t)
  const task = await f.service.createAndStart({ mode: 'current_page', savePolicy: 'stage_all' })
  f.service.updateTaskConfig(task.id, { brain: { engineId: 'codex-chatgpt', modelId: 'auto', effort: 'high' } })
  f.service.submitExtensionGroup('rescued', { ...groupPayload('rescued'), taskId: task.id })
  expect(f.service.updateTaskConfig(task.id, { brain: undefined }).config.brain?.effort).toBe('high')
  await f.service.idle(task.id)
  expect(f.batch).toHaveBeenCalledWith(expect.objectContaining({ effort: 'high', modelId: 'test' }))
  const item = f.service.getTaskDetail(task.id).items[0]!
  f.db.prepare("UPDATE hunt_tasks SET state='failed' WHERE id=?").run(task.id)
  f.service.updateTaskConfig(task.id, { brain: switchedBrain })
  await f.service.rescueItems([item.id])
  expect(f.db.prepare('SELECT provider,model FROM asset_ai_analysis').get()).toMatchObject({
    provider: 'codex-chatgpt',
    model: 'test'
  })
})

it('directly saves manually collected media in local-only mode without scheduling cloud work', async (t) => {
  const f = await huntFixture(t)
  f.db.prepare("INSERT OR REPLACE INTO settings(key,value,updated_at) VALUES ('ai.settings',?,datetime('now'))")
    .run(JSON.stringify({ runMode: 'local-only', providerId: 'codex-chatgpt' }))
  const group = groupPayload('direct')
  const { taskId } = f.service.submitExtensionGroup('manual-click', {
    ...group, items: [...group.items, { mediaType: 'video', position: 1, mediaUrl: f.origin + '/clip.mp4' }]
  })
  await f.service.idle(taskId)
  expect(f.service.getTaskDetail(taskId)).toMatchObject({
    config: { skipEvaluation: true }, state: 'completed', turnsUsed: 0,
    groups: [{ state: 'imported' }], stats: { imported: 2 }
  })
  expect(f.assets.stats()).toMatchObject({ total: 2, videos: 1 })
  expect(f.extractVideo).toHaveBeenCalled()
  expect(f.db.prepare('SELECT * FROM asset_sources').all()).toHaveLength(2)
  expect(f.local).toHaveBeenCalledTimes(2)
  for (const spy of [f.cloud, f.batch, f.codex.runStructuredTextTurn]) expect(spy).not.toHaveBeenCalled()
})

it.for([false, true])('keeps search terms independently of manual tag opt-in %s', async (enabled, t) => {
  const f = await huntFixture(t)
  f.codex.runStructuredTextTurn.mockResolvedValueOnce(f.result({ ...defaultPlan('山'), suggestedTags: ['计划词'] }))
  const task = await f.service.createAndStart({
    prompt: '山', links: ['https://example.com/photo'], presetTags: ['手写'],
    ...(enabled ? { writeAiTags: true } : {})
  })
  await f.service.idle(task.id)
  expect(f.service.getTaskDetail(task.id).config).toMatchObject({ skipEvaluation: false, writeAiTags: enabled })
  expect(f.db.prepare('SELECT status,description FROM asset_ai_analysis').get())
    .toMatchObject({ status: 'completed', description: '远处山峦' })
  expect(f.db.prepare("SELECT value FROM asset_ai_terms WHERE normalized_value='outdoor'").get())
    .toMatchObject({ value: '户外' })
  const tags = f.db.prepare('SELECT name FROM tags').all().map((row) => row.name)
  expect(tags).toEqual(enabled ? expect.arrayContaining(['手写', '计划词']) : ['手写'])
  if (enabled) expect(tags).not.toContain('户外')
})

it('defers expiry to cleanup, retaining active cache entries and imported originals', async (t) => {
  const f = await huntFixture(t)
  const { taskId } = f.service.submitExtensionGroup('expire', groupPayload('expire', 2))
  await f.service.idle(taskId)
  const [expired, fresh] = f.service.getTaskDetail(taskId).items
  f.db.prepare("UPDATE hunt_items SET expires_at='2000-01-01' WHERE id=?").run(expired!.id)
  expect(await f.service.detectMissingCache()).toBe(0)
  expect(await f.service.cleanupExpiredCache()).toBe(1)
  const after = f.service.getTaskDetail(taskId).items
  expect(after[0]).toMatchObject({ state: 'imported', assetId: expired!.assetId, cacheKey: null, previewCacheKey: null })
  expect(after[1]!.cacheKey).toEqual(fresh!.cacheKey)
  expect((await stat(f.assets.getFilePath(expired!.assetId!)!)).size).toBeGreaterThan(0)
})
