import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import sharp from 'sharp'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { exportAssetsSchema } from '@shared/schemas/ipc'
import type { Asset, AssetExportOptions } from '@shared/types/domain'
import { DatabaseService } from '../../database/DatabaseService'
import { AssetRepository } from '../../database/repositories/AssetRepository'
import { ensureLibrary } from '../filesystem/LibraryPaths'
import { AssetExportService } from './AssetExportService'
import { AssetImporter } from './AssetImporter'

let root: string
let database: DatabaseService
let destinationDir: string
let png: Asset
let rotatedJpg: Asset
let pngPath: string
let service: AssetExportService

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'muse-export-'))
  destinationDir = join(root, 'exported')
  await mkdir(destinationDir)
  destinationDir = await realpath(destinationDir)
  const library = ensureLibrary(join(root, 'library'))
  database = new DatabaseService(library.database)
  const assets = new AssetRepository(database.db, (path) => path)
  service = new AssetExportService(assets)
  pngPath = join(root, 'studio.png')
  const jpgPath = join(root, 'portrait.jpeg')
  await Promise.all([
    sharp({ create: { width: 800, height: 400, channels: 3, background: '#D93829' } }).png().toFile(pngPath),
    sharp({ create: { width: 800, height: 400, channels: 3, background: '#2563EB' } }).jpeg().withMetadata({ orientation: 6 }).toFile(jpgPath)
  ])
  const result = await new AssetImporter(library, assets).import([pngPath, jpgPath])
  expect(result.failures).toEqual([])
  expect(result.imported).toHaveLength(2)
  png = result.imported[0]!
  rotatedJpg = result.imported[1]!
})

afterEach(async () => {
  database?.close()
  await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
})

function options(overrides: Partial<AssetExportOptions> = {}): AssetExportOptions {
  return { assetIds: [png.id], destinationDir, format: 'original', naming: 'original', ...overrides }
}

describe('AssetExportService', () => {
  it('copies original bytes and retains the last directory with successful files', async () => {
    expect(await service.getLastExportDirectory()).toBeNull()
    const result = await service.export(options({ assetIds: ['missing', png.id] }))
    const file = join(destinationDir, 'studio.png')
    expect(result).toEqual({
      exportedCount: 1, failedCount: 1, destinationDir, files: [file],
      failures: [{ assetId: 'missing', filename: '', message: '找不到素材' }]
    })
    expect(await readFile(file)).toEqual(await readFile(pngPath))
    expect(await service.getLastExportDirectory()).toBe(destinationDir)
    await expect(service.export(options({ destinationDir: pngPath }))).rejects.toThrow('导出文件夹')
    expect(await service.getLastExportDirectory()).toBe(destinationDir)
  })

  it.each(['jpg', 'webp'] as const)('converts to %s, corrects EXIF orientation and limits the long edge', async (format) => {
    const result = await service.export(options({ assetIds: [png.id, rotatedJpg.id], format, quality: 78, maxLongEdge: 256 }))
    expect(result).toMatchObject({ exportedCount: 2, failedCount: 0 })
    expect(result.files.map((file) => basename(file))).toEqual([`studio.${format}`, `portrait.${format}`])
    const expectedFormat = format === 'jpg' ? 'jpeg' : 'webp'
    expect(await sharp(await readFile(result.files[0]!)).metadata()).toMatchObject({ format: expectedFormat, width: 256, height: 128 })
    expect(await sharp(await readFile(result.files[1]!)).metadata()).toMatchObject({ format: expectedFormat, width: 128, height: 256 })
    expect(await readdir(destinationDir)).toHaveLength(2)
  })

  it('resizes in the original format without enlarging the input', async () => {
    const result = await service.export(options({ maxLongEdge: 1280 }))
    expect(await sharp(await readFile(result.files[0]!)).metadata()).toMatchObject({ format: 'png', width: 800, height: 400 })
  })

  it('sanitizes sequence prefixes and allocates distinct names without overwriting', async () => {
    const existing = join(destinationDir, '参考_001.png')
    await writeFile(existing, 'keep this file')
    const result = await service.export(options({
      assetIds: [png.id, rotatedJpg.id], naming: 'sequence', prefix: '../参考:*?'
    }))
    expect(result.files.map((file) => basename(file))).toEqual(['参考_001 (2).png', '参考_002.jpeg'])
    expect(await readFile(existing, 'utf8')).toBe('keep this file')

    const repeated = await Promise.all([service.export(options()), service.export(options())])
    expect(repeated.flatMap(({ files }) => files.map((file) => basename(file))).sort()).toEqual(['studio (2).png', 'studio.png'])
  })

  it('rejects invalid export parameters and a destination different from the approved directory', async () => {
    const payload = options()
    expect(exportAssetsSchema.safeParse(payload).success).toBe(true)
    for (const overrides of [{ format: 'gif' }, { naming: 'custom' }, { quality: 59 }, { maxLongEdge: 255 }, { prefix: '字'.repeat(61) }]) {
      expect(exportAssetsSchema.safeParse({ ...payload, ...overrides }).success).toBe(false)
    }
    await expect(service.export(payload, root)).rejects.toThrow('导出文件夹已变更')
    expect(await readdir(destinationDir)).toEqual([])
  })
})
