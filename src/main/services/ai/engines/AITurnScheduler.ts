import type { EngineId } from '@shared/types/domain'
const priority = { agent: 100, search: 80, hunt: 60, background: 20 }
export type TurnPriority = keyof typeof priority
export interface TurnOptions {
  signal?: AbortSignal
  engineId?: EngineId
  timeoutMs?: number
}
interface Job {
  engineId: EngineId
  rank: number
  start: () => void
}

export class AITurnScheduler {
  private readonly queue: Job[] = []
  private running = 0
  private readonly counts: Record<EngineId, number> = { 'codex-chatgpt': 0, 'doubao-cli': 0, 'workbuddy-cli': 0 }
  private readonly limits: Record<EngineId, number> = { 'codex-chatgpt': 3, 'doubao-cli': 1, 'workbuddy-cli': 1 }
  setEngineConcurrency(id: EngineId, n: number) {
    if (!Number.isInteger(n) || n < 1 || n > 3) throw RangeError('引擎并发必须为 1–3')
    this.limits[id] = n
    this.drain()
  }
  private maxConcurrency = 2

  setMaxConcurrency(n: number) {
    if (!Number.isInteger(n) || n < 1 || n > 3) throw RangeError('AI 并发必须为 1–3')
    this.maxConcurrency = n
    this.drain()
  }
  status() {
    return { running: this.running, queued: this.queue.length, maxConcurrency: this.maxConcurrency }
  }

  schedule<T>(kind: TurnPriority, run: (signal: AbortSignal) => Promise<T>, options: TurnOptions = {}): Promise<T> {
    const { engineId = 'codex-chatgpt', signal, timeoutMs = 180_000 } = options
    return new Promise<T>((resolve, reject) => {
      signal?.throwIfAborted()
      const controller = new AbortController()
      let timer: NodeJS.Timeout | undefined
      let finished = false,
        started = false
      const finish = (settle: () => void) => {
        if (finished) return
        finished = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', abort)
        if (started) {
          this.running--
          this.counts[engineId]--
        } else this.queue.splice(this.queue.indexOf(job), 1)
        settle()
        this.drain()
      }
      const cancel = (reason: unknown) => {
        controller.abort(reason)
        // The CLI runner settles only after the process tree and isolated batch have been removed.
        if (!started || engineId === 'codex-chatgpt') finish(() => reject(controller.signal.reason))
      }
      const abort = () => cancel(signal?.reason)
      const job: Job = {
        engineId,
        rank: priority[kind],
        start: () => {
          started = true
          this.running++
          this.counts[engineId]++
          timer = setTimeout(() => cancel(new Error('AI 单轮执行超时')), timeoutMs)
          void Promise.resolve()
            .then(() => {
              controller.signal.throwIfAborted()
              return run(controller.signal)
            })
            .then(
              (value) => finish(() => (controller.signal.aborted ? reject(controller.signal.reason) : resolve(value))),
              (error) => finish(() => reject(error))
            )
        }
      }
      signal?.addEventListener('abort', abort, { once: true })
      this.queue.push(job)
      this.queue.sort((a, b) => b.rank - a.rank)
      this.drain()
    })
  }
  private drain() {
    while (this.queue.length && this.running < this.maxConcurrency) {
      const index = this.queue.findIndex(({ engineId }) => this.counts[engineId] < this.limits[engineId])
      if (index < 0) return
      this.queue.splice(index, 1)[0]!.start()
    }
  }
}
