import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import sharp from 'sharp'
import { assetQuerySchema, renameAssetSchema, saveCapturedFrameSchema, setNotesSchema, setRatingSchema } from '@shared/schemas/ipc'
import { DatabaseService } from './DatabaseService'
import { legacyLibraryFixture } from './legacyLibraryFixture'
import { AssetRepository } from './repositories/AssetRepository'
import { FolderRepository } from './repositories/FolderRepository'
import { TagRepository } from './repositories/TagRepository'
import { ensureLibrary } from '../services/filesystem/LibraryPaths'
import { AssetImporter } from '../services/assets/AssetImporter'
import { AssetExportService } from '../services/assets/AssetExportService'
import { saveCapturedFrame } from '../services/assets/saveCapturedFrame'
import { EmbeddingRepository } from './repositories/EmbeddingRepository'
import { DuplicateRepository } from './repositories/DuplicateRepository'

const cleanup: string[] = []
afterEach(async () => { await Promise.all(cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true }))) })

describe('SQLite performance settings and migration', () => {
  it.each([null, 13, 14, 15])('migrates a Library from version %s and optimizes it on close', async (version) => {
    const root = await mkdtemp(join(tmpdir(), 'muse-library-performance-'))
    cleanup.push(root)
    const path = join(root, 'muse.sqlite3')

    if (version !== null) {
      const legacy = legacyLibraryFixture(path, version)
      try {
        legacy.exec(`
          INSERT INTO assets (id, filename, original_filename, path, mime_type, extension, width, height, size, hash, rating, created_at, updated_at, imported_at)
          VALUES ('legacy', 'green.png', 'green.png', 'green.png', 'image/png', 'png', 32, 32, 100, 'hash', 4, '2026-01-01', '2026-01-01', '2026-01-01');
          INSERT INTO asset_colors (asset_id, position, hex, hue, saturation, lightness, ratio)
          VALUES ('legacy', 0, '#58A66C', 135, 0.31, 0.50, 1);
        `)
      } finally { legacy.close() }
    }

    const database = new DatabaseService(path)
    const exec = vi.spyOn(database.db, 'exec')
    try {
      expect(database.db.prepare('SELECT name FROM schema_migrations WHERE version = 14').get()).toEqual({ name: '014_performance_indexes' })
      expect(database.db.prepare('SELECT name FROM schema_migrations WHERE version = 15').get()).toEqual({ name: '015_asset_notes' })
      expect(database.db.prepare('SELECT name FROM schema_migrations WHERE version = 16').get()).toEqual({ name: '016_asset_media_duration' })
      expect(database.db.prepare('PRAGMA temp_store').get()).toEqual({ temp_store: 2 })
      expect(database.db.prepare('PRAGMA cache_size').get()).toEqual({ cache_size: -64000 })
      expect(database.db.prepare('PRAGMA index_list(assets)').all()).toContainEqual(expect.objectContaining({ name: 'idx_assets_active_rating', partial: 1 }))
      expect(database.db.prepare('PRAGMA index_info(idx_asset_colors_hsl)').all().map((row) => row.name)).toEqual(['asset_id', 'hue', 'saturation', 'lightness', 'ratio'])
      if (version !== null) {
        const assets = new AssetRepository(database.db, (file) => file)
        expect(database.db.prepare("SELECT rating FROM assets WHERE id = 'legacy'").get()).toEqual({ rating: 4 })
        expect(database.db.prepare("SELECT hex, ratio FROM asset_colors WHERE asset_id = 'legacy'").get()).toEqual({ hex: '#58A66C', ratio: 1 })
        expect(assets.get('legacy')?.notes).toBe('')
        expect(assets.get('legacy')).toMatchObject({ mediaType: 'image', durationMs: null })
        expect(assets.setNotes('legacy', '法式冷感棚拍提示词\n使用 85mm 镜头').notes).toContain('85mm')
        expect(database.db.prepare("SELECT updated_at FROM assets WHERE id = 'legacy'").get()?.updated_at).not.toBe('2026-01-01')
        expect(assets.list({ search: '棚拍提示词' }).items.map(({ id, notes }) => ({ id, notes }))).toEqual([
          { id: 'legacy', notes: '法式冷感棚拍提示词\n使用 85mm 镜头' }
        ])
        expect(assets.listIdsWithPredicate({ search: '85mm' })).toEqual(['legacy'])
        expect(assets.setNotes('legacy', '').notes).toBe('')
        expect(assets.list({ search: '棚拍提示词' }).total).toBe(0)
        expect(() => assets.setNotes('missing', 'note')).toThrow('Asset not found')
      }
    } finally { database.close() }
    expect(exec).toHaveBeenCalledWith('PRAGMA optimize;')
    expect(() => database.db.prepare('SELECT 1')).toThrow('database is not open')
  })

  it('accepts an empty note and limits its length at the IPC boundary', () => {
    expect(setNotesSchema.safeParse({ id: 'asset', notes: '' }).success).toBe(true)
    expect(setNotesSchema.safeParse({ id: 'asset', notes: '字'.repeat(4001) }).success).toBe(false)
  })
})

describe('managed videos and captured frames', () => {
  it('rejects empty videos before poster fallback and continues the batch', async () => {
    const root = await mkdtemp(join(tmpdir(), 'muse-empty-'))
    cleanup.push(root)
    const library = ensureLibrary(root)
    const database = new DatabaseService(library.database)
    try {
      const assets = new AssetRepository(database.db, path => path)
      const empty = ['mp4', 'mov', 'webm'].map(ext => join(root, '空文件.' + ext))
      for (const path of empty) await writeFile(path, '')
      const valid = join(root, '中文 名称.png')
      await sharp({ create: { width: 32, height: 32, channels: 3, background: 'red' } }).png().toFile(valid)
      const result = await new AssetImporter(library, assets).import([...empty, valid])
      expect(result.failures.map(row => row.path)).toEqual(empty)
      expect(result.imported.map(row => row.filename)).toEqual(['中文 名称.png'])
      expect(assets.list().total).toBe(1)
      expect(await readdir(library.originals)).toHaveLength(1)
    } finally { database.close() }
  })

  it('rolls back the row and managed files together if reading the inserted asset fails', async () => {
    const root = await mkdtemp(join(tmpdir(), 'muse-readback-'))
    cleanup.push(root)
    const library = ensureLibrary(root)
    const database = new DatabaseService(library.database)
    try {
      const assets = new AssetRepository(database.db, path => path)
      const input = join(root, '回读.png')
      await sharp({ create: { width: 24, height: 32, channels: 3, background: 'blue' } }).png().toFile(input)
      const importer = new AssetImporter(library, assets)
      vi.spyOn(assets, 'get').mockImplementationOnce(() => { throw new Error('readback fault') })
      const result = await importer.import([input])
      expect(result.failures[0]?.message).toBe('readback fault')
      expect(assets.list().total).toBe(0)
      expect(await readdir(library.originals)).toEqual([])
      expect((await readdir(library.thumbnails, { recursive: true })).filter(p => p.endsWith('.webp'))).toEqual([])
      expect((await importer.import([input])).imported).toHaveLength(1)
    } finally { database.close() }
  })

  it('imports a video poster with metadata, uses its image for analysis, and exports the original bytes', async () => {
    const root = await mkdtemp(join(tmpdir(), 'muse-video-library-'))
    cleanup.push(root)
    const library = ensureLibrary(root)
    const database = new DatabaseService(library.database)
    try {
      const assets = new AssetRepository(database.db, (_path, id, kind) => `muse://local/${kind}/${id}`)
      const folders = new FolderRepository(database.db)
      const first = folders.create('视频素材')
      const second = folders.create('精选')
      const original = await readFile('scripts/fixtures/sample-96x64.mp4')
      const input = join(root, 'sample.MP4')
      await writeFile(input, original)
      const posterPng = await sharp({ create: { width: 160, height: 90, channels: 3, background: '#3164A0' } }).png().toBuffer()
      const extractor = vi.fn(async () => ({ width: 1920, height: 1080, durationMs: 75_250, posterPng }))
      const importer = new AssetImporter(library, assets, undefined, extractor)
      const imported = await importer.import([input], 'local', first.id)
      expect(imported.failures).toEqual([])
      const video = imported.imported[0]!
      expect(video).toMatchObject({
        filename: 'sample.MP4', mimeType: 'video/mp4', mediaType: 'video', durationMs: 75_250, width: 1920, height: 1080,
        colors: [expect.objectContaining({ hex: '#3164A0' })],
        colorAnalysis: expect.objectContaining({ averageHex: '#3164A0' })
      })
      const managed = join(library.originals, `${video.id}.mp4`)
      expect(extractor).toHaveBeenCalledExactlyOnceWith(managed)
      expect(await readFile(managed)).toEqual(original)
      const thumbnails = database.db.prepare('SELECT size_key, path FROM thumbnails WHERE asset_id = ? ORDER BY size_key')
        .all(video.id) as Array<{ size_key: string; path: string }>
      expect(thumbnails.map(({ size_key }) => size_key)).toEqual(['large', 'medium', 'small'])
      for (const { path } of thumbnails) {
        expect(await sharp(await readFile(path)).metadata()).toMatchObject({ format: 'webp', width: 160, height: 90 })
      }
      const posterPath = thumbnails[1]!.path
      const model = { providerId: 'test', modelId: 'test', modelVersion: '1', dimension: 4 }
      expect(assets.getAnalysisImagePath(video.id)).toBe(posterPath)
      expect(new DuplicateRepository(database.db, assets, model).candidates()[0]?.path).toBe(posterPath)
      expect(new EmbeddingRepository(database.db, model).getCandidate(video.id)?.path).toBe(posterPath)

      const destinationDir = join(root, 'export')
      await mkdir(destinationDir)
      const exported = await new AssetExportService(assets).export({
        assetIds: [video.id], destinationDir, format: 'png', maxLongEdge: 256, naming: 'original'
      })
      expect(exported).toMatchObject({ exportedCount: 1, failedCount: 0, files: [join(destinationDir, 'sample.MP4')] })
      expect(await readFile(exported.files[0]!)).toEqual(original)

      assets.attachToFolder([video.id], second.id)
      const capture = { sourceAssetId: video.id, pngBase64: posterPng.toString('base64'), timestampMs: 75_250 }
      const frame = await saveCapturedFrame(saveCapturedFrameSchema.parse(capture), assets, importer, library.cache)
      expect(frame).toMatchObject({
        filename: 'sample_frame_01m15s.png', mediaType: 'image', durationMs: null, width: 160, height: 90,
        notes: '截取自 sample.MP4 @ 1:15', folderIds: expect.arrayContaining([first.id, second.id])
      })
      expect(await readFile(assets.getFilePath(frame.id)!)).toEqual(posterPng)
      await expect(saveCapturedFrame({ ...capture, sourceAssetId: frame.id }, assets, importer, library.cache))
        .rejects.toThrow('找不到源视频素材')
      await expect(saveCapturedFrame({ ...capture, pngBase64: original.toString('base64') }, assets, importer, library.cache))
        .rejects.toThrow('有效的 PNG')
      expect(saveCapturedFrameSchema.safeParse({ ...capture, timestampMs: -1 }).success).toBe(false)
      expect(await readdir(library.cache)).toEqual([])
      expect(assets.stats().videos).toBe(1)
      expect(assets.list(assetQuerySchema.parse({mediaType:'video'})).items.map(i=>i.id)).toEqual([video.id])
      expect(assets.list(assetQuerySchema.parse({mediaType:'image'})).items.map(i=>i.id)).toEqual([frame.id])
      assets.softDelete([video.id])
      expect(assets.stats().videos).toBe(0)
      expect(assets.list({mediaType:'video'}).total).toBe(0)
    } finally { database.close() }
  })

  it.each([['mov', 'video/quicktime'], ['webm', 'video/webm']])('imports %s with a placeholder in pure Node', async (extension, mimeType) => {
    const root = await mkdtemp(join(tmpdir(), 'muse-video-placeholder-'))
    cleanup.push(root)
    const library = ensureLibrary(root)
    const database = new DatabaseService(library.database)
    try {
      const assets = new AssetRepository(database.db, (path) => path)
      const input = join(root, `unsupported.${extension}`)
      await writeFile(input, 'undecodable video')
      const bad = await new AssetImporter(library, assets).import([input])
      expect(bad.failures[0]?.message).toContain('视频容器损坏')
      expect(await readdir(library.originals)).toEqual([])
      const bytes = await readFile('scripts/fixtures/sample-96x64.' + extension)
      await writeFile(input, bytes.subarray(0, bytes.length - 1))
      const short = await new AssetImporter(library, assets).import([input])
      expect(short.failures[0]?.message).toContain('视频容器损坏')
      expect(await readdir(library.originals)).toEqual([])
      await writeFile(input, bytes)
      const result = await new AssetImporter(library, assets).import([input])
      expect(result.failures).toEqual([])
      const video = result.imported[0]!
      expect(result.previewUnavailable).toBe(1)
      expect(video).toMatchObject({ mimeType, mediaType: 'video', width: 96, height: 64, durationMs: extension === 'mov' ? 1000 : 779 })
      expect(await sharp(await readFile(video.thumbnailUrl)).metadata()).toMatchObject({ format: 'webp', width: 640, height: 360 })
    } finally { database.close() }
  })
})

describe('real Library statistics and persistence', () => {
  it('passes acceptance A-G against SQLite', async () => {
    const root = await mkdtemp(join(tmpdir(), 'muse-library-'))
    const input = await mkdtemp(join(tmpdir(), 'muse-input-'))
    cleanup.push(root, input)
    const library = ensureLibrary(root)
    let database = new DatabaseService(library.database)
    let assets = new AssetRepository(database.db, (path) => path)
    const folders = new FolderRepository(database.db)
    const tags = new TagRepository(database.db)
    const importer = new AssetImporter(library, assets)

    try {
      expect(assets.stats()).toEqual({ total: 0, unclassified: 0, recentlyAdded: 0, videos: 0, recentlyOpened: 0, favorites: 0, trash: 0 })
      expect(assets.list().total).toBe(0)

    const paths = await Promise.all(Array.from({ length: 10 }, async (_, index) => {
      const path = join(input, `asset-${index}.png`)
      await sharp({ create: { width: 320 + index, height: 220 + index * 2, channels: 3, background: { r: 70 + index * 8, g: 90 + index * 5, b: 110 + index * 3 } } }).png().toFile(path)
      return path
    }))
    const imported = await importer.import(paths)
    expect(imported.failures).toEqual([])
    expect(imported.imported).toHaveLength(10)
    expect(assets.stats().total).toBe(10)
    expect(assets.list().total).toBe(10)

    imported.imported.slice(0, 3).forEach((asset) => assets.toggleFavorite(asset.id))
    expect(assets.stats().favorites).toBe(3)
    expect(assets.list({ favorite: true }).total).toBe(3)

    const folder = folders.create('建筑')
    assets.attachToFolder(imported.imported.slice(0, 4).map((asset) => asset.id), folder.id)
    expect(folders.list().find((item) => item.id === folder.id)?.assetCount).toBe(4)
    expect(assets.list({ folderId: folder.id }).total).toBe(4)

    const targetFolder = folders.create('建筑精选')
    const retainedFolder = folders.create('多文件夹归属')
    const firstAsset = imported.imported[0]!
    const thirdAsset = imported.imported[2]!
    const movedAssetIds = imported.imported.slice(0, 2).map((asset) => asset.id)
    assets.attachToFolder([firstAsset.id], retainedFolder.id)
    assets.moveBetweenFolders(movedAssetIds, folder.id, targetFolder.id)
    expect(assets.list({ folderId: folder.id }).total).toBe(2)
    expect(assets.list({ folderId: targetFolder.id }).total).toBe(2)
    expect(assets.list({ folderId: retainedFolder.id }).total).toBe(1)

    expect(() => assets.moveBetweenFolders([thirdAsset.id], folder.id, 'missing-folder')).toThrow()
    expect(assets.list({ folderId: folder.id }).items.map((asset) => asset.id)).toContain(thirdAsset.id)

    const tag = tags.create('自然光')
    tags.attach(imported.imported.slice(0, 6).map((asset) => asset.id), tag.id)
    expect(tags.list().find((item) => item.id === tag.id)?.assetCount).toBe(6)
    expect(assets.list({ tagIds: [tag.id] }).total).toBe(6)

    assets.softDelete(imported.imported.slice(0, 2).map((asset) => asset.id))
    expect(assets.stats()).toMatchObject({ total: 8, trash: 2, favorites: 1 })
    expect(assets.list().total).toBe(8)
    expect(assets.list({ deleted: true }).total).toBe(2)

      database.close()
      database = new DatabaseService(library.database)
      assets = new AssetRepository(database.db, (path) => path)
      expect(assets.stats()).toMatchObject({ total: 8, trash: 2, favorites: 1 })
      expect(new FolderRepository(database.db).list().find((item) => item.name === '建筑')?.assetCount).toBe(2)
      expect(new TagRepository(database.db).list().find((item) => item.name === '自然光')?.assetCount).toBe(4)
      const reopenedFolders = new FolderRepository(database.db)
      const reopenedFolder = reopenedFolders.list().find((item) => item.name === '建筑')!
      reopenedFolders.rename(reopenedFolder.id, '建筑参考')
      expect(reopenedFolders.list().find((item) => item.id === reopenedFolder.id)?.name).toBe('建筑参考')
      reopenedFolders.remove(reopenedFolder.id)
      expect(reopenedFolders.list().find((item) => item.id === reopenedFolder.id)).toBeUndefined()
      expect(assets.stats()).toMatchObject({ total: 8, trash: 2 })
      expect(assets.list({ folderId: reopenedFolder.id }).total).toBe(0)
    } finally {
      try { database.close() } catch { /* already closed while reopening */ }
    }
  }, 30_000)

  it('filters imported palettes locally and counts only live assets with no folder links', async () => {
    const root = await mkdtemp(join(tmpdir(), 'muse-library-filters-'))
    cleanup.push(root)
    const library = ensureLibrary(root)
    const database = new DatabaseService(library.database)
    try {
      const assets = new AssetRepository(database.db, (path) => path)
      const folders = new FolderRepository(database.db)
      const paths = await Promise.all(['#58A66C', '#5579BD', '#F2F2F0'].map(async (background, index) => {
        const path = join(root, `swatch-${index}.png`)
        await sharp({ create: { width: 32, height: 32, channels: 3, background } }).png().toFile(path)
        return path
      }))
      const result = await new AssetImporter(library, assets).import(paths)
      expect(result.failures).toEqual([])
      expect(result.imported).toHaveLength(3)
      const green = result.imported[0]!.id
      const blue = result.imported[1]!.id
      const white = result.imported[2]!.id

      const greenOnly = assetQuerySchema.parse({ colorBuckets: ['green'] })
      expect(assets.list(greenOnly).items.map(({ id }) => id)).toEqual([green])
      const twoColors = assets.list({ colorBuckets: ['green', 'blue', 'green'] })
      expect(twoColors.total).toBe(2)
      expect(twoColors.items.map(({ id }) => id).sort()).toEqual([green, blue].sort())
      expect(assets.list({ colorBuckets: [] }).total).toBe(3)
      expect(assetQuerySchema.safeParse({ colorBuckets: ['invalid'] }).success).toBe(false)
      expect(assetQuerySchema.safeParse({ colorBuckets: Array(15).fill('green') }).success).toBe(false)

      const firstFolder = folders.create('一级')
      const secondFolder = folders.create('二级')
      expect(assets.stats().unclassified).toBe(3)
      assets.attachToFolder([green, blue], firstFolder.id)
      assets.attachToFolder([blue], secondFolder.id)
      expect(assets.stats().unclassified).toBe(1)
      assets.detachFromFolder([green, blue], firstFolder.id)
      expect(assets.stats().unclassified).toBe(2)
      expect(assets.list({ unclassified: true }).items.map(({ id }) => id).sort()).toEqual([green, white].sort())
      expect(assets.list({ unclassified: true, colorBuckets: ['green', 'blue'] }).items.map(({ id }) => id)).toEqual([green])
      assets.softDelete([green])
      expect(assets.stats()).toMatchObject({ unclassified: 1, trash: 1 })
      expect(assets.list({ unclassified: true }).items.map(({ id }) => id)).toEqual([white])
      assets.restore([green])
      expect(assets.stats().unclassified).toBe(2)
    } finally { database.close() }
  })

  it('matches CIE Lab colors within the distance and minimum swatch ratio', async () => {
    const root = await mkdtemp(join(tmpdir(), 'muse-library-lab-'))
    cleanup.push(root)
    const library = ensureLibrary(root)
    const database = new DatabaseService(library.database)
    try {
      const assets = new AssetRepository(database.db, (file) => file)
      const paths = await Promise.all(['#D93829', '#2563EB'].map(async (background, index) => {
        const path = join(root, `color-${index}.png`)
        await sharp({ create: { width: 32, height: 32, channels: 3, background } }).png().toFile(path)
        return path
      }))
      const { imported, failures } = await new AssetImporter(library, assets).import(paths)
      expect(failures).toEqual([])
      const [red, blue] = imported.map(({ id }) => id)
      const redQuery = assetQuerySchema.parse({ similarColorHex: '#e03423' })
      expect(assets.list(redQuery).items.map(({ id }) => id)).toEqual([red])
      expect(assets.listIdsWithPredicate(redQuery)).toEqual([red])
      expect(assets.list({ similarColorHex: '#2563EB' }).items.map(({ id }) => id)).toEqual([blue])
      expect(assetQuerySchema.safeParse({ similarColorHex: 'red' }).success).toBe(false)
      database.db.prepare('UPDATE asset_colors SET ratio = 0.049 WHERE asset_id = ?').run(red!)
      expect(assets.list(redQuery).total).toBe(0)
      database.db.prepare('UPDATE asset_colors SET ratio = NULL, population = 0.05 WHERE asset_id = ?').run(red!)
      expect(assets.list(redQuery).total).toBe(1)
    } finally { database.close() }
  })
})

describe('Tag management and intersection', () => {
  it('renames, merges and removes tags while preserving assets and association metadata', () => {
    const database = new DatabaseService(':memory:')
    try {
      const tags = new TagRepository(database.db)
      const assets = new AssetRepository(database.db, (file) => file)
      const folders = new FolderRepository(database.db)
      const timestamp = '2026-11-24T00:00:00.000Z'
      const insert = database.db.prepare(`
        INSERT INTO assets (id, filename, original_filename, path, mime_type, extension, width, height, size, hash, created_at, updated_at, imported_at)
        VALUES (?, ?, ?, ?, 'image/png', 'png', 10, 10, 10, ?, ?, ?, ?)
      `)
      for (const id of ['left', 'both', 'right']) {
        const filename = `${id}.png`
        insert.run(id, filename, filename, filename, `hash-${id}`, timestamp, timestamp, timestamp)
      }
      const cold = tags.create('Cool')
      const studio = tags.create('Studio')
      expect(tags.list()).toEqual(expect.arrayContaining([cold, studio]))

      database.db.prepare(`
        INSERT INTO asset_tags (asset_id, tag_id, confidence, source, created_at) VALUES (?, ?, ?, ?, ?)
      `).run('left', cold.id, 0.75, 'ai', timestamp)
      tags.attach(['both'], cold.id)
      tags.attach(['both', 'right'], studio.id)
      const folder = folders.create('参考')
      assets.attachToFolder(['left', 'both'], folder.id)

      const matchingIds = (tagIds: string[]): string[] => assets.list({ tagIds }).items.map(({ id }) => id).sort()
      expect(matchingIds([cold.id])).toEqual(['both', 'left'])
      expect(matchingIds([cold.id, studio.id, cold.id])).toEqual(['both'])
      expect(assets.list({ folderId: folder.id, tagIds: [cold.id, studio.id] }).items.map(({ id }) => id)).toEqual(['both'])
      expect(assets.list({ unclassified: true, tagIds: [cold.id, studio.id] }).total).toBe(0)

      expect(tags.rename(cold.id, '  cool  ')).toEqual({ ...cold, name: 'cool', assetCount: 2 })
      expect(() => tags.rename(cold.id, ' studio ')).toThrow('已存在同名标签“Studio”，可使用合并功能')
      expect(() => tags.rename('missing', '新标签')).toThrow('Tag not found')
      expect(() => tags.merge(cold.id, cold.id)).toThrow('不能把标签合并到自身')
      expect(() => tags.merge(cold.id, 'missing')).toThrow('Tag not found')
      expect(matchingIds([cold.id, studio.id])).toEqual(['both'])

      const readLink = database.db.prepare('SELECT confidence, source, created_at FROM asset_tags WHERE asset_id = ? AND tag_id = ?')
      const previousTargetLink = readLink.get('both', studio.id)
      expect(tags.merge(cold.id, studio.id)).toEqual({ ...studio, assetCount: 3 })
      expect(tags.list().map(({ id }) => id)).toEqual([studio.id])
      expect(matchingIds([studio.id])).toEqual(['both', 'left', 'right'])
      expect(readLink.get('left', studio.id)).toEqual({ confidence: 0.75, source: 'ai', created_at: timestamp })
      expect(readLink.get('both', studio.id)).toEqual(previousTargetLink)
      expect(readLink.get('both', cold.id)).toBeUndefined()

      tags.remove(studio.id)
      expect(tags.list()).toEqual([])
      expect(database.db.prepare('SELECT * FROM asset_tags').all()).toEqual([])
      expect(assets.stats().total).toBe(3)
    } finally { database.close() }
  })
})

describe('Nested folders and dimension filters', () => {
  it('deduplicates live subtree membership, cascades folder removal and filters dimensions', async () => {
    const root = await mkdtemp(join(tmpdir(), 'muse-library-nested-'))
    cleanup.push(root)
    const library = ensureLibrary(root)
    const database = new DatabaseService(library.database)
    try {
      const assets = new AssetRepository(database.db, (path) => path)
      const folders = new FolderRepository(database.db)
      const fixtures = [
        { name: 'wide', width: 2000, height: 1000 }, { name: 'tall', width: 950, height: 1080 },
        { name: 'almost-square', width: 1026, height: 1080 }, { name: 'square', width: 600, height: 600 }
      ]
      const paths = await Promise.all(fixtures.map(async ({ name, width, height }) => {
        const path = join(root, `${name}.png`)
        await sharp({ create: { width, height, channels: 3, background: '#568b91' } }).png().toFile(path)
        return path
      }))
      const result = await new AssetImporter(library, assets).import(paths)
      expect(result.failures).toEqual([])
      expect(result.imported).toHaveLength(4)
      const wide = result.imported[0]!.id
      const tall = result.imported[1]!.id
      const almostSquare = result.imported[2]!.id
      const square = result.imported[3]!.id
      const ids = (query: Parameters<AssetRepository['list']>[0]): string[] => assets.list(query).items.map(({ id }) => id).sort()
      expect(ids(assetQuerySchema.parse({ orientation: 'portrait' }))).toEqual([tall])
      expect(ids({ orientation: 'landscape' })).toEqual([wide])
      expect(ids({ orientation: 'square' })).toEqual([almostSquare, square].sort())
      expect(ids(assetQuerySchema.parse({ minLongEdge: 1080 }))).toEqual([wide, tall, almostSquare].sort())
      expect(ids({ minLongEdge: 2000 })).toEqual([wide])
      expect(ids({ orientation: 'square', minLongEdge: 1080 })).toEqual([almostSquare])
      expect(assetQuerySchema.safeParse({ orientation: 'vertical' }).success).toBe(false)
      for (const minLongEdge of [-1, 1080.5, 50001]) expect(assetQuerySchema.safeParse({ minLongEdge }).success).toBe(false)
      expect(assetQuerySchema.safeParse({ minLongEdge: 0 }).success).toBe(true)

      const parent = folders.create('姿势')
      const child = folders.create('坐姿', parent.id)
      const grandchild = folders.create('正面', child.id)
      const outside = folders.create('场景')
      expect(() => folders.create('孤立', 'missing')).toThrow('Parent folder not found')
      assets.attachToFolder([wide], parent.id)
      assets.attachToFolder([wide, tall], child.id)
      assets.attachToFolder([tall, almostSquare], grandchild.id)
      assets.attachToFolder([square], outside.id)
      assets.softDelete([almostSquare])

      expect(folders.list()).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: parent.id, parentId: null, assetCount: 2 }),
        expect.objectContaining({ id: child.id, parentId: parent.id, assetCount: 2 }),
        expect.objectContaining({ id: grandchild.id, parentId: child.id, assetCount: 1 })
      ]))
      expect(assets.list({ folderId: parent.id }).total).toBe(2)
      expect(ids({ folderId: parent.id })).toEqual([wide, tall].sort())
      expect(ids({ folderId: parent.id, orientation: 'portrait' })).toEqual([tall])
      expect(ids({ folderId: parent.id, deleted: true })).toEqual([almostSquare])
      folders.remove(parent.id)
      expect(folders.list().map(({ id }) => id)).toEqual([outside.id])
      expect(ids({ folderId: parent.id })).toEqual([])
      expect(ids({ unclassified: true })).toEqual([wide, tall].sort())
      expect(ids({ deleted: true })).toEqual([almostSquare])
      expect(ids({})).toEqual([wide, tall, square].sort())
    } finally { database.close() }
  })
})

describe('Asset ratings and logical filenames', () => {
  it('persists editable metadata, filters ratings and leaves the original file intact', async () => {
    const root = await mkdtemp(join(tmpdir(), 'muse-asset-edits-'))
    cleanup.push(root)
    const library = ensureLibrary(root)
    let database = new DatabaseService(library.database)
    try {
      let assets = new AssetRepository(database.db, (path) => path)
      const names = ['first.png', 'second.png', 'trashed.png']
      const inputs = await Promise.all(names.map(async (name, index) => {
        const path = join(root, name)
        await sharp({ create: { width: 20 + index, height: 20, channels: 3, background: '#56789a' } }).png().toFile(path)
        return path
      }))
      const result = await new AssetImporter(library, assets).import(inputs)
      expect(result.failures).toEqual([])
      const [first, second, trashed] = result.imported
      expect(first).toBeDefined()
      expect(second).toBeDefined()
      expect(trashed).toBeDefined()
      const path = assets.getFilePath(first!.id)!

      expect(assets.setRating([trashed!.id], 2)).toBe(1)
      assets.softDelete([trashed!.id])
      database.db.prepare("UPDATE assets SET updated_at = '2000-01-01' WHERE id IN (?, ?)").run(first!.id, trashed!.id)
      expect(assets.setRating([first!.id, first!.id, trashed!.id, 'missing'], 4)).toBe(1)
      expect(assets.setRating([second!.id], 5)).toBe(1)
      expect(database.db.prepare('SELECT updated_at FROM assets WHERE id = ?').get(first!.id)).not.toMatchObject({ updated_at: '2000-01-01' })
      expect(database.db.prepare('SELECT updated_at FROM assets WHERE id = ?').get(trashed!.id)).toMatchObject({ updated_at: '2000-01-01' })
      expect(assets.list({ minRating: 5 }).items.map(({ id }) => id)).toEqual([second!.id])
      expect(assets.list({ minRating: 4 }).total).toBe(2)
      expect(assets.list({ deleted: true }).items[0]?.rating).toBe(2)

      const { filename } = renameAssetSchema.parse({ id: first!.id, filename: '  canyon.png  ' })
      expect(assets.rename(first!.id, filename)).toMatchObject({ filename, originalFilename: first!.originalFilename })
      expect(assets.rename.bind(assets, 'missing', filename)).toThrow('Asset not found')
      expect(database.db.prepare('SELECT filename FROM assets_fts WHERE asset_id = ?').get(first!.id)).toMatchObject({ filename })
      expect(assets.list({ search: 'canyon' }).items.map(({ id }) => id)).toEqual([first!.id])
      expect(assets.getFilePath(first!.id)).toBe(path)
      expect((await stat(path)).isFile()).toBe(true)

      database.close()
      database = new DatabaseService(library.database)
      assets = new AssetRepository(database.db, (path) => path)
      expect(assets.get(first!.id)).toMatchObject({ filename, originalFilename: first!.originalFilename, rating: 4 })
      expect(assets.getFilePath(first!.id)).toBe(path)
      expect(assets.setRating([first!.id], 0)).toBe(1)
      expect(assets.get(first!.id)?.rating).toBe(0)
    } finally { database.close() }
  }, 20_000)

  it.each(['', '  ', 'a/b.png', 'a\\b.png', 'a\0b.png', 'a\rb.png', 'a\nb.png', 'a'.repeat(256)])(
    'rejects invalid filenames %j', (filename) => {
      expect(renameAssetSchema.safeParse({ id: 'asset', filename }).success).toBe(false)
    }
  )

  it.each([-1, 6, 2.5])('rejects invalid rating %s', (rating) => {
    expect(setRatingSchema.safeParse({ assetIds: ['asset'], rating }).success).toBe(false)
  })
})
