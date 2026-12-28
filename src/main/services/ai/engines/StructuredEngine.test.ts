import { execFileSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { readdir, readFile, access, mkdir, writeFile, unlink, mkdtemp, rm, rename } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { CodexStructuredEngine, type HuntCodex } from './CodexStructuredEngine'
import { basename, dirname, join, sep } from 'node:path'
import sharp from 'sharp'
import { isolated, type CliProcessRunner } from './CliProcessRunner'
import { beforeEach, describe, it, expect, vi, type TestContext } from 'vitest'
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

function acp(cwd: string, files = ['01.jpg', '02.jpg']) {
  const send = vi.fn()
  const session = new DoubaoSession(cwd, files, 'hello', send)
  session.start()
  session.receive({ id: 1, result: { protocolVersion: 1 } })
  session.receive({ id: 2, result: { sessionId: 's' } })
  const prompt: string = send.mock.lastCall![0].params.prompt[0].text
  function permission(toolCall: object, params: object = {}) {
    session.receive({
      id: 33,
      method: 'session/request_permission',
      params: {
        sessionId: 's', toolCall,
        options: [{ optionId: 'all', kind: 'allow_always' }, { optionId: 'once', kind: 'allow_once' }],
        ...params
      }
    })
    return send.mock.lastCall![0].result.outcome
  }
  function update(fields: object) {
    session.receive({ method: 'session/update', params: { sessionId: 's', update: fields } })
  }
  function finish() {
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '{"n":3}' } })
    return session.receive({ id: 3, result: { stopReason: 'end_turn' } })
  }
  return { session, send, prompt, permission, update, finish }
}

const selected = { outcome: 'selected', optionId: 'once' }
const cancelled = { outcome: 'cancelled' }
const permissionError = expect.objectContaining({ code: 'engine_permission' })
const read = (path: string) => ({ kind: 'read', locations: [{ path }] })
const completed = (path: string) => ({
  sessionUpdate: 'tool_call_update', toolCallId: 'retry', status: 'completed', ...read(path)
})
const dataDir = process.platform === 'win32' ? process.env.LOCALAPPDATA || join(homedir(), 'AppData/Local')
  : process.platform === 'darwin' ? join(homedir(), 'Library/Application Support')
  : process.env.XDG_DATA_HOME || join(homedir(), '.local/share')
const internal = join(dataDir, 'doubao_cli/agent_mode/123/workspace/.sessions/456/agents/m_example/01.jpg')
function missing(path = internal) {
  // Doubao 2.39.2 reports this native failure as "completed".
  const error = { errorMessage: 'FILE_NOT_FOUND: ' + path + ' [parent_dir_not_exists: ' + dirname(path) + ']' }
  return {
    ...completed(path), toolCallId: 'first', title: '读取图片文件',
    rawOutput: 'Native execution failed: ' + JSON.stringify(error) + '. Fix the condition and retry.'
  }
}

describe('Doubao ACP batch reads', () => {
  let cwd: string, file: string
  beforeEach(async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'muse 图片 测试-'))
    t.onTestFinished(() => rm(root, { recursive: true, force: true }))
    cwd = realpathSync.native(root)
    file = join(cwd, '01.jpg')
    await writeFile(file, 'one')
    await writeFile(join(cwd, '02.jpg'), 'two')
  })

  it('lists canonical absolute image paths in order without @ references', () => {
    const { prompt } = acp(cwd)
    expect(prompt).toContain('1. ' + file + '\n2. ' + join(cwd, '02.jpg'))
    expect(prompt).not.toContain('@01.jpg')
  })

  it('permits only one-time reads with nullable input or safe integer ranges', () => {
    const { permission } = acp(cwd)
    expect(permission({ ...read(file), rawInput: null })).toEqual(selected)
    expect(permission({ kind: 'read', rawInput: { file_path: file, offset: 0, limit: 5 } })).toEqual(selected)
    expect(permission({ ...read(file), rawInput: { filePath: file, limit: 0 } })).toEqual(selected)
  })

  it('cancels a relative request and all subsequent requests, even valid ones', () => {
    const { permission, finish, session, send } = acp(cwd)
    expect(permission(read('01.jpg'))).toEqual(cancelled)
    expect(permission(read(file))).toEqual(cancelled)
    expect(() => finish()).toThrow(permissionError)
    session.cancel()
    expect(send.mock.lastCall![0].method).toBe('session/cancel')
  })

  it('denies unsafe operations, parameters, sessions and options independently', () => {
    for (const kind of ['execute', 'edit', 'fetch', 'search', '', undefined]) {
      expect(acp(cwd).permission({ ...read(file), title: 'read', kind })).toEqual(cancelled)
    }
    for (const rawInput of [{ pattern: '*.jpg' }, { offset: -1 }, { limit: 1.5 }, { offset: '0' },
      { limit: Number.MAX_SAFE_INTEGER + 1 }, { path: file, filePath: internal }, { paths: [file, internal] }]) {
      expect(acp(cwd).permission({ ...read(file), rawInput })).toEqual(cancelled)
    }
    expect(acp(cwd).permission({ kind: 'read', rawInput: null })).toEqual(cancelled)
    expect(acp(cwd).permission({ kind: 'read', locations: [{ path: file }, { path: internal }] })).toEqual(cancelled)
    expect(acp(cwd).permission(read(file), { sessionId: 'other' })).toEqual(cancelled)
    expect(acp(cwd).permission(read(file), { options: [{ kind: 'allow_always', optionId: 'all' }] })).toEqual(cancelled)
    expect(acp(cwd).permission(read(file), { options: [
      { kind: 'allow_always', optionId: 'both' }, { kind: 'allow_once', optionId: 'both' }
    ] })).toEqual(cancelled)
    expect(acp(cwd).permission(missing())).toEqual(cancelled)
  })

  it('rejects malformed and out-of-batch paths before resolving any of them', () => {
    const paths = ['', '01.jpg', 'C:01.jpg', '\\\\evil\\share\\01.jpg', '//evil/share/01.jpg',
      '\\\\?\\' + file, '\\\\.\\' + file, file + ':data', file + '\0', file + '\n', file + '*', file + '?',
      cwd + sep + '..' + sep + basename(cwd) + sep + '01.jpg', join(cwd + '-outside', '01.jpg'), join(cwd, '03.jpg')]
    const native = vi.spyOn(realpathSync, 'native')
    try {
      for (const path of paths) {
        const s = acp(cwd)
        native.mockClear()
        expect(s.permission(read(path))).toEqual(cancelled)
        expect(() => s.update(completed(path))).toThrow(permissionError)
        expect(native).not.toHaveBeenCalled()
      }
    } finally {
      native.mockRestore()
    }
  })

  it('rechecks file existence and type at the time of the read', async () => {
    const first = acp(cwd), second = acp(cwd)
    await unlink(file)
    expect(first.permission(read(file))).toEqual(cancelled)
    await mkdir(file)
    expect(second.permission(read(file))).toEqual(cancelled)
  })

  it('does not grant a replacement regular file at the very same path', async () => {
    const s = acp(cwd)
    await rename(file, join(cwd, 'original.jpg'))
    await writeFile(file, 'unrelated')
    expect(s.permission(read(file))).toEqual(cancelled)
  })

  it('replays the native failure then a real, incremental image read', () => {
    const s = acp(cwd)
    s.update({ sessionUpdate: 'tool_call', toolCallId: 'first', kind: 'read', locations: [], status: 'in_progress' })
    s.update(missing())
    s.update({ sessionUpdate: 'tool_call', toolCallId: 'retry', kind: 'read', rawInput: null })
    s.update({ sessionUpdate: 'tool_call_update', toolCallId: 'retry', locations: [{ path: file }] })
    s.update({ sessionUpdate: 'tool_call_update', toolCallId: 'retry', status: 'completed',
      rawOutput: 'Read media file ' + file + ' (image). See the attachment in the multimodal content that follows.' })
    expect(s.finish()).toBe('{"n":3}')
  })

  it('requires a later successful update for the very same image', () => {
    const withoutRetry = acp(cwd)
    withoutRetry.update(missing())
    expect(() => withoutRetry.finish()).toThrow(permissionError)
    const s = acp(cwd)
    s.update(completed(file))
    s.update(missing())
    s.update({ sessionUpdate: 'tool_call_update', toolCallId: 'retry', title: 'late title' })
    expect(() => s.finish()).toThrow(permissionError)
  })

  it('does not treat progress, errors or a different image as a successful retry', () => {
    for (const update of [completed(join(cwd, '02.jpg')), { ...completed(file), status: 'in_progress' },
      { ...completed(file), status: 'failed' }, { ...completed(file), rawOutput: missing().rawOutput },
      { ...completed(file), rawOutput: { errorMessage: 'FILE_NOT_FOUND: ' + file } },
      { ...completed(file), rawOutput: 'FILE_NOT_FOUND: ' + file },
      { ...completed(file), content: [{ type: 'content', content: { type: 'text', text: missing(file).rawOutput } }] }]) {
      const pending = acp(cwd)
      pending.update(missing())
      pending.update(update)
      expect(() => pending.finish()).toThrow(permissionError)
    }
  })

  it('checks late failure output on an apparently completed retry', () => {
    const s = acp(cwd)
    s.update(missing())
    s.update(completed(file))
    s.update({ sessionUpdate: 'tool_call_update', toolCallId: 'retry', rawOutput: missing(file).rawOutput })
    expect(() => s.finish()).toThrow(permissionError)
  })

  it('tracks separate images and accepts only their own completed retries', () => {
    const s = acp(cwd)
    const other = internal.replace('01.jpg', '02.jpg')
    s.update(missing())
    s.update({ ...missing(other), toolCallId: 'second',
      rawOutput: 'Native execution failed: ' + JSON.stringify({ errorMessage: 'FILE_NOT_FOUND: ' + other }) + '. Fix the condition and retry.' })
    s.update(completed(join(cwd, '02.jpg')))
    s.update({ ...completed(file), toolCallId: 'retry1' })
    expect(s.finish()).toBe('{"n":3}')
  })

  it('tolerates the internal failure only once per image across tool calls', () => {
    const duplicate = acp(cwd)
    duplicate.update(missing())
    expect(() => duplicate.update(missing())).toThrow(permissionError)
    for (const recovered of [false, true]) {
      const s = acp(cwd)
      s.update(missing())
      if (recovered) s.update(completed(file))
      expect(() => s.update({ ...missing(), toolCallId: 'again' })).toThrow(permissionError)
    }
  })

  it('merges a split diagnostic without counting the same native output twice', () => {
    const s = acp(cwd)
    const miss = missing()
    s.update(miss)
    s.update({ sessionUpdate: 'tool_call_update', toolCallId: miss.toolCallId,
      content: [{ type: 'content', content: { type: 'text', text: miss.rawOutput } }] })
    s.update(completed(file))
    expect(s.finish()).toBe('{"n":3}')
    const unsafe = acp(cwd)
    unsafe.update(miss)
    expect(() => unsafe.update({ sessionUpdate: 'tool_call_update', toolCallId: miss.toolCallId,
      content: [{ type: 'content', content: { type: 'image', data: 'abc' } }] })).toThrow(permissionError)
  })

  it('rejects forged failures, returned content, unknown calls and mixed targets', () => {
    const failure = missing()
    for (const update of [
      missing(join(cwd, 'outside', '01.jpg')), missing(internal.replace('agent_mode', 'other')),
      missing(internal.replace('01.jpg', '03.jpg')), missing(internal.replace('01.jpg', 'x/../01.jpg')),
      missing('\\\\evil\\share\\01.jpg'), { ...failure, sessionUpdate: 'tool_call' },
      { ...failure, toolCallId: '' }, { ...failure, kind: 'edit' }, { ...failure, kind: undefined },
      { ...failure, locations: [{ path: internal }, { path: file }] },
      { ...failure, rawOutput: 'FILE_NOT_FOUND: ' + internal }, { ...failure, rawOutput: failure.rawOutput + ' more' },
      { ...failure, rawOutput: missing(internal + 'x').rawOutput }, { ...failure, rawOutput: missing(file).rawOutput },
      { ...failure, rawInput: { path: internal } }, { ...failure, rawInput: { pattern: '**' } },
      { ...failure, content: [{ type: 'content', content: { type: 'image', data: 'abc' } }] },
      { ...failure, content: [{ type: 'content', content: { type: 'text', text: 'file contents' } }] },
      { ...completed(file), sessionUpdate: 'tool_call', locations: [] },
      { ...completed(file), rawInput: { pattern: '**' } }, { ...completed(file), kind: undefined }
    ]) expect(() => acp(cwd).update(update)).toThrow(permissionError)
  })

  it('blocks even read progress or a permission request in a text-only turn', () => {
    const s = acp(cwd, [])
    expect(s.prompt).toContain('禁止访问任何文件。')
    expect(() => s.update({ sessionUpdate: 'tool_call', toolCallId: 'a', kind: 'read' })).toThrow(permissionError)
    expect(acp(cwd, []).permission(read(file))).toEqual(cancelled)
  })

  it.runIf(process.platform === 'win32')('expands real DOS temp paths and handles drive case, spaces and Chinese', async () => {
    const short = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      '[Console]::OutputEncoding = [Text.Encoding]::UTF8; (New-Object -ComObject Scripting.FileSystemObject).GetFolder($env:TEMP).ShortPath'
    ], { encoding: 'utf8', windowsHide: true, env: { ...process.env, TEMP: cwd } }).trim()
    vi.stubEnv('TEMP', short)
    try {
      await isolated(async (dir) => {
        expect(dir).toBe(realpathSync.native(dir))
        expect(dirname(dir)).toBe(cwd)
        await writeFile(join(dir, '01.jpg'), 'one')
        const s = acp(dir, ['01.jpg'])
        const alias = join(short, basename(dir), '01.jpg')
        expect(s.permission(read(alias))).toEqual(selected)
        expect(s.permission(read(join(dir, '01.jpg').replace(/^./, c => c.toLowerCase()).replaceAll('\\', '/')))).toEqual(selected)
        s.update(completed(alias))
        expect(s.finish()).toBe('{"n":3}')
      })
    } finally {
      vi.unstubAllEnvs()
    }
  })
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

it('concatenates ACP message chunks and ignores thought chunks', () => {
  const { session: s } = acp(process.cwd(), [])
  for (const [sessionUpdate, text] of [
    ['agent_thought_chunk', 'not json'],
    ['agent_message_chunk', '{"n":'],
    ['agent_message_chunk', '3}']
  ]) {
    s.receive({
      method: 'session/update',
      params: { sessionId: 's', update: { sessionUpdate, content: { type: 'text', text } } }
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

describe('Doubao permission mode negotiation', () => {
  const turn = { modelId: 'flash', effort: '', prompt: '', baseInstructions: '', outputSchema: {}, workspacePath: 'tmp' }
  const unavailable = '所选权限模式不可用。'
  const modes = ['ask_always', 'plan', 'default', 'auto']

  it('distinguishes an unsupported mode from an actual permission denial', () => {
    for (const message of [unavailable, 'Permission mode unavailable', 'permission-mode "plan" is invalid',
      'Permission mode not supported', 'Invalid value for --permission-mode']) {
      expect(engineFailure(message).code).toBe('engine_unavailable')
      expect(engineFailure(Error(message)).code).toBe('engine_unavailable')
    }
    expect(engineFailure('权限请求已拒绝').code).toBe('engine_permission')
    expect(engineFailure('permission denied').code).toBe('engine_permission')
  })

  it('tries only safe modes, charges one turn and caches success per entry and version', async () => {
    const beforeTurn = vi.fn()
    const tried: string[] = []
    const engine = new DoubaoCliEngine({
      async run(_name, args, options) {
        const mode = args[args.indexOf('--permission-mode') + 1]!
        tried.push(mode)
        if (mode !== 'auto') throw engineFailure(unavailable)
        const s = options.session!(() => {})
        s.receive({ id: 2, result: { sessionId: 's', modes: { currentModeId: 'auto' },
          configOptions: [{ id: '_permissions', currentValue: 'ask_risky' }] } })
        s.receive({ method: 'session/update', params: { sessionId: 's', update: {
          sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '{"ok":true}' }
        } } })
        return s.receive({ id: 3, result: { stopReason: 'end_turn' } }) as string
      }
    })
    const info = { available: true, entry: 'first', version: '2.42.1' }
    vi.spyOn(engine, 'status').mockReturnValue(info)
    const run = () => engine.runStructuredTextTurn({ ...turn, beforeTurn })
    await expect(run()).resolves.toMatchObject({ text: '{"ok":true}' })
    expect(tried).toEqual(modes)
    expect(beforeTurn).toHaveBeenCalledTimes(1)
    await run()
    expect(tried.splice(0)).toEqual([...modes, 'auto'])
    info.version = '2.42.2'
    await run()
    expect(tried.splice(0)).toEqual(modes)
    info.entry = 'other'
    await run()
    expect(tried).toEqual(modes)
    expect(beforeTurn).toHaveBeenCalledTimes(4)
  })

  it('stops after the four safe modes if session/new rejects all of them', async () => {
    const beforeTurn = vi.fn()
    const run = vi.fn<CliProcessRunner['run']>(async (_name, _args, options) => {
      const s = options.session!(() => {})
      s.receive({ id: 2, error: { message: 'permission-mode unsupported' } })
      return '{}'
    })
    await expect(new DoubaoCliEngine({ run }).runStructuredTextTurn({ ...turn, beforeTurn }))
      .rejects.toMatchObject({ code: 'engine_unavailable' })
    expect(run.mock.calls.map(([, args]) => args.at(-1))).toEqual(modes)
    expect(beforeTurn).not.toHaveBeenCalled()
  })

  it('never falls back on a generic startup failure or a real permission denial', async () => {
    for (const error of [new EngineError('engine_unavailable'), new EngineError('engine_permission'),
      new EngineError('engine_login'), new EngineError('engine_timeout'),
      engineFailure('Invalid model.\nUsage: doubao acp serve --permission-mode <mode>'),
      engineFailure('permission-mode: ask_always\nLogin unavailable')]) {
      const run = vi.fn<CliProcessRunner['run']>().mockRejectedValue(error)
      await expect(new DoubaoCliEngine({ run }).runStructuredTextTurn(turn)).rejects.toBe(error)
      expect(run).toHaveBeenCalledTimes(1)
    }
  })

  it('stops negotiation immediately if cancelled between attempts', async () => {
    const controller = new AbortController()
    const reason = new Error('cancelled')
    const run = vi.fn<CliProcessRunner['run']>(async () => {
      controller.abort(reason)
      throw engineFailure(unavailable)
    })
    await expect(new DoubaoCliEngine({ run }).runStructuredTextTurn({ ...turn, signal: controller.signal }))
      .rejects.toBe(reason)
    expect(run).toHaveBeenCalledTimes(1)
  })

  it('does not repeat a dispatched prompt even if the mode error is reported late', async () => {
    const beforeTurn = vi.fn()
    const run = vi.fn<CliProcessRunner['run']>(async (_name, _args, options) => {
      const s = options.session!(() => {})
      s.receive({ id: 2, result: { sessionId: 's' } })
      s.receive({ id: 3, error: { message: unavailable } })
      return '{}'
    })
    await expect(new DoubaoCliEngine({ run }).runStructuredTextTurn({ ...turn, beforeTurn }))
      .rejects.toMatchObject({ code: 'engine_unavailable' })
    expect(run).toHaveBeenCalledTimes(1)
    expect(beforeTurn).toHaveBeenCalledTimes(1)
  })

  it.each([
    { modes: { currentModeId: 'bypass_permissions' } },
    { modes: { currentModeId: 'default' }, configOptions: [
      { id: 'model', currentValue: 'flash' }, { id: '_permissions', currentValue: 'always_allow' }
    ] }
  ])('rejects an unrestricted session before reserving or sending a prompt: %j', (settings) => {
    const send = vi.fn(), beforeTurn = vi.fn()
    const session = new DoubaoSession(process.cwd(), [], 'hello', send, beforeTurn)
    expect(() => session.receive({ id: 2, result: { sessionId: 's', ...settings } })).toThrow(permissionError)
    expect(beforeTurn).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
  })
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
              'ask_always'
            ])
            expect(await readdir(batchDir)).toEqual(['01.jpg'])
            expect((await readFile(join(batchDir, '01.jpg'))).subarray(0, 2)).toEqual(Buffer.from([255, 216]))
            const send = vi.fn()
            const session = options.session!(send)
            session.start()
            session.receive({ id: 1, result: { protocolVersion: 1 } })
            session.receive({ id: 2, result: { sessionId: 's' } })
            const request = send.mock.lastCall![0].params.prompt[0].text
            expect(request).toContain(join(batchDir, '01.jpg'))
            expect(request).not.toContain('@01.jpg')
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
