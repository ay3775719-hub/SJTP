import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createServer } from 'node:http'
import sharp from 'sharp'
import { vi, type TestContext } from 'vitest'
import { DatabaseService } from '../../database/DatabaseService'
import { AssetRepository } from '../../database/repositories/AssetRepository'
import { DuplicateRepository } from '../../database/repositories/DuplicateRepository'
import { EmbeddingRepository } from '../../database/repositories/EmbeddingRepository'
import { FolderRepository } from '../../database/repositories/FolderRepository'
import { ensureLibrary } from '../filesystem/LibraryPaths'
import { AssetImporter } from '../assets/AssetImporter'
import { HuntService } from './HuntService'
import { HuntLocalPrefilterService, type VisualEmbeddingPort } from './HuntLocalPrefilter'
import { computePerceptualHash } from '../duplicates/PerceptualHashService'
import type { HuntProvider } from './providers/HuntProvider'
import type { CodexBatchTurnInput, CodexStructuredTextTurnInput } from '../ai/codex/CodexAppServerManager'
import { defaultPlan } from '@shared/schemas/hunt'

export function groupPayload(postKey: string, count = 1) {
  return {
    provider: 'web' as const,
    postKey,
    title: '山',
    pageUrl: 'https://example.com/' + postKey,
    coverage: 'complete' as const,
    items: Array.from({ length: count }, (_, position) => ({
      position,
      mediaType: 'image' as const,
      mediaUrl: 'https://example.com/' + postKey + '/' + position + '.jpg'
    }))
  }
}

const value = (key: string) => ({ value: key, normalizedValue: key, confidence: 0.9 })
export const evaluation = {
  decision: 'accept',
  matchScore: 0.95,
  reasons: ['匹配'],
  flags: { watermark: false, collage: false, advertisement: false, textPoster: false },
  analysis: {
    primaryObject: value('山'),
    primaryScene: value('outdoor'),
    primaryStyle: value('natural'),
    description: '远处山峦'
  }
}

export async function huntFixture(t: TestContext, rateLimitRetryDelayMs = 10, visual?: VisualEmbeddingPort) {
  const library = ensureLibrary(await mkdtemp(join(tmpdir(), 'muse-hunt-')))
  const database = new DatabaseService(library.database),
    db = database.db
  const assets = new AssetRepository(db, (path) => path),
    folders = new FolderRepository(db)
  const posterPng = await sharp({ create: { width: 100, height: 75, channels: 3, background: '#72b0cf' } })
    .png()
    .toBuffer()
  const requests: import('node:http').IncomingHttpHeaders[] = []
  const media = new Map<string, Buffer>()
  const server = createServer((req, res) => {
    requests.push(req.headers)
    const image = media.get(req.url ?? '')
    if (image) return res.writeHead(200, { 'Content-Type': req.url?.endsWith('.gif') ? 'image/gif' : 'image/jpeg' }).end(image)
    const hop = /^\/hop\/(\d+)$/.exec(req.url ?? '')
    if (hop) {
      const left = Number(hop[1]) - 1
      return res.writeHead(302, { Location: left ? '/hop/' + left : '/range/full' }).end()
    }
    if (req.url?.startsWith('/range/')) {
      const mode = req.url.slice('/range/'.length)
      if (req.headers.range !== 'bytes=0-' || mode === 'denied')
        return res.writeHead(403, { 'Content-Type': 'text/html' }).end('Forbidden')
      const video = Buffer.from('000000106674797069736f6d30303030', 'hex')
      res.setHeader('Content-Type', 'application/octet-stream')
      if (mode === 'ignored') return res.writeHead(200).end(video)
      if (mode !== 'missing') res.setHeader('Content-Range', mode === 'fragment' ? 'bytes 0-15/32' : 'bytes 0-15/16')
      res.writeHead(206)
      // Chunked transfer can be shorter than the advertised complete range.
      res.write(mode === 'short' ? video.subarray(0, 12) : video)
      return res.end()
    }
    if (req.url === '/redirect') return res.writeHead(302, { Location: '/binary' }).end()
    if (req.url === '/binary' || req.url === '/nomime' || req.url === '/fake') {
      if (req.url !== '/nomime') res.setHeader('Content-Type', 'application/octet-stream')
      return res.end(req.url === '/fake' ? posterPng : Buffer.from('000000106674797069736f6d30303030', 'hex'))
    }
    const ext = req.url!.split('.').pop()
    if (ext === 'webm')
      res.writeHead(200, { 'Content-Type': 'video/webm' }).end(Buffer.from('1a45dfa39f4282847765626d', 'hex'))
    else if (ext === 'mp4')
      res.writeHead(200, { 'Content-Type': 'video/mp4' }).end(Buffer.from('\x00\x00\x00\x10ftypisom0000'))
    else if (ext === 'denied') res.writeHead(403).end()
    else res.writeHead(200, { 'Content-Type': 'image/png' }).end(posterPng)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw Error()
  const origin = 'http://127.0.0.1:' + address.port
  const extractVideo = vi.fn(async () => ({ width: 1920, height: 1080, durationMs: 3210, posterPng }))
  const cloud = vi.fn(),
    local = vi.fn()
  const autoAnalyzeOnImport = true
  const importer = new AssetImporter(
    library,
    assets,
    (ids, options) => {
      if (autoAnalyzeOnImport && !options?.skipAutoAiAnalyze) cloud(ids)
      local(ids)
    },
    extractVideo
  )
  const provider: HuntProvider = {
    capabilities: { available: true },
    checkAuthStatus: async () => ({ paused: false }),
    discoverByKeyword: async ({ provider }) => [{ ...groupPayload(provider), provider, coverUrl: origin + '/cover.png' }],
    fetchGroupByUrl: async ({ pageUrl, provider }) => ({ ...groupPayload(new URL(pageUrl).pathname), provider, pageUrl }),
    dispose: async () => {}
  }
  const result = (data: unknown) => ({
    modelId: 'test',
    text: JSON.stringify(data),
    threadId: 't',
    turnId: 'u',
    durationMs: 1
  })
  const batch = vi.fn(async (input: CodexBatchTurnInput) => {
    input.beforeTurn?.()
    for (const image of input.images)
      if (!(await readFile(image.path)).subarray(0, 2).equals(Buffer.from([255, 216]))) throw Error('expected JPEG preview')
    if (input.purpose === 'hunt-plan') return result({
      ...defaultPlan(''), suggestedFolderName: '雪山晨光', styleBrief: '冷调远景，山脊暖光',
      negativeCriteria: ['室内'], minLikes: 900, publishTime: 'week'
    })
    return result({
      results: input.images.map((i) =>
        input.purpose === 'hunt-cover'
          ? { groupId: i.assetId, decision: 'accept', score: 1, reason: '命中' }
          : { itemId: i.assetId, ...evaluation }
      )
    })
  })
  const codex = {
    runBatchTurn: batch,
    runStructuredTextTurn: vi.fn(async (input: CodexStructuredTextTurnInput) => {
      input.beforeTurn?.()
      return result({ ...defaultPlan('山'), suggestedTags: ['山'] })
    }),
    listModels: async () => [{ id: 'test', isDefault: true, supportedReasoningEfforts: ['low', 'medium', 'high'] }]
  }
  const opencli: HuntProvider = { ...provider }
  const emit = vi.fn()
  const onImported = vi.fn()
  const onExtensionCollected = vi.fn()
  const embeddings = new EmbeddingRepository(db, { providerId: 'fixture', modelId: 'vision', modelVersion: '1', dimension: 4 })
  const duplicates = new DuplicateRepository(db, assets, embeddings.model)
  const service = new HuntService({
    localPrefilter: visual && new HuntLocalPrefilterService(visual, embeddings, duplicates, assets),
    emit,
    onImported,
    onExtensionCollected,
    rateLimitRetryDelayMs,
    db,
    library,
    assets,
    importer,
    extractVideo,
    codex,
    providers: { 'ego-browser': provider, opencli },
    resolveMediaUrl: (url) => origin + new URL(url).pathname,
    validateUrl: async (url) => {
      if (url.origin !== origin) throw Error('fixture only')
    }
  })
  t.onTestFinished(async () => {
    service.dispose()
    server.close()
    database.close()
    await rm(library.root, { recursive: true, force: true, maxRetries: 3 })
  })
  return {
    service,
    embeddings,
    duplicates,
    media,
    emit,
    onImported,
    onExtensionCollected,
    db,
    library,
    assets,
    folders,
    batch,
    cloud,
    local,
    extractVideo,
    provider,
    opencli,
    codex,
    result,
    origin,
    requests,
    importer
  }
}

export async function visualHuntFixture(t: TestContext) {
  const visual = {
    ready: vi.fn(() => true),
    status: () => ({ modelName: 'fixture', ...f.embeddings.counts() }),
    ensure: vi.fn(async (_id: string, _signal: AbortSignal) => {}),
    embed: vi.fn(async (_path: string, _signal: AbortSignal) => Float32Array.of(1, 0, 0, 0))
  } satisfies VisualEmbeddingPort
  const f: Awaited<ReturnType<typeof huntFixture>> = await huntFixture(t, 10, visual)
  const original = await sharp(Buffer.from(`<svg width="400" height="300" xmlns="http://www.w3.org/2000/svg">
    <rect width="400" height="300" fill="#333"/><circle cx="117" cy="73" r="41" fill="#eee"/>
    <path d="M0 262 L193 113 L228 136 L330 57 L400 249 L400 300 L0 300Z" fill="#77aabb"/>
    <path d="M0 213 L97 120 L226 261 L377 221 L400 300 L0 300Z" fill="#aaccee"/>
  </svg>`)).png().toBuffer()
  const jpeg = await sharp(original).jpeg({ quality: 45 }).toBuffer()
  let index = 0
  async function seed(vector = [1, 0, 0, 0], image = original) {
    const path = join(f.library.root, 'sample-' + (++index) + '.png')
    await sharp(image).png().toFile(path)
    const asset = (await f.importer.import([path], 'local')).imported[0]!
    const row = f.embeddings.getCandidate(asset.id)!
    const pHash = await computePerceptualHash(row.path)
    f.duplicates.savePerceptualHash(asset.id, row.hash + ':' + row.size, pHash)
    if (vector.length) f.embeddings.save(asset.id, 'fixture', Float32Array.from(vector))
    return { id: asset.id, pHash, path: row.path }
  }
  return { ...f, visual, seed, original, jpeg }
}
