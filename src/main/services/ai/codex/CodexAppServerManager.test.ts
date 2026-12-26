import { tmpdir } from 'node:os'
import { expect, it, vi } from 'vitest'
import { CodexAppServerManager } from './CodexAppServerManager'
import { MuseError } from '../../../errors'

const windowAt = (usedPercent: number) => ({ usedPercent, windowDurationMins: 10080, resetsAt: null })
const available = { limitReached: false, reachedType: null, primary: windowAt(62), secondary: null }
function fixture(message: string, info?: unknown) {
  const manager = new CodexAppServerManager({ userDataPath: tmpdir(), resourcesPath: tmpdir() })
  vi.spyOn(manager, 'account').mockResolvedValue({
    connected: true,
    email: null,
    authMode: 'chatgpt',
    planType: null,
    runtimeVersion: null
  })
  const usage = vi.spyOn(manager, 'usage').mockResolvedValue(available)
  const request = vi.fn(async (method: string, _params?: unknown) => {
    if (method === 'thread/start') return { thread: { id: 'thread' } }
    if (method === 'turn/start') return { turn: { id: 'turn' } }
  })
  Object.assign(manager, {
    request,
    waitForTurn: async () => ({ status: 'failed', error: { message, codexErrorInfo: info } })
  })
  const run = (imageDetail?: 'auto' | 'low', purpose?: string, effort = 'high') =>
    manager.runBatchTurn({
      purpose,
      modelId: 'test',
      effort,
      workspacePath: tmpdir(),
      baseInstructions: 'test',
      prompt: 'test',
      images: [{ assetId: 'id', path: 'local.jpg' }],
      outputSchema: {},
      imageDetail
    })
  const localImage = () =>
    (request.mock.calls.find(([method]) => method === 'turn/start')![1] as { input: unknown[] }).input.at(-1)
  return { run, usage, localImage, manager, request }
}

it.each(['', '   ', 'persistent'])('isolates structured threads and sends only nonempty effort %j', async effort => {
  const f = fixture('offline')
  await expect(f.run('auto', undefined, effort)).rejects.toThrow()
  const params = (name: string) => f.request.mock.calls.find(([method]) => method === name)![1]
  expect(params('thread/start')).toMatchObject({ config: { features: { multi_agent: false, multi_agent_v2: false } } })
  if (effort.trim()) expect(params('turn/start')).toHaveProperty('effort', effort)
  else expect(params('turn/start')).not.toHaveProperty('effort')
})

it('instructs Codex to synthesize prompts instead of classifying the references', async () => {
  const f = fixture('offline')
  await expect(f.run(undefined, 'prompt-brief')).rejects.toThrow()
  expect(f.request).toHaveBeenCalledWith('thread/start', expect.objectContaining({
    developerInstructions: expect.stringContaining('Synthesize structured image-generation prompts and a five-dimension visual breakdown from the supplied reference images and optional user focus.')
  }))
})

it.each(['429', 'rate_limit', 'too many requests', 'usage limit'])(
  'checks %s against fresh usage before classifying',
  async (message) => {
    const f = fixture(message)
    await expect(f.run('auto')).rejects.toMatchObject({ code: 'CODEX_RATE_LIMITED' })
    expect(f.usage).toHaveBeenCalledTimes(2)
    expect(f.localImage()).toMatchObject({ detail: 'auto' })
  }
)
it.each([
  { ...available, limitReached: true },
  { ...available, primary: windowAt(100) },
  { ...available, secondary: windowAt(100) }
])('checks both fresh windows for exhausted usage', async (usage) => {
  const f = fixture('unable to run', { httpStatusCode: 429 })
  f.usage.mockResolvedValueOnce(available).mockResolvedValueOnce(usage)
  await expect(f.run()).rejects.toMatchObject({ code: 'CODEX_USAGE_LIMIT' })
  expect(f.usage).toHaveBeenCalledTimes(2)
  expect(f.localImage()).toMatchObject({ detail: 'high' })
})
it.each(['insufficient_quota', 'usage_limit_reached', 'quota_exceeded', 'spend_limit'])(
  'respects explicit %s even with a stale usage window',
  async (message) => {
    const f = fixture('429', { code: message })
    await expect(f.run('low')).rejects.toMatchObject({ code: 'CODEX_USAGE_LIMIT' })
    expect(f.usage).toHaveBeenCalledTimes(1)
    expect(f.localImage()).toMatchObject({ detail: 'low' })
  }
)
it('handles an RPC throttle without assuming quota exhaustion if the usage refresh fails', async () => {
  const f = fixture('')
  Object.assign(f.manager, {
    request: async (method: string) => {
      if (method === 'turn/start') throw new MuseError('CODEX_RPC_ERROR', 'HTTP 429')
      return f.request(method)
    }
  })
  f.usage.mockResolvedValueOnce(available).mockRejectedValueOnce(Error('offline'))
  await expect(f.run()).rejects.toMatchObject({ code: 'CODEX_RATE_LIMITED' })
  expect(f.usage).toHaveBeenCalledTimes(2)
})
