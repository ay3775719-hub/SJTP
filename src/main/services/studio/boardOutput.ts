import { randomUUID } from 'node:crypto'
import { lstat, mkdtemp, realpath, rename, rmdir, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join, relative } from 'node:path'
import { clipboard, dialog, nativeImage } from 'electron'
import sharp from 'sharp'
import { MAX_BOARD_BYTES, type CopyBoardInput, type ExportBoardInput, type SaveBoardInput } from '@shared/schemas/studio'
import type { AssetRepository } from '../../database/repositories/AssetRepository'
import { MuseError } from '../../errors'
import type { AssetImporter } from '../assets/AssetImporter'
import { isWithin } from '../filesystem/LibraryPaths'

const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
async function validatePng(bytes: Uint8Array) {
  const invalid = new MuseError('INVALID_BOARD_PNG', '请使用有效的 PNG 图片，最大 24 MB，宽高均不能超过 4096 像素。')
  if (bytes.byteLength > MAX_BOARD_BYTES || !signature.equals(bytes.subarray(0, 8))) throw invalid
  const buffer = Buffer.from(bytes)
  try {
    const image = sharp(buffer, { limitInputPixels: 4096 ** 2, failOn: 'warning' })
    const meta = await image.metadata()
    if (meta.format !== 'png' || meta.width > 4096 || meta.height > 4096 || (meta.pages ?? 1) > 1) throw invalid
    await image.raw().toBuffer()
    return buffer
  } catch {
    throw invalid
  }
}

function filename(title: string) {
  const stem = title.replace(/\.png$/i, '').replace(/[<>:"/\\|?*\u0000-\u001f]/g, '').trim().slice(0, 120).replace(/[. ]+$/, '')
  return (!stem || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(stem) ? '风格参考板' : stem) + '.png'
}

export async function copyBoardImage({ pngBytes }: CopyBoardInput) {
  const buffer = await validatePng(pngBytes)
  try {
    const image = nativeImage.createFromBuffer(buffer)
    if (image.isEmpty()) throw Error()
    clipboard.writeImage(image)
  } catch {
    throw new MuseError('BOARD_COPY_FAILED', '图片复制失败，请重试或导出 PNG。')
  }
}

export async function exportBoardPng({ pngBytes, defaultFilename }: ExportBoardInput, libraryRoot: string) {
  const buffer = await validatePng(pngBytes)
  const result = await dialog.showSaveDialog({
    title: '导出参考板', defaultPath: filename(defaultFilename), filters: [{ name: 'PNG 图片', extensions: ['png'] }]
  })
  if (result.canceled || !result.filePath) return { canceled: true }
  try {
    const root = await realpath(libraryRoot)
    const parent = await realpath(dirname(result.filePath))
    if (!relative(root, parent) || isWithin(root, parent)) {
      throw new MuseError('MANAGED_DIRECTORY', '不能直接导出到素材库目录，请使用「保存到 Muse」。')
    }
    const target = join(parent, basename(result.filePath))
    const existing = await lstat(target).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== 'ENOENT') throw err
      return null
    })
    if (existing && (!existing.isFile() || existing.nlink !== 1)) {
      throw new MuseError('INVALID_EXPORT_PATH', '请选择普通文件，不能覆盖链接或目录。')
    }
    // Only replace a confirmed destination. Never follow an existing link when writing.
    const filePath = /\.png$/i.test(target) ? target : target + '.png'
    if (!existing || target !== filePath) await writeFile(filePath, buffer, { flag: 'wx' })
    else {
      const temp = join(parent, '.muse-' + randomUUID())
      try {
        await writeFile(temp, buffer, { flag: 'wx' })
        await rename(temp, filePath)
      } finally {
        await unlink(temp).catch(() => undefined)
      }
    }
    return { canceled: false, filePath }
  } catch (error) {
    if (error instanceof MuseError) throw error
    throw new MuseError('BOARD_EXPORT_FAILED', '导出失败，请检查文件名和目录写入权限。')
  }
}

export async function saveBoardToLibrary(
  { pngBytes, folderId, notes, title }: SaveBoardInput,
  importer: AssetImporter, cacheRoot: string, checkSources: () => void, assets: AssetRepository
) {
  const buffer = await validatePng(pngBytes)
  checkSources()
  const directory = await mkdtemp(join(cacheRoot, 'moodboard-'))
  const path = join(directory, 'board.png')
  try {
    await writeFile(path, buffer, { flag: 'wx' })
    const result = await importer.import([path], 'local', folderId ?? null, {
      reuseExisting: true, skipAutoAiAnalyze: true, filenames: new Map([[path, filename(title)]]),
      notes, beforeCommit: checkSources
    })
    if (result.imported[0]) return result.imported[0]
    checkSources()
    const duplicate = result.duplicateIds[0]
    if (duplicate && assets.isTrashed(duplicate)) {
      throw new MuseError('BOARD_IN_TRASH', '相同参考板已在回收站中，请先手动恢复。')
    }
    const active = duplicate && !result.failures.length && assets.get(duplicate)
    if (active) return active
    throw new MuseError('BOARD_IMPORT_FAILED', '无法保存参考板，请检查目标文件夹和磁盘空间。')
  } finally {
    await unlink(path).catch(() => undefined)
    await rmdir(directory)
  }
}
