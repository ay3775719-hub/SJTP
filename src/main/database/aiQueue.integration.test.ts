import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import sharp from 'sharp'
import { DatabaseService } from './DatabaseService'
import { AssetRepository } from './repositories/AssetRepository'
import { AIAnalysisRepository } from './repositories/AIAnalysisRepository'
import { ensureLibrary } from '../services/filesystem/LibraryPaths'
import { AssetImporter } from '../services/assets/AssetImporter'
import { AIAnalysisQueue } from '../services/ai/AIAnalysisQueue'
import { normalizeAIAnalysis } from '../services/ai/normalizeAIAnalysis'
import type { AIProvider, AnalyzeImageBatchResult, AnalyzeImageInput, AnalyzeOptions } from '../services/ai/AIProvider'
import type { RawAIAnalysisResult } from '@shared/schemas/ai'
import type { AIJobProviderSnapshot } from '@shared/types/domain'

const cleanup: string[] = []
const databases: DatabaseService[] = []
const snapshot: AIJobProviderSnapshot = { providerId: 'ollama', modelId: 'test-model', baseUrl: 'http://localhost:11434' }
const codexSnapshot: AIJobProviderSnapshot = { providerId: 'codex-chatgpt', modelId: 'test-model', baseUrl: '' }
const rawResult: RawAIAnalysisResult = {
  primaryObject: { value: '背包', normalizedValue: 'backpack', confidence: .9 },
  primaryScene: { value: '户外', normalizedValue: 'outdoor', confidence: .9 },
  primaryStyle: { value: '产品摄影', normalizedValue: 'product_photography', confidence: .9 },
  description: '户外背包产品图片。'
}

afterEach(async () => {
  vi.useRealTimers()
  databases.splice(0).forEach((database) => database.close())
  await Promise.all(cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})

describe('persistent AI analysis queue', () => {
  it('bounds concurrency and persists completed provider results', async () => {
    const { ids, database, assets, provider, repository, queue } = await createQueueFixture(5)
    queue.setConcurrency(2); queue.enqueue(ids, snapshot)
    await waitFor(() => queue.status().completed === ids.length, 8_000)
    expect(provider.maximumActive).toBe(2)
    expect(queue.status()).toMatchObject({ queued: 0, analyzing: 0, completed: 5, failed: 0 })
    const persisted = database.db.prepare('SELECT provider_id,model_id,provider_config_json FROM ai_analysis_jobs LIMIT 1').get() as unknown as { provider_id: string; model_id: string; provider_config_json: string }
    expect(persisted).toMatchObject({ provider_id: 'ollama', model_id: 'test-model' })
    expect(JSON.parse(persisted.provider_config_json)).toEqual(snapshot)
    expect(ids.every((id) => assets.get(id)?.ai?.status === 'completed')).toBe(true)
    expect(repository.suggestions()).toContainEqual({ type: 'object', field: 'aiObject', value: '背包', normalizedValue: 'backpack', assetCount: 5 })
  }, 20_000)

  it('filters trashed and missing jobs, then cancels them on restart', async () => {
    const { ids: [trashed, interrupted, missing, live], database, assets, repository } = await createQueueFixture(4)
    repository.enqueue([live!], snapshot)
    repository.enqueue([trashed!, interrupted!, missing!], codexSnapshot)
    repository.markAnalyzing(interrupted!)
    assets.softDelete([trashed!, interrupted!])
    database.db.exec('PRAGMA foreign_keys = OFF')
    database.db.prepare('DELETE FROM assets WHERE id = ?').run(missing!)
    database.db.exec('PRAGMA foreign_keys = ON')

    expect(repository.queuedJobs().map((job) => job.assetId)).toEqual([live])
    expect(repository.queueStatus(false)).toMatchObject({ queued: 1, analyzing: 0, providerId: 'ollama' })
    assets.softDelete([live!])
    repository.saveQueuePause(true, 'restart_checkpoint', 'codex-chatgpt')
    expect(repository.queueStatus(true, 'restart_checkpoint')).toMatchObject({
      queued: 0, analyzing: 0, paused: false, pauseReason: null, providerId: null
    })

    repository.recoverInterruptedJobs()

    const jobs = database.db.prepare('SELECT state, finished_at FROM ai_analysis_jobs').all()
    expect(jobs).toHaveLength(4)
    for (const job of jobs) expect(job).toMatchObject({ state: 'cancelled', finished_at: expect.any(String) })
    for (const id of [trashed!, interrupted!, missing!, live!]) {
      expect(repository.get(id)).toMatchObject({ status: 'not_analyzed', errorMessage: null })
    }
    expect(repository.getQueuePause()).toEqual({ paused: false, reason: null })
  })

  it('clears queued, active and failed jobs while preserving completed results', async () => {
    const { ids: [analyzing, queued, failed, completed], database, provider, repository, queue, onAssetChanged } = await createQueueFixture(4)
    const pendingResult = deferred<RawAIAnalysisResult>()
    const analyze = vi.spyOn(provider, 'analyzeImage').mockReturnValue(pendingResult.promise)
    queue.enqueue([analyzing!, queued!, failed!, completed!], snapshot)
    await waitFor(() => analyze.mock.calls.length === 1, 2_000)
    queue.pause()
    repository.fail(failed!, 'analysis failed', false)
    repository.complete(completed!, snapshot.providerId, snapshot.modelId, normalizeAIAnalysis(rawResult))
    const completedAnalysis = repository.get(completed!)
    expect(completedAnalysis).toMatchObject({ status: 'completed', description: rawResult.description })
    onAssetChanged.mockClear()

    expect(queue.clear()).toMatchObject({ queued: 0, analyzing: 0, failed: 0, completed: 1, paused: false, pauseReason: null })
    expect(analyze.mock.calls[0]?.[0].signal?.aborted).toBe(true)
    expect(onAssetChanged.mock.calls.map(([id]) => id).sort()).toEqual([analyzing, queued, failed].sort())
    expect(repository.getQueuePause()).toEqual({ paused: false, reason: null })
    expect(database.db.prepare('SELECT provider_id FROM ai_queue_runtime_state WHERE id = 1').get()).toMatchObject({ provider_id: null })
    for (const id of [analyzing!, queued!, failed!]) {
      expect(repository.get(id)).toMatchObject({ status: 'not_analyzed', errorMessage: null })
      expect(database.db.prepare('SELECT state, finished_at, error_message FROM ai_analysis_jobs WHERE asset_id = ?').get(id))
        .toMatchObject({ state: 'cancelled', finished_at: expect.any(String), error_message: null })
    }

    const settled = deferred<void>()
    const unsubscribe = queue.onStatus(() => settled.resolve())
    pendingResult.resolve(rawResult)
    await settled.promise
    unsubscribe()
    expect(repository.get(analyzing!)).toMatchObject({ status: 'not_analyzed' })
    expect(repository.get(completed!)).toEqual(completedAnalysis)
  })

  it('does not revive a failed job when its retry timer elapses after clearing', async () => {
    const { ids, provider, repository, queue } = await createQueueFixture(1)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const analyze = vi.spyOn(provider, 'analyzeImage').mockRejectedValue(new Error('temporary failure'))
    const failed = deferred<void>()
    const unsubscribe = queue.onStatus((status) => { if (status.failed === 1) failed.resolve() })
    queue.enqueue(ids, snapshot)
    await failed.promise
    unsubscribe()

    queue.clear()
    await vi.advanceTimersByTimeAsync(800)

    expect(analyze).toHaveBeenCalledTimes(1)
    expect(repository.get(ids[0]!)).toMatchObject({ status: 'not_analyzed' })
    expect(queue.status()).toMatchObject({ queued: 0, analyzing: 0, failed: 0 })
  })

  it('unpauses when cancelling the last queued job after a soft delete', async () => {
    const { ids, assets, repository, queue } = await createQueueFixture(1)
    queue.pause()
    queue.enqueue(ids, codexSnapshot)
    expect(queue.status()).toMatchObject({ queued: 1, paused: true, pauseReason: 'manual' })
    assets.softDelete(ids)

    queue.cancel(ids)

    expect(queue.status()).toMatchObject({ queued: 0, analyzing: 0, paused: false, pauseReason: null })
    expect(repository.getQueuePause()).toEqual({ paused: false, reason: null })
    expect(repository.get(ids[0]!)).toMatchObject({ status: 'not_analyzed' })
  })

  it('keeps the other results when a single asset in an active Codex batch is trashed', async () => {
    const { ids: [trashed, kept], assets, repository, provider, queue } = await createQueueFixture(2)
    const batch = deferred<AnalyzeImageBatchResult>()
    const analyzeImageBatch = vi.fn<NonNullable<AIProvider['analyzeImageBatch']>>().mockReturnValue(batch.promise)
    Object.assign(provider, { analyzeImageBatch })
    queue.enqueue([trashed!, kept!], codexSnapshot)
    await waitFor(() => analyzeImageBatch.mock.calls.length === 1, 2_000)

    assets.softDelete([trashed!])
    queue.cancel([trashed!])
    expect(analyzeImageBatch.mock.calls[0]?.[1].signal?.aborted).toBe(false)
    batch.resolve({
      results: [trashed!, kept!].map((assetId) => ({ assetId, result: rawResult })),
      actualModelId: 'test-model', promptVersion: 'test', threadId: 'test', durationMs: 0
    })
    const settled = deferred<void>()
    const unsubscribe = queue.onStatus(() => settled.resolve())
    await settled.promise
    unsubscribe()

    expect(repository.get(trashed!)).toMatchObject({ status: 'not_analyzed' })
    expect(repository.get(kept!)).toMatchObject({ status: 'completed' })
    expect(queue.status()).toMatchObject({ queued: 0, analyzing: 0, failed: 0, completed: 1 })
  })
})

async function createQueueFixture(count: number) {
  const root = await mkdtemp(join(tmpdir(), 'muse-ai-queue-'))
  const input = await mkdtemp(join(tmpdir(), 'muse-ai-queue-input-'))
  cleanup.push(root, input)
  const library = ensureLibrary(root)
  const database = new DatabaseService(library.database)
  databases.push(database)
  const assets = new AssetRepository(database.db, (path) => path)
  const paths = await Promise.all(Array.from({ length: count }, async (_, index) => {
    const path = join(input, `${index}.png`)
    await sharp({ create: { width: 300, height: 400, channels: 3, background: { r: 50 + index * 10, g: 120, b: 80 } } }).png().toFile(path)
    return path
  }))
  const ids = (await new AssetImporter(library, assets).import(paths)).imported.map((asset) => asset.id)
  expect(ids).toHaveLength(count)
  const provider = new TestProvider()
  const repository = new AIAnalysisRepository(database.db)
  const onAssetChanged = vi.fn<(assetId: string) => void>()
  const queue = new AIAnalysisQueue(repository, assets, () => provider, onAssetChanged)
  return { ids, database, assets, provider, repository, queue, onAssetChanged }
}

class TestProvider implements AIProvider {
  readonly id = 'ollama' as const; active = 0; maximumActive = 0
  getInfo() { return { id: this.id, name: 'Test', kind: 'local' as const, defaultBaseUrl: null, requiresApiKey: false, recommendedConcurrency: 1, available: true } }
  async testConnection() { return { providerId: this.id, status: 'connected' as const, message: 'ok', checkedAt: new Date().toISOString(), models: await this.listModels() } }
  async listModels() { return [{ id: 'test-model', name: 'test-model', providerId: this.id, capabilities: { vision: true, structuredOutput: true, text: true, local: true }, capabilitySource: 'verified' as const }] }
  async analyzeImage(_input: AnalyzeImageInput, _options: AnalyzeOptions): Promise<RawAIAnalysisResult> {
    this.active += 1; this.maximumActive = Math.max(this.maximumActive, this.active)
    await new Promise((resolve) => setTimeout(resolve, 35)); this.active -= 1
    return rawResult
  }
}

async function waitFor(predicate: () => boolean, timeout: number): Promise<void> {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > timeout) throw new Error('Timed out waiting for AI queue')
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((complete) => { resolve = complete })
  return { promise, resolve }
}
