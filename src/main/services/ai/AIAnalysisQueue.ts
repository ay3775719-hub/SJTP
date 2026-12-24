import { EventEmitter } from 'node:events'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AIJobProviderSnapshot, AIQueueStatus } from '@shared/types/domain'
import type { AIAnalysisRepository, QueuedAIJob } from '../../database/repositories/AIAnalysisRepository'
import type { AssetRepository } from '../../database/repositories/AssetRepository'
import type { AIProvider } from './AIProvider'
import { supportsBatchImages } from './AIProvider'
import { AIAnalysisPreviewService } from './AIAnalysisPreviewService'
import { normalizeAIAnalysis } from './normalizeAIAnalysis'
import { logger, serializeError } from '../../logger'
import { MuseError } from '../../errors'
import { EngineError } from './engines/StructuredEngine'

function pauseFor(error: unknown): AIQueueStatus['pauseReason'] {
  if (error instanceof EngineError && error.code !== 'engine_invalid') return error.code
  if (error instanceof MuseError) {
    if (error.code === 'CODEX_USAGE_LIMIT') return 'usage_limit'
    if (error.code === 'CODEX_AUTH_REQUIRED') return 'auth_required'
    if (error.code === 'CODEX_RATE_LIMITED') return 'engine_rate_limit'
    if (error.code === 'CODEX_APP_SERVER_CRASH') return 'service_unavailable'
  }
  return null
}

export class AIAnalysisQueue {
  private readonly events = new EventEmitter()
  private readonly preview = new AIAnalysisPreviewService()
  private readonly active = new Map<string, { controller: AbortController; cancelled: boolean }>()
  private readonly retries = new Map<string, ReturnType<typeof setTimeout>>()
  private paused = false
  private pauseReason: AIQueueStatus['pauseReason'] = null
  private concurrency = 1

  constructor(
    private readonly repository: AIAnalysisRepository,
    private readonly assets: AssetRepository,
    private readonly providerFactory: (snapshot: AIJobProviderSnapshot) => AIProvider,
    private readonly onAssetChanged: (assetId: string) => void
  ) {
    const saved = this.repository.getQueuePause()
    this.paused = saved.paused
    this.pauseReason = saved.reason
  }

  setConcurrency(value: number): void { this.concurrency = Math.min(5, Math.max(1, Math.round(value))); this.kick() }
  onStatus(listener: (status: AIQueueStatus) => void): () => void { this.events.on('status', listener); return () => this.events.off('status', listener) }
  status(): AIQueueStatus { return this.repository.queueStatus(this.paused, this.pauseReason) }
  enqueue(assetIds: string[], snapshot: AIJobProviderSnapshot, force = false): void {
    this.repository.enqueue(assetIds, snapshot, force)
    assetIds.forEach((id) => this.clearRetry(id))
    assetIds.forEach(this.onAssetChanged); this.emitStatus(); this.kick()
  }
  pause(): void { this.paused = true; this.pauseReason = 'manual'; this.repository.saveQueuePause(true, this.pauseReason, this.status().providerId); this.emitStatus() }
  resume(): void { this.paused = false; this.pauseReason = null; this.repository.saveQueuePause(false, null); this.emitStatus(); this.kick() }
  cancel(assetIds: string[]): void {
    this.repository.cancel(assetIds)
    const controllers = new Set<AbortController>()
    for (const id of assetIds) {
      this.clearRetry(id)
      const active = this.active.get(id)
      if (!active) continue
      active.cancelled = true
      controllers.add(active.controller)
    }
    // A batch request can still contain assets that were not cancelled.
    for (const active of this.active.values()) {
      if (!active.cancelled) controllers.delete(active.controller)
    }
    controllers.forEach((controller) => controller.abort())
    this.resetPauseIfIdle()
    assetIds.forEach(this.onAssetChanged)
    this.emitStatus()
  }
  clear(): AIQueueStatus {
    for (const { controller } of this.active.values()) controller.abort()
    const affected = this.repository.clearQueue()
    for (const retry of this.retries.values()) clearTimeout(retry)
    this.retries.clear()
    this.paused = false
    this.pauseReason = null
    new Set(affected).forEach(this.onAssetChanged)
    this.emitStatus()
    return this.status()
  }
  start(): void { this.kick() }

  private resetPauseIfIdle(): void {
    if (!this.paused || this.active.size || this.repository.queuedJobs().length) return
    this.paused = false
    this.pauseReason = null
    this.repository.saveQueuePause(false, null)
  }

  private clearRetry(assetId: string): void {
    clearTimeout(this.retries.get(assetId))
    this.retries.delete(assetId)
  }

  private kick(): void {
    if (this.paused) return
    const available = Math.max(0, this.concurrency - this.active.size)
    if (!available) return
    const queued = this.repository.queuedJobs().filter((job) => !this.active.has(job.assetId))
    if (!queued.length) return
    const first = queued[0]!
    const provider = this.providerFactory(first.snapshot)
    if (supportsBatchImages(provider)) {
      const sameSnapshot = queued.filter((job) => sameProvider(job.snapshot, first.snapshot)).slice(0, 4)
      void this.runBatch(sameSnapshot, provider)
      return
    }
    // Keep batch-capable jobs on runBatch even when other providers have free slots.
    queued.filter((job) => sameProvider(job.snapshot, first.snapshot))
      .slice(0, available).forEach((job) => void this.run(job))
  }

  private async runBatch(jobs: QueuedAIJob[], provider: AIProvider & Required<Pick<AIProvider, 'analyzeImageBatch'>>): Promise<void> {
    const controller = new AbortController()
    const assetIds = jobs.map((job) => job.assetId)
    const snapshot = jobs[0]!.snapshot
    assetIds.forEach((id) => this.active.set(id, { controller, cancelled: false }))
    const attempts = new Map(assetIds.map((id) => [id, this.repository.markAnalyzing(id)]))
    assetIds.forEach(this.onAssetChanged); this.emitStatus()
    const previewDirectory = join(tmpdir(), 'muse-ai-analysis', `batch-${Date.now()}-${Math.random().toString(36).slice(2)}`)
    try {
      const inputs = await Promise.all(assetIds.map(async (assetId) => {
        const path = this.assets.getAnalysisImagePath(assetId)
        if (!path) throw new MuseError('ASSET_NOT_FOUND', `找不到待分析素材 ${assetId}`)
        return { assetId, localImagePath: await this.preview.createFile(path, previewDirectory, assetId) }
      }))
      if (controller.signal.aborted) return
      const batch = await provider.analyzeImageBatch(inputs.filter(({ assetId }) => !this.active.get(assetId)?.cancelled), { modelId: snapshot.modelId, signal: controller.signal })
      if (controller.signal.aborted) return
      const pending = assetIds.filter((id) => !this.active.get(id)?.cancelled)
      const completed = new Set<string>()
      batch.results.forEach(({ assetId, result }) => {
        if (!pending.includes(assetId) || completed.has(assetId)) return
        this.repository.complete(assetId, snapshot.providerId, batch.actualModelId, normalizeAIAnalysis(result), batch.promptVersion)
        completed.add(assetId)
      })
      const missing = pending.filter((id) => !completed.has(id))
      missing.forEach((id) => this.repository.fail(id, '本批次未返回该素材的有效分析结果', (attempts.get(id) ?? 1) < 3))
      if (missing.length) logger.warn('AI batch partial result', { completed: [...completed], missing, threadId: batch.threadId })
    } catch (error) {
      if (controller.signal.aborted) return
      const pending = assetIds.filter((id) => !this.active.get(id)?.cancelled)
      const reason = pauseFor(error)
      if (reason && pending.length && error instanceof Error) {
        this.repository.defer(pending, error.message)
        this.paused = true
        this.pauseReason = reason
        this.repository.saveQueuePause(true, this.pauseReason, snapshot.providerId)
      } else {
        const message = error instanceof Error ? error.message : String(error)
        pending.forEach((id) => this.repository.fail(id, message, (attempts.get(id) ?? 1) < 3))
        logger.warn('AI batch analysis failed', { assetIds: pending, providerId: snapshot.providerId, modelId: snapshot.modelId, error: serializeError(error) })
      }
    } finally {
      await rm(previewDirectory, { recursive: true, force: true }).catch(() => undefined)
      assetIds.forEach((id) => { this.active.delete(id); this.onAssetChanged(id) })
      this.resetPauseIfIdle()
      this.emitStatus(); this.kick()
    }
  }

  private async run(job: QueuedAIJob): Promise<void> {
    const { assetId, snapshot } = job
    const controller = new AbortController()
    this.active.set(assetId, { controller, cancelled: false })
    const attempts = this.repository.markAnalyzing(assetId)
    this.onAssetChanged(assetId); this.emitStatus()
    try {
      const path = this.assets.getAnalysisImagePath(assetId)
      if (!path) throw new MuseError('ASSET_NOT_FOUND', '找不到待分析的素材文件')
      const provider = this.providerFactory(snapshot)
      const preview = await this.preview.createDataUrl(path)
      if (controller.signal.aborted) return
      const raw = await provider.analyzeImage({ assetId, dataUrl: preview.dataUrl, mimeType: preview.mimeType, signal: controller.signal }, { modelId: snapshot.modelId })
      if (controller.signal.aborted) return
      this.repository.complete(assetId, snapshot.providerId, snapshot.modelId, normalizeAIAnalysis(raw))
    } catch (error) {
      if (controller.signal.aborted) return
      const message = error instanceof Error ? error.message : String(error)
      const retryable = !(error instanceof MuseError) || error.code === 'AI_RETRYABLE'
      this.repository.fail(assetId, message, false)
      logger.warn('AI analysis failed', { assetId, providerId: snapshot.providerId, modelId: snapshot.modelId, attempts, error: serializeError(error) })
      if (retryable && attempts < 3) {
        const delay = 800 * (2 ** (attempts - 1))
        this.retries.set(assetId, setTimeout(() => {
          this.retries.delete(assetId)
          this.enqueue([assetId], snapshot)
        }, delay))
      }
    } finally {
      this.active.delete(assetId)
      if (!this.retries.size) this.resetPauseIfIdle()
      this.onAssetChanged(assetId); this.emitStatus(); this.kick()
    }
  }
  private emitStatus(): void { this.events.emit('status', this.status()) }
}

function sameProvider(left: AIJobProviderSnapshot, right: AIJobProviderSnapshot): boolean {
  return left.providerId === right.providerId && left.modelId === right.modelId && left.baseUrl === right.baseUrl
}
