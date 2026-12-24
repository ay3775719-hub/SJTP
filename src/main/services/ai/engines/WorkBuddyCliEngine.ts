import type { EngineModel, Turn, StructuredEngine } from './StructuredEngine'
import { promptFor, protocolResult } from './StructuredEngine'
import { CliProcessRunner, isolated, jpegBatch, locate } from './CliProcessRunner'
import { modelIdSchema } from '@shared/schemas/hunt'
const presets = [
  'glm-5.4',
  'kimi-k3.1-pro',
  'glm-5.3',
  'deepseek-v4-pro',
  'kimi-k3-1',
  'kimi-k2.8-preview',
  'minimax-m4',
  'step-5-preview',
  'mimo-v2.6-pro',
  'deepseek-v4.1-flash',
  'glm-5.3-flash',
  'minimax-m3.1-flash',
  'space-bunny',
  'glm-5.2',
  'hy4std',
  'hy4flash',
  'hy4flash-free',
  'minimax-m2.7'
]
export function workBuddyModels(help: string): EngineModel[] {
  const ids =
    help
      .match(/--model\s+<model>[^\n]*?Currently supported:\s*\(([^)]+)\)/i)?.[1]
      ?.split(',')
      .map((x) => x.trim()) ?? []
  return [...new Set([...ids, ...presets])]
    .filter((id) => modelIdSchema.safeParse(id).success)
    .map((id, index) => ({
      id,
      name: id.replace(/^glm-/, 'GLM-').replace(/^kimi-/, 'Kimi-'),
      isDefault: index === 0,
      efforts: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
      defaultEffort: 'medium',
      visionSupport: 'unknown'
    }))
}
export function workBuddyRequest(input: Turn, images: Buffer[]) {
  // CodeBuddy 2.186 exposes schema capture as a built-in tool. --tools "" disables it too.
  const args = [
    '-p',
    '--model',
    input.modelId,
    ...(input.effort ? ['--effort', input.effort] : []),
    '--input-format',
    'stream-json',
    '--output-format',
    'json',
    '--tools',
    'StructuredOutput',
    '--strict-mcp-config',
    '--permission-mode',
    'dontAsk',
    '--no-session-persistence',
    '--json-schema',
    JSON.stringify(input.outputSchema)
  ]
  const content = [
    { type: 'text', text: promptFor(input) + '\n唯一允许的操作是通过 StructuredOutput 返回上述结果。' },
    ...images.map((buf) => ({
      type: 'image',
      source: { type: 'base64', media_type: 'image/jpeg', data: buf.toString('base64') }
    }))
  ]
  return { args, input: JSON.stringify({ type: 'user', message: { role: 'user', content } }) + '\n' }
}
export class WorkBuddyCliEngine implements StructuredEngine {
  readonly id = 'workbuddy-cli'
  constructor(private readonly runner = new CliProcessRunner()) {}
  status() {
    const info = locate('codebuddy')
    return { available: !!info, version: info?.version }
  }
  async models() {
    const help = await isolated((cwd) => this.runner.run('codebuddy', ['--help'], { cwd, timeoutMs: 30000 }))
    return workBuddyModels(help)
  }
  runStructuredTextTurn(input: Turn) {
    return this.runBatchTurn(input)
  }
  runBatchTurn(turn: Turn) {
    return isolated(async (cwd) => {
      const request = workBuddyRequest(turn, await jpegBatch(turn))
      turn.signal?.throwIfAborted()
      const output = await this.runner.run('codebuddy', request.args, {
        cwd,
        input: request.input,
        signal: turn.signal,
        beforeStart: turn.beforeTurn
      })
      turn.signal?.throwIfAborted()
      return { modelId: turn.modelId, text: JSON.stringify(protocolResult(output)) }
    })
  }
}
