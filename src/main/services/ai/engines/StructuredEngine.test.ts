import { readdir, readFile, access, mkdir } from 'node:fs/promises'
import { CodexStructuredEngine, type HuntCodex } from './CodexStructuredEngine'
import { join } from 'node:path'
import sharp from 'sharp'
import { isolated, type CliProcessRunner } from './CliProcessRunner'
import { it, expect, vi } from 'vitest'
import { z } from 'zod'
import { parseStructured, protocolResult, EngineError, engineFailure } from './StructuredEngine'
import { AITurnScheduler } from './AITurnScheduler'
import { DoubaoCliEngine, DoubaoSession, parseDoubaoModels } from './DoubaoCliEngine'
import { WorkBuddyCliEngine, workBuddyRequest, workBuddyModels } from './WorkBuddyCliEngine'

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
  expect(wb.map((m) => m.id)).toContain('a-1')
  expect(JSON.stringify(wb)).not.toContain('SECRET')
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
