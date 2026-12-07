import { mkdir, mkdtemp, readFile, rm, rmdir, stat, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import sharp from 'sharp'
import { describe, expect, it } from 'vitest'
import { DatabaseService } from '../../database/DatabaseService'
import { AssetRepository } from '../../database/repositories/AssetRepository'
import { AssetImporter } from '../assets/AssetImporter'
import { ensureLibrary } from '../filesystem/LibraryPaths'
import { withLibraryFileLock } from '../filesystem/libraryFileLock'
import { LibraryHealthService } from './LibraryHealthService'

async function createLibrary() {
  const root = await mkdtemp(join(tmpdir(), 'muse-health-'))
  const library = ensureLibrary(root)
  const database = new DatabaseService(library.database)
  const assets = new AssetRepository(database.db, (path) => path)
  const importer = new AssetImporter(library, assets)
  const health = new LibraryHealthService(database.db, library)
  const dispose = async (): Promise<void> => {
    database.close()
    await rm(root, { recursive: true, force: true })
  }
  return { root, library, database, assets, importer, health, dispose }
}

describe('Library health and maintenance', () => {
  it('reports missing active originals, keeps restorable thumbnails, and cleans only unreferenced files', async () => {
    const { root, library, database, assets, importer, health, dispose } = await createLibrary()
    try {
      const paths = await Promise.all(['present', 'missing', 'trashed'].map(async (name) => {
        const path = join(root, `${name}.png`)
        await sharp({ create: { width: 32, height: 24, channels: 3, background: '#357AA9' } }).png().toFile(path)
        return path
      }))
      const { imported } = await importer.import(paths)
      const [present, missing, trashed] = imported
      expect(imported).toHaveLength(3)
      expect(await health.inspect()).toMatchObject({ totalAssets: 3, missingOriginalCount: 0, orphanThumbnailCount: 0, unanalyzedAiCount: 3 })
      assets.softDelete([trashed!.id])
      await unlink(assets.getFilePath(missing!.id)!)
      await unlink(assets.getFilePath(trashed!.id)!)

      const bucket = join(library.thumbnails, 'old', 'nested')
      await mkdir(bucket, { recursive: true })
      const orphan = join(bucket, 'orphan.webp')
      const assetOnly = join(bucket, 'asset-only.webp')
      const outside = join(library.cache, 'outside.webp')
      await writeFile(orphan, 'orphan')
      await writeFile(assetOnly, 'asset reference')
      await writeFile(outside, 'keep')
      const aliased = join(library.thumbnails, 'aliased')
      await symlink(bucket, aliased, process.platform === 'win32' ? 'junction' : 'dir')
      await symlink(library.cache, join(library.thumbnails, 'outside'), process.platform === 'win32' ? 'junction' : 'dir')
      const reference = `${aliased}${sep}.${sep}asset-only.webp`
      database.db.prepare('UPDATE assets SET thumbnail_path = ? WHERE id = ?').run(reference, present!.id)
      const valid = database.db.prepare('SELECT path FROM thumbnails').all() as Array<{ path: string }>

      expect(await health.inspect()).toMatchObject({
        totalAssets: 2, missingOriginalCount: 1, missingOriginals: [{ assetId: missing!.id, filename: missing!.filename }],
        orphanThumbnailCount: 1, orphanThumbnailBytes: 6, unanalyzedAiCount: 2
      })
      expect(await health.cleanupOrphanThumbnails()).toEqual({ removedCount: 1, freedBytes: 6 })
      expect(await health.cleanupOrphanThumbnails()).toEqual({ removedCount: 0, freedBytes: 0 })
      await expect(stat(orphan)).rejects.toMatchObject({ code: 'ENOENT' })
      expect(await readFile(assetOnly, 'utf8')).toBe('asset reference')
      expect(await readFile(outside, 'utf8')).toBe('keep')
      for (const { path } of valid) expect((await stat(path)).isFile()).toBe(true)
    } finally { await dispose() }
  })

  it('waits for thumbnail publication and refuses to follow a redirected thumbnail root', async () => {
    const { library, database, health, dispose } = await createLibrary()
    try {
      const published = join(library.thumbnails, 'publishing.webp')
      const publishing = withLibraryFileLock(library, async () => {
        await writeFile(published, 'in progress')
        await unlink(published)
      })
      expect(await health.cleanupOrphanThumbnails()).toEqual({ removedCount: 0, freedBytes: 0 })
      await publishing
      await rmdir(library.thumbnails)
      await symlink(library.originals, library.thumbnails, process.platform === 'win32' ? 'junction' : 'dir')
      const original = join(library.originals, 'original.png')
      await writeFile(original, 'original')
      expect(await health.cleanupOrphanThumbnails()).toEqual({ removedCount: 0, freedBytes: 0 })
      expect(await readFile(original, 'utf8')).toBe('original')
      expect(database.db.prepare('PRAGMA quick_check').get()).toEqual({ quick_check: 'ok' })
    } finally { await dispose() }
  })

  it('reports reclaimed pages and reduces the measured SQLite and WAL footprint', async () => {
    const { database, health, dispose } = await createLibrary()
    try {
      database.db.exec(`
        CREATE TABLE vacuum_fixture (payload BLOB);
        INSERT INTO vacuum_fixture VALUES (zeroblob(2000000));
        DELETE FROM vacuum_fixture;
        PRAGMA wal_checkpoint(TRUNCATE);
      `)
      const before = await health.inspect()
      expect(before.reclaimableDbBytes).toBeGreaterThan(1_000_000)
      const compacted = await health.compactDatabase()
      const after = await health.inspect()
      expect(compacted).toEqual({
        beforeBytes: before.databaseBytes, afterBytes: after.databaseBytes, freedBytes: before.databaseBytes - after.databaseBytes
      })
      expect(compacted.freedBytes).toBeGreaterThan(1_000_000)
      expect(after.reclaimableDbBytes).toBe(0)
      expect(database.db.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' })
    } finally { await dispose() }
  })
})
