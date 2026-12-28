import { CodexAppServerManager } from '../ai/codex/CodexAppServerManager'
import { tmpdir } from 'node:os'
import { expect, it, vi } from 'vitest'
import { readdir, stat, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import sharp from 'sharp'
import { CodexTurnScheduler } from '../ai/codex/CodexTurnScheduler'
import { evaluation, groupPayload, huntFixture, visualHuntFixture } from './huntFixture'
import { HuntRepository } from '../../database/repositories/HuntRepository'
import { HuntStagingService } from './HuntStagingService'
import { defaultPlan, huntCreateSchema, huntDeleteGroupSchema, huntGroupFolderSchema, huntPickReferenceAssetsSchema, huntPlanSchema } from '@shared/schemas/hunt'

async function references(f: Awaited<ReturnType<typeof huntFixture>>, count: number, folderId?: string) {
  const path = join(f.library.root, '山景.png')
  await sharp({ create: { width: 80, height: 80, channels: 3, background: '#303030' } }).png().toFile(path)
  const result = await f.importer.import(Array<string>(count).fill(path), 'local', folderId)
  expect(result.failures).toEqual([])
  return result.imported.map((a) => a.id)
}

const manualPolicy = { savePolicy: 'stage_all', skipEvaluation: true } as const

function localOnly(f: Awaited<ReturnType<typeof huntFixture>>) {
  f.db.prepare("INSERT OR REPLACE INTO settings(key,value,updated_at) VALUES ('ai.settings',?,datetime('now'))")
    .run(JSON.stringify({ runMode: 'local-only', providerId: 'codex-chatgpt' }))
}

it.for(['keyword', 'reference'])('manual review plans %s once without downloading covers or scoring media', async (mode, t) => {
  const f = await huntFixture(t)
  const input = mode === 'keyword' ? { prompt: '日照金山' } : { referenceAssetIds: await references(f, 1) }
  const draft = await f.service.planPrompt({ ...input, ...manualPolicy, platforms: ['xiaohongshu'], turnCap: 1 })
  expect(draft).toMatchObject({ state: 'draft', turnsUsed: 1 })
  localOnly(f)
  await f.service.createAndStart({ taskId: draft.id })
  await f.service.idle(draft.id)
  expect(f.service.getTaskDetail(draft.id)).toMatchObject({
    state: 'completed', turnsUsed: 1, groups: [{ state: 'review', coverDecision: null }],
    items: [{ role: 'media', state: 'review', decision: 'review', score: null, analysis: null }]
  })
  expect(f.requests).toHaveLength(1)
  expect(f.codex.runStructuredTextTurn).toHaveBeenCalledTimes(mode === 'keyword' ? 1 : 0)
  expect(f.batch.mock.calls.map(([input]) => input.purpose)).toEqual(mode === 'keyword' ? [] : ['hunt-plan'])
  expect(await f.service.planPrompt({ prompt: '雪山', ...manualPolicy })).toMatchObject({
    state: 'paused', pauseReason: 'local_only', turnsUsed: 0
  })
})

it('manual review handles plain links locally, keeps near-duplicate hints and extracts video previews', async (t) => {
  const f = await visualHuntFixture(t)
  await f.seed()
  localOnly(f)
  f.media.set('/photo/0.jpg', f.jpeg)
  f.provider.fetchGroupByUrl = async ({ pageUrl }) => pageUrl.endsWith('photo') ? groupPayload('photo') : {
    ...groupPayload('video'), items: [{ position: 0, mediaUrl: f.origin + '/film.mp4', mediaType: 'video' }]
  }
  const task = await f.service.createAndStart({
    links: ['https://example.com/photo', 'https://example.com/video'], ...manualPolicy
  })
  await f.service.idle(task.id)
  const detail = f.service.getTaskDetail(task.id)
  expect(detail).toMatchObject({
    state: 'completed', turnsUsed: 0, stats: { review: 2, completedGroups: 2 },
    items: [
      { state: 'review', reason: expect.stringContaining('本地视觉去重') },
      { state: 'review', durationMs: 3210, decision: 'review', previewCacheKey: expect.any(String) }
    ]
  })
  for (const item of detail.items)
    expect(f.emit).toHaveBeenCalledWith({ type: 'item', itemId: item.id, groupId: item.groupId, taskId: task.id })
  expect(f.batch).not.toHaveBeenCalled()
  expect(f.codex.runStructuredTextTurn).not.toHaveBeenCalled()
})

it('manual review keeps extension-looking tasks visible and defers hash reuse and metadata until approval', async (t) => {
  const f = await huntFixture(t)
  const seed = f.service.submitExtensionGroup('seed', groupPayload('seed'))
  await f.service.idle(seed.taskId)
  const assetId = f.service.getTaskDetail(seed.taskId).items[0]!.assetId!
  const folderId = f.folders.create('入选').id
  const task = await f.service.createAndStart({
    mode: 'current_page', requestKey: 'extension-explicit', folderId, presetTags: ['获选'], ...manualPolicy
  })
  const submit = async (key: string) => {
    const { groupId } = f.service.submitExtensionGroup(key, { ...groupPayload(key), taskId: task.id })
    await f.service.idle(task.id)
    return groupId
  }
  const group = await submit('again')
  expect(f.service.listTasks()).toMatchObject([{ id: task.id, stats: { review: 1, imported: 0 } }])
  expect(f.db.prepare('SELECT * FROM asset_sources').all()).toHaveLength(1)
  expect(f.db.prepare('SELECT * FROM tags').all()).toHaveLength(0)
  expect(f.assets.getMany([assetId])[0]?.folderIds).toEqual([])
  await f.service.approveGroup(group)
  expect(f.service.getTaskDetail(task.id).items[0]).toMatchObject({ state: 'imported', assetId })
  expect(f.db.prepare('SELECT * FROM asset_sources').all()).toHaveLength(2)
  expect(f.db.prepare('SELECT name FROM tags').all()).toEqual([{ name: '获选' }])
  expect(f.assets.getMany([assetId])[0]?.folderIds).toEqual([folderId])
  f.assets.softDelete([assetId])
  const trashed = await submit('trashed')
  expect(f.assets.isTrashed(assetId)).toBe(true)
  await f.service.approveGroup(trashed)
  expect(f.assets.isTrashed(assetId)).toBe(true)
  expect(f.service.getTaskDetail(task.id).items[1]).toMatchObject({
    state: 'review', errorMessage: expect.stringContaining('回收站')
  })
  const item = f.service.getTaskDetail(task.id).items[1]!
  const retry = f.service.approveGroup(trashed)
  f.service.rejectItems([item.id])
  await retry
  expect(f.service.getTaskDetail(task.id).items[1]).toMatchObject({ state: 'rejected', reason: '用户淘汰' })
  expect(f.onExtensionCollected).toHaveBeenCalledTimes(1)
})

it('manual review group approval respects user rejections and suppresses auto analysis but keeps local indexing', async (t) => {
  const f = await huntFixture(t)
  const task = await f.service.createAndStart({ mode: 'current_page', minLongEdge: 200, ...manualPolicy })
  const { groupId } = f.service.submitExtensionGroup('pick', { ...groupPayload('pick', 2), taskId: task.id })
  await f.service.idle(task.id)
  const first = f.service.getTaskDetail(task.id).items[0]!
  expect(first).toMatchObject({ state: 'review', reason: '尺寸过小' })
  f.service.rejectItems([first.id])
  await f.service.approveGroup(groupId)
  expect(f.service.getTaskDetail(task.id).items.map((i) => i.state)).toEqual(['rejected', 'imported'])
  expect(f.local).toHaveBeenCalledTimes(1)
  expect(f.cloud).not.toHaveBeenCalled()
  await f.service.rescueItems([first.id])
  expect(f.service.getTaskDetail(task.id).stats.imported).toBe(2)
})

it.for(['group', 'selection'])('manual review rechecks each %s member rejected during import', async (scope, t) => {
  const f = await huntFixture(t)
  const task = await f.service.createAndStart({ mode: 'current_page', ...manualPolicy })
  const { groupId } = f.service.submitExtensionGroup('reject-during', { ...groupPayload('reject-during', 2), taskId: task.id })
  await f.service.idle(task.id)
  const items = f.service.getTaskDetail(task.id).items
  const approving = scope === 'group' ? f.service.approveGroup(groupId) : f.service.rescueItems(items.map((i) => i.id))
  f.service.rejectItems([items[1]!.id])
  await approving
  expect(f.service.getTaskDetail(task.id).items.map((i) => i.state)).toEqual(['imported', 'rejected'])
})

it('manual review suppresses automatic cloud analysis on an unscored individual import', async (t) => {
  const f = await huntFixture(t)
  const task = await f.service.createAndStart({ links: ['https://example.com/import'], ...manualPolicy, minLongEdge: 200 })
  await f.service.idle(task.id)
  await f.service.rescueItems([f.service.getTaskDetail(task.id).items[0]!.id])
  expect(f.service.getTaskDetail(task.id).stats.imported).toBe(1)
  expect(f.cloud).not.toHaveBeenCalled()
  expect(f.local).toHaveBeenCalledTimes(1)
})

it('manual review clears the draft flag on ordinary policies and never mistakes a restored single_best for manual', async (t) => {
  const f = await huntFixture(t)
  const draft = await f.service.createAndStart({ mode: 'current_page', ...manualPolicy })
  expect((await f.service.updateTaskConfig(draft.id, { savePolicy: 'keep_group' })).config.skipEvaluation).toBe(false)
  for (const savePolicy of ['stage_all', 'single_best'] as const) {
    const task = await f.service.createAndStart({
      mode: 'current_page', savePolicy, skipEvaluation: savePolicy === 'single_best'
    })
    f.service.submitExtensionGroup(savePolicy, { ...groupPayload(savePolicy, 2), taskId: task.id })
    await f.service.idle(task.id)
    const detail = f.service.getTaskDetail(task.id)
    expect(detail).toMatchObject({ savePolicy, turnsUsed: 1, stats: savePolicy === 'stage_all'
      ? { review: 2, imported: 0 } : { imported: 1, rejected: 1 } })
    expect(detail.items.map((item) => item.score)).toEqual([0.95, 0.95])
  }
})

it('manual review resumes at the cover turn cap without a cloud account or a budget increase', async (t) => {
  const f = await huntFixture(t)
  const task = await f.service.createAndStart({ prompt: '雪山', turnCap: 1, platforms: ['xiaohongshu'] })
  await f.service.idle(task.id)
  expect(f.service.getTaskDetail(task.id)).toMatchObject({ state: 'paused', pauseReason: 'turn_cap', turnsUsed: 1 })
  localOnly(f)
  await f.service.updateTaskConfig(task.id, manualPolicy)
  await f.service.idle(task.id)
  expect(f.service.getTaskDetail(task.id)).toMatchObject({
    state: 'completed', pauseReason: null, turnsUsed: 1, turnCap: 1, stats: { review: 1, imported: 0 }
  })
  expect(f.batch).not.toHaveBeenCalled()
})

it('manual review publishes paid scores unchanged and recovers cached media after a restart', async (t) => {
  const f = await huntFixture(t)
  const task = await f.service.createAndStart({
    mode: 'current_page', savePolicy: 'single_best', turnCap: 1, concurrency: 1, batchSize: 1
  })
  f.service.submitExtensionGroup('partial', { ...groupPayload('partial', 3), taskId: task.id })
  await f.service.idle(task.id)
  const paused = f.service.getTaskDetail(task.id)
  expect(paused).toMatchObject({ state: 'paused', pauseReason: 'turn_cap' })
  const [paid, pending, expired] = paused.items
  expect(paid).toMatchObject({ score: 0.95, decision: 'accept', state: 'staged' })
  const repo = new HuntRepository(f.db)
  repo.updateTask(task.id, { state: 'running', savePolicy: 'stage_all', config: { ...paused.config, ...manualPolicy } })
  repo.updateItem(pending!.id, { state: 'evaluating' })
  repo.updateItem(expired!.id, { expiresAt: '2000-01-01' })
  repo.recoverInterruptedTasks()
  expect(repo.getTask(task.id).pauseReason).toBe('restart_checkpoint')
  await f.service.cleanupExpiredCache()
  localOnly(f)
  f.service.resumeTask(task.id)
  await f.service.idle(task.id)
  expect(f.service.getTaskDetail(task.id)).toMatchObject({
    state: 'completed', turnsUsed: 1, items: [
      { state: 'review', score: 0.95, analysis: paid!.analysis, decision: 'accept' },
      { state: 'review', score: null, decision: 'review', cacheKey: pending!.cacheKey },
      { state: 'cache_missing', cacheKey: null }
    ]
  })
  expect(f.requests).toHaveLength(3)
  await expect(f.service.rescueItems([expired!.id])).rejects.toMatchObject({ code: 'HUNT_CACHE_MISSING' })
})

async function holdEvaluation(f: Awaited<ReturnType<typeof huntFixture>>, concurrency = 1) {
  const { service } = f
  const task = await service.createAndStart({
    mode: 'current_page', savePolicy: 'stage_all', batchSize: 3, concurrency
  })
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  f.batch.mockImplementation(async (input) => {
    input.beforeTurn?.()
    await gate
    return f.result({ results: input.images.map(({ assetId }) => ({ ...evaluation, itemId: assetId })) })
  })
  service.submitExtensionGroup('inflight', { ...groupPayload('inflight', 3 * concurrency), taskId: task.id })
  await vi.waitFor(() => expect(f.batch).toHaveBeenCalledTimes(concurrency), { timeout: 3000 })
  return { id: task.id, release, items: service.getTaskDetail(task.id).items }
}

it('manual review drains concurrent turns, preserves decisions and continues the remaining work once', async (t) => {
  const f = await huntFixture(t)
  const { id, release, items } = await holdEvaluation(f, 2)
  const repo = new HuntRepository(f.db)
  const pending = f.service.updateTaskConfig(id, manualPolicy)
  try {
    expect(f.batch.mock.calls.every(([input]) => input.signal?.aborted)).toBe(true)
    expect(repo.getTask(id).config.skipEvaluation).toBe(false)
    for (const item of items.slice(0, 2)) repo.updateItem(item.id, { state: 'review', decision: 'review' })
    f.service.rejectItems([items[0]!.id])
    await f.service.rescueItems([items[1]!.id])
    await f.service.updateTaskConfig(id, { concurrency: 1 })
  } finally {
    release()
    await pending
    await f.service.idle(id)
  }
  const done = f.service.getTaskDetail(id)
  expect(done).toMatchObject({
    state: 'completed', turnsUsed: 2, config: { ...manualPolicy, concurrency: 1 },
    stats: { review: 4, imported: 1, rejected: 1 }
  })
  expect(done.items[0]?.reason).toBe('用户淘汰')
  expect(done.items.every((item) => item.score == null && !item.analysis)).toBe(true)
  expect(f.requests).toHaveLength(6)
})

it('manual review keeps extension additions queued until the previous evaluation has drained', async (t) => {
  const f = await huntFixture(t)
  const { id, release } = await holdEvaluation(f)
  const pending = f.service.updateTaskConfig(id, manualPolicy)
  try {
    f.service.submitExtensionGroup('during', { ...groupPayload('during'), taskId: id })
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(f.service.getTaskDetail(id).items[3]?.state).toBe('pending')
  } finally {
    release()
    await pending
    await f.service.idle(id)
  }
  expect(f.batch).toHaveBeenCalledTimes(1)
  expect(f.service.getTaskDetail(id)).toMatchObject({ state: 'completed', stats: { review: 4 } })
})

it('does not overwrite a changed item even when an uncancelled evaluation returns', async (t) => {
  const f = await huntFixture(t)
  const { id, release, items } = await holdEvaluation(f)
  const repo = new HuntRepository(f.db)
  try {
    for (const item of items) repo.updateItem(item.id, { state: 'review', decision: 'review' })
    f.service.rejectItems([items[0]!.id])
    await f.service.rescueItems([items[1]!.id])
  } finally {
    release()
    await f.service.idle(id)
  }
  expect(f.service.getTaskDetail(id).items).toMatchObject([
    { state: 'rejected', reason: '用户淘汰', score: null },
    { state: 'imported', assetId: expect.any(String), score: null },
    { state: 'review', decision: 'review', score: null }
  ])
})

it.for(['stopped', 'archived', 'deleted'])('manual review never restarts a task %s while draining', async (action, t) => {
  const f = await huntFixture(t)
  const { id, release } = await holdEvaluation(f)
  const pending = f.service.updateTaskConfig(id, manualPolicy)
  try {
    f.service.stopTask(id)
    if (action === 'archived') f.service.archiveTask(id)
    if (action === 'deleted') await f.service.deleteTask(id)
  } finally {
    release()
    if (action === 'deleted') await expect(pending).rejects.toThrow('已删除')
    else await pending
    await f.service.idle(id)
  }
  if (action === 'deleted') expect(f.service.listTasks()).toEqual([])
  else expect(f.service.getTaskDetail(id)).toMatchObject({ state: action, config: { skipEvaluation: false } })
  expect(f.batch).toHaveBeenCalledTimes(1)
})

it('manual review leaves the task resumable if the selected folder disappears while draining', async (t) => {
  const f = await huntFixture(t)
  const folderId = f.folders.create('临时').id
  const { id, release } = await holdEvaluation(f)
  const pending = f.service.updateTaskConfig(id, { ...manualPolicy, folderId })
  f.db.prepare('DELETE FROM folders WHERE id=?').run(folderId)
  release()
  await expect(pending).rejects.toThrow()
  expect(f.service.getTaskDetail(id)).toMatchObject({
    state: 'paused', config: { skipEvaluation: false }, items: Array(3).fill({ state: 'staged' })
  })
  await f.service.updateTaskConfig(id, manualPolicy)
  await f.service.idle(id)
  expect(f.service.getTaskDetail(id)).toMatchObject({ state: 'completed', stats: { review: 3 } })
})

it('manual review records a planning change, cannot switch back live or turn a normal task into direct import', async (t) => {
  const f = await huntFixture(t)
  const task = await f.service.createAndStart({ prompt: '雪山', platforms: ['xiaohongshu'] })
  expect(task.state).toBe('planning')
  await f.service.updateTaskConfig(task.id, manualPolicy)
  await expect(f.service.updateTaskConfig(task.id, { skipEvaluation: false })).rejects.toThrow()
  await f.service.idle(task.id)
  expect(f.service.getTaskDetail(task.id)).toMatchObject({ state: 'completed', turnsUsed: 1, stats: { review: 1 } })
  const other = await f.service.createAndStart({ mode: 'current_page' })
  await expect(f.service.updateTaskConfig(other.id, { skipEvaluation: true })).rejects.toThrow()
  expect(f.service.getTaskDetail(other.id).config.skipEvaluation).toBe(false)
})

it('manual review never hands a running task to direct import after another window changes the policy', async (t) => {
  const f = await huntFixture(t)
  const { id, release } = await holdEvaluation(f)
  const pending = f.service.updateTaskConfig(id, { skipEvaluation: true })
  try {
    await f.service.updateTaskConfig(id, { savePolicy: 'smart_pick' })
  } finally {
    release()
    await pending
    await f.service.idle(id)
  }
  expect(f.service.getTaskDetail(id)).toMatchObject({
    state: 'completed', config: manualPolicy, stats: { review: 3, imported: 0 }
  })
})

it('hydrates historical prefilter settings and exposes only the visual index summary', async (t) => {
  const f = await visualHuntFixture(t)
  const task = await f.service.createAndStart({ mode: 'current_page' })
  expect(task.config.localPrefilter).toBe(true)
  f.db.prepare("UPDATE hunt_tasks SET config_json=json_remove(config_json, '$.localPrefilter') WHERE id=?").run(task.id)
  expect((await f.service.updateTaskConfig(task.id, { batchSize: 5 })).config.localPrefilter).toBe(true)
  await f.service.updateTaskConfig(task.id, { localPrefilter: false })
  expect((await f.service.updateTaskConfig(task.id, { localPrefilter: undefined })).config.localPrefilter).toBe(false)
  expect(huntCreateSchema.safeParse({ mode: 'current_page', localPrefilter: 'no' }).success).toBe(false)
  await f.seed()
  expect((await f.service.getCapabilities()).visualIndex).toEqual({
    ready: true, modelName: 'fixture', completed: 1, totalEligible: 1
  })
})

it.for(['ego-browser', 'opencli'] as const)('prefilters downloaded and pre-staged files from %s', async (collector, t) => {
  const f = await visualHuntFixture(t)
  await f.seed()
  f.media.set('/post/0.jpg', f.jpeg)
  const staging = new HuntStagingService(new HuntRepository(f.db), f.library, f.extractVideo, {})
  const provider = collector === 'opencli' ? f.opencli : f.provider
  provider.fetchGroupByUrl = async ({ pageUrl, taskId, signal }) => {
    const group = { ...groupPayload('post'), provider: 'xiaohongshu' as const, pageUrl }
    if (collector === 'ego-browser') return group
    return staging.withOpenCliDirectory(async (dir) => {
      const source = join(dir, 'sample.jpg')
      await writeFile(source, f.jpeg)
      return { ...group, staged: [await staging.stageLocalFile(taskId, group.items[0]!, source, signal)] }
    })
  }
  const task = await f.service.createAndStart({ collector, links: ['https://www.xiaohongshu.com/explore/post'] })
  await f.service.idle(task.id)
  expect(f.service.getTaskDetail(task.id)).toMatchObject({ state: 'completed', turnsUsed: 0,
    items: [{ decision: 'reject', reason: expect.stringContaining('本地视觉去重') }] })
  expect(f.batch).not.toHaveBeenCalled()
  expect(f.visual.embed).toHaveBeenCalledTimes(1)
  expect(f.requests).toHaveLength(collector === 'opencli' ? 0 : 1)
})

it('bypasses the whole prefilter for a silent extension save', async (t) => {
  const f = await visualHuntFixture(t)
  await f.seed()
  f.media.set('/silent/0.jpg', f.jpeg)
  const receipt = f.service.submitExtensionGroup('silent', groupPayload('silent'))
  await f.service.idle(receipt.taskId)
  expect(f.service.getTaskDetail(receipt.taskId)).toMatchObject({ state: 'completed', stats: { imported: 1 } })
  expect(f.visual.ready).not.toHaveBeenCalled()
  expect(f.visual.embed).not.toHaveBeenCalled()
  expect(f.batch).not.toHaveBeenCalled()
  expect(f.emit).not.toHaveBeenCalled()
})

it('discards cancelled inference and rechecks the task switch before recording a match', async (t) => {
  const f = await visualHuntFixture(t)
  await f.seed()
  f.media.set('/late/0.jpg', f.jpeg)
  const task = await f.service.createAndStart({ mode: 'current_page' })
  let release!: () => void
  f.visual.embed.mockImplementationOnce(async () => {
    await new Promise<void>((resolve) => { release = resolve })
    return Float32Array.of(1, 0, 0, 0)
  })
  f.service.submitExtensionGroup('late', { ...groupPayload('late'), taskId: task.id })
  await vi.waitFor(() => expect(release).toBeDefined())
  f.service.pauseTask(task.id)
  expect(f.visual.embed.mock.calls[0]![1].aborted).toBe(true)
  release()
  await f.service.idle(task.id)
  expect(f.service.getTaskDetail(task.id)).toMatchObject({ state: 'paused', turnsUsed: 0, items: [{ decision: null }] })
  f.visual.embed.mockImplementationOnce(async () => {
    await f.service.updateTaskConfig(task.id, { localPrefilter: false })
    return Float32Array.of(1, 0, 0, 0)
  })
  f.service.resumeTask(task.id)
  await f.service.idle(task.id)
  const detail = f.service.getTaskDetail(task.id)
  expect(detail).toMatchObject({ state: 'completed', turnsUsed: 1, stats: { imported: 1 } })
  expect(detail.checkpoint?.localPrefilter).toBeUndefined()
  expect(f.batch).toHaveBeenCalledTimes(1)
  expect(f.requests).toHaveLength(1)
})

it('settles a paid single-best winner as soon as the last staged item becomes a local skip on resume', async (t) => {
  const f = await visualHuntFixture(t)
  for (const n of [0, 1, 2]) f.media.set('/best/' + n + '.jpg', f.jpeg)
  const task = await f.service.createAndStart({ mode: 'current_page', savePolicy: 'single_best',
    batchSize: 1, concurrency: 1, turnCap: 1 })
  const { id } = await f.seed()
  f.visual.embed.mockResolvedValueOnce(Float32Array.of(0, 1, 0, 0))
    .mockResolvedValueOnce(Float32Array.of(1, 0, 0, 0))
    .mockRejectedValueOnce(Error('temporary outage'))
  f.service.submitExtensionGroup('best', { ...groupPayload('best', 3), taskId: task.id })
  await f.service.idle(task.id)
  const paused = f.service.getTaskDetail(task.id)
  expect(paused).toMatchObject({ state: 'paused', pauseReason: 'turn_cap', turnsUsed: 1,
    items: [{ state: 'staged', decision: 'accept' }, { state: 'rejected' }, { state: 'staged', decision: null }] })
  expect(Object.keys(paused.checkpoint!.localPrefilter!.skipped)).toEqual([paused.items[1]!.id])
  f.service.resumeTask(task.id)
  await f.service.idle(task.id)
  const detail = f.service.getTaskDetail(task.id)
  expect(detail).toMatchObject({ state: 'completed', turnsUsed: 1, groups: [{ state: 'imported' }],
    items: [{ state: 'imported' }, { state: 'rejected' }, { state: 'rejected' }] })
  expect(detail.checkpoint!.localPrefilter!.skipped).toEqual(Object.fromEntries(
    detail.items.slice(1).map((item) => [item.id, { kind: 'near_duplicate', matchedAssetId: id }])))
  expect(f.visual.embed).toHaveBeenCalledTimes(4)
  expect(f.batch).toHaveBeenCalledTimes(1)
})

it('validates reference inputs and reads plans saved before style briefs', () => {
  expect(huntPlanSchema.parse({ ...defaultPlan('山'), styleBrief: undefined }).styleBrief).toBe('')
  expect(huntCreateSchema.parse({ prompt: '山' })).toMatchObject({ referenceAssetIds: [], referenceFolderId: null })
  expect(huntCreateSchema.safeParse({ mode: 'links', referenceAssetIds: ['a'] }).success).toBe(false)
  expect(huntCreateSchema.safeParse({ referenceAssetIds: ['a','b','c','d','e'] }).success).toBe(false)
  for (const input of [{}, { assetIds: [] }, { folderId: 'a', path: 'x' }, { folderId: 'a', limit: 5 }])
    expect(huntPickReferenceAssetsSchema.safeParse(input).success).toBe(false)
})

it('picks active descendants by favorite, rating and recency, skips missing files and preserves explicit order', async (t) => {
  const f = await huntFixture(t)
  const parent = f.folders.create('山').id
  const child = f.folders.create('冬季', parent).id
  const ids = await references(f, 8, child)
  const [low, old, recent, favorite, trashed, missing, video, noPoster] = ids as [string,string,string,string,string,string,string,string]
  ids.forEach((id, i) => f.db.prepare('UPDATE assets SET imported_at=? WHERE id=?').run('2026-01-0' + (i + 1), id))
  f.assets.setFavorite([favorite, trashed, missing, noPoster], true)
  f.assets.setRating([recent, old], 5)
  f.assets.setRating([video], 3)
  f.assets.softDelete([trashed])
  await unlink(f.assets.getAnalysisImagePath(missing)!)
  f.db.prepare("UPDATE assets SET mime_type='video/mp4' WHERE id IN (?,?)").run(video, noPoster)
  f.db.prepare('UPDATE assets SET thumbnail_path=NULL WHERE id=?').run(noPoster)
  const picked = await f.service.pickReferenceAssets({ folderId: parent })
  expect(picked.map((a) => a.id)).toEqual([favorite, recent, old, video])
  expect(picked[0]).toEqual({
    id: favorite, filename: '山景.png', folderIds: [child], mediaType: 'image', thumbnailUrl: 'muse://local/thumbnail/' + favorite
  })
  expect(picked[3]).toMatchObject({ id: video, mediaType: 'video' })
  expect(await f.service.pickReferenceAssets({ folderId: child, limit: 1 })).toEqual(picked.slice(0, 1))
  const ordered = await f.service.pickReferenceAssets({ assetIds: [low, trashed, missing, favorite] })
  expect(ordered.map((a) => a.id)).toEqual([low, favorite])
})

it('plans once from isolated reference JPEGs and passes the style through covers, evaluation and import', async (t) => {
  const f = await huntFixture(t)
  const ids = await references(f, 2)
  const task = await f.service.createAndStart({
    prompt: '', referenceAssetIds: ids, platforms: ['xiaohongshu'], negativeCriteria: ['多图拼接'], turnCap: 3
  })
  expect(task).toMatchObject({ state: 'planning', title: '按参考样图找图（2 张）' })
  await f.service.idle(task.id)
  const detail = f.service.getTaskDetail(task.id)
  expect(detail).toMatchObject({
    state: 'completed', turnsUsed: 3, title: '雪山晨光', stats: { imported: 1 },
    plan: { searchKeywords: ['雪山晨光'], styleBrief: '冷调远景，山脊暖光', publishTime: 'anytime', minLikes: 0,
      negativeCriteria: ['多图拼接', '室内'] }
  })
  expect(f.codex.runStructuredTextTurn).not.toHaveBeenCalled()
  const calls = f.batch.mock.calls.map(([input]) => input)
  expect(calls.map((c) => c.purpose)).toEqual(['hunt-plan', 'hunt-cover', 'hunt-evaluate'])
  const first = calls[0]!
  expect(first.images.map((i) => i.assetId)).toEqual(ids)
  expect(first.images[0]!.path).toBe(join(first.workspacePath, '1.jpg'))
  expect(first.images[0]!.path).not.toBe(f.assets.getAnalysisImagePath(ids[0]!))
  await expect(stat(first.workspacePath)).rejects.toMatchObject({ code: 'ENOENT' })
  expect(JSON.stringify(first.outputSchema)).not.toContain('"default":')
  expect(JSON.parse(first.prompt)).toMatchObject({ request: '', negativeCriteria: ['多图拼接'] })
  for (const call of calls.slice(1)) {
    expect(JSON.parse(call.prompt).plan.styleBrief).toBe(detail.plan!.styleBrief)
    expect(call.baseInstructions).toContain('styleBrief')
  }
})

it('snapshots folder references before planning and reuses the edited plan after trash on resume and continuation', async (t) => {
  const f = await huntFixture(t)
  const folderId = f.folders.create('冬日').id
  const ids = await references(f, 1, folderId)
  const planTurn = f.batch.getMockImplementation()!
  let snapshot: string[] | undefined
  f.batch.mockImplementationOnce(async (input) => {
    snapshot = f.service.listTasks()[0]?.config.referenceAssetIds
    return planTurn(input)
  })
  const discover = vi.spyOn(f.provider, 'discoverByKeyword').mockImplementation(async ({ provider }) =>
    ['one', 'two'].map((key) => ({ ...groupPayload(key), provider })))
  const task = await f.service.createAndStart({ referenceFolderId: folderId, platforms: ['xiaohongshu'], targetGroups: 1, turnCap: 1 })
  expect(task.title).toBe('按「冬日」风格找图')
  await f.service.idle(task.id)
  expect(snapshot).toEqual(ids)
  expect(f.service.getTaskDetail(task.id)).toMatchObject({
    config: { referenceAssetIds: ids }, state: 'paused', pauseReason: 'turn_cap', turnsUsed: 1
  })
  f.assets.softDelete(ids)
  await f.service.updateTaskConfig(task.id, { turnCap: 5, styleBrief: '低饱和雪景' })
  f.service.resumeTask(task.id)
  await f.service.idle(task.id)
  expect(f.service.getTaskDetail(task.id).state).toBe('completed')
  const next = f.service.continueMoreGroups(task.id)
  await f.service.idle(next.id)
  expect(f.service.getTaskDetail(next.id)).toMatchObject({
    state: 'completed', config: { referenceFolderId: folderId, referenceAssetIds: ids }, plan: { styleBrief: '低饱和雪景' }
  })
  expect(discover).toHaveBeenCalledTimes(2)
  expect(f.batch.mock.calls.filter(([c]) => c.purpose === 'hunt-plan')).toHaveLength(1)
})

it('fails before spending a turn for unavailable samples, falling back to text only when provided', async (t) => {
  const f = await huntFixture(t)
  const ids = await references(f, 1)
  f.assets.softDelete(ids)
  const failed = await f.service.planPrompt({ referenceAssetIds: ids })
  expect(failed).toMatchObject({ state: 'failed', turnsUsed: 0,
    errorMessage: '所选参考图已移入回收站或不存在，请重新选择参考图或填写找图描述' })
  const draft = await f.service.planPrompt({ prompt: '山', referenceAssetIds: ids })
  expect(draft).toMatchObject({ state: 'draft', turnsUsed: 1 })
  expect(f.codex.runStructuredTextTurn).toHaveBeenCalledTimes(1)
  expect(f.batch).not.toHaveBeenCalled()
})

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

it('retains real video for review without analyzing a placeholder when local decoding fails', async (t) => {
  const f = await huntFixture(t)
  f.extractVideo.mockRejectedValue(new Error('unsupported codec'))
  const { taskId } = f.service.submitExtensionGroup('video', {
    ...groupPayload('video'),
    taskId: (await f.service.createAndStart({ mode: 'current_page' })).id,
    items: [{ mediaType: 'video', position: 0, mediaUrl: f.origin + '/clip.mp4' }]
  })
  await f.service.idle(taskId)
  const item = f.service.getTaskDetail(taskId).items[0]!
  expect(item).toMatchObject({ state: 'review', width: 96, height: 64, durationMs: 1000 })
  expect(item.reason).toContain('本机无法预览')
  expect(await f.service.mediaPath(item.id)).toMatch(/\.mp4$/)
  expect(f.batch).not.toHaveBeenCalled()
})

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
  await f.service.updateTaskConfig(task.id, { turnCap: 2 })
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

it.for(['range/full', 'range/ignored', 'hop/5'])('retries a video 403 with a full range at %s', async (path, t) => {
  const f = await huntFixture(t)
  const { taskId } = f.service.submitExtensionGroup('xpc', {
    ...groupPayload('xpc'),
    pageUrl: 'https://www.xinpianchang.com/a123?private=1',
    items: [{ position: 0, mediaUrl: 'https://us-xpc5-l2.xpccdn.com/' + path, mediaType: 'video' }]
  })
  await f.service.idle(taskId)
  expect(f.requests).toHaveLength(path === 'hop/5' ? 7 : 2)
  expect(f.requests.slice(0, -1).every((headers) => !headers.range)).toBe(true)
  expect(f.requests.at(-1)?.range).toBe('bytes=0-')
  for (const headers of f.requests) {
    expect(headers.referer).toBe('https://www.xinpianchang.com/')
    expect(headers.accept).toBe('video/mp4,video/quicktime,video/webm,*/*;q=0.8')
    expect(headers.cookie).toBeUndefined()
  }
  const detail = f.service.getTaskDetail(taskId)
  expect(detail).toMatchObject({ state: 'completed', items: [{ state: 'imported', bytes: (await stat('scripts/fixtures/sample-96x64.mp4')).size }] })
  expect(f.assets.get(detail.items[0]!.assetId!)?.mediaType).toBe('video')
})

it.for(['fragment', 'missing', 'short'])('rejects an incomplete video range (%s) before decoding or importing', async (mode, t) => {
  const f = await huntFixture(t)
  const { taskId } = f.service.submitExtensionGroup('incomplete', {
    ...groupPayload('incomplete'),
    items: [{ position: 0, mediaUrl: f.origin + '/range/' + mode, mediaType: 'video' }]
  })
  await f.service.idle(taskId)
  expect(f.service.getTaskDetail(taskId).items[0]).toMatchObject({ state: 'failed', assetId: null, cacheKey: null })
  expect(f.extractVideo).not.toHaveBeenCalled()
  expect(f.assets.stats().videos).toBe(0)
  expect(await readdir(join(f.library.cache, 'hunt-staging', taskId))).toEqual([])
})

it.for(['image', 'video'] as const)('pauses on a persistent %s 403 and retries only video, once', async (mediaType, t) => {
  const f = await huntFixture(t)
  const { taskId } = f.service.submitExtensionGroup('denied', {
    ...groupPayload('denied'),
    items: [{ position: 0, mediaUrl: f.origin + '/range/denied', mediaType }]
  })
  await f.service.idle(taskId)
  expect(f.requests.map((headers) => headers.range)).toEqual(mediaType === 'video' ? [undefined, 'bytes=0-'] : [undefined])
  expect(f.service.getTaskDetail(taskId)).toMatchObject({ state: 'paused', pauseReason: 'auth_or_captcha' })
})

it('rejects a mismatched video and pauses on a CDN access wall', async (t) => {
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
  await f.service.updateTaskConfig(draft.id, {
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
  await f.service.updateTaskConfig(task.id, { folderId: target })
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
  await f.service.updateTaskConfig(taskId, { turnCap: 3 })
  f.service.resumeTask(taskId)
  await f.service.idle(taskId)
  expect(f.service.getTaskDetail(taskId)).toMatchObject({ state: 'paused', pauseReason: 'turn_cap', turnsUsed: 3 })
  expect(f.batch).toHaveBeenCalledTimes(3)
  await f.service.updateTaskConfig(taskId, { turnCap: 6 })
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
  await expect(f.service.updateTaskConfig(taskId, { brain: switchedBrain })).rejects.toThrow('请先暂停任务再切换 AI 引擎')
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
  const changed = await service.updateTaskConfig(task.id, { brain: switchedBrain })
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
  await expect(service.updateTaskConfig(task.id, { brain: switchedBrain })).rejects.toThrow()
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
  const changed = await service.updateTaskConfig(task.id, {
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
  await f.service.updateTaskConfig(task.id, { brain: { engineId: 'codex-chatgpt', modelId: 'auto', effort: 'high' } })
  f.service.submitExtensionGroup('rescued', { ...groupPayload('rescued'), taskId: task.id })
  expect((await f.service.updateTaskConfig(task.id, { brain: undefined })).config.brain?.effort).toBe('high')
  await f.service.idle(task.id)
  expect(f.batch).toHaveBeenCalledWith(expect.objectContaining({ effort: 'high', modelId: 'test' }))
  const item = f.service.getTaskDetail(task.id).items[0]!
  f.db.prepare("UPDATE hunt_tasks SET state='failed' WHERE id=?").run(task.id)
  await f.service.updateTaskConfig(task.id, { brain: switchedBrain })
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
  expect(f.service.listTasks()).toEqual([])
  expect(f.emit).not.toHaveBeenCalled()
  expect(f.onImported).toHaveBeenCalledTimes(2)
  expect(f.onExtensionCollected).toHaveBeenCalledExactlyOnceWith({ domain: 'example.com', importedCount: 2 })
  expect(f.extractVideo).toHaveBeenCalled()
  expect(f.db.prepare('SELECT * FROM asset_sources').all()).toHaveLength(2)
  expect(f.local).toHaveBeenCalledTimes(2)
  for (const spy of [f.cloud, f.batch, f.codex.runStructuredTextTurn]) expect(spy).not.toHaveBeenCalled()
})

it.for([true, false])('restores a silent video save with early reuse %s, including its source and gallery event', async (early, t) => {
  const f = await huntFixture(t)
  const submit = (key: string) => f.service.submitExtensionGroup(key, {
    ...groupPayload(key),
    items: [{ mediaType: 'video', position: 0, mediaUrl: f.origin + '/clip.mp4' }]
  })
  const first = submit('first')
  await f.service.idle(first.taskId)
  const assetId = f.service.getTaskDetail(first.taskId).items[0]!.assetId!
  f.assets.softDelete([assetId])
  expect(f.assets.stats().videos).toBe(0)
  f.onImported.mockClear()
  f.onExtensionCollected.mockClear()
  const second = submit('second')
  if (!early) await f.service.updateTaskConfig(second.taskId, { dedupeAcrossTasks: false })
  expect(f.service.listTasks()).toEqual([])
  await f.service.idle(second.taskId)
  expect(f.service.getTaskDetail(second.taskId).items[0]).toMatchObject({
    assetId, state: 'imported', reason: '已从回收站自动恢复'
  })
  expect(f.assets.stats()).toMatchObject({ total: 1, videos: 1 })
  expect(f.db.prepare('SELECT * FROM asset_sources WHERE asset_id=?').all(assetId)).toHaveLength(2)
  expect(submit('second')).toEqual(second)
  expect(f.onImported).toHaveBeenCalledExactlyOnceWith(assetId)
  expect(f.onExtensionCollected).toHaveBeenCalledExactlyOnceWith({ domain: 'example.com', importedCount: 1 })
  await f.service.deleteTask(first.taskId)
  expect(f.emit).not.toHaveBeenCalled()
})

it.for(['media.denied', 'bad.png'])('reports silent extension failures without surfacing a hunt for %s', async (file, t) => {
  const f = await huntFixture(t)
  const { taskId } = f.service.submitExtensionGroup('failed-click', {
    ...groupPayload('failed-click'), pageUrl: 'https://www.xinpianchang.com/a123?token=private',
    items: [{ mediaType: 'video', position: 0, mediaUrl: f.origin + '/' + file }]
  })
  await f.service.idle(taskId)
  expect(f.service.listTasks()).toEqual([])
  expect(f.emit).not.toHaveBeenCalled()
  expect(f.onImported).not.toHaveBeenCalled()
  expect(f.onExtensionCollected).toHaveBeenCalledExactlyOnceWith({
    domain: 'www.xinpianchang.com', importedCount: 0,
    errorMessage: expect.stringContaining(file === 'media.denied' ? '源站拒绝直接下载' : '视频头')
  })
  if (file === 'media.denied') expect(f.service.getTaskDetail(taskId)).toMatchObject({ state: 'paused', pauseReason: 'auth_or_captcha' })
})

it('keeps explicit direct-save tasks visible and protects trashed assets even with skipEvaluation', async (t) => {
  const f = await huntFixture(t)
  const manual = f.service.submitExtensionGroup('private', groupPayload('private'))
  await f.service.idle(manual.taskId)
  const assetId = f.service.getTaskDetail(manual.taskId).items[0]!.assetId!
  f.assets.softDelete([assetId])
  const task = await f.service.createAndStart({ mode: 'current_page', skipEvaluation: true })
  f.service.submitExtensionGroup('public', { ...groupPayload('public'), taskId: task.id })
  await f.service.idle(task.id)
  expect(f.assets.isTrashed(assetId)).toBe(true)
  expect(f.service.listTasks()).toMatchObject([{ id: task.id, stats: { review: 1 } }])
  expect(f.emit).toHaveBeenCalledWith({ type: 'task', taskId: task.id })
  expect(f.onExtensionCollected).toHaveBeenCalledTimes(1)
  await f.service.deleteTask(task.id)
  expect(f.emit).toHaveBeenCalledWith({ type: 'deleted', taskId: task.id })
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

it('waits for all nine scores, saves the last slide and keeps the first eight available for rescue', { timeout: 15000 }, async (t) => {
  const f = await huntFixture(t)
  const task = await f.service.createAndStart({ mode: 'current_page', savePolicy: 'single_best', concurrency: 1 })
  let atSecondBatch: ReturnType<typeof f.service.getTaskDetail> | undefined
  f.batch.mockImplementation(async (input) => {
    input.beforeTurn?.()
    const last = input.images.length === 1
    if (last) atSecondBatch = f.service.getTaskDetail(task.id)
    return f.result({
      results: input.images.map(({ assetId }, i) => ({
        ...evaluation, itemId: assetId, matchScore: last ? 0.96 : i === 0 ? 0.85 : 0.72
      }))
    })
  })
  f.service.submitExtensionGroup('best-nine', { ...groupPayload('nine', 9), taskId: task.id })
  await f.service.idle(task.id)
  expect(f.batch.mock.calls.map(([turn]) => turn.images.length)).toEqual([8, 1])
  expect(atSecondBatch?.stats.imported).toBe(0)
  expect(atSecondBatch?.items.slice(0, 8).every((i) => i.state === 'staged' && i.decision === 'accept')).toBe(true)
  const done = f.service.getTaskDetail(task.id)
  expect(done).toMatchObject({
    state: 'completed', savePolicy: 'single_best', config: { savePolicy: 'single_best' },
    stats: { imported: 1, rejected: 8, review: 0 }, groups: [{ state: 'imported' }]
  })
  expect(done.items[8]).toMatchObject({ state: 'imported', score: 0.96, position: 8 })
  expect(done.items[0]).toMatchObject({
    state: 'rejected', score: 0.85, flags: evaluation.flags, analysis: evaluation.analysis,
    reason: expect.stringMatching(/匹配.*单张精选.*#9/)
  })
  await f.service.rescueItems([done.items[0]!.id])
  expect(f.service.getTaskDetail(task.id).stats.imported).toBe(2)
  expect(f.batch).toHaveBeenCalledTimes(2)
})

it('publishes finished single-best groups immediately, excluding risks and breaking ties by position', async (t) => {
  const f = await huntFixture(t)
  const task = await f.service.createAndStart({
    mode: 'current_page', savePolicy: 'single_best', batchSize: 4, concurrency: 1, rejectWatermark: true
  })
  let firstWave: string[] = []
  f.batch.mockImplementation(async (input) => {
    input.beforeTurn?.()
    const second = input.images.length === 2
    if (second) firstWave = f.service.getTaskDetail(task.id).items.map((item) => item.state)
    return f.result({ results: input.images.map(({ assetId }, i) => ({
      ...evaluation, itemId: assetId, matchScore: i === 0 ? 1 : 0.8,
      decision: second ? 'review' : 'accept',
      flags: { ...evaluation.flags, watermark: !second && i === 0, advertisement: !second && i === 3 }
    })) })
  })
  for (const name of ['one', 'two'])
    f.service.submitExtensionGroup(name, { ...groupPayload(name, 3), taskId: task.id })
  await f.service.idle(task.id)
  expect(firstWave).toEqual(['rejected', 'imported', 'rejected', 'staged', 'evaluating', 'evaluating'])
  const done = f.service.getTaskDetail(task.id)
  expect(done.items.map((i) => i.state)).toEqual(['rejected', 'imported', 'rejected', 'rejected', 'review', 'rejected'])
  expect(done.groups.map((g) => g.state)).toEqual(['imported', 'review'])
})

it('keeps at most one library hash match and does not accept rejected or missing evaluations', async (t) => {
  const f = await huntFixture(t)
  const first = f.service.submitExtensionGroup('existing', groupPayload('existing'))
  await f.service.idle(first.taskId)
  const task = await f.service.createAndStart({ mode: 'current_page', savePolicy: 'single_best' })
  // All fixture images have the same hash as the previously saved image.
  f.batch.mockImplementationOnce(async (input) => {
    input.beforeTurn?.()
    return f.result({ results: input.images.slice(0, 7).map(({ assetId }, i) => ({
      ...evaluation, itemId: assetId, matchScore: i === 2 ? 1 : 0.7, decision: i < 4 ? 'accept' : 'reject'
    })) })
  })
  for (const [name, n] of [['reuse', 4], ['none', 2], ['missing', 2]] as const)
    f.service.submitExtensionGroup(name, { ...groupPayload(name, n), taskId: task.id })
  await f.service.idle(task.id)
  const detail = f.service.getTaskDetail(task.id)
  expect(detail.items.map((i) => i.state)).toEqual([
    'rejected', 'rejected', 'imported', 'rejected', 'rejected', 'rejected', 'rejected', 'review'
  ])
  expect(detail.items[2]!.assetId).toBe(f.service.getTaskDetail(first.taskId).items[0]!.assetId)
  expect(f.assets.stats().total).toBe(1)
})

it('keeps a single-best policy snapshot across draft edits, reads and idempotent creates on the v17 schema', async (t) => {
  const f = await huntFixture(t)
  const options = { mode: 'current_page' as const, requestKey: 'policy-snapshot' }
  const task = await f.service.createAndStart(options)
  await f.service.updateTaskConfig(task.id, { savePolicy: 'single_best' })
  await f.service.updateTaskConfig(task.id, { batchSize: 4 })
  expect((await f.service.createAndStart(options)).savePolicy).toBe('single_best')
  expect(f.service.listTasks()[0]).toMatchObject({ savePolicy: 'single_best', config: { savePolicy: 'single_best' } })
  expect(await f.service.updateTaskConfig(task.id, { savePolicy: 'stage_all' })).toMatchObject({
    savePolicy: 'stage_all', config: { savePolicy: 'stage_all' }
  })
})

it('preserves a first-only limit after planning and downloads just position zero from each post', async (t) => {
  const f = await huntFixture(t)
  const limits: number[] = []
  f.provider.fetchGroupByUrl = async ({ pageUrl, provider, limit }) => {
    limits.push(limit)
    const post = groupPayload(new URL(pageUrl).pathname.slice(1), 6)
    return { ...post, pageUrl, provider, items: post.items.reverse() }
  }
  const draft = await f.service.planPrompt({
    prompt: '山', links: ['https://example.com/a', 'https://example.com/b'], perGroupLimit: 1
  })
  expect(draft).toMatchObject({ config: { perGroupLimit: 1 }, plan: { perGroupLimit: 1 }, savePolicy: 'keep_group' })
  await f.service.createAndStart({ taskId: draft.id })
  await f.service.idle(draft.id)
  const result = f.service.getTaskDetail(draft.id)
  expect(limits).toEqual([1, 1])
  expect(result.items.map((i) => i.position)).toEqual([0, 0])
  expect(f.requests).toHaveLength(2)
  expect(f.batch.mock.calls[0]![0].images).toHaveLength(2)
})

it('settles only once on resume after a manual rescue has already filled the post', async (t) => {
  const f = await huntFixture(t)
  const task = await f.service.createAndStart({
    mode: 'current_page', savePolicy: 'stage_all', batchSize: 1, concurrency: 1, turnCap: 1
  })
  f.service.submitExtensionGroup('manual-first', { ...groupPayload('manual-first', 2), taskId: task.id })
  await f.service.idle(task.id)
  const paused = f.service.getTaskDetail(task.id)
  expect(paused).toMatchObject({ state: 'paused', items: [{ state: 'review' }, { state: 'staged' }] })
  await f.service.rescueItems([paused.items[0]!.id])
  await f.service.updateTaskConfig(task.id, { savePolicy: 'single_best', turnCap: 2 })
  f.service.resumeTask(task.id)
  await f.service.idle(task.id)
  expect(f.service.getTaskDetail(task.id)).toMatchObject({
    state: 'completed', stats: { imported: 1, rejected: 1 },
    items: [{ state: 'imported' }, { state: 'rejected', reason: expect.stringContaining('单张精选：本组已有入库素材') }]
  })
})

it('resumes an unfinished single-best post without publishing early or evaluating a saved score again', async (t) => {
  const f = await huntFixture(t)
  const task = await f.service.createAndStart({
    mode: 'current_page', savePolicy: 'single_best', batchSize: 1, concurrency: 1, turnCap: 1
  })
  f.service.submitExtensionGroup('resume-best', { ...groupPayload('resume-best', 2), taskId: task.id })
  await f.service.idle(task.id)
  expect(f.service.getTaskDetail(task.id)).toMatchObject({
    state: 'paused', stats: { imported: 0 }, items: [{ state: 'staged', score: 0.95 }, { state: 'staged', score: null }]
  })
  await f.service.updateTaskConfig(task.id, { turnCap: 2 })
  f.service.resumeTask(task.id)
  await f.service.idle(task.id)
  expect(f.service.getTaskDetail(task.id)).toMatchObject({
    state: 'completed', turnsUsed: 2, items: [{ state: 'imported' }, { state: 'rejected' }]
  })
  expect(f.requests).toHaveLength(2)
})

it('applies the first-only task limit to explicit extension submissions and returns the stored count', async (t) => {
  const f = await huntFixture(t)
  const task = await f.service.createAndStart({ mode: 'current_page', savePolicy: 'single_best', perGroupLimit: 1 })
  const group = groupPayload('first-extension', 3)
  const payload = { ...group, items: group.items.reverse(), taskId: task.id }
  const receipt = f.service.submitExtensionGroup('first-extension', payload)
  await f.service.idle(task.id)
  expect(receipt.itemCount).toBe(1)
  expect(f.service.submitExtensionGroup('first-extension', payload)).toEqual(receipt)
  expect(f.service.getTaskDetail(task.id)).toMatchObject({
    groups: [{ coverage: 'partial', expectedCount: 3 }],
    items: [{ position: 0, state: 'imported' }]
  })
  expect(f.requests).toHaveLength(1)
})

it('leaves the full image quota to XHS and explains the OpenCLI Douyin-only limitation', async (t) => {
  const f = await huntFixture(t)
  const search = vi.spyOn(f.opencli, 'discoverByKeyword').mockImplementation(async ({ provider }) =>
    ['a', 'b', 'c'].map((key) => ({ ...groupPayload(key), provider, mediaKind: 'image' as const }))
  )
  const input = { prompt: '写真', collector: 'opencli', targetGroups: 3, mediaFilter: 'image' } as const
  const task = await f.service.createAndStart({ ...input, platforms: ['xiaohongshu', 'douyin'] })
  await f.service.idle(task.id)
  expect(f.service.getTaskDetail(task.id).groups.map((g) => g.provider)).toEqual(Array(3).fill('xiaohongshu'))
  const second = await f.service.createAndStart({ ...input, platforms: ['douyin'] })
  await f.service.idle(second.id)
  expect(f.service.getTaskDetail(second.id).errorMessage).toBe(
    'OpenCLI 的抖音关键词搜索目前仅支持视频；抓图文请同时勾选小红书，或将采集通道切换为 ego-browser'
  )
  expect(search.mock.calls.map(([arg]) => arg.provider)).toEqual(['xiaohongshu'])
})

it.for(['image', 'video'] as const)('excludes conflicting %s search hits before counting groups and fetching covers', async (filter, t) => {
  const f = await huntFixture(t)
  f.provider.discoverByKeyword = async ({ provider }) => [
    { ...groupPayload('wrong'), provider, mediaKind: filter === 'image' ? 'video' : 'image', coverUrl: 'https://example.com/cover.jpg' },
    { ...groupPayload('mixed'), provider, mediaKind: 'mixed' },
    { ...groupPayload('unknown'), provider }
  ]
  const task = await f.service.createAndStart({ prompt: '山', platforms: ['douyin'], targetGroups: 2, mediaFilter: filter })
  await f.service.idle(task.id)
  expect(f.service.getTaskDetail(task.id).groups.map((g) => g.postKey)).toEqual(['mixed', 'unknown'])
  expect(f.batch.mock.calls.some(([input]) => input.purpose === 'hunt-cover')).toBe(false)
})

it('rejects a video-only link without downloading it and filters mixed details before the group limit', async (t) => {
  const f = await huntFixture(t)
  const fetch = vi.spyOn(f.provider, 'fetchGroupByUrl').mockImplementation(async ({ pageUrl }) => {
    const post = groupPayload('mixed', 2)
    const video = { position: 0, mediaType: 'video' as const, mediaUrl: 'https://example.com/play.mp4' }
    return { ...post, pageUrl, items: pageUrl.endsWith('/mixed') ? [video, post.items[1]!] : [video] }
  })
  const task = await f.service.createAndStart({
    links: ['https://example.com/clip', 'https://example.com/mixed'], mediaFilter: 'image', perGroupLimit: 1
  })
  await f.service.idle(task.id)
  expect(f.service.getTaskDetail(task.id)).toMatchObject({
    state: 'completed',
    groups: [{ state: 'rejected', errorMessage: '该作品仅含视频，已按仅图片过滤' }, { state: 'imported', coverage: 'partial' }],
    items: [{ position: 1, mediaType: 'image' }]
  })
  expect(fetch.mock.calls.map(([arg]) => arg.mediaFilter)).toEqual(['image', 'image'])
  expect(f.requests).toHaveLength(1)
  expect(f.extractVideo).not.toHaveBeenCalled()
})

it.for([{ targetGroups: 1 }, { maxTotalItems: 1 }])('retains task-wide caps after truncating extension posts (%o)', async (cap, t) => {
  const f = await huntFixture(t)
  const task = await f.service.createAndStart({ mode: 'current_page', perGroupLimit: 1, ...cap })
  const submit = (id: string) => f.service.submitExtensionGroup(id, {
    ...groupPayload(id, 3), taskId: task.id, expectedCount: 7, coverage: 'partial'
  })
  expect(submit('allowed').itemCount).toBe(1)
  await f.service.idle(task.id)
  expect(() => submit('over-limit')).toThrow('组图超过当前任务上限')
  expect(f.service.getTaskDetail(task.id).groups).toMatchObject([{ expectedCount: 7, coverage: 'partial' }])
})

it('also respects the target task media filter for extension batches before applying the first-only limit', async (t) => {
  const f = await huntFixture(t)
  const { id: taskId } = await f.service.createAndStart({ mode: 'current_page', perGroupLimit: 1, mediaFilter: 'image' })
  const clip = { position: 0, mediaType: 'video' as const, mediaUrl: 'https://example.com/video.mp4' }
  const mixed = groupPayload('extension-mixed', 2)
  const receipt = f.service.submitExtensionGroup('mix', { ...mixed, taskId, items: [clip, mixed.items[1]!] })
  await f.service.idle(taskId)
  expect(receipt.itemCount).toBe(1)
  const empty = f.service.submitExtensionGroup('clip', { ...groupPayload('extension-clip'), taskId, items: [clip] })
  await f.service.idle(taskId)
  expect(empty.itemCount).toBe(0)
  expect(f.service.getTaskDetail(taskId)).toMatchObject({
    state: 'completed',
    groups: [{ coverage: 'partial', expectedCount: 2 }, { state: 'rejected', errorMessage: '该作品仅含视频，已按仅图片过滤' }],
    items: [{ position: 1, mediaType: 'image' }]
  })
  expect(f.requests).toHaveLength(1)
  expect(f.extractVideo).not.toHaveBeenCalled()
})

it('moves only the active group folder, applies it to later rescues and protects overrides from task assignment', async (t) => {
  const f = await huntFixture(t)
  const [a, b, c] = ['春', '夏', '秋'].map((name) => f.folders.create(name).id) as [string, string, string]
  const task = await f.service.createAndStart({
    mode: 'current_page', folderId: a, savePolicy: 'stage_all', dedupeAcrossTasks: false
  })
  const first = f.service.submitExtensionGroup('first', {
    ...groupPayload('first'), taskId: task.id,
    items: [...groupPayload('first').items, { position: 1, mediaType: 'video', mediaUrl: f.origin + '/clip.mp4' }]
  })
  await f.service.idle(task.id)
  f.service.submitExtensionGroup('second', {
    ...groupPayload('second'), taskId: task.id,
    items: [{ position: 0, mediaType: 'video', mediaUrl: f.origin + '/clip.webm' }]
  })
  await f.service.idle(task.id)
  const detail = () => f.service.getTaskDetail(task.id)
  const assets = (folderId: string) => f.assets.list({ folderId }).items.map((item) => item.id).sort()
  const groupItems = detail().items.filter((item) => item.groupId === first.groupId)
  const other = detail().items.find((item) => item.groupId !== first.groupId)!
  const asset = (id: string) => detail().items.find((item) => item.id === id)!.assetId!
  await f.service.rescueItems([groupItems[0]!.id, other.id])
  const firstId = asset(groupItems[0]!.id)
  const otherId = asset(other.id)
  expect(assets(a)).toEqual([firstId, otherId].sort())
  expect(f.service.assignGroupFolder(first.groupId, { mode: 'folder', folderId: b })).toEqual([firstId])
  expect(assets(a)).toEqual([otherId])
  expect(assets(b)).toEqual([firstId])
  expect(detail().checkpoint?.requests?.first).toBe(first.groupId)
  await f.service.rescueItems([groupItems[1]!.id])
  const moved = [firstId, asset(groupItems[1]!.id)].sort()
  expect(assets(b)).toEqual(moved)
  expect(f.service.assignTaskFolder(task.id, c)).toBe(1)
  expect(assets(c)).toEqual([otherId])
  expect(assets(b)).toEqual(moved)
  expect(() => f.service.assignGroupFolder(first.groupId, { mode: 'folder', folderId: 'missing' })).toThrow('文件夹已不存在')
  expect(detail().checkpoint?.groupFolders?.[first.groupId]).toBe(b)
  f.service.assignGroupFolder(first.groupId, { mode: 'none' })
  expect(assets(b)).toEqual([])
  expect(detail().checkpoint?.groupFolders?.[first.groupId]).toBeNull()
  expect(f.service.assignTaskFolder(task.id, c)).toBe(0)
  f.service.assignGroupFolder(first.groupId, { mode: 'inherit' })
  expect(detail().checkpoint?.groupFolders).not.toHaveProperty(first.groupId)
  expect(assets(c)).toEqual([...moved, otherId].sort())
  f.assets.softDelete([firstId])
  expect(f.service.assignGroupFolder(first.groupId, { mode: 'none' })).toEqual([asset(groupItems[1]!.id)])
})

it('retains a shared asset in the old group folder until the last group moves away', async (t) => {
  const f = await huntFixture(t)
  const a = f.folders.create('春').id
  const b = f.folders.create('秋').id
  const task = await f.service.createAndStart({ mode: 'current_page', folderId: a })
  for (const key of ['one', 'two']) {
    f.service.submitExtensionGroup(key, { ...groupPayload(key), taskId: task.id })
    await f.service.idle(task.id)
  }
  const { groups, activeAssetIds } = f.service.getTaskDetail(task.id)
  expect(activeAssetIds).toHaveLength(1)
  expect(f.service.assignGroupFolder(groups[0]!.id, { mode: 'folder', folderId: b })).toEqual(activeAssetIds)
  expect(f.assets.list({ folderId: a }).total).toBe(1)
  f.service.assignGroupFolder(groups[1]!.id, { mode: 'none' })
  expect(f.assets.list({ folderId: a }).total).toBe(0)
  expect(f.assets.list({ folderId: b }).total).toBe(1)
})

it('moves an automatic child with its group folder without cycles or lost memberships', async (t) => {
  const f = await huntFixture(t)
  const a = f.folders.create('春').id
  const b = f.folders.create('秋').id
  const task = await f.service.createAndStart({ mode: 'current_page', folderId: a, createGroupSubfolders: true })
  const { groupId } = f.service.submitExtensionGroup('child', { ...groupPayload('child'), taskId: task.id })
  await f.service.idle(task.id)
  const detail = () => f.service.getTaskDetail(task.id)
  const child = detail().groups[0]!.folderId!
  const parent = () => f.db.prepare('SELECT parent_id FROM folders WHERE id=?').get(child)?.parent_id
  expect(parent()).toBe(a)
  f.service.assignGroupFolder(groupId, { mode: 'folder', folderId: b })
  expect(parent()).toBe(b)
  expect(detail().groups[0]!.folderId).toBe(child)
  expect(f.assets.list({ folderId: child }).total).toBe(1)
  expect(() => f.service.assignGroupFolder(groupId, { mode: 'folder', folderId: child })).toThrow()
  expect(detail().checkpoint?.groupFolders?.[groupId]).toBe(b)
  f.service.assignGroupFolder(groupId, { mode: 'none' })
  expect(parent()).toBeNull()
  expect(f.assets.list({ folderId: child }).total).toBe(1)
})

it('validates the group folder contract and never falls through to the task default after deletion', async (t) => {
  expect(huntGroupFolderSchema.safeParse({ groupId: 'g', mode: 'folder' }).success).toBe(false)
  expect(huntGroupFolderSchema.safeParse({ groupId: 'g', mode: 'inherit', extra: true }).success).toBe(false)
  const f = await huntFixture(t)
  const folderId = f.folders.create('默认').id
  const removed = f.folders.create('临时').id
  const task = await f.service.createAndStart({ mode: 'current_page', folderId, savePolicy: 'stage_all' })
  const { groupId } = f.service.submitExtensionGroup('deleted', { ...groupPayload('deleted'), taskId: task.id })
  await f.service.idle(task.id)
  expect(f.service.assignGroupFolder(groupId, { mode: 'folder', folderId: removed })).toEqual([])
  f.folders.remove(removed)
  await f.service.approveGroup(groupId)
  expect(f.service.getTaskDetail(task.id).stats.imported).toBe(1)
  expect(f.assets.list({ folderId }).total).toBe(0)
  expect(f.service.assignTaskFolder(task.id, folderId)).toBe(0)
})

it('locks group deletion during collection and preserves gallery folders when only removing a group', async (t) => {
  const f = await huntFixture(t)
  const folderId = f.folders.create('保留').id
  const task = await f.service.createAndStart({ mode: 'current_page' })
  const { groupId } = f.service.submitExtensionGroup('saved', { ...groupPayload('saved'), taskId: task.id })
  await expect(f.service.deleteGroup(groupId, true)).rejects.toMatchObject({ code: 'HUNT_GROUP_LOCKED' })
  await f.service.idle(task.id)
  const [id] = f.service.assignGroupFolder(groupId, { mode: 'folder', folderId })
  expect(id).toBeTruthy()
  f.emit.mockClear()
  expect(await f.service.deleteGroup(groupId)).toEqual({ taskId: task.id, trashedAssetIds: [] })
  expect(f.assets.list({ folderId }).items.map((a) => a.id)).toEqual([id])
  const detail = f.service.getTaskDetail(task.id)
  expect(detail.groups).toEqual([])
  expect(detail.items).toEqual([])
  expect(detail.checkpoint?.requests).not.toHaveProperty('saved')
  expect(detail.checkpoint?.groupFolders).not.toHaveProperty(groupId)
  expect(f.emit.mock.calls).toEqual([[{ type: 'task', taskId: task.id }]])
})

it('deletes a rejected group with all cover and media files and excludes its original and URL keys after task deletion', async (t) => {
  const f = await huntFixture(t)
  const posts = ['old', 'next', 'fresh'].map((key) => ({
    postKey: key, provider: 'xiaohongshu' as const, pageUrl: 'https://www.xiaohongshu.com/explore/' + key,
    title: key, coverage: 'unknown' as const, coverUrl: f.origin + '/cover.png'
  }))
  vi.spyOn(f.provider, 'discoverByKeyword').mockResolvedValue(posts)
  posts[0]!.postKey = 'alias'
  const input = { prompt: '山', platforms: ['xiaohongshu' as const], targetGroups: 1, savePolicy: 'stage_all' as const }
  const task = await f.service.createAndStart(input)
  await f.service.idle(task.id)
  const { groups, items } = f.service.getTaskDetail(task.id)
  expect(items.map((i) => i.role)).toEqual(['cover', 'media'])
  f.service.rejectItems(items.filter((i) => i.role === 'media').map((i) => i.id))
  const paths = items.flatMap((i) => [i.cacheKey, i.previewCacheKey].map((key) => join(f.library.cache, 'hunt-staging', task.id, key!)))
  for (const path of paths) expect((await stat(path)).isFile()).toBe(true)
  await f.service.deleteGroup(groups[0]!.id)
  for (const path of paths) await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' })
  const keys = ['xiaohongshu:alias', 'xiaohongshu:old']
  expect(f.service.getTaskDetail(task.id).checkpoint?.excludedPostKeys).toEqual(keys)
  const saved = f.db.prepare("SELECT value FROM settings WHERE key='hunt.excluded_posts'").get()
  expect(JSON.parse(String(saved?.value))).toEqual(keys)
  posts[0]!.postKey = 'changed-alias'
  const more = f.service.continueMoreGroups(task.id)
  await f.service.idle(more.id)
  expect(f.service.getTaskDetail(more.id).groups.map((g) => g.postKey)).toEqual(['next'])
  await f.service.deleteTask(task.id)
  const later = await f.service.createAndStart(input)
  await f.service.idle(later.id)
  expect(f.service.getTaskDetail(later.id).groups.map((g) => g.postKey)).toEqual(['fresh'])
})

it('never rediscovers a deleted link when resuming with cross-task deduplication off', async (t) => {
  const f = await huntFixture(t)
  const task = await f.service.createAndStart({
    prompt: '山', links: ['https://example.com/remove', 'https://example.com/keep'], turnCap: 1, dedupeAcrossTasks: false
  })
  await f.service.idle(task.id)
  const before = f.service.getTaskDetail(task.id)
  expect(before.state).toBe('paused')
  await f.service.deleteGroup(before.groups[0]!.id)
  await f.service.updateTaskConfig(task.id, { turnCap: 5 })
  await f.service.resumeTask(task.id)
  await f.service.idle(task.id)
  expect(f.service.getTaskDetail(task.id).groups.map((g) => g.pageUrl)).toEqual(['https://example.com/keep'])
})

it('trashes only active assets exclusive to the deleted group across tasks, with atomic rollback', async (t) => {
  const f = await huntFixture(t)
  const shared = f.service.submitExtensionGroup('shared', groupPayload('shared'))
  await f.service.idle(shared.taskId)
  const task = await f.service.createAndStart({ mode: 'current_page' })
  const { groupId } = f.service.submitExtensionGroup('mixed', {
    ...groupPayload('mixed'), taskId: task.id, items: [
      ...groupPayload('mixed').items,
      { position: 1, mediaType: 'video', mediaUrl: f.origin + '/clip.mp4' },
      { position: 2, mediaType: 'video', mediaUrl: f.origin + '/clip.webm' }
    ]
  })
  await f.service.idle(task.id)
  const [image, unique, old] = f.service.getTaskDetail(task.id).items.map((i) => i.assetId!)
  expect(image).toBe(f.service.getTaskDetail(shared.taskId).items[0]!.assetId)
  f.assets.softDelete([old!])
  f.db.exec("CREATE TEMP TRIGGER fail_delete BEFORE DELETE ON hunt_groups BEGIN SELECT RAISE(ABORT, 'rollback'); END")
  await expect(f.service.deleteGroup(groupId, true)).rejects.toThrow('rollback')
  expect(f.assets.isTrashed(unique!)).toBe(false)
  expect(f.service.getTaskDetail(task.id).checkpoint?.excludedPostKeys).toBeUndefined()
  expect(f.db.prepare("SELECT value FROM settings WHERE key='hunt.excluded_posts'").get()).toBeUndefined()
  f.db.exec('DROP TRIGGER fail_delete')
  expect(await f.service.deleteGroup(groupId, true)).toEqual({ taskId: task.id, trashedAssetIds: [unique] })
  expect(f.assets.isTrashed(unique!)).toBe(true)
  expect(f.assets.isTrashed(image!)).toBe(false)
})

it('keeps the latest 2000 distinct exclusions and consults non-draft checkpoints after settings rotation', async (t) => {
  const f = await huntFixture(t)
  const { groupId, taskId } = f.service.submitExtensionGroup('rotate', {
    ...groupPayload('rotate'), provider: 'xiaohongshu', pageUrl: 'https://www.xiaohongshu.com/explore/canonical'
  })
  await f.service.idle(taskId)
  expect(huntDeleteGroupSchema.parse({ groupId })).toEqual({ groupId, trashAssets: false })
  expect(huntDeleteGroupSchema.safeParse({ groupId, trashAssets: 'true' }).success).toBe(false)
  expect(huntDeleteGroupSchema.safeParse({ groupId, extra: true }).success).toBe(false)
  const old = Array.from({ length: 2000 }, (_, i) => 'web:' + i)
  old[10] = 'xiaohongshu:rotate'
  f.db.prepare("INSERT INTO settings(key,value,updated_at) VALUES('hunt.excluded_posts',?,datetime('now'))").run(JSON.stringify(old))
  await f.service.deleteGroup(groupId)
  const saved = f.db.prepare("SELECT value FROM settings WHERE key='hunt.excluded_posts'").get()
  const keys = JSON.parse(String(saved?.value)) as string[]
  expect(keys).toHaveLength(2000)
  expect(new Set(keys).size).toBe(2000)
  expect(keys[0]).toBe('web:1')
  expect(keys.slice(-2)).toEqual(['xiaohongshu:rotate', 'xiaohongshu:canonical'])
  f.db.prepare("UPDATE settings SET value='[]' WHERE key='hunt.excluded_posts'").run()
  vi.spyOn(f.provider, 'discoverByKeyword').mockImplementation(async ({ provider }) =>
    ['rotate', 'valid'].map((postKey) => ({
      provider, postKey, title: postKey, coverage: 'unknown' as const,
      pageUrl: 'https://www.xiaohongshu.com/explore/' + postKey
    })))
  const next = await f.service.createAndStart({ prompt: '山', platforms: ['xiaohongshu'], targetGroups: 1 })
  await f.service.idle(next.id)
  expect(f.service.getTaskDetail(next.id).groups.map((group) => group.postKey)).toEqual(['valid'])
})
