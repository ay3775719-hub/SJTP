import { EventEmitter } from 'node:events'
import { expect, it, vi } from 'vitest'
import { EmbeddingWorkerClient } from './EmbeddingWorkerClient'

const worker = Object.assign(new EventEmitter(), { postMessage: vi.fn(), terminate: vi.fn() })
vi.mock('node:worker_threads', () => ({ Worker: class { constructor() { return worker } } }))

it('prioritizes foreground work, releases cancelled requests and waits for late replies before reusing the worker', async () => {
  const client = new EmbeddingWorkerClient({
    modelsRoot: '', localModelId: 'fixture', databasePath: '',
    model: { providerId: 'test', modelId: 'fixture', modelVersion: '1', dimension: 4 }
  })
  const active = new AbortController(), queued = new AbortController()
  const first = client.embed('running', active.signal)
  const second = client.embed('cancelled', queued.signal)
  const hunt = client.embed('hunt', new AbortController().signal)
  const index = client.embed('background')
  const search = client.search('active', 3)
  const group = client.searchGroup(['a', 'b'], 4)
  const foreground = client.embed('foreground', undefined, true)
  queued.abort()
  active.abort()
  await expect(first).rejects.toMatchObject({ name: 'AbortError' })
  await expect(second).rejects.toMatchObject({ name: 'AbortError' })
  await expect(client.embed('never', AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' })
  expect(worker.postMessage).toHaveBeenCalledTimes(1)
  const finish = (index: number, expected: string) => {
    const message = worker.postMessage.mock.calls[index]![0]
    expect(message.path ?? message.type).toBe(expected)
    worker.emit('message', { id: message.id, ok: true, value: { vector: Float32Array.of(1, 0, 0, 0).buffer } })
  }
  finish(0, 'running')
  finish(1, 'search')
  finish(2, 'search')
  finish(3, 'foreground')
  finish(4, 'hunt')
  finish(5, 'background')
  await Promise.all([hunt, index, search, group, foreground])
  expect(worker.terminate).not.toHaveBeenCalled()
  const done = client.dispose()
  finish(6, 'dispose')
  await done
  expect(worker.terminate).toHaveBeenCalledTimes(1)
})
