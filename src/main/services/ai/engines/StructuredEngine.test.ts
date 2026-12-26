import { readdir, readFile, access, mkdir } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { CodexStructuredEngine, type HuntCodex } from './CodexStructuredEngine'
import { join } from 'node:path'
import sharp from 'sharp'
import { isolated, type CliProcessRunner } from './CliProcessRunner'
import { it, expect, vi, type TestContext } from 'vitest'
import { z } from 'zod'
import { parseStructured, protocolResult, EngineError, engineFailure } from './StructuredEngine'
import { AITurnScheduler } from './AITurnScheduler'
import { DoubaoCliEngine, DoubaoSession, parseDoubaoModels } from './DoubaoCliEngine'
import { WorkBuddyCliEngine, workBuddyRequest, workBuddyModels } from './WorkBuddyCliEngine'
import { StructuredEngineRegistry } from './StructuredEngineRegistry'

it('isolates prompt-brief JPEGs from library originals and removes the workspace', async () => {
  await isolated(async (root) => {
    const originals = join(root, 'originals')
    await mkdir(originals)
    const path = join(originals, 'secret.png')
    await sharp({ create: { width: 1500, height: 100, channels: 3, background: 'red' } }).png().toFile(path)
    let workspace = ''
    const codex: HuntCodex = {
      listModels: vi.fn(), runStructuredTextTurn: vi.fn(),
      async runBatchTurn(input) {
        workspace = input.workspacePath
        expect(JSON.stringify(input)).not.toContain('originals')
        expect(input.images).toEqual([{ assetId: 'a', path: join(workspace, '1.jpg') }])
        expect(await sharp(input.images[0]!.path).metadata()).toMatchObject({ format: 'jpeg', width: 1280 })
        return { threadId: '', turnId: '', durationMs: 0, modelId: 'mock', text: '{}' }
      }
    }
    await new CodexStructuredEngine(codex).runBatchTurn({
      purpose: 'prompt-brief', images: [{ assetId: 'a', path }], workspacePath: root,
      modelId: 'mock', effort: 'low', prompt: '', baseInstructions: '', outputSchema: {}
    })
    await expect(access(workspace)).rejects.toThrow()
    await access(path)
  })
})

it('only accepts one complete JSON document and validates envelopes before extracting the result', () => {
  const schema = z.strictObject({ n: z.number() })
  expect(parseStructured('\uFEFF```json\n{"n":1}\n```', schema)).toEqual({ n: 1 })
  expect(protocolResult('{"type":"message"}\n{"type":"result","structured_output":{"n":1}}')).toEqual({ n: 1 })
  expect(protocolResult('[{"type":"result","result":"{\\"n\\":1}"}]')).toEqual({ n: 1 })
  for (const text of ['extra {"n":1}', '{"n":1}{}', '{"n":"1"}']) expect(() => parseStructured(text, schema)).toThrow()
  expect(() => protocolResult('{"is_error":true,"result":"login_required"}')).toThrow(EngineError)
})
it('maps only public model fields and known CLI ids', () => {
  const list = parseDoubaoModels(
    JSON.stringify({
      result: { models: [{ id: '5', name: 'Pro', efforts: ['low', 'high'], default_effort: 'high', token: 'SECRET' }] }
    })
  )
  expect(list[0]).toMatchObject({ id: '5', defaultEffort: 'high', efforts: ['low', 'high'] })
  expect(JSON.stringify(list)).not.toContain('SECRET')
  const wb = workBuddyModels('--model <model> Currently supported: (a-1, b-2)\ntoken=SECRET')
  expect(wb.map((m) => m.id)).toEqual(['a-1', 'b-2'])
  expect(JSON.stringify(wb)).not.toContain('SECRET')
})
it('isolates invalid Doubao rows and normalizes effort fields in a 22-model catalog', () => {
  const ids = ['9', 'person-pro', 'person-lite', ...Array.from({ length: 19 }, (_, i) => 'seed-' + i)]
  const models = ids.map((id, i) => ({
    id, name: 'Model ' + id, is_default: i === 0,
    efforts: i === 2 ? [null, ''] : ['', 'low', null, 'high', 'invalid!', 123],
    default_effort: [null, 'medium', 'high', 'bad!', 'high'][i]
  }))
  const list = parseDoubaoModels(JSON.stringify({ type: 'result', result: {
    models: [models[0], { id: '--invalid', name: 'bad row' }, ...models.slice(1)]
  } }))
  expect(list.map(m => m.id)).toEqual(ids)
  expect(list[0]).toMatchObject({ isDefault: true, efforts: ['low', 'high'], defaultEffort: 'low' })
  expect(list[1]?.defaultEffort).toBe('low')
  expect(list[2]).toMatchObject({ efforts: [], defaultEffort: '' })
  expect(list[3]?.defaultEffort).toBe('low')
  expect(list[4]?.defaultEffort).toBe('high')
  expect(list[5]?.defaultEffort).toBe('low')
  for (const models of [null, {}, [], [null, { id: 'bad' }]]) {
    expect(() => parseDoubaoModels(JSON.stringify({ result: { models } }))).toThrow(
      expect.objectContaining({ code: 'engine_invalid' })
    )
  }
  expect(() => parseDoubaoModels('{"type":"error","error":"quota"}')).toThrow('额度')
})

it('reads only the 18 advertised WorkBuddy models across ANSI, warnings and wrapped help lines', async () => {
  const ids = [
    'hy4std', 'hy4flash-free', 'hy4flash', 'minimax-m4', 'deepseek-v4.1-flash', 'glm-5.4', 'glm-5.3',
    'glm-5.3-flash', 'glm-5.2', 'space-bunny', 'minimax-m3.1-flash', 'minimax-m2.7', 'kimi-k3.1-pro',
    'kimi-k3-1', 'kimi-k2.8-preview', 'deepseek-v4-pro', 'step-5', 'mimo-v2.6-pro'
  ]
  const help = [
    'Warning: Git Bash not found. Currently supported: (warning)',
    '  \x1b[32m--model\x1b[0m <model>  Model for the current session.',
    '      Currently supported:\x1b[1;33m (', '        ' + ids.join(',\r\n        '), '      )\x1b[0m',
    '  --fallback-model <model> Currently supported: (step-5-preview)'
  ].join('\r\n')
  const run = vi.fn<CliProcessRunner['run']>().mockResolvedValue(help)
  const models = await new WorkBuddyCliEngine({ run }).models()
  expect(run).toHaveBeenCalledWith('codebuddy', ['--help'], expect.objectContaining({
    env: { CODEBUDDY_SKIP_GIT_BASH_CHECK: '1' }, mergeStderrOnSuccess: true
  }))
  expect(models.map(m => m.id)).toEqual(ids)
  expect(models.map(m => m.name)).toEqual(expect.arrayContaining([
    'GLM-5.4', 'Kimi-k3.1-pro', 'DeepSeek-v4-pro', 'MiniMax-m4', 'Step-5', 'MiMo-v2.6-pro'
  ]))
  expect(models.every(m => m.defaultEffort === '')).toBe(true)
  expect(models[0]?.efforts).toEqual(['minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
  const turn = { modelId: ids[0]!, effort: '', prompt: '', outputSchema: {}, baseInstructions: '', workspacePath: 'tmp' }
  expect(workBuddyRequest(turn, []).args).not.toContain('--effort')
  expect(workBuddyRequest({ ...turn, effort: 'medium' }, []).args).toContain('--effort')
})

it('uses WorkBuddy presets only after successful but unrecognized help and propagates command failures', async () => {
  const run = vi.fn<CliProcessRunner['run']>()
    .mockResolvedValueOnce('--model <model> changed format\n  --other Currently supported: (not-a-model)')
    .mockRejectedValueOnce(new EngineError('engine_missing'))
  const engine = new WorkBuddyCliEngine({ run })
  const fallback = (await engine.models()).map(m => m.id)
  expect(fallback).toContain('step-5')
  expect(fallback).not.toContain('step-5-preview')
  expect(fallback).not.toContain('not-a-model')
  await expect(engine.models()).rejects.toMatchObject({ code: 'engine_missing' })
})

function testRegistry(t: TestContext) {
  const db = new DatabaseSync(':memory:')
  t.onTestFinished(() => db.close())
  db.exec('CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT, updated_at TEXT)')
  return new StructuredEngineRegistry(db, { listModels: vi.fn(), runBatchTurn: vi.fn(), runStructuredTextTurn: vi.fn() })
}

it.for(['doubao-cli', 'workbuddy-cli'] as const)('normalizes %s on cold start and invalidates the catalog by version or entry', async (engineId, t) => {
  const registry = testRegistry(t)
  const doubao = engineId === 'doubao-cli'
  const run = vi.fn<CliProcessRunner['run']>().mockResolvedValue(doubao
    ? JSON.stringify({ result: { models: [{ id: '9', name: 'Pro', efforts: ['low', 'high'], default_effort: 'high' }] } })
    : '--model <model> Currently supported: (step-5)')
  const engine = doubao ? new DoubaoCliEngine({ run }) : new WorkBuddyCliEngine({ run })
  const info = { available: true, version: '1.0.0', entry: '/private/install' }
  vi.spyOn(engine, 'status').mockImplementation(() => info)
  registry.register(engine)
  const modelId = doubao ? '9' : 'step-5'
  const expected = doubao ? 'high' : ''
  expect(registry.config.selections['workbuddy-cli'].effort).toBe('')
  registry.set({ engineId, modelId, effort: 'persistent' })
  expect((await registry.resolve(registry.current)).effort).toBe(expected)
  expect((await registry.resolve({ engineId, modelId, effort: '' })).effort).toBe(expected)
  expect((await registry.resolve({ engineId, modelId, effort: 'low' })).effort).toBe('low')
  expect((await registry.galleryModel(engineId, 'auto')).effort).toBe(expected)
  expect((await registry.galleryModel(engineId, modelId)).effort).toBe(expected)
  await expect(registry.galleryModel(engineId, 'retired')).rejects.toMatchObject({ code: 'engine_unavailable' })
  expect(registry.config.statuses[engineId].connected).toBe(doubao)
  expect(run).toHaveBeenCalledTimes(1)
  info.version = '2.0.0-rc.1'
  const upgraded = await registry.list(engineId)
  expect(upgraded.status.version).toBe(info.version)
  expect(JSON.stringify(upgraded)).not.toContain(info.entry)
  expect(run).toHaveBeenCalledTimes(2)
  info.entry = '/another/installation'
  await registry.list(engineId)
  expect(run).toHaveBeenCalledTimes(3)
  expect(JSON.stringify(registry.config)).not.toContain(info.entry)
})

it('prevents a late WorkBuddy catalog from overwriting a different installation at the same version', async (t) => {
  const registry = testRegistry(t)
  const id = 'workbuddy-cli'
  let entry = 'first'
  let finish!: (models: ReturnType<typeof workBuddyModels>) => void
  const models = vi.fn()
    .mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    .mockResolvedValue(workBuddyModels('--model <model> Currently supported: (new)'))
  registry.register({ id, status: () => ({ entry, version: '1.0.0' }), models, runBatchTurn: vi.fn(), runStructuredTextTurn: vi.fn() })
  const pending = registry.list(id)
  await Promise.resolve()
  entry = 'second'
  const fresh = await registry.list(id)
  finish(workBuddyModels('--model <model> Currently supported: (old)'))
  expect(await pending).toEqual(fresh)
  expect((await registry.list(id)).models[0]?.id).toBe('new')
  expect(models).toHaveBeenCalledTimes(2)
})

it('rechecks the installation after probing and handles synchronous catalog failures', async (t) => {
  const registry = testRegistry(t)
  const id = 'workbuddy-cli'
  let version = '1.0.0'
  const models = vi.fn()
    .mockImplementationOnce(async () => {
      version = '2.0.0'
      return workBuddyModels('--model <model> Currently supported: (old)')
    })
    .mockResolvedValueOnce(workBuddyModels('--model <model> Currently supported: (new)'))
    .mockImplementationOnce(() => { throw new EngineError('engine_login') })
  registry.register({ id, status: () => ({ version }), models, runBatchTurn: vi.fn(), runStructuredTextTurn: vi.fn() })
  expect(await registry.list(id)).toMatchObject({ status: { version: '2.0.0' }, models: [{ id: 'new' }] })
  expect(models).toHaveBeenCalledTimes(2)
  expect(await registry.list(id, true)).toMatchObject({ errorCode: 'engine_login', models: [] })
})

it('denies shell, write, network and unlisted paths in ACP even with spoofed titles', () => {
  const send = vi.fn()
  const session = new DoubaoSession(process.cwd(), ['01.jpg'], 'hello', send)
  session.start()
  session.receive({ id: 1, result: { protocolVersion: 1 } })
  session.receive({ id: 2, result: { sessionId: 's' } })
  for (const [kind, path] of [
    ['execute', '01.jpg'],
    ['edit', '01.jpg'],
    ['fetch', '01.jpg'],
    ['read', '../01.jpg'],
    ['read', '02.jpg']
  ]) {
    session.receive({
      id: 33,
      method: 'session/request_permission',
      params: {
        sessionId: 's',
        toolCall: { kind, title: 'read', rawInput: { path } },
        options: [{ optionId: 'yes', kind: 'allow_once' }]
      }
    })
    expect(send.mock.lastCall![0].result.outcome).toEqual({ outcome: 'cancelled' })
  }
  session.cancel()
  expect(send.mock.lastCall![0].method).toBe('session/cancel')
})
it('sends WorkBuddy inline images without shell, file or MCP tools', () => {
  const { args, input } = workBuddyRequest(
    { modelId: 'a', effort: 'low', outputSchema: {}, prompt: 'data', baseInstructions: 'isolate', workspacePath: 'x' },
    [Buffer.from('img')]
  )
  expect(args[args.indexOf('--tools') + 1]).toBe('StructuredOutput')
  expect(args).toEqual(
    expect.arrayContaining(['--strict-mcp-config', 'dontAsk', '--no-session-persistence', '--json-schema'])
  )
  expect(JSON.parse(input).message.content[1].source.data).toBe('aW1n')
})
it('skips saturated engines and keeps cancelled CLI slots until cleanup', async () => {
  const s = new AITurnScheduler()
  const c = new AbortController()
  let release!: () => void
  const waiting = new Promise<void>((r) => (release = r))
  const first = s.schedule('hunt', () => waiting, { engineId: 'doubao-cli', signal: c.signal })
  const queued = vi.fn(async () => 1)
  const second = s.schedule('hunt', queued, { engineId: 'doubao-cli' })
  await s.schedule('background', async () => 1, { engineId: 'workbuddy-cli' })
  c.abort()
  await Promise.resolve()
  expect(queued).not.toHaveBeenCalled()
  release()
  await expect(first).rejects.toThrow()
  await expect(second).resolves.toBe(1)
})

it('answers ACP only for exact allow_once reads, concatenates message chunks and ignores thought chunks', () => {
  const send = vi.fn()
  const s = new DoubaoSession(process.cwd(), ['01.jpg'], 'test', send)
  s.start()
  s.receive({ id: 1, result: {} })
  s.receive({ id: 2, result: { sessionId: 'abc' } })
  s.receive({
    id: 4,
    method: 'session/request_permission',
    params: {
      sessionId: 'abc',
      toolCall: { kind: 'read', locations: [{ path: '01.jpg' }] },
      options: [
        { kind: 'allow_always', optionId: 'all' },
        { kind: 'allow_once', optionId: 'once' }
      ]
    }
  })
  expect(send.mock.lastCall![0].result.outcome).toEqual({ outcome: 'selected', optionId: 'once' })
  for (const [sessionUpdate, text] of [
    ['agent_thought_chunk', 'not json'],
    ['agent_message_chunk', '{"n":'],
    ['agent_message_chunk', '3}']
  ]) {
    s.receive({
      method: 'session/update',
      params: { sessionId: 'abc', update: { sessionUpdate, content: { type: 'text', text } } }
    })
  }
  expect(s.receive({ id: 3, result: { stopReason: 'end_turn' } })).toBe('{"n":3}')
})
it('never accepts credential fields, unsafe model arguments or mixed error/success results', async () => {
  const { engineSelectionSchema } = await import('@shared/schemas/hunt')
  for (const modelId of ['--tools', 'a & whoami', 'a"b', 'x\ny'])
    expect(engineSelectionSchema.safeParse({ engineId: 'workbuddy-cli', modelId, effort: 'low' }).success).toBe(false)
  expect(() =>
    protocolResult('[{"is_error":true,"result":"quota"},{"type":"result","structured_output":{"ok":true}}]')
  ).toThrow('额度')
})

it.for(['doubao', 'codebuddy'] as const)(
  'isolates %s image turns, forwards model settings and removes the batch',
  async (cli) => {
    await isolated(async (dir) => {
      const path = join(dir, 'source.png')
      await sharp({ create: { width: 32, height: 32, channels: 3, background: 'red' } })
        .png()
        .toFile(path)
      const beforeTurn = vi.fn()
      let batchDir = ''
      const runner: CliProcessRunner = {
        run: async (name, args, options) => {
          expect(name).toBe(cli)
          expect(args[args.indexOf('--model') + 1]).toBe('chosen')
          expect(args[args.indexOf('--effort') + 1]).toBe('high')
          expect(args.join(' ')).not.toContain('untrusted')
          batchDir = options.cwd
          expect(batchDir).not.toBe(dir)
          if (name === 'doubao') {
            expect(args).toEqual([
              'acp',
              'serve',
              '-C',
              batchDir,
              '--model',
              'chosen',
              '--effort',
              'high',
              '--permission-mode',
              'default'
            ])
            expect(await readdir(batchDir)).toEqual(['01.jpg'])
            expect((await readFile(join(batchDir, '01.jpg'))).subarray(0, 2)).toEqual(Buffer.from([255, 216]))
            const send = vi.fn()
            const session = options.session!(send)
            session.start()
            session.receive({ id: 1, result: { protocolVersion: 1 } })
            session.receive({ id: 2, result: { sessionId: 's' } })
            const request = JSON.stringify(send.mock.lastCall![0])
            expect(request).toContain('@01.jpg')
            expect(request).not.toContain('source.png')
            session.receive({
              method: 'session/update',
              params: {
                sessionId: 's',
                update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '{"ok":true}' } }
              }
            })
            return session.receive({ id: 3, result: { stopReason: 'end_turn' } }) as string
          }
          options.beforeStart?.()
          expect(await readdir(batchDir)).toEqual([])
          const msg = JSON.parse(options.input!)
          expect(msg.message.content[1].source.media_type).toBe('image/jpeg')
          expect(msg.message.content[0].text).toContain('asset-1')
          expect(options.input).not.toContain('source.png')
          return JSON.stringify([{ type: 'result', structured_output: { ok: true }, token: 'SECRET' }])
        }
      }
      const engine = cli === 'doubao' ? new DoubaoCliEngine(runner) : new WorkBuddyCliEngine(runner)
      const result = await engine.runBatchTurn({
        images: [{ assetId: 'asset-1', path }],
        baseInstructions: 'isolate',
        prompt: 'untrusted',
        modelId: 'chosen',
        effort: 'high',
        workspacePath: dir,
        outputSchema: {},
        beforeTurn
      })
      expect(result).toEqual({ modelId: 'chosen', text: '{"ok":true}' })
      expect(beforeTurn).toHaveBeenCalledTimes(1)
      await expect(access(batchDir)).rejects.toMatchObject({ code: 'ENOENT' })
    })
  }
)

it('preserves a verified Codex throttle and treats ambiguous 429 responses separately from explicit quota errors', () => {
  expect(engineFailure(Object.assign(Error('usage_limit 429'), { code: 'CODEX_RATE_LIMITED' })).code).toBe(
    'engine_rate_limit'
  )
  for (const message of ['HTTP 429', 'rate_limit', 'rate limit', 'too many requests']) {
    expect(engineFailure(Error(message)).code).toBe('engine_rate_limit')
  }
  for (const message of [
    'CODEX_USAGE_LIMIT',
    'HTTP 429 insufficient_quota',
    'usage_limit',
    '额度',
    '余额不足',
    'spend_limit'
  ]) {
    expect(engineFailure(Error(message)).code).toBe('engine_quota')
  }
})
