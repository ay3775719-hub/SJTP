import { basename, dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { lstatSync, realpathSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { z } from 'zod'
import { effortSchema, modelIdSchema } from '@shared/schemas/hunt'
import { CliProcessRunner, isolated, jpegBatch, locate } from './CliProcessRunner'
import { doubaoDataDir } from './cliLocator'
import {
  type StructuredEngine,
  type EngineModel,
  type Turn,
  protocolResult,
  engineFailure,
  EngineError,
  PermissionModeUnavailable,
  promptFor,
  parseStructured
} from './StructuredEngine'

export function parseDoubaoModels(output: string): EngineModel[] {
  const row = z.object({
    id: modelIdSchema,
    name: z.string().min(1).max(160),
    efforts: z.array(z.unknown()).default([]),
    default_effort: effortSchema.nullish().catch(null),
    is_default: z.boolean().optional()
  })
  const parsed = z.object({ models: z.array(z.unknown()) }).safeParse(protocolResult(output))
  if (!parsed.success) throw new EngineError('engine_invalid')
  const models: EngineModel[] = []
  for (const value of parsed.data.models) {
    const result = row.safeParse(value)
    if (!result.success) continue
    const m = result.data
    const efforts = m.efforts.filter((x): x is string => !!x && effortSchema.safeParse(x).success)
    const preferred = m.default_effort ?? ''
    models.push({
      id: m.id,
      name: m.name,
      efforts,
      defaultEffort: efforts.includes(preferred) ? preferred : efforts[0] ?? '',
      isDefault: m.is_default,
      visionSupport: 'unknown'
    })
  }
  if (!models.length) throw new EngineError('engine_invalid')
  return models
}
type Send = (message: object) => void
const permissionModes = ['ask_always', 'plan', 'default', 'auto'] as const
const newSession = z.object({
  sessionId: z.string().min(1),
  modes: z.object({ currentModeId: z.string() }).nullish(),
  configOptions: z.array(z.object({ id: z.string(), currentValue: z.unknown().optional() })).nullish()
})
const range = z.number().int().nonnegative().optional()
const call = z.object({
  kind: z.literal('read').optional(),
  locations: z.array(z.strictObject({ path: z.string(), line: range })).optional(),
  rawInput: z.strictObject({
    path: z.string().optional(), file_path: z.string().optional(), filePath: z.string().optional(),
    offset: range, limit: range
  }).nullish(),
  status: z.enum(['pending', 'in_progress', 'completed', 'failed']).optional(),
  rawOutput: z.unknown().optional(),
  content: z.array(z.unknown()).optional()
})
type ReadCall = z.infer<typeof call>

// Lexical check only. Never resolve a model-supplied path to discover if it is in scope.
function pathKey(path: string) {
  const win = process.platform === 'win32'
  if (win ? !/^[a-z]:[\\/]/i.test(path) : !path.startsWith('/') || path.includes('\\')) return
  const local = win ? path.slice(2).replaceAll('\\', '/') : path
  if (/[:*?\x00-\x1f\x7f-\x9f]/.test(local) || local.split('/').slice(1).some(p => !p || p === '.' || p === '..')) return
  return win ? path[0]!.toLowerCase() + ':' + local : local
}

type BatchFile = { canonical: string; dev: bigint; ino: bigint }
function nativeFile(path: string): BatchFile | undefined {
  try {
    const stat = lstatSync(path, { bigint: true })
    if (stat.isFile()) return { canonical: realpathSync.native(path), dev: stat.dev, ino: stat.ino }
  } catch { /* Missing, replaced or inaccessible batch file. */ }
}

function inputPaths({ rawInput }: ReadCall) {
  return [rawInput?.path, rawInput?.file_path, rawInput?.filePath].filter((p): p is string => p !== undefined)
}

function successfulRead({ status, rawOutput, content }: ReadCall) {
  if (status !== 'completed' || (rawOutput != null && typeof rawOutput !== 'string')) return false
  const failure = /Native execution failed:|FILE_NOT_FOUND:/
  if (rawOutput && failure.test(rawOutput)) return false
  return !content?.some(item => {
    const text = z.object({ content: z.object({ text: z.string() }) }).safeParse(item)
    return text.success && failure.test(text.data.content.text)
  })
}

// Doubao 2.39.x can report a completed native failure under its own session root
// before retrying the batch path. This exception never grants a permission.
function internalReadMiss(call: ReadCall, files: string[]) {
  const { locations, rawOutput, content, status } = call
  if (locations?.length !== 1 || inputPaths(call).length || (status !== 'completed' && status !== 'failed')) return
  const path = locations[0]!.path
  const name = basename(path)
  const root = doubaoDataDir()
  const prefix = root && pathKey(join(root, 'agent_mode'))
  const key = pathKey(path)
  if (!prefix || !key || !files.includes(name) || !key.startsWith(prefix + '/')) return
  const folder = key.slice(prefix.length + 1, -name.length)
  if (!/^[\w-]+\/workspace\/\.sessions\/[\w-]+\/agents\/[\w-]+\/$/.test(folder)) return
  if (typeof rawOutput !== 'string') return
  const match = /^Native execution failed: (\{.*\})\. Fix the condition and retry\.$/.exec(rawOutput)
  if (!match) return
  try {
    const { errorMessage } = z.strictObject({ errorMessage: z.string() }).parse(JSON.parse(match[1]!))
    const expected = 'FILE_NOT_FOUND: ' + path
    if (!errorMessage.startsWith(expected)) return
    const detail = errorMessage.slice(expected.length)
    if (detail && !/^ \[parent_dir_not_exists: [^\[\]\r\n]+\]$/.test(detail)) return
    // Some builds repeat the diagnostic as ACP text. No other content is safe here.
    const diagnostic = z.strictObject({
      type: z.literal('content'), content: z.strictObject({ type: z.literal('text'), text: z.literal(rawOutput) })
    })
    if (content?.some(item => !diagnostic.safeParse(item).success)) return
    return name
  } catch { return }
}

// ACP returns read locations only in tool_call_update. Permission requests, unlike
// progress notifications, must identify the exact file before we grant a read.
export class DoubaoSession {
  private session = ''
  private reply = ''
  private denied = false
  private paths = new Map<string, BatchFile>()
  private calls = new Map<string, ReadCall>()
  // Each miss stays in this map for the entire turn. A fresh completion supplies its retry ID.
  private retries = new Map<string, string | null>()
  constructor(
    private cwd: string,
    private files: string[],
    private prompt: string,
    private send: Send,
    private beforeTurn?: () => void
  ) {}
  private prepareBatch() {
    if (!this.files.length) return
    try {
      if (!pathKey(this.cwd)) throw new EngineError('engine_permission')
      const dirs = new Set([this.cwd])
      this.cwd = realpathSync.native(this.cwd)
      if (!pathKey(this.cwd)) throw new EngineError('engine_permission')
      dirs.add(this.cwd)
      // isolated() expands Windows TEMP. Keep its original DOS spelling as
      // an alias only when it identifies the same trusted parent directory.
      if (process.platform === 'win32' && pathKey(tmpdir()) &&
        pathKey(realpathSync.native(tmpdir())) === pathKey(dirname(this.cwd))) {
        dirs.add(join(tmpdir(), basename(this.cwd)))
      }
      for (const file of this.files) {
        if (!/^\d{2}\.jpg$/.test(file)) throw new EngineError('engine_permission')
        const path = join(this.cwd, file)
        const entry = nativeFile(path)
        if (!entry || pathKey(entry.canonical) !== pathKey(path)) throw new EngineError('engine_permission')
        for (const dir of dirs) this.paths.set(pathKey(join(dir, file))!, entry)
      }
    } catch {
      throw new EngineError('engine_permission')
    }
  }
  private request(id: number, method: string, params: object) {
    this.send({ jsonrpc: '2.0', id, method, params })
  }
  start() {
    this.request(1, 'initialize', {
      protocolVersion: 1,
      clientInfo: { name: 'Muse', version: '1.0' },
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }
    })
  }
  cancel() {
    if (this.session) this.send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: this.session } })
  }
  private batchRead(targets: string[]) {
    const expected = targets.map(path => this.paths.get(pathKey(path) ?? ''))
    return targets.length > 0 && expected.every(Boolean) && targets.every((path, i) => {
      const actual = nativeFile(path)
      const original = expected[i]!
      return actual && actual.dev === original.dev && actual.ino === original.ino &&
        pathKey(actual.canonical) === pathKey(original.canonical)
    })
  }
  private allowPermission(raw: unknown) {
    const parsed = call.safeParse(raw)
    if (!parsed.success || parsed.data.kind !== 'read') return false
    const locations = parsed.data.locations?.map(l => l.path) ?? []
    return this.batchRead([...locations, ...inputPaths(parsed.data)])
  }
  private observeRead(update: Record<string, unknown>) {
    const { toolCallId, sessionUpdate } = update
    const parsed = call.safeParse(update)
    if (!this.paths.size || !parsed.success || typeof toolCallId !== 'string' || !toolCallId.trim()) return false
    const incremental = sessionUpdate === 'tool_call_update'
    const previous = incremental ? this.calls.get(toolCallId) : undefined
    const current = { ...previous, ...parsed.data }
    if (current.kind !== 'read') return false
    const locations = current.locations?.map(l => l.path) ?? []
    const targets = [...locations, ...inputPaths(current)]
    if (!targets.length) {
      if (current.status === 'completed' || current.content?.length || current.rawOutput != null) return false
    } else if (!this.batchRead(targets)) {
      const miss = incremental && internalReadMiss(current, this.files)
      if (!miss) return false
      // A content-only delta can repeat the diagnostic of this same call.
      // A new location or raw output is a second receipt, even under the same ID.
      if (this.retries.has(miss)) {
        if (!previous || update.locations !== undefined || update.rawOutput !== undefined ||
          internalReadMiss(previous, this.files) !== miss) return false
      } else {
        this.retries.set(miss, null)
      }
    } else if (incremental && previous?.status !== 'completed' && successfulRead(current)) {
      for (const path of locations) {
        const name = basename(path)
        if (this.retries.has(name)) this.retries.set(name, toolCallId)
      }
    }
    this.calls.set(toolCallId, current)
    return true
  }
  receive(row: Record<string, unknown>) {
    const { id, method } = row
    if (!method && id === 3) {
      if (this.denied) throw new EngineError('engine_permission')
      // Output can arrive after status. Check the final merged call, not an earlier snapshot.
      for (const [name, retryId] of this.retries) {
        const retry = retryId && this.calls.get(retryId)
        if (!retry || !successfulRead(retry) || !retry.locations?.some(l => basename(l.path) === name)) {
          throw new EngineError('engine_permission')
        }
      }
    }
    if (row.error) throw engineFailure(row.error)
    const params = z.record(z.string(), z.unknown()).catch({}).parse(row.params)
    if (method && id != null) {
      if (method === 'session/request_permission') {
        const options = z
          .array(z.object({ kind: z.string(), optionId: z.string() }))
          .catch([])
          .parse(params.options)
        const once = options.find((o) => o.kind === 'allow_once' && o.optionId.trim())
        const ok = !this.denied && this.session && params.sessionId === this.session && once &&
          options.filter(o => o.optionId === once.optionId).length === 1 && this.allowPermission(params.toolCall)
        if (!ok) this.denied = true
        this.send({
          jsonrpc: '2.0',
          id,
          result: { outcome: ok ? { outcome: 'selected', optionId: once!.optionId } : { outcome: 'cancelled' } }
        })
      } else {
        this.denied = true
        this.send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Denied' } })
      }
      return
    }
    if (method === 'session/update' && params.sessionId === this.session) {
      const update = z.record(z.string(), z.unknown()).parse(params.update)
      if (update.sessionUpdate === 'agent_message_chunk') {
        const text = z.object({ type: z.literal('text'), text: z.string() }).parse(update.content)
        this.reply += text.text
        if (this.reply.length > 2000000) throw new EngineError('engine_invalid')
      }
      if (
        (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') &&
        !this.observeRead(update)
      ) {
        this.denied = true
        throw new EngineError('engine_permission')
      }
      return
    }
    if (method) return
    if (id === 1) this.request(2, 'session/new', { cwd: this.cwd, mcpServers: [] })
    if (id === 2) {
      if (this.session) throw new EngineError('engine_invalid')
      const { sessionId, modes, configOptions } = newSession.parse(row.result)
      if (this.denied || modes?.currentModeId === 'bypass_permissions' ||
        configOptions?.some(o => o.id === '_permissions' && o.currentValue === 'always_allow')) {
        throw new EngineError('engine_permission')
      }
      this.prepareBatch()
      this.session = sessionId
      this.beforeTurn?.()
      const images = this.files.length
        ? [
            '仅允许使用只读图片查看器，按以下顺序直接读取指定图片。必须将所列完整绝对路径原样作为读取参数。禁止使用相对路径、搜索文件、列出目录或执行其他操作。',
            ...this.files.map((f, i) => (i + 1) + '. ' + join(this.cwd, f))
          ].join('\n')
        : '禁止访问任何文件。'
      this.request(3, 'session/prompt', {
        sessionId: this.session,
        prompt: [{ type: 'text', text: images + '\n' + this.prompt }]
      })
    }
    if (id === 3) {
      if (!z.object({ stopReason: z.literal('end_turn') }).safeParse(row.result).success) throw engineFailure(row.result)
      return JSON.stringify(parseStructured(this.reply, z.record(z.string(), z.unknown())))
    }
  }
}
export class DoubaoCliEngine implements StructuredEngine {
  readonly id = 'doubao-cli'
  readonly catalogConfirmsAuth = true
  private readonly verifiedModes = new Map<string, (typeof permissionModes)[number]>()
  constructor(private readonly runner = new CliProcessRunner()) {}
  status() {
    const info = locate('doubao')
    return { available: !!info, version: info?.version, entry: info?.entry }
  }
  async models() {
    return parseDoubaoModels(
      await isolated((cwd) => this.runner.run('doubao', ['model', 'list', '--json'], { cwd, timeoutMs: 30000 }))
    )
  }
  runStructuredTextTurn(input: Turn) {
    return this.runBatchTurn(input)
  }
  runBatchTurn(input: Turn) {
    return isolated(async (cwd) => {
      const files: string[] = []
      for (const bytes of await jpegBatch(input)) {
        const file = String(files.length + 1).padStart(2, '0') + '.jpg'
        await writeFile(join(cwd, file), bytes, { flag: 'wx' })
        files.push(file)
      }
      input.signal?.throwIfAborted()
      const { entry, version } = this.status()
      const key = JSON.stringify([entry, version])
      const cached = this.verifiedModes.get(key)
      const candidates = cached ? [cached, ...permissionModes.filter(mode => mode !== cached)] : permissionModes
      const args = [
        'acp',
        'serve',
        '-C',
        cwd,
        '--model',
        input.modelId,
        ...(input.effort ? ['--effort', input.effort] : []),
        '--permission-mode'
      ]
      for (const mode of candidates) {
        let dispatched = false
        try {
          const text = await this.runner.run('doubao', [...args, mode], {
            cwd,
            signal: input.signal,
            session: (send) => new DoubaoSession(cwd, files, promptFor(input), send, () => {
              // From this point the turn budget may have been reserved. Never replay the prompt.
              dispatched = true
              input.beforeTurn?.()
            })
          })
          input.signal?.throwIfAborted()
          this.verifiedModes.set(key, mode)
          return { modelId: input.modelId, text }
        } catch (error) {
          input.signal?.throwIfAborted()
          if (dispatched || !(engineFailure(error) instanceof PermissionModeUnavailable)) throw error
          if (this.verifiedModes.get(key) === mode) this.verifiedModes.delete(key)
        }
      }
      throw new EngineError('engine_unavailable')
    })
  }
}
