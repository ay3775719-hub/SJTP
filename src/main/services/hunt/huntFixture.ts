import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createServer } from 'node:http'
import sharp from 'sharp'
import { vi, type TestContext } from 'vitest'
import { DatabaseService } from '../../database/DatabaseService'
import { AssetRepository } from '../../database/repositories/AssetRepository'
import { FolderRepository } from '../../database/repositories/FolderRepository'
import { ensureLibrary } from '../filesystem/LibraryPaths'
import { AssetImporter } from '../assets/AssetImporter'
import { HuntService } from './HuntService'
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

export async function huntFixture(t: TestContext, rateLimitRetryDelayMs = 10) {
  const library = ensureLibrary(await mkdtemp(join(tmpdir(), 'muse-hunt-')))
  const database = new DatabaseService(library.database),
    db = database.db
  const assets = new AssetRepository(db, (path) => path),
    folders = new FolderRepository(db)
  const posterPng = await sharp({ create: { width: 100, height: 75, channels: 3, background: '#72b0cf' } })
    .png()
    .toBuffer()
  const requests: import('node:http').IncomingHttpHeaders[] = []
  const server = createServer((req, res) => {
    requests.push(req.headers)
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
    listModels: async () => [{ id: 'test', isDefault: true }]
  }
  const opencli: HuntProvider = { ...provider }
  const emit = vi.fn()
  const onImported = vi.fn()
  const onExtensionCollected = vi.fn()
  const service = new HuntService({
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
