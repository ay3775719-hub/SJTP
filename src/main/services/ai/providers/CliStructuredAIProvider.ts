import { randomUUID } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import { aiAnalysisResultSchema } from '@shared/schemas/ai'
import type { AIModelInfo, AIProviderInfo, EngineModel, ProviderConnectionResult } from '@shared/types/domain'
import type {
  AIProvider,
  AnalyzeImageBatchInput,
  AnalyzeImageBatchResult,
  AnalyzeImageInput,
  AnalyzeOptions
} from '../AIProvider'
import {
  CODEX_BATCH_BASE_INSTRUCTIONS,
  createCodexBatchOutputSchema,
  createCodexBatchPrompt
} from '../codexBatchImageAnalysisPrompt'
import { isolated } from '../engines/CliProcessRunner'
import { EngineError, isolation, parseStructured } from '../engines/StructuredEngine'
import type { StructuredEngineRegistry } from '../engines/StructuredEngineRegistry'

const cli = {
  'doubao-cli': { name: '豆包 CLI', pkg: '@bytedance/doubao-cli', login: 'doubao login' },
  'workbuddy-cli': { name: 'WorkBuddy CLI', pkg: '@tencent-ai/codebuddy-code', login: 'codebuddy' }
}
const batchSchema = z.strictObject({ results: z.array(z.unknown()).max(4) })
const resultSchema = z.strictObject({ assetId: z.string(), analysis: aiAnalysisResultSchema })

export class CliStructuredAIProvider implements AIProvider {
  constructor(
    readonly id: keyof typeof cli,
    private readonly engines: StructuredEngineRegistry
  ) {}

  getInfo(): AIProviderInfo {
    return {
      id: this.id,
      name: cli[this.id].name,
      kind: 'cloud',
      defaultBaseUrl: null,
      available: true,
      requiresApiKey: false,
      authMode: 'none',
      supportsBatchImages: true,
      recommendedConcurrency: 1
    }
  }

  private models(models: EngineModel[]): AIModelInfo[] {
    return models.map((model) => ({
      id: model.id,
      name: model.name,
      providerId: this.id,
      isDefault: model.isDefault,
      capabilities: { vision: model.visionSupport !== 'unsupported', structuredOutput: true, text: true, local: false },
      capabilitySource: 'inferred',
      defaultReasoningEffort: model.defaultEffort,
      supportedReasoningEfforts: model.efforts
    }))
  }

  async listModels(signal?: AbortSignal) {
    signal?.throwIfAborted()
    const { models } = await this.engines.list(this.id, true)
    signal?.throwIfAborted()
    return this.models(models)
  }

  async testConnection(signal?: AbortSignal): Promise<ProviderConnectionResult> {
    signal?.throwIfAborted()
    const { models, status, errorCode } = await this.engines.list(this.id, true)
    signal?.throwIfAborted()
    const info = cli[this.id]
    // WorkBuddy's local model catalog alone does not prove the account is signed in.
    const connected = status.connected && models.length > 0 && !errorCode
    const limited = errorCode === 'engine_quota' || errorCode === 'engine_rate_limit'
    const version = status.version ? ' · v' + status.version : ''
    return {
      providerId: this.id,
      checkedAt: new Date().toISOString(),
      models: this.models(models),
      status: connected ? 'connected' : limited ? 'rate_limited' : errorCode === 'engine_login' ? 'auth_failed' : 'disconnected',
      message: errorCode === 'engine_missing' || (!status.available && !errorCode)
        ? '未安装 ' + info.name + '，请在终端执行 npm install -g ' + info.pkg
        : connected
          ? info.name + ' 已连接' + version + ' · ' + models.length + ' 个模型'
          : (status.message ?? '请在终端运行 ' + info.login + ' 登录')
    }
  }

  async analyzeImage(input: AnalyzeImageInput, options: AnalyzeOptions) {
    return isolated(async (dir) => {
      input.signal?.throwIfAborted()
      const localImagePath = join(dir, '01.jpg')
      const prefix = 'data:' + input.mimeType + ';base64,'
      if (!input.dataUrl.startsWith(prefix)) throw new EngineError('engine_invalid')
      await writeFile(localImagePath, Buffer.from(input.dataUrl.slice(prefix.length), 'base64'), { flag: 'wx' })
      const batch = await this.analyzeImageBatch([{ assetId: input.assetId, localImagePath }], {
        ...options,
        signal: input.signal
      })
      return batch.results[0]!.result
    })
  }

  async analyzeImageBatch(
    inputs: AnalyzeImageBatchInput[],
    options: AnalyzeOptions & { signal?: AbortSignal }
  ): Promise<AnalyzeImageBatchResult> {
    const ids = inputs.map((item) => item.assetId)
    if (!ids.length || ids.length > 4 || new Set(ids).size !== ids.length) throw new EngineError('engine_invalid')
    options.signal?.throwIfAborted()
    const { modelId, effort } = await this.engines.galleryModel(this.id, options.modelId)
    const started = Date.now()
    const turn = await this.engines
      .turns(this.id, () => {})
      .runBatchTurn({
        priority: 'background',
        purpose: 'gallery-analysis',
        modelId,
        effort,
        signal: options.signal,
        workspacePath: dirname(inputs[0]!.localImagePath),
        baseInstructions: isolation + '\n' + CODEX_BATCH_BASE_INSTRUCTIONS,
        prompt: createCodexBatchPrompt(ids),
        outputSchema: createCodexBatchOutputSchema(ids),
        images: inputs.map(({ assetId, localImagePath }) => ({ assetId, path: localImagePath }))
      })
    options.signal?.throwIfAborted()
    const { results } = parseStructured(turn.text, batchSchema)
    const rows = results.flatMap((row) => {
      const parsed = resultSchema.safeParse(row)
      return parsed.success && ids.includes(parsed.data.assetId) ? [parsed.data] : []
    })
    const valid = rows.filter((row) => rows.filter((other) => other.assetId === row.assetId).length === 1)
    if (!valid.length) throw new EngineError('engine_invalid')
    return {
      results: valid.map(({ assetId, analysis }) => ({ assetId, result: analysis })),
      actualModelId: turn.modelId,
      promptVersion: 'cli-minimal-v1',
      threadId: randomUUID(),
      durationMs: Date.now() - started
    }
  }
}
