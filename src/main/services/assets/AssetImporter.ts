import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { copyFile, stat, unlink } from 'node:fs/promises'
import { basename, extname, join } from 'node:path'
import { nanoid } from 'nanoid'
import sharp from 'sharp'
import type { AssetSource, ImportResult } from '@shared/types/domain'
import type { AssetRepository } from '../../database/repositories/AssetRepository'
import type { LibraryDirectories } from '../filesystem/LibraryPaths'
import { withLibraryFileLock } from '../filesystem/libraryFileLock'
import { PaletteService } from '../thumbnails/PaletteService'
import { ThumbnailService } from '../thumbnails/ThumbnailService'
import { logger, serializeError } from '../../logger'
import { createPlaceholderVideoMetadata, videoMimeTypes, type VideoMetadataExtractor } from './videoMetadata'

const mimeTypes: Record<string, string> = {
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif',
  ...videoMimeTypes
}
const supportedExtensions = new Set(Object.keys(mimeTypes))

const hashFile = (path: string): Promise<string> => new Promise((resolve, reject) => {
  const hash = createHash('sha256')
  const stream = createReadStream(path)
  stream.on('data', (chunk) => hash.update(chunk))
  stream.on('error', reject)
  stream.on('end', () => resolve(hash.digest('hex')))
})

export class AssetImporter {
  private readonly thumbnails: ThumbnailService
  private readonly palette = new PaletteService()

  constructor(
    private readonly library: LibraryDirectories,
    private readonly assets: AssetRepository,
    private readonly onImported?: (assetIds: string[], options?: { skipAutoAiAnalyze?: boolean }) => void,
    private readonly extractVideo?: VideoMetadataExtractor
  ) {
    this.thumbnails = new ThumbnailService(library.thumbnails)
  }

  async import(inputs: string[], source: AssetSource = 'local', folderId?: string | null, options: {
    skipAutoAiAnalyze?: boolean
    expectedHash?: string
    reuseExisting?: boolean
    signal?: AbortSignal
    filenames?: ReadonlyMap<string, string>
    additionalFolderIds?: string[]
    notes?: string
    beforeCommit?: (inputPath: string, assetId: string) => void
  } = {}): Promise<ImportResult> {
    const result: ImportResult = { imported: [], duplicateIds: [], failures: [] }
    for (const input of inputs) {
      let managedPath: string | null = null
      let generatedPaths: string[] = []
      try {
        const extension = extname(input).toLowerCase()
        if (!supportedExtensions.has(extension)) throw new Error('不支持的素材格式')
        const file = await stat(input)
        if (!file.isFile()) throw new Error('导入目标不是文件')
        const hash = await hashFile(input)
        options.signal?.throwIfAborted()
        if (options.expectedHash && options.expectedHash !== hash) throw new Error('暂存文件内容已更改，请重新采集')
        const duplicateId = this.assets.findIdByHash(hash)
        if (duplicateId) result.duplicateIds.push(duplicateId)

        const id = nanoid(16)
        const normalizedExtension = extension === '.jpeg' ? '.jpg' : extension
        const path = join(this.library.originals, `${id}${normalizedExtension}`)
        managedPath = path
        await copyFile(input, path)
        const mimeType = mimeTypes[extension]!
        const video = mimeType.startsWith('video/') ? await this.readVideo(path) : null
        const metadata = video ? null : await sharp(path, { animated: false, pages: 1 }).metadata()
        const width = video?.width ?? metadata?.autoOrient.width ?? metadata?.width ?? 0
        const height = video?.height ?? metadata?.autoOrient.height ?? metadata?.height ?? 0
        if (!width || !height) throw new Error('无法读取素材尺寸')

        const image = video?.posterPng ?? path
        const palette = await this.palette.analyze(image)
        const originalFilename = options.filenames?.get(input) ?? basename(input)
        const committedId = await withLibraryFileLock(this.library, async () => {
          options.signal?.throwIfAborted()
          const thumbnails = await this.thumbnails.generate(id, image)
          generatedPaths = thumbnails.map((thumbnail) => thumbnail.path)
          options.signal?.throwIfAborted()
          return this.assets.insert({
            id, filename: originalFilename, originalFilename, path,
            thumbnailPath: thumbnails.find((thumbnail) => thumbnail.size === 'medium')!.path,
            mimeType, extension: normalizedExtension.slice(1), width, height, durationMs: video?.durationMs,
            size: file.size, hash, importSource: source, createdAt: file.birthtime.toISOString(),
            importedAt: new Date().toISOString(), colors: palette.swatches, colorAnalysis: palette.analysis,
            thumbnails, folderId: folderId ?? undefined, additionalFolderIds: options.additionalFolderIds, notes: options.notes
          }, (assetId) => options.beforeCommit?.(input, assetId), options.reuseExisting)
        })
        if (options.reuseExisting && committedId !== id) {
          await Promise.allSettled([...generatedPaths, path].map(file => unlink(file)))
          if (!result.duplicateIds.includes(committedId)) result.duplicateIds.push(committedId)
          continue
        }
        const asset = this.assets.get(id)
        if (asset) result.imported.push(asset)
      } catch (error) {
        logger.error('Asset import failed', { input, error: serializeError(error) })
        await Promise.allSettled([...generatedPaths, ...(managedPath ? [managedPath] : [])].map((path) => unlink(path)))
        result.failures.push({ path: input, message: error instanceof Error ? error.message : String(error) })
      }
    }
    if (result.imported.length) this.onImported?.(result.imported.map((asset) => asset.id), { skipAutoAiAnalyze: options.skipAutoAiAnalyze })
    return result
  }

  private async readVideo(path: string): ReturnType<VideoMetadataExtractor> {
    if (this.extractVideo) {
      try { return await this.extractVideo(path) }
      catch (error) { logger.warn('Video metadata extraction failed', serializeError(error)) }
    }
    return createPlaceholderVideoMetadata()
  }
}
