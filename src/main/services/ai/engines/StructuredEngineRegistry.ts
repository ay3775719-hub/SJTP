import type { DatabaseSync } from 'node:sqlite'
import { randomInt } from 'node:crypto'
import { join } from 'node:path'
import sharp from 'sharp'
import { z } from 'zod'
import type { BrainConfig, EngineCatalog, EngineStatus, EngineModel, EngineId, EngineSelection } from '@shared/types/domain'
import { defaultBrain, defaultEngineSelection, defaultPlan, engineIdSchema, engineSelectionSchema, modelIdSchema } from '@shared/schemas/hunt'
import { SettingsRepository } from '../../../database/repositories/SettingsRepository'
import { AITurnScheduler } from './AITurnScheduler'
import { CodexStructuredEngine, type HuntCodex } from './CodexStructuredEngine'
import { WorkBuddyCliEngine } from './WorkBuddyCliEngine'
import { DoubaoCliEngine } from './DoubaoCliEngine'
import { isolated } from './CliProcessRunner'
import {
  EngineError,
  engineFailure,
  parseStructured,
  type StructuredEngine,
  type Turn,
  type StructuredTurns
} from './StructuredEngine'

const saved = z.strictObject({ engineId: engineIdSchema, selections: z.record(engineIdSchema, engineSelectionSchema) })
const ids = engineIdSchema.options
type Catalog = EngineCatalog & { errorCode?: EngineError['code'] }
const offlineModels: Record<EngineId, [string, string][]> = {
  'codex-chatgpt': [['gpt-offline', 'Codex 示例']],
  'doubao-cli': [
    ['5', 'Doubao 2.1 Pro'],
    ['seed-lite-7b', '豆包 2.1 Lite'],
    ['seed-2-2-preview', '豆包 2.2 Turbo']
  ],
  'workbuddy-cli': [
    ['glm-5.3', 'GLM-5.3'],
    ['kimi-k3.1-pro', 'Kimi-K3.1-Pro']
  ]
}
function hint(id: EngineId) {
  return id === 'doubao-cli'
    ? '请在终端运行 doubao login 登录'
    : id === 'workbuddy-cli'
      ? '请在终端运行 codebuddy 登录'
      : '请在设置中连接 Codex'
}
export class StructuredEngineRegistry {
  readonly scheduler: AITurnScheduler
  private engines = new Map<EngineId, StructuredEngine>()
  private cache = new Map<EngineId, { expires: number; models: EngineModel[] }>()
  private pending = new Map<EngineId, Promise<Catalog>>()
  private entries = new Map<EngineId, string | undefined>()
  private states = {} as Record<EngineId, EngineStatus>
  private catalogErrors = new Map<EngineId, EngineError>()
  private vision = new Map<string, EngineModel['visionSupport']>()
  private settings: SettingsRepository
  constructor(
    private db: DatabaseSync,
    private codex: HuntCodex,
    private offline = false
  ) {
    this.settings = new SettingsRepository(db)
    this.scheduler = codex.scheduler ?? new AITurnScheduler()
    if (offline) {
      for (const id of ids) {
        const disabled = async (): Promise<never> => {
          throw new EngineError('engine_unavailable')
        }
        this.register({
          id,
          models: async () =>
            offlineModels[id].map(([modelId, name]) => ({
              id: modelId,
              name,
              efforts: ['low', 'medium', 'high'],
              defaultEffort: id === 'workbuddy-cli' ? '' : 'medium',
              visionSupport: 'unknown'
            })),
          // Deterministic Electron fixture. No CLI, account access or budget reservation.
          runBatchTurn: async (input) => {
            if (process.env.MUSE_E2E_MODE === '1' && input.purpose === 'prompt-brief' && input.images.length) {
              input.beforeTurn?.()
              const group = input.images.length > 1
              const brief = {
                title: group ? '几何色彩变奏' : '极简色彩习作',
                promptZh: group ? '融合多幅参考图的纯色块与几何构图，平视镜头，柔和漫射光，哑光纸面。' : '单幅极简纯色构图，色块铺满画面，平视镜头，柔和漫射光，哑光纸面。',
                promptEn: group ? 'Blend the shared geometric shapes and flat colors, eye-level view, diffuse light, matte paper.' : 'Minimal single color field, edge-to-edge framing, eye-level view, diffuse light, matte paper.',
                negativePrompt: '多余文字，水印，杂乱背景',
                styleKeywords: ['极简', '几何构成', '漫射光', '哑光'],
                breakdown: {
                  subject: group ? '多图共通的几何色块' : '单一色块', outfitMaterial: '哑光纸面',
                  compositionCamera: '平视满幅构图', lightingColor: '柔和均匀的色调', moodStyle: '克制、安静'
                }
              }
              return { modelId: input.modelId, text: JSON.stringify(brief) }
            }
            if (process.env.MUSE_E2E_MODE === '1' && input.purpose === 'hunt-plan' && input.images.length) {
              const plan = { ...defaultPlan('纯色构图'), styleBrief: '单色背景，色块铺满画面' }
              return { modelId: input.modelId, text: JSON.stringify(plan) }
            }
            if (process.env.MUSE_E2E_HUNT_THROTTLE !== '1' || input.purpose !== 'hunt-evaluate') return disabled()
            if (id === 'codex-chatgpt') throw new EngineError('engine_rate_limit')
            // Missing results exercise the normal manual-review fallback.
            return { modelId: input.modelId, text: '{"results":[]}' }
          },
          runStructuredTextTurn: disabled
        })
        this.states[id] = { available: true, connected: true, modelsCount: offlineModels[id].length, message: '离线测试' }
      }
    } else {
      const engine = new CodexStructuredEngine(codex)
      this.register(engine)
      codex.onChanged?.(() => {
        if (this.engines.get(engine.id) === engine) this.syncStatus(engine)
      })
      this.register(new DoubaoCliEngine())
      this.register(new WorkBuddyCliEngine())
    }
  }
  register(engine: StructuredEngine) {
    this.engines.set(engine.id, engine)
    this.syncStatus(engine, true)
  }
  private syncStatus(engine: StructuredEngine, registering = false) {
    const { id } = engine
    const state = this.states[id]
    // The resolved entry identifies the installation locally. Never expose it through IPC.
    const { entry, ...info } = engine.status?.() ?? {}
    if (!registering && state.version === info.version && this.entries.get(id) === entry) return
    this.entries.set(id, entry)
    this.cache.delete(id)
    this.catalogErrors.delete(id)
    for (const key of this.vision.keys()) if (key.startsWith(id + ':')) this.vision.delete(key)
    // Codex reports its first version while the initial listModels is still awaiting initialize.
    const codexChanged = !registering && id === 'codex-chatgpt'
    if (!codexChanged || state.version) this.pending.delete(id)
    this.states[id] = codexChanged ? { ...state, version: info.version, modelsCount: 0 } : {
      available: true,
      connected: false,
      modelsCount: 0,
      ...info,
      message: info.available === false ? '未安装 CLI，请检查 PATH' : '尚未检查 · ' + hint(id)
    }
  }
  available(id: EngineId) {
    return this.states[id].available
  }
  async galleryModel(engineId: 'doubao-cli' | 'workbuddy-cli', modelId: string): Promise<EngineSelection> {
    this.assertCloud()
    const { models } = await this.list(engineId)
    if (!models.length) throw this.catalogErrors.get(engineId) ?? new EngineError('engine_unavailable')
    const candidates = models.filter((m) => m.visionSupport !== 'unsupported')
    const model = modelId === 'auto'
      ? candidates.find((m) => m.isDefault) ?? candidates[0]
      : models.find((m) => m.id === modelId)
    if (!model) throw new EngineError(modelId === 'auto' ? 'engine_vision' : 'engine_unavailable')
    if (model.visionSupport === 'unsupported') throw new EngineError('engine_vision')
    return engineSelectionSchema.parse({ engineId, modelId: model.id, effort: model.defaultEffort })
  }
  get config(): BrainConfig {
    let value
    const row = this.db.prepare("SELECT value FROM settings WHERE key='hunt.brain'").get()
    if (row) {
      try {
        value = saved.parse(JSON.parse(String(row.value)))
      } catch {
        throw new EngineError('engine_invalid')
      }
      if (ids.some((id) => value!.selections[id].engineId !== id)) throw new EngineError('engine_invalid')
    }
    const statuses = { ...this.states }
    for (const id of ids) {
      const chosen = value?.selections[id]
      const name = chosen && this.modelName(id, chosen.modelId)
      statuses[id] = { ...statuses[id], modelName: name }
    }
    return {
      engineId: value?.engineId ?? defaultBrain.engineId,
      selections: value?.selections ?? {
        'codex-chatgpt': defaultBrain,
        'doubao-cli': defaultEngineSelection('doubao-cli'),
        'workbuddy-cli': defaultEngineSelection('workbuddy-cli')
      },
      statuses
    }
  }
  modelName(engineId: EngineId, modelId: string) {
    return this.cache.get(engineId)?.models.find((model) => model.id === modelId)?.name
  }
  get current() {
    const config = this.config
    return config.selections[config.engineId]
  }
  set(input: EngineSelection) {
    const selection = engineSelectionSchema.parse(input)
    const { engineId } = selection
    const selections = { ...this.config.selections, [engineId]: selection }
    this.db
      .prepare(
        "INSERT INTO settings(key,value,updated_at) VALUES('hunt.brain',?,datetime('now')) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at"
      )
      .run(JSON.stringify({ engineId, selections }))
    return this.config
  }
  assertCloud() {
    if (this.settings.getAISettings().runMode === 'local-only') throw new EngineError('local_only')
  }
  async refreshAccount() {
    if (this.offline || this.current.engineId !== 'codex-chatgpt' || this.settings.getAISettings().runMode === 'local-only')
      return
    const [account, usage] = await Promise.all([
      this.codex.account?.().catch(() => null),
      this.codex.usage?.().catch(() => null)
    ])
    const state = this.states['codex-chatgpt']
    this.states['codex-chatgpt'] = {
      ...state,
      connected: !!account?.connected,
      usage: usage ?? null,
      message: account?.connected ? (usage?.limitReached ? '额度已用完' : '已登录') : hint('codex-chatgpt')
    }
  }
  private catalog(id: EngineId): Catalog {
    return {
      status: this.states[id],
      errorCode: this.catalogErrors.get(id)?.code,
      models: (this.cache.get(id)?.models ?? []).map((m) => ({
        ...m,
        visionSupport: this.vision.get(id + ':' + m.id) ?? m.visionSupport
      }))
    }
  }
  async list(id: EngineId, force = false): Promise<Catalog> {
    if (this.settings.getAISettings().runMode === 'local-only')
      return { models: [], errorCode: 'local_only', status: { ...this.states[id], connected: false, message: new EngineError('local_only').message } }
    const engine = this.engines.get(id)!
    this.syncStatus(engine)
    const inflight = this.pending.get(id)
    if (inflight) return inflight
    if (!force && (this.cache.get(id)?.expires ?? 0) > Date.now()) return this.catalog(id)
    // Publish the job before invoking the engine, including synchronous failures and initialization events.
    const job: Promise<Catalog> = Promise.resolve().then(async () => {
      try {
        const models = await engine.models()
        // A CLI may have been replaced while the metadata process was running.
        if (this.pending.get(id) === job) this.syncStatus(engine)
        if (this.pending.get(id) !== job) return this.list(id)
        if (!models.length) throw new EngineError('engine_unavailable')
        this.catalogErrors.delete(id)
        this.cache.set(id, { models, expires: Date.now() + 360000 })
        const connected = this.offline || engine.catalogConfirmsAuth === true || this.states[id].connected
        this.states[id] = {
          ...this.states[id],
          available: true,
          connected,
          modelsCount: models.length,
          message: this.offline
            ? '离线测试'
            : connected
              ? '已登录'
              : id === 'workbuddy-cli'
                ? 'CLI 已安装，登录待验证 · ' + hint(id)
                : hint(id)
        }
      } catch (error) {
        if (this.pending.get(id) !== job) return this.pending.get(id) ?? this.catalog(id)
        this.cache.delete(id)
        this.catalogErrors.set(id, this.failure(id, engineFailure(error)))
      }
      return this.catalog(id)
    })
    this.pending.set(id, job)
    try {
      return await job
    } finally {
      if (this.pending.get(id) === job) this.pending.delete(id)
    }
  }
  private failure(id: EngineId, error: EngineError) {
    this.states[id] = {
      ...this.states[id],
      available: error.code !== 'engine_missing',
      connected: ['engine_rate_limit', 'engine_quota'].includes(error.code) ? this.states[id].connected : false,
      modelsCount: this.cache.get(id)?.models.length ?? 0,
      message: error.code === 'engine_login' ? hint(id) : error.message
    }
    return error
  }
  async resolve(selection: EngineSelection): Promise<EngineSelection> {
    this.assertCloud()
    const { engineId, modelId, effort } = engineSelectionSchema.parse(selection)
    const { models } = await this.list(engineId)
    if (modelId === 'auto' && !models.length) throw this.catalogErrors.get(engineId) ?? new EngineError('engine_unavailable')
    const model = modelId === 'auto' ? (models.find((m) => m.isDefault) ?? models[0]) : models.find((m) => m.id === modelId)
    const actual = model?.id ?? modelId
    if (model?.visionSupport === 'unsupported' || this.vision.get(engineId + ':' + actual) === 'unsupported')
      throw new EngineError('engine_vision')
    const normalized = model && (!effort || !model.efforts.includes(effort)) ? model.defaultEffort : effort
    return { engineId, modelId: actual, effort: normalized }
  }
  turns(id: EngineId, onModel: (model: string) => void): StructuredTurns {
    const engine = this.engines.get(id)!
    const run = async (input: Turn) => {
      this.assertCloud()
      const execute = async (signal?: AbortSignal) => {
        signal?.throwIfAborted()
        const options = {
          ...input,
          signal,
          beforeTurn: () => {
            signal?.throwIfAborted()
            this.assertCloud()
            input.beforeTurn?.()
          }
        }
        const response = await (input.images
          ? engine.runBatchTurn({ ...options, images: input.images })
          : engine.runStructuredTextTurn(options))
        signal?.throwIfAborted()
        this.assertCloud()
        onModel(modelIdSchema.parse(response.modelId))
        this.states[id] = { ...this.states[id], available: true, connected: true, message: '已登录' }
        return response
      }
      try {
        return await (id === 'codex-chatgpt'
          ? execute(input.signal)
          : this.scheduler.schedule(input.priority ?? 'hunt', execute, {
              engineId: id,
              signal: input.signal,
              timeoutMs: input.timeoutMs
            }))
      } catch (error) {
        input.signal?.throwIfAborted()
        if (error instanceof EngineError) throw this.failure(id, error)
        if (error instanceof Error && 'reason' in error) throw error
        throw this.failure(id, engineFailure(error))
      }
    }
    return { runStructuredTextTurn: run, runBatchTurn: run }
  }
  async testVision(value: EngineSelection) {
    this.assertCloud()
    const key = value.engineId + ':' + value.modelId
    const previous = this.vision.get(key)
    if (previous) return previous
    const selection = await this.resolve(value)
    const colors = ['red', 'blue', 'green', 'yellow'] as const
    const color = colors[randomInt(colors.length)]!
    const schema = z.strictObject({ color: z.enum(colors) })
    const support = await isolated(async (cwd) => {
      const path = join(cwd, 'sample.jpg')
      await sharp({ create: { width: 96, height: 96, channels: 3, background: color } })
        .jpeg()
        .toFile(path)
      const response = await this.turns(selection.engineId, () => {}).runBatchTurn({
        ...selection,
        images: [{ assetId: 'sample', path }],
        workspacePath: cwd,
        priority: 'hunt',
        baseInstructions: '只识别所附色块，只返回 JSON。',
        prompt: 'What is the dominant color?',
        outputSchema: z.toJSONSchema(schema, { target: 'draft-7' })
      })
      return parseStructured(response.text, schema).color === color
        ? selection.engineId === 'doubao-cli'
          ? 'relay'
          : 'direct'
        : 'unsupported'
    })
    this.vision.set(key, support)
    return support
  }
}
