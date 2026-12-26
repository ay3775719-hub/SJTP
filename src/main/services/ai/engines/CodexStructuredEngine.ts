import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isolated, jpegBatch } from './CliProcessRunner'
import type { CodexAppServerManager } from '../codex/CodexAppServerManager'
import type { StructuredEngine, BatchTurn, TextTurn, EngineModel } from './StructuredEngine'
import { modelIdSchema, effortSchema } from '@shared/schemas/hunt'
export type HuntCodex = Pick<CodexAppServerManager, 'runBatchTurn' | 'runStructuredTextTurn'> &
  Partial<Pick<CodexAppServerManager, 'account' | 'usage' | 'scheduler' | 'getRuntimeVersion' | 'onChanged'>> & {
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
  status() {
    return { version: this.codex.getRuntimeVersion?.() ?? undefined }
  }
  async models(): Promise<EngineModel[]> {
    const models = await this.codex.listModels()
    return models
      .filter((m) => modelIdSchema.safeParse(m.id).success)
      .map((m) => {
        const efforts = (m.supportedReasoningEfforts ?? []).filter(x => x && effortSchema.safeParse(x).success)
        const preferred = m.defaultReasoningEffort ?? ''
        return {
          id: m.id,
          name: m.name || m.id,
          isDefault: m.isDefault,
          visionSupport: 'direct',
          efforts,
          defaultEffort: efforts.includes(preferred) ? preferred : efforts[0] ?? ''
        }
      })
  }
  runBatchTurn(input: BatchTurn) {
    // Library references must never reach the app server as original files.
    if (input.purpose !== 'hunt-plan' && input.purpose !== 'prompt-brief') return this.codex.runBatchTurn(input)
    return isolated(async (workspacePath) => {
      input.signal?.throwIfAborted()
      const previews = await jpegBatch(input)
      const images = []
      for (const [index, bytes] of previews.entries()) {
        input.signal?.throwIfAborted()
        const path = join(workspacePath, `${index + 1}.jpg`)
        await writeFile(path, bytes)
        images.push({ assetId: input.images[index]!.assetId, path })
      }
      return this.codex.runBatchTurn({ ...input, workspacePath, images })
    })
  }
  runStructuredTextTurn(input: TextTurn) {
    return this.codex.runStructuredTextTurn(input)
  }
}
