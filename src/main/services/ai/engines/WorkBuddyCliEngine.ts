import { stripVTControlCharacters } from 'node:util'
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
  'step-5',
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
const names: Record<string, string> = {
  'glm-': 'GLM-', 'kimi-': 'Kimi-', 'deepseek-': 'DeepSeek-',
  'minimax-': 'MiniMax-', 'step-': 'Step-', 'mimo-': 'MiMo-'
}
export function workBuddyModels(help: string): EngineModel[] {
  const block = stripVTControlCharacters(help).match(/--model\s+<model>([\s\S]*?)(?=\r?\n[ \t]*-{1,2}[a-z?]|$)/i)?.[1]
  const supported = block?.match(/Currently\s+supported:\s*\(([^)]+)\)/i)?.[1]
  const ids = supported?.split(',').map(id => id.trim()).filter(id => modelIdSchema.safeParse(id).success)
  return [...new Set(ids?.length ? ids : presets)].map((id, index) => ({
    id,
    name: id.replace(/^[a-z]+-/, prefix => names[prefix] ?? prefix),
    isDefault: index === 0,
    efforts: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
    defaultEffort: '',
    visionSupport: 'unknown'
  }))
}
export function workBuddyRequest(input: Turn, images: Buffer[]) {
  // CodeBuddy 2.168.2+ includes the StructuredOutput tool. --tools "" disables it too.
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
    return { available: !!info, version: info?.version, entry: info?.entry }
  }
  async models() {
    const help = await isolated((cwd) => this.runner.run('codebuddy', ['--help'], {
      cwd, timeoutMs: 30000, env: { CODEBUDDY_SKIP_GIT_BASH_CHECK: '1' }, mergeStderrOnSuccess: true
    }))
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
