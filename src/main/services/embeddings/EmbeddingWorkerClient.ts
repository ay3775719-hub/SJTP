import { Worker } from 'node:worker_threads'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { EmbeddingModelIdentity } from '../../database/repositories/EmbeddingRepository'
import { MuseError } from '../../errors'
import { logger } from '../../logger'

interface WorkerResponse { id: number; ok: boolean; value?: unknown; error?: { code: string; message: string } }
interface PendingRequest {
  id: number
  message: Record<string, unknown>
  foreground: boolean
  resolve(value: unknown): void
  reject(error: unknown): void
  detach(): void
}
interface EmbedResult { vector: ArrayBuffer; inferenceMs: number }
export interface SearchResult { results: Array<{ assetId: string; score: number }>; indexedCount: number; searchMs: number }

export class EmbeddingWorkerClient {
  private worker: Worker | null = null
  private nextId = 1
  private readonly pending: PendingRequest[] = []
  private active?: PendingRequest
  private disposed = false

  constructor(private readonly configuration: { modelsRoot: string; localModelId: string; databasePath: string; model: EmbeddingModelIdentity }) {}

  async initialize(): Promise<{ loadMs: number }> { return this.request('initialize') as Promise<{ loadMs: number }> }

  async embed(path: string, signal?: AbortSignal, foreground = false): Promise<{ vector: Float32Array; inferenceMs: number }> {
    const result = await this.request('embed', { path }, foreground, signal) as EmbedResult
    return { vector: new Float32Array(result.vector), inferenceMs: result.inferenceMs }
  }

  async search(sourceAssetId: string, limit: number, minimumScore?: number): Promise<SearchResult> {
    return this.request('search', { sourceAssetId, limit, minimumScore }, true) as Promise<SearchResult>
  }

  async searchGroup(sourceAssetIds: string[], limit: number, minimumScore?: number): Promise<SearchResult> {
    return this.request('search', { sourceAssetIds, limit, minimumScore }, true) as Promise<SearchResult>
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    const worker = this.worker
    if (!worker) return
    try { await this.request('dispose') } catch { /* worker may already be gone */ }
    await worker.terminate()
    this.worker = null
  }

  private request(type: string, payload: Record<string, unknown> = {}, foreground = false, signal?: AbortSignal): Promise<unknown> {
    signal?.throwIfAborted()
    if (this.disposed && type !== 'dispose') return Promise.reject(new Error('视觉索引已关闭'))
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const abort = () => {
        const index = this.pending.indexOf(request)
        if (index >= 0) this.pending.splice(index, 1)
        // An active request keeps its slot until the worker replies. The settled
        // promise discards the late result without interrupting other clients.
        reject(signal!.reason)
      }
      const request: PendingRequest = {
        id, message: { id, type, ...payload }, foreground, resolve, reject,
        detach: () => signal?.removeEventListener('abort', abort)
      }
      signal?.addEventListener('abort', abort, { once: true })
      this.pending.push(request)
      this.dispatch()
    })
  }

  // Keep work in Main until a slot is free so a search can pass queued inferences.
  private dispatch(): void {
    if (this.active || !this.pending.length) return
    const first = this.pending.findIndex((job) => job.foreground)
    this.active = this.pending.splice(Math.max(0, first), 1)[0]!
    try { this.ensureWorker().postMessage(this.active.message) }
    catch (error) { this.rejectAll(error) }
  }

  private ensureWorker(): Worker {
    if (this.worker) return this.worker
    const directPath = join(__dirname, 'workers', 'embeddingWorker.js')
    const path = existsSync(directPath) ? directPath : join(__dirname, '..', 'workers', 'embeddingWorker.js')
    const worker = new Worker(path, { workerData: this.configuration })
    worker.on('message', (response: WorkerResponse) => {
      const pending = this.active
      if (pending?.id !== response.id) return
      this.active = undefined
      pending.detach()
      if (response.ok) pending.resolve(response.value)
      else pending.reject(new MuseError(response.error?.code ?? 'EMBEDDING_FAILED', response.error?.message ?? '视觉索引后台任务失败'))
      this.dispatch()
    })
    worker.on('error', (error) => {
      if (this.worker !== worker) return
      this.worker = null
      this.rejectAll(new MuseError('RUNTIME_INIT_FAILED', error.message))
    })
    worker.on('exit', (code) => {
      if (this.worker !== worker) return
      if (code !== 0) logger.warn('Visual embedding worker exited', { code })
      this.rejectAll(new MuseError('RUNTIME_INIT_FAILED', '视觉索引后台进程已退出'))
      this.worker = null
    })
    this.worker = worker
    return worker
  }

  private rejectAll(error: unknown): void {
    if (this.active) this.pending.unshift(this.active)
    this.active = undefined
    for (const pending of this.pending.splice(0)) {
      pending.detach()
      pending.reject(error)
    }
  }
}
