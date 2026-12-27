import { MuseError } from '../../errors'
import { createHash } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { lstat, mkdir, open, readFile, realpath, rename, rm, unlink } from 'node:fs/promises'
import { basename, dirname, extname, join, resolve } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import sharp from 'sharp'
import { nanoid } from 'nanoid'
import type { HuntItem, HuntPlan, HuntMedia } from '@shared/types/domain'
import type { HuntRepository } from '../../database/repositories/HuntRepository'
import { isWithin, type LibraryDirectories } from '../filesystem/LibraryPaths'
import { assertPublicHttpUrl, publicPageOrigin, WebImageDownloader } from '../webCollector/WebImageDownloader'
import { inspectVideo, type VideoMetadataExtractor } from '../assets/videoMetadata'

export class AuthRequired extends Error {}
export interface DownloadOptions {
  validateUrl?: (url: URL) => Promise<void>
  resolveMediaUrl?: (url: string) => string
}
const missing = '暂存文件缺失或已失效，请重新采集'
function videoExtension(header: Buffer, mime: string) {
  if (mime === 'video/webm' && header.length >= 8 && header.readUInt32BE(0) === 0x1a45dfa3 && header.includes('webm'))
    return 'webm'
  if (header.length >= 12 && header.toString('ascii', 4, 8) === 'ftyp' && header.readUInt32BE(0) >= 12) {
    const brand = header.toString('ascii', 8, 12)
    if (brand === 'qt  ' && ['video/quicktime', 'video/mov', 'video/mp4'].includes(mime)) return 'mov'
    if (
      /^(iso.|mp4.|avc1|M4V |dash|MSNV|3gp.)$/i.test(brand) &&
      ['video/mp4', 'application/octet-stream', ''].includes(mime)
    )
      return 'mp4'
  }
  throw Error('视频头或 MIME 不符合 MP4、MOV 或 WEBM 格式')
}

export function localRejection(item: Pick<HuntItem, 'mediaType' | 'width' | 'height'>, plan: HuntPlan) {
  if (plan.mediaFilter !== 'all' && plan.mediaFilter !== item.mediaType) return '媒体类型不符'
  const w = item.width ?? 0,
    h = item.height ?? 0
  if (Math.max(w, h) < plan.minLongEdge) return '尺寸过小'
  if (plan.orientation !== 'any' && plan.orientation !== (w === h ? 'square' : w > h ? 'landscape' : 'portrait'))
    return '方向不符'
  return null
}

export class HuntStagingService {
  readonly root: string
  constructor(
    private readonly repo: HuntRepository,
    private readonly library: LibraryDirectories,
    private readonly extractVideo: VideoMetadataExtractor,
    private readonly options: DownloadOptions = {}
  ) {
    this.root = join(library.cache, 'hunt-staging')
  }
  private async directory(taskId: string, create = false) {
    if (!/^[\w-]+$/.test(taskId)) throw Error('无效暂存路径')
    const expected = join(await realpath(this.library.root), 'cache', 'hunt-staging')
    if (create) await mkdir(this.root, { recursive: true })
    if ((await realpath(this.root)) !== expected) throw Error('暂存目录不可用')
    const dir = join(expected, taskId)
    if (create) await mkdir(dir, { recursive: true })
    if ((await realpath(dir)) !== dir) throw Error('暂存目录越界')
    return dir
  }
  async path(item: Pick<HuntItem, 'taskId' | 'cacheKey' | 'previewCacheKey'>, preview = false): Promise<string | null> {
    const key = preview ? item.previewCacheKey : item.cacheKey
    if (!key || !(preview ? /^[\w-]+\.preview\.jpg$/ : /^[\w-]+\.(jpg|png|webp|gif|mp4|mov|webm)$/).test(key)) return null
    try {
      const dir = await this.directory(item.taskId)
      const path = resolve(dir, key)
      return isWithin(dir, path) && (await realpath(path)) === path ? path : null
    } catch {
      return null
    }
  }
  async requireFile(item: HuntItem, preview = false) {
    const file = await this.path(item, preview)
    if (!file || item.state === 'cache_missing' || (item.expiresAt && Date.parse(item.expiresAt) <= Date.now()))
      throw new MuseError('HUNT_CACHE_MISSING', missing)
    return file
  }

  private async download(item: HuntItem, part: string, signal: AbortSignal) {
    const video = item.mediaType === 'video'
    const referer = publicPageOrigin(this.repo.getGroup(item.groupId).pageUrl)
    const limit = (video ? 300 : 35) * 1024 * 1024
    let url = new URL(this.options.resolveMediaUrl?.(item.mediaUrl) ?? item.mediaUrl)
    let redirects = 0
    let useVideoRange = false
    while (redirects <= 5) {
      signal.throwIfAborted()
      await (this.options.validateUrl ?? assertPublicHttpUrl)(url)
      const response = await fetch(url, {
        signal,
        redirect: 'manual',
        credentials: 'omit',
        headers: {
          ...(referer ? { Referer: referer } : {}),
          ...(useVideoRange ? { Range: 'bytes=0-' } : {}),
          Accept: video
            ? 'video/mp4,video/quicktime,video/webm,*/*;q=0.8'
            : 'image/jpeg,image/png,image/gif,image/webp;q=0.8'
        }
      })
      const mime = response.headers.get('content-type')?.split(';')[0]?.toLowerCase().trim() ?? ''
      const location = response.headers.get('location')
      if (response.status >= 300 && response.status < 400 && location) {
        await response.body?.cancel()
        url = new URL(location, url)
        if (/\/(login|captcha|challenge|verify)(\/|$)/i.test(url.pathname)) throw new AuthRequired()
        redirects++
        continue
      }
      // Some video CDNs reject ordinary GETs but serve a full player-style byte range.
      if (video && response.status === 403 && !useVideoRange) {
        await response.body?.cancel()
        useVideoRange = true
        continue
      }
      if ([401, 403, 429].includes(response.status) || mime === 'text/html') {
        await response.body?.cancel()
        throw new AuthRequired()
      }
      if (
        !response.ok ||
        !response.body ||
        (!video && mime && !mime.startsWith('image/')) ||
        Number(response.headers.get('content-length')) > limit
      ) {
        await response.body?.cancel()
        throw Error('媒体下载失败、类型错误或超过大小限制')
      }
      let expectedSize: number | undefined
      if (response.status === 206) {
        const range = /^bytes 0-(\d+)\/(\d+)$/.exec(response.headers.get('content-range') ?? '')
        const total = Number(range?.[2])
        const length = response.headers.get('content-length')
        if (
          !range || Number(range[1]) + 1 !== total || total <= 0 || total > limit ||
          (length !== null && Number(length) !== total)
        ) {
          await response.body.cancel()
          throw Error('媒体下载范围不完整或超过大小限制')
        }
        expectedSize = total
      }
      const data = await this.copyStream(Readable.fromWeb(response.body as never), part, signal, expectedSize ?? limit, url, mime)
      if (expectedSize !== undefined && data.size !== expectedSize) throw Error('媒体下载不完整')
      return data
    }
    throw Error('媒体重定向过多')
  }

  private async copyStream(stream: Readable, part: string, signal: AbortSignal, limit: number, url: URL, mime: string) {
    const hash = createHash('sha256')
    let size = 0,
      header = Buffer.alloc(0)
    const check = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        size += chunk.length
        if (size > limit) return done(Error('媒体超过大小限制'))
        if (header.length < 4096) header = Buffer.concat([header, chunk.subarray(0, 4096 - header.length)])
        hash.update(chunk)
        done(null, chunk)
      }
    })
    await pipeline(stream, check, createWriteStream(part, { flags: 'wx' }), { signal })
    if (!size) throw Error('媒体内容为空')
    return { hash: hash.digest('hex'), size, header, url, mime }
  }

  async withOpenCliDirectory<T>(callback: (dir: string) => Promise<T>) {
    const root = await this.directory('_opencli', true)
    const dir = join(root, nanoid())
    await mkdir(dir, { mode: 0o700 })
    try {
      return await callback(dir)
    } finally {
      // Never follow a replaced parent into a different cache or library.
      if ((await realpath(root)) === root) await rm(dir, { recursive: true, force: true, maxRetries: 4 })
    }
  }

  async stageLocalFile(taskId: string, media: HuntMedia, source: string, signal: AbortSignal) {
    const root = await this.directory('_opencli')
    const ext = extname(source).slice(1).toLowerCase()
    const video = media.mediaType === 'video'
    const limit = (video ? 300 : 35) * 1024 * 1024
    if (
      !isWithin(root, source) ||
      (await realpath(source)) !== source ||
      (video ? !['mp4', 'mov', 'webm'].includes(ext) : !['jpg', 'jpeg', 'webp', 'png', 'gif', 'avif'].includes(ext))
    )
      throw Error('OpenCLI 文件路径或类型无效')
    for (let path = dirname(source); path !== root; path = dirname(path)) {
      if (!isWithin(root, path) || !(await lstat(path)).isDirectory()) throw Error('OpenCLI 目录越界')
    }
    const entry = await lstat(source)
    if (!entry.isFile() || entry.nlink !== 1 || !entry.size || entry.size > limit)
      throw Error('OpenCLI 文件无效或超过大小限制')
    const mime = ext === 'mov' ? 'video/quicktime' : 'video/' + ext
    return this.prepare(taskId, video, signal, async (part, deadline) => {
      const file = await open(source, 'r')
      try {
        const actual = await file.stat()
        if (actual.dev !== entry.dev || actual.ino !== entry.ino || !actual.isFile()) throw Error('OpenCLI 文件已变化')
        return await this.copyStream(file.createReadStream(), part, deadline, limit, new URL(media.mediaUrl), mime)
      } finally {
        await file.close()
      }
    })
  }

  stage(item: HuntItem, signal: AbortSignal) {
    return this.prepare(item.taskId, item.mediaType === 'video', signal, (part, deadline) =>
      this.download(item, part, deadline)
    )
  }

  private async prepare(
    taskId: string,
    video: boolean,
    signal: AbortSignal,
    load: (part: string, deadline: AbortSignal) => ReturnType<HuntStagingService['download']>
  ) {
    signal.throwIfAborted()
    const dir = await this.directory(taskId, true),
      name = nanoid(20)
    const part = join(dir, name + '.download'),
      preview = join(dir, name + '.preview.jpg')
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(video ? 180000 : 45000)])
    let file = part
    try {
      const data = await load(part, deadline)
      let { hash, size } = data
      let width: number,
        height: number,
        durationMs: number | null = null
      let previewUnavailable = false
      let image: Buffer | string
      if (video) {
        file = join(dir, name + '.' + videoExtension(data.header, data.mime))
        await rename(part, file)
        const meta = await inspectVideo(file, this.extractVideo, deadline)
        previewUnavailable = meta.previewUnavailable
        width = meta.width
        height = meta.height
        durationMs = meta.durationMs
        image = meta.posterPng
      } else {
        const prepared = await new WebImageDownloader(dir).prepareDownloadedImage(part, data.url, data.header)
        file = prepared.path
        hash = prepared.hash
        size = prepared.size
        if (size > 35 * 1024 * 1024) throw Error('图片超过大小限制')
        // libvips may retain an open GIF handle on Windows and block cache cleanup.
        image = file.endsWith('.gif') ? await readFile(file) : file
        const meta = await sharp(image).metadata()
        width = meta.autoOrient.width
        height = meta.autoOrient.height
      }
      if (!(width > 0 && height > 0)) throw Error('无法读取媒体尺寸')
      deadline.throwIfAborted()
      await sharp(image)
        .rotate()
        .resize(1024, 1024, { fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality: 82 })
        .toFile(preview)
      deadline.throwIfAborted()
      return {
        width,
        height,
        durationMs,
        ...(previewUnavailable ? { previewUnavailable } : {}),
        bytes: size,
        hash,
        cacheKey: basename(file),
        previewCacheKey: basename(preview),
        expiresAt: new Date(Date.now() + 72 * 3600000).toISOString()
      }
    } catch (error) {
      await Promise.allSettled([part, file, preview].map((path) => unlink(path)))
      throw error
    }
  }

  async remove(item: Pick<HuntItem, 'taskId' | 'cacheKey' | 'previewCacheKey'>) {
    for (const preview of [false, true]) {
      const path = await this.path(item, preview)
      if (path) await unlink(path).catch(() => undefined)
    }
  }
  async cleanupExpired(detectMissing = false) {
    let count = 0
    const now = new Date().toISOString()
    for (const item of this.repo.cachedItems(detectMissing ? undefined : now)) {
      if (
        detectMissing &&
        (await this.path(item)) &&
        (await this.path(item, true))
      )
        continue
      await this.remove(item)
      this.repo.db
        .prepare(
          `UPDATE hunt_items SET cache_key=NULL,preview_cache_key=NULL,expires_at=NULL,
        state=CASE WHEN state='imported' THEN state ELSE 'cache_missing' END,
        error_message=CASE WHEN state='imported' THEN error_message ELSE ? END,updated_at=? WHERE id=? AND cache_key=?`
        )
        .run(missing, now, item.id, item.cacheKey)
      count++
    }
    return count
  }
}
