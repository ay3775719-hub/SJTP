import { EventEmitter } from 'node:events'
import { tmpdir } from 'node:os'
import { PassThrough } from 'node:stream'
import { afterEach, expect, it, vi } from 'vitest'
import { CodexAppServerManager } from './CodexAppServerManager'
import { CodexRuntimeResolver, type CodexRuntime } from './codexRuntimeResolver'

const spawn = vi.hoisted(() => vi.fn())
vi.mock('node:child_process', async importOriginal => ({ ...await importOriginal<typeof import('node:child_process')>(), spawn }))
vi.mock('../../../logger', () => ({
  logger: { warn: vi.fn(), error: vi.fn(), debug: vi.fn() }, serializeError: () => ({})
}))

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  spawn.mockReset()
})

class Server extends EventEmitter {
  stdin = new PassThrough()
  stdout = new PassThrough()
  stderr = new PassThrough()
  exitCode: number | null = null
  killed = false
  kill = vi.fn(() => { this.killed = true })
  calls: Array<{ id: number; method: string; params: unknown }> = []
  constructor() {
    super()
    this.stdin.on('data', data => this.calls.push(JSON.parse(data.toString())))
  }
  get methods() { return this.calls.map(call => call.method) }
  respond(result: unknown = {}, error?: { message: string; code: number }) {
    const id = this.calls.at(-1)!.id
    this.stdout.write(JSON.stringify(error ? { id, error } : { id, result }) + '\n')
  }
  exit() {
    this.exitCode = 1
    this.emit('exit', 1, null)
  }
}

const external: CodexRuntime = { binary: 'new.exe', source: 'external', version: '0.180.0-alpha.5.1', fingerprint: 'new' }
const builtin: CodexRuntime = { binary: 'bundled.exe', source: 'resources', version: '0.166.0-alpha.5.1', fingerprint: 'old' }
function fixture() {
  vi.useFakeTimers()
  const discover = vi.spyOn(CodexRuntimeResolver.prototype, 'resolve').mockResolvedValue([external, builtin])
  const check = vi.spyOn(CodexRuntimeResolver.prototype, 'assertUnchanged').mockResolvedValue()
  const manager = new CodexAppServerManager({ userDataPath: tmpdir(), resourcesPath: tmpdir() })
  const changed = vi.fn()
  manager.onChanged(changed)
  const first = new Server(), second = new Server()
  spawn.mockReturnValueOnce(first).mockReturnValueOnce(second)
  return { manager, first, second, discover, check, changed }
}

const flush = () => vi.advanceTimersByTimeAsync(0)

it('holds concurrent requests until a single initialize has completed and reports the probed CLI version', async () => {
  const { manager, first, discover, changed } = fixture()
  const a = manager.protocolRequest('one')
  await flush()
  const b = manager.protocolRequest('two')
  await flush()
  expect(first.methods).toEqual(['initialize'])
  expect(manager.getRuntimeVersion()).toBeNull()
  first.respond({ userAgent: 'codex-cli/v0.180.0-alpha.5.1 windows' })
  await flush()
  expect(discover).toHaveBeenCalledTimes(1)
  expect(spawn).toHaveBeenCalledTimes(1)
  expect(first.methods).toEqual(['initialize', 'initialized', 'one', 'two'])
  for (const { id, method } of first.calls.slice(2)) first.stdout.write(JSON.stringify({ id, result: method }) + '\n')
  await expect(Promise.all([a, b])).resolves.toEqual(['one', 'two'])
  expect(manager.getRuntimeVersion()).toBe(external.version)
  expect(changed).toHaveBeenCalledTimes(1)
})

it.each(['spawn error', 'exit', 'invalid handshake', 'initialize error', 'timeout', 'stdin error'])(
  'cleans up a failed %s, isolates late events and skips the failed binary on restart',
  async failure => {
    const { manager, first, second, changed } = fixture()
    const a = manager.protocolRequest('model/list')
    await flush()
    const b = manager.protocolRequest('account/read')
    await flush()
    if (failure === 'spawn error') first.emit('error', Object.assign(Error('ENOENT'), { code: 'ENOENT' }))
    if (failure === 'stdin error') first.stdin.emit('error', Error('EPIPE'))
    if (failure === 'exit') first.exit()
    if (failure === 'invalid handshake') first.respond(null)
    if (failure === 'initialize error') first.respond(null, { code: -32602, message: 'bad handshake' })
    if (failure === 'timeout') await vi.advanceTimersByTimeAsync(12_000)
    await flush()
    expect(first.methods).toEqual(['initialize'])
    if (failure !== 'exit') expect(first.kill).toHaveBeenCalledTimes(1)
    expect(spawn.mock.calls.map(([binary]) => binary)).toEqual([external.binary, builtin.binary])
    expect(second.methods).toEqual(['initialize'])
    second.respond()
    await flush()
    first.exit()
    first.stdout.write('{"method":"account/updated"}\n')
    expect(changed).toHaveBeenCalledTimes(1)
    expect(manager.getRuntimeVersion()).toBe(builtin.version)
    expect(second.methods).toEqual(['initialize', 'initialized', 'model/list', 'account/read'])
    for (const { id } of second.calls.slice(2)) second.stdout.write(JSON.stringify({ id, result: true }) + '\n')
    await expect(Promise.all([a, b])).resolves.toEqual([true, true])
    second.exit()
    const third = new Server()
    spawn.mockReturnValueOnce(third)
    const retry = manager.protocolRequest('next')
    await flush()
    expect(spawn.mock.calls[2]![0]).toBe(builtin.binary)
    third.respond()
    await flush()
    third.respond(true)
    await expect(retry).resolves.toBe(true)
  }
)

it('rejects all waiters on total startup failure and retries only a replaced runtime', async () => {
  const { manager, first, second, discover } = fixture()
  const result = Promise.allSettled([manager.protocolRequest('one'), manager.protocolRequest('two')])
  await flush()
  first.respond(null, { code: -32602, message: 'initialize rejected' })
  await flush()
  second.emit('error', Error('EACCES'))
  expect((await result).map(item => item.status)).toEqual(['rejected', 'rejected'])
  expect(manager.getRuntimeVersion()).toBeNull()
  await expect(manager.protocolRequest('no reuse')).rejects.toMatchObject({ code: 'CODEX_RUNTIME_MISSING' })
  expect(spawn).toHaveBeenCalledTimes(2)
  const third = new Server()
  discover.mockResolvedValue([{ ...external, fingerprint: 'replacement' }])
  spawn.mockReturnValueOnce(third)
  const retry = manager.protocolRequest('next')
  await flush()
  third.respond()
  await flush()
  third.respond(true)
  await expect(retry).resolves.toBe(true)
})

it('never spawns a binary changed between discovery and launch', async () => {
  const { manager, first, check } = fixture()
  check.mockRejectedValueOnce(Error('modified'))
  const request = manager.protocolRequest('one')
  await flush()
  expect(spawn.mock.calls.map(([binary]) => binary)).toEqual([builtin.binary])
  first.respond()
  await flush()
  first.respond(true)
  await expect(request).resolves.toBe(true)
})

it.each([[401, 'unauthorized'], [429, 'busy'], [-1, 'insufficient_quota'], [-1, 'temporary network error']] as const)(
  'does not switch runtime on initialize service errors (%s %s)', async (code, message) => {
    const { manager, first } = fixture()
    const request = manager.protocolRequest('one')
    await flush()
    first.respond(null, { code, message })
    await expect(request).rejects.toThrow(message)
    expect(spawn).toHaveBeenCalledTimes(1)
    expect(first.kill).toHaveBeenCalledTimes(1)
  }
)

it.each(['429', 'quota_exceeded', 'login required', 'network error', 'unsupported', 'crash'])(
  'never replays a sent turn/start on %s', async message => {
    const { manager, first } = fixture()
    const turn = manager.protocolRequest('turn/start', { threadId: 'once' })
    await flush()
    first.respond()
    await flush()
    if (message === 'crash') first.exit()
    else first.respond(null, { code: -1, message })
    await expect(turn).rejects.toThrow()
    expect(first.methods).toEqual(['initialize', 'initialized', 'turn/start'])
    expect(spawn).toHaveBeenCalledTimes(1)
  }
)

it('notifies on successful fallback even when the replacement has the same version', async () => {
  const { manager, first, second, discover, changed } = fixture()
  const a = manager.protocolRequest('one')
  await flush()
  first.respond()
  await flush()
  first.respond(true)
  await a
  first.exit()
  changed.mockClear()
  discover.mockResolvedValue([{ ...external, version: '1.0.0', fingerprint: 'upgrade' }, external])
  const third = new Server()
  spawn.mockReturnValueOnce(third)
  const b = manager.protocolRequest('two')
  await flush()
  second.emit('error', Error('ENOENT'))
  await flush()
  third.respond()
  await flush()
  third.respond(true)
  await b
  expect(manager.getRuntimeVersion()).toBe(external.version)
  expect(changed).toHaveBeenCalledTimes(1)
})

it('does not start a second candidate when shutting down during discovery', async () => {
  const { manager } = fixture()
  const pending = manager.protocolRequest('test')
  await manager.shutdown()
  await expect(pending).rejects.toThrow()
  expect(spawn).not.toHaveBeenCalled()
})
