import { constants } from 'node:fs'
import { copyFile, mkdtemp, realpath, rmdir, stat, unlink } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import sharp from 'sharp'
import type { AssetExportOptions, AssetExportResult } from '@shared/types/domain'
import type { AssetRepository } from '../../database/repositories/AssetRepository'
import { MuseError } from '../../errors'

export async function validateExportDirectory(path: string): Promise<string> {
  if (isAbsolute(path)) {
    try {
      const directory = await realpath(path)
      if ((await stat(directory)).isDirectory()) return directory
    } catch { /* a missing or inaccessible path is handled below */ }
  }
  throw new MuseError('INVALID_EXPORT_DIRECTORY', '请选择一个存在且可访问的导出文件夹')
}

export class AssetExportService {
  private lastExportDir: string | null = null

  constructor(private readonly assets: Pick<AssetRepository, 'getMany' | 'getFilePath'>) {}

  async export(options: AssetExportOptions, approvedDirectory?: string): Promise<AssetExportResult> {
    const destinationDir = await validateExportDirectory(options.destinationDir)
    if (approvedDirectory !== undefined && destinationDir !== approvedDirectory) {
      throw new MuseError('INVALID_EXPORT_DIRECTORY', '导出文件夹已变更，请重新选择')
    }
    const { format, naming, maxLongEdge, quality = 90 } = options
    const ids = [...new Set(options.assetIds)]
    const assets = new Map(this.assets.getMany(ids).map((asset) => [asset.id, asset]))
    const files: string[] = []
    const failures: AssetExportResult['failures'] = []
    const sequenceWidth = Math.max(3, String(ids.length).length)
    const prefix = sanitizeName(options.prefix ?? '')
    let stagingDir: string | undefined

    try {
      for (const [index, assetId] of ids.entries()) {
        const asset = assets.get(assetId)
        const filePath = asset ? this.assets.getFilePath(assetId) : null
        if (!asset || !filePath) {
          failures.push({ assetId, filename: asset?.filename ?? '', message: '找不到素材' })
          continue
        }
        const originalExtension = asset.extension.toLowerCase().replace(/[^a-z0-9]/g, '')
        const isVideo = asset.mimeType?.startsWith('video/')
        const originalFormat = isVideo || format === 'original'
        const suffixPattern = isVideo ? /\.(?:mp4|mov|webm)$/i : /\.(?:jpe?g|png|webp|gif|avif|tiff?|heif|bmp)$/i
        const nameSuffix = suffixPattern.exec(asset.filename)?.[0]
        const nameFormat = nameSuffix?.slice(1).toLowerCase().replace(/^jpeg$/, 'jpg')
        const originalStem = sanitizeName(nameSuffix ? asset.filename.slice(0, -nameSuffix.length) : asset.filename)
        const ordinal = String(index + 1).padStart(sequenceWidth, '0')
        const stem = naming === 'sequence' ? (prefix ? `${prefix}_${ordinal}` : ordinal) : originalStem || (isVideo ? 'video' : 'image')
        const extension = originalFormat ? originalExtension : format
        const outputSuffix = originalFormat && nameSuffix && nameFormat === originalExtension.replace(/^jpeg$/, 'jpg')
          ? nameSuffix
          : extension && `.${extension}`
        let stagedFile: string | undefined

        try {
          let source = filePath
          if (!isVideo && (!originalFormat || maxLongEdge)) {
            stagingDir ??= await mkdtemp(join(destinationDir, '.muse-export-'))
            stagedFile = join(stagingDir, `image.${extension}`)
            const image = sharp(filePath, { animated: format === 'original' && /^(gif|webp)$/.test(originalExtension) }).rotate()
            if (maxLongEdge) image.resize({ width: maxLongEdge, height: maxLongEdge, fit: 'inside', withoutEnlargement: true })
            if (format === 'jpg') image.jpeg({ quality })
            if (format === 'webp') image.webp({ quality })
            if (format === 'png') image.png()
            await image.toFile(stagedFile)
            source = stagedFile
          }
          files.push(await copyWithoutOverwrite(source, destinationDir, stem, outputSuffix))
        } catch (error) {
          failures.push({ assetId, filename: asset.filename, message: exportFailureMessage(error) })
        } finally {
          if (stagedFile) await unlink(stagedFile).catch(() => {})
        }
      }
    } finally {
      if (stagingDir) await rmdir(stagingDir).catch(() => {})
    }

    if (files.length) this.lastExportDir = destinationDir
    return { exportedCount: files.length, failedCount: failures.length, destinationDir, files, failures }
  }

  async getLastExportDirectory(): Promise<string | null> {
    const lastDirectory = this.lastExportDir
    if (!lastDirectory) return null
    const currentPath = await validateExportDirectory(lastDirectory).catch(() => null)
    return currentPath === lastDirectory ? lastDirectory : null
  }
}

function sanitizeName(value: string): string {
  let name = value.replace(/[\\/:*?"<>|\x00-\x1f]/g, '').replace(/\.{2,}/g, '').trim().replace(/[. ]+$/, '')
  if (/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(name)) name = `_${name}`
  // Leave room for the extension and collision suffix on 255-byte filesystems.
  while (Buffer.byteLength(name) > 220) name = name.slice(0, -1).replace(/[\ud800-\udbff]$/, '')
  return name.replace(/[. ]+$/, '')
}

async function copyWithoutOverwrite(source: string, directory: string, stem: string, extension: string): Promise<string> {
  for (let attempt = 1; ; attempt++) {
    const suffix = attempt === 1 ? '' : ` (${attempt})`
    const destination = join(directory, `${stem}${suffix}${extension}`)
    try {
      await copyFile(source, destination, constants.COPYFILE_EXCL)
      return destination
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
  }
}

function exportFailureMessage(error: unknown): string {
  switch ((error as NodeJS.ErrnoException).code) {
    case 'ENOENT': return '源文件或导出文件夹已不存在'
    case 'EACCES':
    case 'EPERM': return '无法访问源文件或写入导出文件夹'
    case 'ENOSPC': return '导出文件夹所在磁盘空间不足'
    default: return '无法转换或写入图片'
  }
}
