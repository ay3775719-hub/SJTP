import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import sharp from 'sharp'
import { assetQuerySchema, renameAssetSchema, setRatingSchema } from '@shared/schemas/ipc'
import { DatabaseService } from './DatabaseService'
import { migrations } from './migrations'
import { AssetRepository } from './repositories/AssetRepository'
import { FolderRepository } from './repositories/FolderRepository'
import { TagRepository } from './repositories/TagRepository'
import { ensureLibrary } from '../services/filesystem/LibraryPaths'
import { AssetImporter } from '../services/assets/AssetImporter'

const cleanup: string[] = []
afterEach(async () => { await Promise.all(cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true }))) })

describe('SQLite performance settings and migration', () => {
  it.each(['new', 'v13'] as const)('applies migration 014 and optimizes a %s Library on close', async (version) => {
    const root = await mkdtemp(join(tmpdir(), 'muse-library-performance-'))
    cleanup.push(root)
    const path = join(root, 'muse.sqlite3')

    if (version === 'v13') {
      const legacy = new DatabaseSync(path)
      try {
        for (const migration of migrations) {
          if (migration.version > 13) break
          const needsForeignKeysOff = 'foreignKeysOff' in migration && migration.foreignKeysOff
          if (needsForeignKeysOff) legacy.exec('PRAGMA foreign_keys = OFF')
          legacy.exec(migration.sql)
          if (needsForeignKeysOff) legacy.exec('PRAGMA foreign_keys = ON')
          legacy.prepare('INSERT INTO schema_migrations (version, name) VALUES (?, ?)').run(migration.version, migration.name)
        }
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
      expect(database.db.prepare('PRAGMA temp_store').get()).toEqual({ temp_store: 2 })
      expect(database.db.prepare('PRAGMA cache_size').get()).toEqual({ cache_size: -64000 })
      expect(database.db.prepare('PRAGMA index_list(assets)').all()).toContainEqual(expect.objectContaining({ name: 'idx_assets_active_rating', partial: 1 }))
      expect(database.db.prepare('PRAGMA index_info(idx_asset_colors_hsl)').all().map((row) => row.name)).toEqual(['asset_id', 'hue', 'saturation', 'lightness', 'ratio'])
      if (version === 'v13') {
        expect(database.db.prepare("SELECT rating FROM assets WHERE id = 'legacy'").get()).toEqual({ rating: 4 })
        expect(database.db.prepare("SELECT hex, ratio FROM asset_colors WHERE asset_id = 'legacy'").get()).toEqual({ hex: '#58A66C', ratio: 1 })
      }
    } finally { database.close() }
    expect(exec).toHaveBeenCalledWith('PRAGMA optimize;')
    expect(() => database.db.prepare('SELECT 1')).toThrow('database is not open')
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
      expect(assets.stats()).toEqual({ total: 0, unclassified: 0, recentlyAdded: 0, recentlyOpened: 0, favorites: 0, trash: 0 })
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
