import { join } from 'node:path'
import { readFile, unlink, writeFile } from 'node:fs/promises'
import sharp from 'sharp'
import { expect, it, vi } from 'vitest'
import { AssetSourceRepository } from '../../database/repositories/AssetSourceRepository'
import { EmbeddingQueue } from '../embeddings/EmbeddingQueue'
import type { EmbeddingWorkerClient } from '../embeddings/EmbeddingWorkerClient'
import * as hashes from '../duplicates/PerceptualHashService'
import { groupPayload, visualHuntFixture } from './huntFixture'
import type { HuntInput } from '@shared/types/domain'

type Fixture = Awaited<ReturnType<typeof visualHuntFixture>>

async function submit(f: Fixture, config: HuntInput = {}, images = [f.jpeg]) {
  const task = await f.service.createAndStart({ mode: 'current_page', ...config })
  images.forEach((image, i) => f.media.set('/near/' + i + '.jpg', image))
  f.service.submitExtensionGroup('near', { ...groupPayload('near', images.length), taskId: task.id })
  await f.service.idle(task.id)
  return f.service.getTaskDetail(task.id)
}

it.for(['smart_pick', 'stage_all', 'keep_group', 'single_best'] as const)(
  'skips recompressed and watermarked variants under %s and keeps the source intact until explicit rescue',
  async (savePolicy, t) => {
    const f = await visualHuntFixture(t)
    const { id, path } = await f.seed()
    const sources = new AssetSourceRepository(f.db)
    sources.add(id, { pageUrl: 'https://example.com/original', imageUrl: 'https://example.com/original.png',
      pageTitle: '原始来源', siteName: 'web', altText: '', collectedAt: new Date().toISOString(), extensionVersion: 'test' })
    const snapshot = () => ({
      asset: f.db.prepare('SELECT * FROM assets WHERE id=?').get(id),
      sources: f.db.prepare('SELECT * FROM asset_sources WHERE asset_id=?').all(id)
    })
    const before = snapshot(), bytes = await readFile(path)
    const watermark = Buffer.from('<svg width="26" height="10" xmlns="http://www.w3.org/2000/svg"><path d="M1 9V1L6 7L11 1V9 M16 1V9H24V1" stroke="white" fill="none"/></svg>')
    const marked = await sharp(f.original).composite([{ input: watermark, gravity: 'southeast' }]).jpeg().toBuffer()
    const indexRead = vi.spyOn(f.duplicates, 'indexedImages')
    const vectors = vi.spyOn(f.embeddings, 'getCompletedVectors')
    const outside: boolean[] = []
    f.visual.embed.mockImplementation(async (preview) => {
      outside.push(!f.db.isTransaction && preview.endsWith('.preview.jpg'))
      return Float32Array.of(1, 0, 0, 0)
    })
    const detail = await submit(f, { savePolicy }, [f.jpeg, marked])
    expect(detail).toMatchObject({ state: 'completed', turnsUsed: 0 })
    expect(f.batch).not.toHaveBeenCalled()
    expect(indexRead).toHaveBeenCalledTimes(1)
    expect(vectors).toHaveBeenCalledExactlyOnceWith([id])
    expect(outside).toEqual([true, true])
    const review = savePolicy === 'stage_all'
    expect(detail.groups[0]?.state).toBe(review ? 'review' : 'rejected')
    const skipped = detail.checkpoint?.localPrefilter?.skipped
    expect(Object.keys(skipped!)).toHaveLength(2)
    expect(detail.checkpoint?.localPrefilter?.policyVersion).toBeTruthy()
    for (const item of detail.items) {
      expect(item).toMatchObject({ state: review ? 'review' : 'rejected', decision: review ? 'review' : 'reject',
        reason: '本地视觉去重：与库中已有素材高度相似，已省去 AI 识别', assetId: null, sourceId: null, analysis: null })
      expect(await f.service.previewPath(item.id)).toBeTruthy()
      expect(skipped?.[item.id]).toEqual({ kind: 'near_duplicate', matchedAssetId: id })
    }
    expect(snapshot()).toEqual(before)
    expect(await readFile(path)).toEqual(bytes)
    f.service.submitExtensionGroup('near', { ...groupPayload('near', 2), taskId: detail.id })
    await f.service.idle(detail.id)
    expect(f.visual.embed).toHaveBeenCalledTimes(2)
    const item = detail.items[0]!
    await f.service.rescueItems([item.id])
    const rescued = f.service.getTaskDetail(detail.id)
    expect(rescued.items[0]?.state).toBe('imported')
    expect(rescued.items[0]?.assetId).not.toBe(id)
    expect(rescued.checkpoint?.localPrefilter?.skipped).toEqual(skipped)
    expect(snapshot()).toEqual(before)
  }
)

it.for(['higher-resolution', 'different-pose', 'weak-visual', 'aspect', 'missing-vector', 'not-ready',
  'inference-error', 'trashed-mid-flight', 'disabled', 'dedupe-disabled', 'no-neighbors'] as const)(
  'sends a candidate to the evaluator under %s', async (condition, t) => {
    const f = await visualHuntFixture(t)
    const seed = await f.seed(condition === 'missing-vector' ? [] : [1, 0, 0, 0])
    let image = f.jpeg
    if (condition === 'higher-resolution') image = await sharp(f.original).resize(800, 600).jpeg().toBuffer()
    if (condition === 'different-pose') {
      image = await sharp(f.original).extend({ right: 12, background: '#333' }).resize(380, 285).jpeg().toBuffer()
    }
    if (condition === 'weak-visual') f.visual.embed.mockResolvedValue(Float32Array.of(0.97, 0.2431, 0, 0))
    if (condition === 'aspect') image = await sharp(f.original).resize(390, 300, { fit: 'fill' }).jpeg().toBuffer()
    if (condition === 'no-neighbors') image = await sharp(f.original).negate().jpeg().toBuffer()
    if (condition === 'not-ready') f.visual.ready.mockReturnValue(false)
    if (condition === 'inference-error') f.visual.embed.mockRejectedValue(Error('ONNX unavailable'))
    if (condition === 'trashed-mid-flight') f.visual.embed.mockImplementation(async () => {
      f.assets.softDelete([seed.id])
      return Float32Array.of(1, 0, 0, 0)
    })
    const path = join(f.library.root, 'variant.jpg')
    await writeFile(path, image)
    const hash = await hashes.computePerceptualHash(path)
    const distance = hashes.perceptualHashDistance(hash, seed.pHash)
    if (condition === 'different-pose') expect(distance).toBeGreaterThan(2)
    else if (condition === 'no-neighbors') {
      const keys = new Set(hashes.perceptualHashLshKeys(seed.pHash))
      expect(hashes.perceptualHashLshKeys(hash).some((key) => keys.has(key))).toBe(false)
    } else expect(distance).toBeLessThanOrEqual(2)
    const compute = vi.spyOn(hashes, 'computePerceptualHash')
    t.onTestFinished(() => { compute.mockRestore() })
    const detail = await submit(f, { localPrefilter: condition !== 'disabled', dedupeAcrossTasks: condition !== 'dedupe-disabled' }, [image])
    expect(detail).toMatchObject({ state: 'completed', turnsUsed: 1, stats: { imported: 1 } })
    expect(detail.checkpoint?.localPrefilter).toBeUndefined()
    expect(f.batch).toHaveBeenCalledTimes(1)
    const bypass = ['not-ready', 'disabled', 'dedupe-disabled'].includes(condition)
    expect(compute).toHaveBeenCalledTimes(bypass ? 0 : 1)
    expect(f.visual.embed).toHaveBeenCalledTimes(bypass || ['missing-vector', 'no-neighbors'].includes(condition) ? 0 : 1)
  }
)

it('loads just the nearest 20 valid, active hashes and ignores invalid and obsolete index rows', async (t) => {
  const f = await visualHuntFixture(t)
  const { id } = await f.seed()
  const row = f.embeddings.getCandidate(id)!
  const path = join(f.library.root, 'variant.jpg')
  await writeFile(path, f.jpeg)
  const pHash = await hashes.computePerceptualHash(path)
  const insert = f.db.prepare(`INSERT INTO assets
    (id,filename,original_filename,path,mime_type,extension,width,height,size,hash,created_at,updated_at,imported_at)
    SELECT ?,filename,original_filename,path || ?,mime_type,extension,width,height,size,hash,created_at,updated_at,imported_at FROM assets WHERE id=?`)
  for (let i = 0; i < 25; i++) {
    const copy = 'copy-' + i
    insert.run(copy, copy, id)
    const hash = (BigInt('0x' + pHash) ^ ((1n << BigInt(i + 1)) - 1n)).toString(16).padStart(16, '0')
    f.duplicates.savePerceptualHash(copy, row.hash + ':' + row.size, i === 24 ? 'z'.repeat(16) : hash)
  }
  f.assets.softDelete(['copy-0'])
  f.db.prepare("UPDATE assets SET mime_type='video/mp4' WHERE id='copy-1'").run()
  f.db.prepare("UPDATE asset_perceptual_hashes SET version='old' WHERE asset_id='copy-2'").run()
  const vectors = vi.spyOn(f.embeddings, 'getCompletedVectors')
  await submit(f)
  const ids = vectors.mock.calls[0]![0]
  expect(ids).toHaveLength(20)
  expect(ids).toContain(id)
  expect(ids.filter((v) => ['copy-0','copy-1','copy-2','copy-22','copy-23','copy-24'].includes(v))).toEqual([])
})

it.for(['smart_pick', 'stage_all', 'keep_group', 'single_best'] as const)(
  'prioritizes by the best individual reference with stable ties and complete groups for %s', async (savePolicy, t) => {
    const f = await visualHuntFixture(t)
    const a = await f.seed(), b = await f.seed([0, 1, 0, 0])
    const removed = await f.seed(), missing = await f.seed()
    f.assets.softDelete([removed.id])
    await unlink(missing.path)
    const task = await f.service.createAndStart({ mode: 'current_page', savePolicy, batchSize: 2, concurrency: 1, dedupeAcrossTasks: false })
    await f.service.updateTaskConfig(task.id, { referenceAssetIds: [a.id, removed.id, missing.id, b.id] })
    f.visual.ensure.mockRejectedValue(new Error('index paused'))
    f.visual.embed.mockResolvedValueOnce(Float32Array.of(1, 1, 0, 0))
      .mockResolvedValueOnce(Float32Array.of(0, 0, 0, 1))
      .mockResolvedValueOnce(Float32Array.of(0, 1, 0, 0))
      .mockRejectedValueOnce(new Error('no vector'))
      .mockResolvedValueOnce(Float32Array.of(1, 1, 0, 0))
      .mockResolvedValueOnce(Float32Array.of(0, 0, 1, 0))
    for (const name of ['A', 'B', 'C']) {
      const group = groupPayload(name, 2)
      const items = name === 'B' ? [{ position: 0, mediaType: 'video' as const, mediaUrl: f.origin + '/clip.mp4' }, group.items[1]!] : group.items
      f.service.submitExtensionGroup(name, { ...group, items, taskId: task.id })
    }
    await f.service.idle(task.id)
    const detail = f.service.getTaskDetail(task.id)
    expect(detail).toMatchObject({ state: 'completed', turnsUsed: 3 })
    expect(f.visual.ensure.mock.calls.map(([id]) => id)).toEqual([a.id, b.id])
    expect(f.visual.embed).toHaveBeenCalledTimes(6)
    const order = f.batch.mock.calls.flatMap(([batch]) => batch.images.map((image) => detail.items.findIndex((i) => i.id === image.assetId)))
    expect(order).toEqual(savePolicy === 'single_best' ? [2, 3, 0, 1, 4, 5] : [2, 0, 4, 1, 5, 3])
    expect(detail.items[2]?.mediaType).toBe('video')
    expect(detail.items.every((item) => item.decision !== null)).toBe(true)
    expect(detail.checkpoint?.localPrefilter).toBeUndefined()
  }
)

it('never deduplicates a GIF or a video poster, and embeds each only once for reference ranking', async (t) => {
  const f = await visualHuntFixture(t)
  const { id } = await f.seed()
  const task = await f.service.createAndStart({ mode: 'current_page', savePolicy: 'stage_all' })
  await f.service.updateTaskConfig(task.id, { referenceAssetIds: [id] })
  f.media.set('/animated.gif', await sharp(f.original).gif().toBuffer())
  f.media.set('/near.jpg', f.jpeg)
  const compute = vi.spyOn(hashes, 'computePerceptualHash')
  t.onTestFinished(() => { compute.mockRestore() })
  f.visual.embed.mockResolvedValueOnce(Float32Array.of(0, 0, 1, 0))
  f.service.submitExtensionGroup('mixed', { ...groupPayload('mixed'), taskId: task.id, items: [
    { position: 0, mediaType: 'image', mediaUrl: f.origin + '/animated.gif' },
    { position: 1, mediaType: 'video', mediaUrl: f.origin + '/clip.webm' },
    { position: 2, mediaType: 'image', mediaUrl: f.origin + '/near.jpg' }
  ] })
  await f.service.idle(task.id)
  const { items } = f.service.getTaskDetail(task.id)
  expect(compute).toHaveBeenCalledTimes(1)
  expect(f.visual.embed).toHaveBeenCalledTimes(3)
  expect(f.batch.mock.calls[0]?.[0].images.map((image) => image.assetId)).toEqual([items[1]!.id, items[0]!.id])
  expect(items[2]?.reason).toContain('本地视觉去重')
})

it('uses available vectors without resuming a paused index and sends unranked items too', async (t) => {
  const f = await visualHuntFixture(t)
  const indexed = await f.seed(), missing = await f.seed([])
  const worker = { embed: vi.fn() }
  const queue = new EmbeddingQueue(f.embeddings, worker as unknown as EmbeddingWorkerClient, () => {})
  queue.pause()
  f.visual.ensure.mockImplementation((id, signal) => queue.ensure(id, signal))
  f.visual.embed.mockRejectedValueOnce(Error('missing vector'))
  const task = await f.service.createAndStart({ mode: 'current_page', dedupeAcrossTasks: false })
  await f.service.updateTaskConfig(task.id, { referenceAssetIds: [indexed.id, missing.id] })
  f.service.submitExtensionGroup('paused', { ...groupPayload('paused', 2), taskId: task.id })
  await f.service.idle(task.id)
  const detail = f.service.getTaskDetail(task.id)
  expect(detail).toMatchObject({ state: 'completed', turnsUsed: 1 })
  expect(f.batch.mock.calls[0]![0].images.map((i) => i.assetId)).toEqual([detail.items[1]!.id, detail.items[0]!.id])
  expect(queue.isPaused()).toBe(true)
  expect(worker.embed).not.toHaveBeenCalled()
})

it('drops timed-out, paused and aborted reference waits without losing the foreground job', async (t) => {
  const f = await visualHuntFixture(t)
  const a = await f.seed([]), b = await f.seed([])
  let finish!: () => void
  const embed = vi.fn(async (_path: string, _signal?: AbortSignal) => {
    await new Promise<void>((resolve) => { finish = resolve })
    return { vector: Float32Array.of(1, 0, 0, 0), inferenceMs: 1 }
  })
  const queue = new EmbeddingQueue(f.embeddings, { embed } as unknown as EmbeddingWorkerClient, () => {})
  const foreground = queue.ensure(a.id)
  await vi.waitFor(() => expect(embed).toHaveBeenCalledTimes(1))
  await expect(queue.ensure(b.id, new AbortController().signal, 30)).rejects.toMatchObject({ name: 'TimeoutError' })
  const controller = new AbortController()
  const waiting = queue.ensure(a.id, controller.signal)
  controller.abort()
  await expect(waiting).rejects.toMatchObject({ name: 'AbortError' })
  finish()
  await foreground
  expect(f.embeddings.getCandidate(a.id)?.status).toBe('completed')
  const running = queue.ensure(b.id, new AbortController().signal)
  await vi.waitFor(() => expect(embed).toHaveBeenCalledTimes(2))
  queue.pause()
  await expect(running).rejects.toMatchObject({ name: 'AbortError' })
  expect(embed.mock.calls[1]![1]?.aborted).toBe(true)
  finish()
  await new Promise<void>((resolve) => setImmediate(resolve))
  expect(f.embeddings.getCandidate(b.id)?.status).toBeNull()
  expect(queue.isPaused()).toBe(true)
})
