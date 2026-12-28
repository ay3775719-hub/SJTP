import { z } from 'zod'
import { tmpdir } from 'node:os'
import { lstat, readdir, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { parseLikes } from './engagement'
import { huntUrl, huntConfigPatch } from '@shared/schemas/hunt'
import type { CollectorStatus, HuntMedia, HuntPlatform } from '@shared/types/domain'
import { EngineError } from '../../ai/engines/StructuredEngine'
import { CliProcessRunner, locate } from '../../ai/engines/CliProcessRunner'
import { assertPublicHttpUrl } from '../../webCollector/WebImageDownloader'
import { HuntPause } from '../HuntStateMachine'
import type { HuntStagingService } from '../HuntStagingService'
import {
  platformForUrl,
  postKeyForUrl,
  type HuntProvider,
  MediaFiltered,
  type HuntDetailRequest,
  type HuntSearch,
  type HuntDiscovery,
  type FetchedPost,
  type Challenge,
  type StagedMedia
} from './HuntProvider'

const disconnected = '请在浏览器中确认 OpenCLI 扩展已连接'
const notInstalled = '未检测到 OpenCLI，请安装 @jackwener/opencli 和 Node.js'
const failed = 'OpenCLI 采集失败，请检查作品链接或刷新通道状态'
const supportedPlatforms: HuntPlatform[] = ['xiaohongshu', 'douyin', 'instagram']
const status = (available: boolean, connected: boolean, message: string, version?: string): CollectorStatus => ({
  id: 'opencli',
  available,
  connected,
  version,
  message,
  supportedPlatforms
})
export function checkOpenCliSupport(platform: HuntPlatform, search: boolean) {
  if (platform === 'web') throw Error('OpenCLI 不支持普通网页，请切换到 ego-browser')
  if (search && platform === 'instagram')
    throw Error('OpenCLI 不支持 Instagram 关键词搜帖，请使用多链接模式或切换到 ego-browser')
}

const commandSchema = z.union([
  z.strictObject({ command: z.literal('doctor') }),
  z.strictObject({
    command: z.enum(['douyin search', 'xiaohongshu search']),
    keyword: z
      .string()
      .trim()
      .min(1)
      .max(120)
      .regex(/^[^-][^\0\r\n]*$/),
    sort: huntConfigPatch.shape.sort,
    publishTime: huntConfigPatch.shape.publishTime,
    mediaFilter: huntConfigPatch.shape.mediaFilter,
    limit: z.number().int().min(1).max(30)
  }),
  z.strictObject({ command: z.enum(['douyin detail', 'xiaohongshu note']), pageUrl: huntUrl }),
  z.strictObject({
    command: z.enum(['xiaohongshu download', 'instagram download']),
    pageUrl: huntUrl,
    dir: z.string().min(1)
  })
])
type Command = z.infer<typeof commandSchema>
export function openCliArgs(raw: Command) {
  const input = commandSchema.parse(raw)
  if (input.command === 'doctor') return ['doctor']
  const args = input.command.split(' ')
  if ('keyword' in input) {
    args.push(input.keyword, '--limit', String(input.limit))
    if (input.command === 'xiaohongshu search') {
      args.push('--sort', input.sort ?? 'comprehensive', '--publish-time', input.publishTime ?? 'anytime')
      if (input.mediaFilter && input.mediaFilter !== 'all') args.push('--note-type', input.mediaFilter)
    }
    return [...args, '-f', 'json']
  }
  if (platformForUrl(input.pageUrl) !== args[0]) throw Error('OpenCLI 链接平台不匹配')
  args.push(input.pageUrl)
  if ('dir' in input) args.push(input.command === 'instagram download' ? '--path' : '--output', input.dir)
  return [...args, '-f', 'json']
}
class LoginRequired extends Error {}
class CountsNotLoaded extends Error {}
function failure(text: string) {
  if (
    /extension.*(?:offline|not connected|disconnected|missing)|no (?:browser )?extension|daemon.*not running|扩展未连接/i.test(
      text
    )
  )
    return new HuntPause('opencli_disconnected')
  if (
    /AUTH_REQUIRED|SECURITY_BLOCK|RATE_LIMIT|captcha|login[_ ](?:wall|required)|not logged in|requires login|challenge_required|verify your|verify\s+login|login\/security|security\s+state|登录|验证码|滑块|人机验证|风控|安全验证|访问受限|请求频繁|\b(?:401|403|429)\b/i.test(
      text
    )
  )
    return new LoginRequired()
  if (/COUNTS_NOT_LOADED/.test(text)) return new CountsNotLoaded()
  if (/xsec_token|full signed URL/i.test(text)) return Error('请提供含 xsec_token 的小红书完整链接或 xhslink 短链接')
  return Error(failed)
}
const envelope = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), data: z.unknown() }),
  z.object({ ok: z.literal(false), error: z.object({ code: z.string(), message: z.string().optional() }) })
])
const health = z.object({
  cliVersion: z.string(),
  daemonRunning: z.boolean(),
  extensionConnected: z.boolean(),
  connectivity: z.object({ ok: z.boolean() }),
  issues: z.array(z.string()).optional()
})
const runner = new CliProcessRunner()
const execute = (args: string[], signal?: AbortSignal) =>
  runner.run('opencli', args, {
    cwd: tmpdir(),
    signal,
    timeoutMs: args[0] === 'doctor' ? 20000 : 180000,
    failure: (out, err) => failure(out + ' ' + err)
  })
type Options = { run?: typeof execute; validate?: typeof assertPublicHttpUrl; offline?: boolean }
const searchRows = z.array(
  z.object({
    url: huntUrl,
    likes: z.unknown().optional(),
    published_at: z.string().nullish(),
    title: z.string().optional(),
    desc: z.string().optional(),
    author: z.string().optional()
  })
)
const dyRows = z
  .array(
    z.object({
      aweme_id: z.union([z.string().min(1), z.number().positive()]),
      desc: z.string().optional(),
      author: z.string().optional(),
      images: z.array(huntUrl).nullish().transform((images) => images ?? []),
      play_url: z.string().optional(),
      cover: z.string().optional()
    })
  )
  .length(1)
const noteRows = z.array(z.object({ field: z.string(), value: z.unknown() }))
const downloadRows = z.array(
  z.object({
    index: z.number().int().positive(),
    type: z.enum(['image', 'video']),
    status: z.enum(['success', 'failed']),
    size: z.string().optional()
  })
)

export class OpenCliHuntProvider implements HuntProvider {
  private cached?: { at: number; value: CollectorStatus }
  private pending?: Promise<CollectorStatus>
  constructor(
    private readonly staging: HuntStagingService,
    private readonly options: Options = {}
  ) {}
  get capabilities() {
    return { available: Boolean(this.options.offline || this.options.run || locate('opencli')) }
  }
  private async invoke(command: Command, signal?: AbortSignal): Promise<unknown> {
    signal?.throwIfAborted()
    if (this.options.offline) throw Error('离线测试不启动 OpenCLI')
    const output = await (this.options.run ?? execute)(openCliArgs(command), signal).catch((error) => {
      signal?.throwIfAborted()
      if (error instanceof EngineError)
        throw Error(
          error.code === 'engine_timeout'
            ? 'OpenCLI 采集超时，请稍后重试'
            : error.code === 'engine_missing'
              ? notInstalled
              : failed
        )
      throw error
    })
    signal?.throwIfAborted()
    let result
    try {
      result = envelope.parse(JSON.parse(output.trim()))
    } catch {
      throw Error('OpenCLI 返回格式异常，请刷新通道状态')
    }
    if (!result.ok) throw failure(result.error.code + ' ' + (result.error.message ?? ''))
    return result.data
  }
  async checkHealth(forceRefresh = false): Promise<CollectorStatus> {
    if (this.options.offline) return status(true, true, '离线测试', '2.1.0')
    if (this.pending) return this.pending
    if (!forceRefresh && this.cached && Date.now() - this.cached.at < 60000) return this.cached.value
    this.pending = this.probe()
      .then((value) => {
        this.cached = { at: Date.now(), value }
        return value
      })
      .finally(() => {
        this.pending = undefined
      })
    return this.pending
  }
  private async probe() {
    if (!this.capabilities.available) return status(false, false, notInstalled)
    try {
      const d = health.parse(await this.invoke({ command: 'doctor' }))
      const ready = d.daemonRunning && d.extensionConnected && d.connectivity.ok
      const warning = d.issues?.find((issue) => issue.trim())?.replace(/\s+/g, ' ').trim().slice(0, 240)
      return { ...status(true, ready, ready ? '已连接' : disconnected, d.cliVersion), warning }
    } catch {
      return status(true, false, disconnected)
    }
  }
  async checkAuthStatus() {
    this.cached = undefined
    return { paused: false } as const
  }
  async dispose(_taskId: string) {}
  private async url(raw: string, platform?: HuntPlatform) {
    const value = new URL(huntUrl.parse(raw))
    if (platform && platformForUrl(value.href) !== platform) throw Error('OpenCLI 链接平台不匹配')
    await (this.options.validate ?? assertPublicHttpUrl)(value)
    return value.href
  }
  private async guarded<T>(input: HuntSearch | HuntDetailRequest, run: () => Promise<T>): Promise<T | Challenge> {
    input.signal.throwIfAborted()
    checkOpenCliSupport(input.provider, 'keyword' in input)
    try {
      const info = await this.checkHealth()
      input.signal.throwIfAborted()
      if (!info.available) throw new HuntPause('opencli_missing')
      if (!info.connected) throw new HuntPause('opencli_disconnected')
      return await run()
    } catch (error) {
      input.signal.throwIfAborted()
      if (error instanceof LoginRequired)
        return {
          paused: true,
          reason: 'auth_or_captcha',
          spaceName: 'opencli',
          pageUrl:
            'pageUrl' in input
              ? input.pageUrl
              : input.provider === 'douyin'
                ? 'https://www.douyin.com/'
                : 'https://www.xiaohongshu.com/'
        }
      if (error instanceof HuntPause) this.cached = undefined
      if (error instanceof z.ZodError) throw Error('OpenCLI 返回的数据不符合当前平台格式')
      if (error instanceof Error && 'path' in error) throw Error('OpenCLI 下载文件不可用，请检查缓存目录')
      throw error
    }
  }
  async discoverByKeyword(input: HuntSearch) {
    input.signal.throwIfAborted()
    // OpenCLI's Douyin adapter currently searches only the video tab.
    if (input.provider === 'douyin' && input.mediaFilter === 'image') return []
    return this.guarded<HuntDiscovery[]>(input, async () => {
      const { provider, keyword, limit, signal, sort, publishTime, mediaFilter } = input
      const data = await this.invoke(
        {
          command: provider === 'douyin' ? 'douyin search' : 'xiaohongshu search',
          keyword,
          limit,
          sort,
          publishTime,
          mediaFilter
        },
        signal
      )
      const rows = searchRows.parse(data).slice(0, limit)
      return Promise.all(
        rows.map(async (row) => {
          const pageUrl = await this.url(row.url, provider)
          const path = new URL(pageUrl).pathname
          const mediaKind: HuntDiscovery['mediaKind'] = provider === 'douyin'
            ? path.includes('/video/') ? 'video' : path.includes('/note/') ? 'image' : undefined
            : mediaFilter === 'all' ? undefined : mediaFilter
          return {
            provider,
            mediaKind,
            pageUrl,
            postKey: postKeyForUrl(pageUrl),
            likes: parseLikes(row.likes),
            publishedAt: row.published_at || undefined,
            title: (row.title ?? row.desc ?? '').slice(0, 500),
            author: row.author?.slice(0, 200),
            coverage: 'unknown' as const
          }
        })
      )
    })
  }
  fetchGroupByUrl(input: HuntDetailRequest) {
    return this.guarded<FetchedPost>(input, async () => {
      const { provider, limit, signal, mediaFilter = 'all' } = input
      const pageUrl = await this.url(input.pageUrl, provider)
      const base = { provider, pageUrl, postKey: postKeyForUrl(pageUrl), title: '', coverage: 'complete' as const }
      if (provider === 'douyin') {
        const d = dyRows.parse(await this.invoke({ command: 'douyin detail', pageUrl }, signal))[0]!
        const items: HuntMedia[] = []
        if (mediaFilter !== 'video' && d.images.length) {
          for (const image of d.images.slice(0, limit))
            items.push({ position: items.length, mediaType: 'image', mediaUrl: await this.url(image) })
        } else if (mediaFilter !== 'image' && d.play_url) {
          items.push({
            position: 0,
            mediaType: 'video',
            mediaUrl: await this.url(d.play_url),
            posterUrl: d.cover ? await this.url(d.cover) : undefined
          })
        }
        if (!items.length) {
          if (mediaFilter !== 'all' && (d.images.length || d.play_url)) throw new MediaFiltered(mediaFilter)
          throw Error('抖音作品无可用图片或视频直链')
        }
        return {
          ...base,
          // Numeric 19-digit IDs may already have lost precision in JSON.parse.
          postKey: typeof d.aweme_id === 'number' && !Number.isSafeInteger(d.aweme_id) ? base.postKey : String(d.aweme_id),
          title: d.desc?.slice(0, 500) ?? '',
          note: d.desc?.slice(0, 5000),
          author: d.author?.slice(0, 200),
          items,
          expectedCount: items[0]!.mediaType === 'video' ? 1 : d.images.length
        }
      }
      let title = '',
        author = '',
        note = ''
      if (provider === 'xiaohongshu') {
        const url = new URL(pageUrl)
        if (url.hostname === 'xhslink.com') {
          if (!/^\/[\w/-]+$/.test(url.pathname) || /['\\\x00-\x1f]/.test(pageUrl)) throw Error('小红书短链接格式不正确')
        } else {
          if (
            !url.searchParams.get('xsec_token') ||
            !/^\/(?:explore|note|search_result|discovery\/item|user\/profile\/[\w-]+)\/[a-f\d]+\/?$/i.test(url.pathname)
          )
            throw failure('xsec_token')
          // The note command can fail solely because the interaction bar is hidden.
          // Only this metadata error permits continuing with the read-only media command.
          const rows = noteRows.parse(
            await this.invoke({ command: 'xiaohongshu note', pageUrl }, signal).catch((error) => {
              if (error instanceof CountsNotLoaded) return []
              throw error
            })
          )
          const field = (key: string) => {
            const v = rows.find((r) => r.field === key)?.value
            return typeof v === 'string' ? v : ''
          }
          title = field('title').slice(0, 500)
          author = field('author').slice(0, 200)
          note = field('content').slice(0, 5000)
        }
      }
      const staged: StagedMedia[] = []
      try {
        return await this.staging.withOpenCliDirectory(async (dir) => {
          // Instagram stops at the first failed download. Inspect any earlier slides
          // only after the command has exited, and never on cancellation or a challenge.
          let downloadError: unknown
          const data = await this.invoke(
            { command: provider === 'instagram' ? 'instagram download' : 'xiaohongshu download', pageUrl, dir },
            signal
          ).catch((error) => {
            signal.throwIfAborted()
            if (error instanceof LoginRequired || error instanceof HuntPause) throw error
            downloadError = error
          })
          const rows = provider === 'instagram' || downloadError ? null : downloadRows.parse(data)
          const failures = rows?.filter((row) => row.status === 'failed').map((row) => failure(row.size ?? '')) ?? []
          const challenge = failures.find((error) => error instanceof LoginRequired || error instanceof HuntPause)
          if (rows?.length && failures.length === rows.length && challenge && failures.every((e) => e instanceof LoginRequired))
            throw challenge
          const files = await downloadedFiles(dir)
          const items: HuntMedia[] = []
          let invalidFile: unknown
          let filtered = false
          let firstEligible = 1
          for (const { file, index } of files) {
            // Only excluded media may move the first-slide boundary, never missing or corrupt files.
            if (items.length >= limit || (limit === 1 && index > firstEligible)) break
            signal.throwIfAborted()
            const mediaType = /\.(mp4|mov|webm)$/i.test(file) ? 'video' : 'image'
            if (mediaFilter !== 'all' && mediaType !== mediaFilter) {
              filtered = true
              if (index === firstEligible) firstEligible++
              continue
            }
            // Keep the original slide number for attribution, but dense staging indices for Muse.
            const source = new URL(pageUrl)
            source.hash = 'media-' + index
            const media: HuntMedia = { position: items.length, mediaType, mediaUrl: source.href }
            try {
              staged.push(await this.staging.stageLocalFile(input.taskId, media, file, signal))
              items.push(media)
            } catch (error) {
              signal.throwIfAborted()
              invalidFile ??= error
            }
          }
          if (!items.length) {
            if (challenge || downloadError || invalidFile) throw challenge ?? downloadError ?? invalidFile
            if (filtered && mediaFilter !== 'all') throw new MediaFiltered(mediaFilter)
            throw Error('OpenCLI 没有下载到有效媒体')
          }
          const expectedCount = Math.max(rows?.length ?? 0, files.length, files.at(-1)!.index)
          const partial = downloadError || failures.length || invalidFile || items.length < expectedCount ||
            (rows && rows.length !== files.length)
          return {
            ...base, title, author, note, items, staged,
            // A failed Instagram command has no manifest or trustworthy total.
            expectedCount: downloadError ? undefined : expectedCount,
            coverage: partial ? 'partial' : 'complete'
          }
        })
      } catch (error) {
        await Promise.all(staged.map((data) => this.staging.remove({ taskId: input.taskId, ...data })))
        throw error
      }
    })
  }
}

async function downloadedFiles(dir: string) {
  const invalid = () => Error('OpenCLI 下载目录或媒体文件无效')
  if ((await realpath(dir)) !== dir || !(await lstat(dir)).isDirectory()) throw invalid()
  const children = await readdir(dir, { withFileTypes: true })
  if (!children.length) return []
  if (children.length !== 1 || !children[0]?.isDirectory()) throw invalid()
  const folder = join(dir, children[0].name)
  if ((await realpath(folder)) !== folder) throw invalid()
  const files = await readdir(folder, { withFileTypes: true })
  const ordered: { index: number; file: string }[] = []
  for (const file of files) {
    if (!file.isFile()) throw invalid()
    const match = /_([0-9]+)\.(?:jpe?g|png|webp|avif|gif|mp4|mov|webm)$/i.exec(file.name)
    if (!match) continue
    const index = Number(match[1])
    if (index < 1 || index > 10000) continue
    ordered.push({ index, file: join(folder, file.name) })
  }
  return ordered.sort((a, b) => a.index - b.index || a.file.localeCompare(b.file))
}
