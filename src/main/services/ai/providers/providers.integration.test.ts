import { afterEach, describe, expect, it, vi } from 'vitest'
import { createServer, type IncomingMessage, type RequestListener, type Server, type ServerResponse } from 'node:http'
import { OllamaProvider } from './OllamaProvider'
import { LMStudioProvider } from './LMStudioProvider'
import { OpenAICompatibleProvider } from './OpenAICompatibleProvider'
import { MUSE_ANALYSIS_JSON_SCHEMA } from '../MuseAnalysisContract'

import { join } from 'node:path'
import sharp from 'sharp'
import { huntFixture } from '../../hunt/huntFixture'
import { AIProviderRegistry } from '../AIProviderRegistry'
import { AIAnalysisQueue } from '../AIAnalysisQueue'
import { AIAnalysisRepository } from '../../../database/repositories/AIAnalysisRepository'
import { EngineError } from '../engines/StructuredEngine'
import type { CodexAppServerManager } from '../codex/CodexAppServerManager'
import type { AICredentialStore } from '../AICredentialStore'
import { SettingsRepository } from '../../../database/repositories/SettingsRepository'
import { aiSettingsPatchSchema } from '@shared/schemas/ai'

const servers: Server[] = []
afterEach(async () => Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve())))))

const analysis = { primaryObject: { value: '背包', normalizedValue: 'backpack', confidence: .95 }, primaryScene: { value: '户外', normalizedValue: 'outdoor', confidence: .9 }, primaryStyle: { value: '产品摄影', normalizedValue: 'product_photography', confidence: .92 }, description: '户外场景中的背包产品图片。' }
const input = { assetId: 'asset-1', dataUrl: 'data:image/png;base64,aGVsbG8=', mimeType: 'image/png' as const }

describe('multi-provider adapters', () => {
  it('discovers Ollama vision capabilities and returns Muse schema', async () => {
    const requests: Array<{ url?: string; body?: Record<string, unknown> }> = []
    const url = await listen((req: IncomingMessage, res: ServerResponse) => {
      let raw = ''; req.on('data', (chunk: Buffer) => { raw += chunk }); req.on('end', () => {
        const body = raw ? JSON.parse(raw) as Record<string, unknown> : undefined; requests.push({ url: req.url, body })
        json(res, req.url === '/api/tags' ? { models: [{ name: 'qwen3-vl:latest', size: 42 }] } : req.url === '/api/show' ? { capabilities: ['completion','vision'] } : { message: { content: JSON.stringify(analysis) } })
      })
    })
    const provider = new OllamaProvider(url)
    expect((await provider.listModels())[0]?.capabilities.vision).toBe(true)
    expect((await provider.analyzeImage(input, { modelId: 'qwen3-vl:latest' })).primaryObject.value).toBe('背包')
    const chat = requests.find((request) => request.url === '/api/chat')?.body
    expect(chat?.format).toEqual(MUSE_ANALYSIS_JSON_SCHEMA)
    expect(JSON.stringify(chat)).toContain('aGVsbG8=')
  })

  it('filters LM Studio to VLM models and uses structured chat completions', async () => {
    const url = await listen((req: IncomingMessage, res: ServerResponse) => {
      let raw = ''; req.on('data', (chunk: Buffer) => { raw += chunk }); req.on('end', () => {
        if (req.url === '/api/v1/models') return json(res, { models: [{ id: 'text-only', type: 'llm' }, { id: 'local-vision', type: 'vlm' }] })
        if (req.url === '/v1/chat/completions') return json(res, { choices: [{ message: { content: JSON.stringify(analysis) } }] })
        json(res, { data: [] })
      })
    })
    const provider = new LMStudioProvider(url)
    expect((await provider.listModels()).map((model) => model.id)).toEqual(['local-vision'])
    expect((await provider.analyzeImage(input, { modelId: 'local-vision' })).description).toContain('背包')
  })

  it('supports optional keys for OpenAI-compatible endpoints', async () => {
    let authorization = ''
    const url = await listen((req: IncomingMessage, res: ServerResponse) => {
      authorization = String(req.headers.authorization ?? '')
      let raw = ''; req.on('data', (chunk: Buffer) => { raw += chunk }); req.on('end', () => req.url === '/v1/models' ? json(res, { data: [{ id: 'my-vision-model' }] }) : json(res, { choices: [{ message: { content: JSON.stringify(analysis) } }] }))
    })
    const provider = new OpenAICompatibleProvider(`${url}/v1`, () => 'secret')
    expect((await provider.listModels())[0]?.capabilities.vision).toBe(true)
    await provider.analyzeImage(input, { modelId: 'my-vision-model' })
    expect(authorization).toBe('Bearer secret')
  })
})

async function listen(handler: RequestListener): Promise<string> {
  const server = createServer(handler); servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address(); if (!address || typeof address === 'string') throw new Error('Missing address')
  return `http://127.0.0.1:${address.port}`
}
function json(res: import('node:http').ServerResponse, body: unknown): void { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)) }

it.for(['doubao-cli', 'workbuddy-cli'] as const)('runs four gallery previews through the shared %s scheduler and pauses safely', { timeout: 15000 }, async (id, t) => {
  const f = await huntFixture(t)
  const engines = f.service.engines
  const run = vi.fn(async (turn: Parameters<typeof f.batch>[0]) => ({
    ...f.result({ results: turn.images.map(({ assetId }) => ({ assetId, analysis })) }),
    modelId: 'actual-v1'
  }))
  engines.register({
    id, runBatchTurn: run, runStructuredTextTurn: f.codex.runStructuredTextTurn,
    models: async () => [
      { id: 'vision', name: '默认', efforts: ['medium'], defaultEffort: 'medium', visionSupport: 'unknown', isDefault: true },
      { id: 'text', name: '文本', efforts: [], defaultEffort: '', visionSupport: 'unsupported' }
    ]
  })
  const registry = new AIProviderRegistry({} as AICredentialStore, f.codex as unknown as CodexAppServerManager, f.library.cache, engines)
  expect(registry.list()).toContainEqual(expect.objectContaining({ id, supportsBatchImages: true, requiresApiKey: false }))
  const settings = new SettingsRepository(f.db)
  settings.updateAISettings(aiSettingsPatchSchema.parse({ runMode: 'cloud-only', providerId: id }), false)
  const snapshot = registry.snapshot(settings.getAISettings())
  expect(snapshot).toMatchObject({ providerId: id, baseUrl: '', modelId: 'auto' })
  const provider = registry.create(snapshot)
  expect((await provider.listModels()).map((model) => model.capabilities.vision)).toEqual([true, false])
  const schedule = vi.spyOn(engines.scheduler, 'schedule')
  const files = await Promise.all([1,2,3,4,5].map(async (i) => {
    const file = join(f.library.cache, i + '.png')
    await sharp({ create: { width: 40 + i, height: 40, channels: 3, background: 'blue' } }).png().toFile(file)
    return file
  }))
  const ids = (await f.importer.import(files)).imported.map((asset) => asset.id)
  const repository = new AIAnalysisRepository(f.db)
  const queue = new AIAnalysisQueue(repository, f.assets, (snap) => registry.create(snap), () => {})
  queue.enqueue(ids.slice(0,4), snapshot)
  await vi.waitFor(() => expect(queue.status().completed).toBe(4), { timeout: 5000 })
  expect(schedule.mock.calls[0]?.[0]).toBe('background')
  expect(run).toHaveBeenCalledTimes(1)
  expect(run.mock.calls[0]![0]).toMatchObject({ modelId: 'vision', effort: 'medium' })
  expect(run.mock.calls[0]![0].images).toHaveLength(4)
  expect(f.db.prepare('SELECT provider,model FROM asset_ai_analysis').all())
    .toEqual(Array(4).fill({ provider: id, model: 'actual-v1' }))
  const code = id === 'doubao-cli' ? 'engine_login' : 'engine_quota'
  run.mockRejectedValueOnce(new EngineError(code))
  const paused = new Promise<void>((resolve) => {
    const unsubscribe = queue.onStatus((status) => {
      if (status.paused) {
        unsubscribe()
        resolve()
      }
    })
  })
  queue.enqueue(ids.slice(4), snapshot)
  // Wait for the queue's final event after the temporary preview directory is gone.
  await paused
  expect(queue.status()).toMatchObject({ paused: true, pauseReason: code, queued: 1, failed: 0, providerId: id })
  expect(repository.getQueuePause()).toMatchObject({ paused: true, reason: code })
})

it('distinguishes an authenticated catalog from quota, throttling and empty results', async (t) => {
  const f = await huntFixture(t)
  const engines = f.service.engines
  const { CliStructuredAIProvider } = await import('./CliStructuredAIProvider')
  const id = 'doubao-cli'
  const models = vi.fn()
    .mockResolvedValueOnce([{ id: '9', name: 'Pro', efforts: [], defaultEffort: '', visionSupport: 'unknown' }])
    .mockRejectedValueOnce(new EngineError('engine_quota'))
    .mockRejectedValueOnce(new EngineError('engine_rate_limit'))
    .mockResolvedValueOnce([])
  engines.register({
    id, models, catalogConfirmsAuth: true, status: () => ({ version: '2.39.2' }),
    runBatchTurn: f.batch, runStructuredTextTurn: f.codex.runStructuredTextTurn
  })
  const provider = new CliStructuredAIProvider(id, engines)
  expect(await provider.testConnection()).toMatchObject({ status: 'connected', message: '豆包 CLI 已连接 · v2.39.2 · 1 个模型' })
  for (const message of ['额度已用完', '短时并发限流']) {
    const limited = await provider.testConnection()
    expect(limited).toMatchObject({ status: 'rate_limited', models: [], message: expect.stringContaining(message) })
    expect(limited.message).not.toContain('已连接')
  }
  expect(await provider.testConnection()).toMatchObject({ status: 'disconnected', models: [] })
  expect(f.batch).not.toHaveBeenCalled()
})

it('keeps WorkBuddy help independent of authentication and distinguishes retired models from text-only ones', async (t) => {
  const f = await huntFixture(t)
  const engines = f.service.engines
  const { CliStructuredAIProvider } = await import('./CliStructuredAIProvider')
  const id = 'workbuddy-cli'
  engines.register({
    id, models: async () => [
      { id: 'text', name: 'Text', efforts: [], defaultEffort: '', visionSupport: 'unsupported' },
      { id: 'step-5', name: 'Step-5', efforts: ['medium'], defaultEffort: '', visionSupport: 'unknown' }
    ],
    runBatchTurn: f.batch, runStructuredTextTurn: f.codex.runStructuredTextTurn
  })
  const provider = new CliStructuredAIProvider(id, engines)
  expect(await provider.testConnection()).toMatchObject({ status: 'disconnected', message: expect.stringContaining('登录待验证') })
  await expect(engines.galleryModel(id, 'step-5-preview')).rejects.toMatchObject({ code: 'engine_unavailable' })
  await expect(engines.galleryModel(id, 'text')).rejects.toMatchObject({ code: 'engine_vision' })
  await expect(engines.galleryModel(id, 'auto')).resolves.toEqual({ engineId: id, modelId: 'step-5', effort: '' })
  expect(f.batch).not.toHaveBeenCalled()
})

it('reports missing or logged-out CLIs without accepting a secret or guessing a second engine', async (t) => {
  const f = await huntFixture(t)
  const engines = f.service.engines
  const { CliStructuredAIProvider } = await import('./CliStructuredAIProvider')
  const id = 'doubao-cli'
  const models = vi.fn().mockRejectedValueOnce(new EngineError('engine_missing')).mockRejectedValueOnce(new EngineError('engine_login'))
  engines.register({ id, models, runBatchTurn: f.batch, runStructuredTextTurn: f.codex.runStructuredTextTurn })
  const provider = new CliStructuredAIProvider(id, engines)
  expect(await provider.testConnection()).toMatchObject({ status: 'disconnected', message: expect.stringContaining('@bytedance/doubao-cli') })
  expect(await provider.testConnection()).toMatchObject({ status: 'auth_failed', message: expect.stringContaining('doubao login') })
  await expect(provider.analyzeImageBatch(Array(5).fill({ assetId: 'a', localImagePath: '' }), { modelId: 'auto' }))
    .rejects.toMatchObject({ code: 'engine_invalid' })
  expect(f.batch).not.toHaveBeenCalled()
})
