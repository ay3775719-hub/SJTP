import type { CodexAppServerManager } from '../codex/CodexAppServerManager'
import type { StructuredEngine, BatchTurn, TextTurn, EngineModel } from './StructuredEngine'
import { modelIdSchema, effortSchema } from '@shared/schemas/hunt'
export type HuntCodex = Pick<CodexAppServerManager, 'runBatchTurn' | 'runStructuredTextTurn'> &
  Partial<Pick<CodexAppServerManager, 'account' | 'usage' | 'scheduler'>> & {
    listModels(): Promise<
      {
        id: string
        name?: string
        isDefault?: boolean
        supportedReasoningEfforts?: string[]
        defaultReasoningEffort?: string
      }[]
    >
  }
export class CodexStructuredEngine implements StructuredEngine {
  readonly id = 'codex-chatgpt'
  constructor(private readonly codex: HuntCodex) {}
  async models(): Promise<EngineModel[]> {
    const models = await this.codex.listModels()
    return models
      .filter((m) => modelIdSchema.safeParse(m.id).success)
      .map((m) => ({
        id: m.id,
        name: m.name || m.id,
        isDefault: m.isDefault,
        visionSupport: 'direct',
        efforts: m.supportedReasoningEfforts?.length
          ? m.supportedReasoningEfforts.filter((x) => effortSchema.safeParse(x).success)
          : ['low', 'medium'],
        defaultEffort: m.defaultReasoningEffort || 'low'
      }))
  }
  runBatchTurn(input: BatchTurn) {
    return this.codex.runBatchTurn(input)
  }
  runStructuredTextTurn(input: TextTurn) {
    return this.codex.runStructuredTextTurn(input)
  }
}
