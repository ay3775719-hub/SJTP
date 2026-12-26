import { resolve, join } from 'node:path'
import { writeFile } from 'node:fs/promises'
import { z } from 'zod'
import { effortSchema, modelIdSchema } from '@shared/schemas/hunt'
import { CliProcessRunner, isolated, jpegBatch, locate } from './CliProcessRunner'
import {
  type StructuredEngine,
  type EngineModel,
  type Turn,
  protocolResult,
  engineFailure,
  EngineError,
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
const call = z.object({
  kind: z.string().optional(),
  locations: z.array(z.object({ path: z.string() })).optional(),
  rawInput: z.record(z.string(), z.unknown()).optional()
})
// ACP returns read locations only in tool_call_update. Permission requests, unlike
// progress notifications, must identify the exact file before we grant a read.
export class DoubaoSession {
  private session = ''
  private reply = ''
  private denied = false
  private paths: Set<string>
  constructor(
    private cwd: string,
    private files: string[],
    private prompt: string,
    private send: Send,
    private beforeTurn?: () => void
  ) {
    this.paths = new Set(files.map((f) => resolve(cwd, f)))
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
  private allowed(raw: unknown, permission: boolean) {
    const parsed = call.safeParse(raw)
    if (!parsed.success || !this.paths.size) return false
    const { kind, locations, rawInput } = parsed.data
    if (kind !== 'read' && (permission || kind)) return false
    const names = locations?.map((l) => l.path) ?? []
    for (const [key, value] of Object.entries(rawInput ?? {})) {
      if (!['path', 'file_path', 'filePath'].includes(key) || typeof value !== 'string') return false
      names.push(value)
    }
    return (
      (!permission || names.length > 0) &&
      names.every((name) => !name.split(/[\\/]/).includes('..') && this.paths.has(resolve(this.cwd, name)))
    )
  }
  receive(row: Record<string, unknown>) {
    const { id, method } = row
    if (row.error) throw engineFailure(row.error)
    const params = z.record(z.string(), z.unknown()).catch({}).parse(row.params)
    if (method && id != null) {
      if (method === 'session/request_permission') {
        const options = z
          .array(z.object({ kind: z.string(), optionId: z.string() }))
          .catch([])
          .parse(params.options)
        const once = options.find((o) => o.kind === 'allow_once')
        const ok = this.session && params.sessionId === this.session && once && this.allowed(params.toolCall, true)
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
        !this.allowed(update, false)
      )
        throw new EngineError('engine_permission')
      return
    }
    if (method) return
    if (id === 1) this.request(2, 'session/new', { cwd: this.cwd, mcpServers: [] })
    if (id === 2) {
      if (this.session) throw new EngineError('engine_invalid')
      this.session = z.object({ sessionId: z.string().min(1) }).parse(row.result).sessionId
      this.beforeTurn?.()
      const images = this.files.length
        ? '只用只读图片查看器按顺序读取本目录中的 ' + this.files.map((f) => '@' + f).join(' ') + '。严禁其他操作。'
        : '禁止访问任何文件。'
      this.request(3, 'session/prompt', {
        sessionId: this.session,
        prompt: [{ type: 'text', text: images + '\n' + this.prompt }]
      })
    }
    if (id === 3) {
      if (this.denied) throw new EngineError('engine_permission')
      if (!z.object({ stopReason: z.literal('end_turn') }).safeParse(row.result).success) throw engineFailure(row.result)
      return JSON.stringify(parseStructured(this.reply, z.record(z.string(), z.unknown())))
    }
  }
}
export class DoubaoCliEngine implements StructuredEngine {
  readonly id = 'doubao-cli'
  readonly catalogConfirmsAuth = true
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
      const args = [
        'acp',
        'serve',
        '-C',
        cwd,
        '--model',
        input.modelId,
        ...(input.effort ? ['--effort', input.effort] : []),
        '--permission-mode',
        'default'
      ]
      const text = await this.runner.run('doubao', args, {
        cwd,
        signal: input.signal,
        session: (send) => new DoubaoSession(cwd, files, promptFor(input), send, input.beforeTurn)
      })
      input.signal?.throwIfAborted()
      return { modelId: input.modelId, text }
    })
  }
}
