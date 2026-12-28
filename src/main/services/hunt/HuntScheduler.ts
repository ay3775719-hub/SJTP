interface Job {
  controller: AbortController
  done: Promise<void>
  rerun: boolean
}

// One writer per task. The durable work list lives in SQLite, including when
// the extension adds a group while an earlier batch is already in flight.
export class HuntScheduler {
  private readonly jobs = new Map<string, Job>()
  constructor(private readonly run: (id: string, signal: AbortSignal) => Promise<void>) {}

  enqueue(id: string) {
    const prev = this.jobs.get(id)
    if (prev && !prev.controller.signal.aborted) {
      prev.rerun = true
      return
    }
    const controller = new AbortController()
    const job: Job = { controller, rerun: false, done: Promise.resolve() }
    this.jobs.set(id, job)
    job.done = new Promise<void>((resolve) => setImmediate(resolve))
      .then(async () => {
        // An extension may enqueue more work while a cancelled writer is still draining.
        if (prev) await prev.done
        do {
          job.rerun = false
          if (!controller.signal.aborted) await this.run(id, controller.signal)
        } while (job.rerun && !controller.signal.aborted)
      })
      .finally(() => {
        if (this.jobs.get(id) === job) this.jobs.delete(id)
      })
  }
  cancel(id: string) {
    this.jobs.get(id)?.controller.abort()
  }
  idle(id: string) {
    return this.jobs.get(id)?.done ?? Promise.resolve()
  }
  dispose() {
    for (const job of this.jobs.values()) job.controller.abort()
  }
}

// Re-read limits between waves so user changes apply to work not yet dispatched.
export async function inBatches<T>(
  items: T[],
  limits: () => { batchSize: number; concurrency: number },
  signal: AbortSignal,
  run: (batch: T[]) => Promise<void>,
  onFailure: 'fail-fast' | 'settle-in-flight' = 'fail-fast'
) {
  for (let i = 0; i < items.length; ) {
    signal.throwIfAborted()
    const { batchSize, concurrency } = limits()
    const jobs: Promise<void>[] = []
    for (let j = 0; j < concurrency && i < items.length; j++, i += batchSize) jobs.push(run(items.slice(i, i + batchSize)))
    if (onFailure === 'settle-in-flight') {
      // Preserve results of paid turns already dispatched before a sibling failed.
      const results = await Promise.allSettled(jobs)
      signal.throwIfAborted()
      const failed = results.find((result) => result.status === 'rejected')
      if (failed) throw failed.reason
    } else await Promise.all(jobs)
  }
}
