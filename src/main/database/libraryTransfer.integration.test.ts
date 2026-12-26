import { afterEach, describe, expect, it, vi } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import sharp from 'sharp'
import { IPC } from '@shared/constants/ipc'
import { registerIpc } from '../ipc/registerIpc'
import { DatabaseService } from './DatabaseService'
import { AssetRepository } from './repositories/AssetRepository'
import { FolderRepository } from './repositories/FolderRepository'
import { TagRepository } from './repositories/TagRepository'
import { AssetSourceRepository } from './repositories/AssetSourceRepository'
import { TrashService } from '../services/assets/TrashService'
import { AssetImporter } from '../services/assets/AssetImporter'
import { ensureLibrary } from '../services/filesystem/LibraryPaths'
import { findExistingLibraries, inspectLibraryPackage, LibraryTransferService, relocateManagedPaths, validateExistingLibrary } from '../services/filesystem/LibraryTransferService'
import { LibraryLocationService } from '../services/desktop/LibraryLocationService'

const desktop = vi.hoisted(() => ({ handle: vi.fn(), getPath: vi.fn(), showMessageBox: vi.fn(), showOpenDialog: vi.fn() }))
vi.mock('electron', () => ({ app: desktop, dialog: desktop, ipcMain: { handle: desktop.handle, on: vi.fn() } }))

const cleanup: string[] = []
afterEach(async () => { await Promise.all(cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true }))) })

describe('Library backup and computer migration', () => {
  it('tracks successful exports by content, carries only new photos and can merge a moved increment twice', async () => {
    const root = await mkdtemp(join(tmpdir(), 'muse-delta-'))
    cleanup.push(root)
    const library = ensureLibrary(join(root, 'live'))
    const source = new DatabaseService(library.database)
    const db = source.db
    const assets = new AssetRepository(db, path => path)
    const importer = new AssetImporter(library, assets)
    const add = async (color: string) => {
      const input = join(root, color + '.png')
      await sharp({ create: { width: 40, height: 30, channels: 3, background: color } }).png().toFile(input)
      return (await importer.import([input])).imported[0]!.id
    }
    const transfer = new LibraryTransferService(db, library, 'test')
    const drive = join(root, 'drive')
    try {
      const red = await add('red')
      await expect(transfer.backupTo(drive, 'incremental')).rejects.toMatchObject({ code: 'NO_TARGET_BASELINE' })
      const full = await transfer.backupTo(drive)
      expect(full).toMatchObject({ mode: 'full', assetCount: 1, missingCount: 0 })
      assets.setNotes(red, 'updated after export')
      const blue = await add('blue')
      assets.setNotes(blue, 'new note')
      db.prepare("UPDATE assets SET duration_ms=12345,mime_type='video/mp4' WHERE id=?").run(blue)
      db.prepare("INSERT INTO asset_ai_analysis(asset_id,status,description,updated_at) VALUES (?,'completed','blue sky','now')").run(blue)
      new AssetSourceRepository(db).add(blue, {
        pageUrl: 'https://example.org/blue', imageUrl: 'https://example.org/blue.png',
        pageTitle: 'blue', collectedAt: new Date().toISOString(), extensionVersion: 'test'
      })
      db.exec("DELETE FROM assets_fts; ALTER TABLE assets ADD COLUMN future_column TEXT")
      const folders = new FolderRepository(db)
      const parent = folders.create('parent')
      const child = folders.create('child', parent.id)
      assets.attachToFolder([blue], child.id)
      const tags = new TagRepository(db)
      tags.attach([blue], tags.create('test').id)
      assets.softDelete([await add('yellow')])
      const green = await add('green')
      const path = String(db.prepare('SELECT path FROM assets WHERE id=?').get(green)!.path)
      const missing = join(root, 'missing.png')
      await rename(path, missing)
      const before = await transfer.getBackupInfo()
      expect(before).toMatchObject({ pendingCount: 1, missingCount: 1, last: { mode: 'full' } })
      expect(before.pendingBytes).toBeGreaterThan(0)

      db.exec("CREATE TEMP TRIGGER fail BEFORE INSERT ON backup_items BEGIN SELECT RAISE(ABORT,'write failed'); END")
      await expect(transfer.backupTo(drive, 'incremental')).rejects.toThrow('write failed')
      db.exec('DROP TRIGGER fail')
      expect(await transfer.getBackupInfo()).toEqual(before)
      expect(await readdir(drive)).toHaveLength(1)

      const restarted = new LibraryTransferService(db, library, 'test')
      const delta = await restarted.backupTo(drive, 'incremental')
      expect(delta).toMatchObject({ mode: 'incremental', assetCount: 1, folderCount: 2, missingCount: 1 })
      expect(await readdir(join(delta.path, 'originals'))).toHaveLength(1)
      await expect(transfer.backupTo(drive, 'incremental', { referencePath: delta.path })).rejects.toMatchObject({ code: 'INVALID_REFERENCE' })
      const packageDb = new DatabaseSync(join(delta.path, 'muse.db'), { readOnly: true })
      try {
        expect(packageDb.prepare('SELECT asset_id,description,tags,folders FROM assets_fts').all())
          .toEqual([{ asset_id: blue, description: 'blue sky', tags: 'test', folders: 'child' }])
        expect(packageDb.prepare('SELECT key FROM settings').all()).toEqual([{ key: 'library.packageMeta.v1' }])
      } finally { packageDb.close() }
      await expect(transfer.backupTo(drive, 'incremental')).rejects.toThrow('没有可备份')
      expect(await readdir(drive)).toHaveLength(2)
      const moved = join(root, 'moved')
      await rename(delta.path, moved)
      const target = ensureLibrary(full.path)
      const restored = new DatabaseService(target.database)
      try {
        const receiver = new LibraryTransferService(restored.db, target, 'test')
        expect(await receiver.mergeFrom(moved)).toMatchObject({ addedAssetCount: 1, duplicateAssetCount: 0 })
        expect(await receiver.mergeFrom(moved)).toMatchObject({ addedAssetCount: 0, duplicateAssetCount: 1 })
        const row = restored.db.prepare("SELECT * FROM assets WHERE notes='new note'").get()!
        expect(row.duration_ms).toBe(12345)
        expect(restored.db.prepare('SELECT description FROM asset_ai_analysis').get()?.description).toBe('blue sky')
        expect(new AssetSourceRepository(restored.db).list(blue)).toHaveLength(1)
        expect(existsSync(String(row.path))).toBe(true)
        expect(existsSync(String(row.thumbnail_path))).toBe(true)
        expect(restored.db.prepare('SELECT * FROM asset_tags').all()).toHaveLength(1)
        expect(restored.db.prepare('SELECT * FROM folders WHERE parent_id IS NOT NULL').all()).toHaveLength(1)
      } finally { restored.close() }

      await rename(missing, path)
      expect(await transfer.getBackupInfo()).toMatchObject({ pendingCount: 1, missingCount: 0 })
      expect(await transfer.backupTo(drive, 'incremental')).toMatchObject({ assetCount: 1 })
      expect(await transfer.getBackupInfo()).toMatchObject({ pendingCount: 0 })
    } finally { source.close() }
  })

  it('finds a complete Library inside a selected outer folder and distinguishes multiple Libraries', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'muse-discovery-'))
    cleanup.push(workspace)
    const nested = ensureLibrary(join(workspace, 'whole-backup', 'older-backup', 'Muse Library'))
    new DatabaseService(nested.database).close()

    expect(await findExistingLibraries(workspace)).toEqual({ paths: [nested.root], truncated: false })
    expect(await findExistingLibraries(nested.root)).toEqual({ paths: [nested.root], truncated: false })

    const second = ensureLibrary(join(workspace, 'another-library'))
    new DatabaseService(second.database).close()
    const found = await findExistingLibraries(workspace)
    expect(found.truncated).toBe(false)
    expect(found.paths).toHaveLength(2)
    expect(found.paths).toEqual(expect.arrayContaining([nested.root, second.root]))
  })

  it('preserves originals, folders, tags and favorites after the root path changes', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'muse-transfer-'))
    cleanup.push(workspace)
    const sourceLibrary = ensureLibrary(join(workspace, 'old-computer', 'Muse Library'))
    const inputRoot = join(workspace, 'inputs')
    await mkdir(inputRoot, { recursive: true })
    const inputs = await Promise.all(Array.from({ length: 3 }, async (_, index) => {
      const path = join(inputRoot, `photo-${index}.jpg`)
      await sharp({ create: { width: 360 + index, height: 480, channels: 3, background: { r: 80 + index * 30, g: 100, b: 140 } } }).jpeg().toFile(path)
      return path
    }))

    const sourceDatabase = new DatabaseService(sourceLibrary.database)
    const sourceAssets = new AssetRepository(sourceDatabase.db, (path) => path)
    const folders = new FolderRepository(sourceDatabase.db)
    const tags = new TagRepository(sourceDatabase.db)
    try {
      const imported = await new AssetImporter(sourceLibrary, sourceAssets).import(inputs)
      expect(imported.imported).toHaveLength(3)
      const autumn = folders.create('秋冬')
      const backpack = folders.create('背包')
      sourceAssets.attachToFolder(imported.imported.map((asset) => asset.id), autumn.id)
      sourceAssets.attachToFolder(imported.imported.slice(0, 2).map((asset) => asset.id), backpack.id)
      const reference = tags.create('参考')
      tags.attach([imported.imported[0]!.id], reference.id)
      sourceAssets.toggleFavorite(imported.imported[0]!.id)

      const backupParent = join(workspace, 'external-drive')
      const result = await new LibraryTransferService(sourceDatabase.db, sourceLibrary, 'test').backupTo(backupParent)
      expect(result.assetCount).toBe(3)
      expect(result.folderCount).toBe(2)
      expect(validateExistingLibrary(result.path).valid).toBe(true)

      const newComputerParent = join(workspace, 'new-computer')
      const movedRoot = join(newComputerParent, 'My Muse Library')
      await mkdir(newComputerParent, { recursive: true })
      await rename(result.path, movedRoot)
      const movedLibrary = ensureLibrary(movedRoot)
      const movedDatabase = new DatabaseService(movedLibrary.database)
      try {
        expect(relocateManagedPaths(movedDatabase.db, movedRoot)).toBe(3)
        const movedAssets = new AssetRepository(movedDatabase.db, (path) => path)
        expect(movedAssets.stats()).toMatchObject({ total: 3, favorites: 1 })
        expect(new FolderRepository(movedDatabase.db).list().find((folder) => folder.name === '秋冬')?.assetCount).toBe(3)
        expect(new FolderRepository(movedDatabase.db).list().find((folder) => folder.name === '背包')?.assetCount).toBe(2)
        expect(new TagRepository(movedDatabase.db).list().find((tag) => tag.name === '参考')?.assetCount).toBe(1)
        for (const asset of movedAssets.list({ limit: 20 }).items) {
          expect(movedAssets.getFilePath(asset.id)?.startsWith(movedLibrary.originals)).toBe(true)
          expect(existsSync(movedAssets.getFilePath(asset.id)!)).toBe(true)
          expect(existsSync(asset.thumbnailUrl)).toBe(true)
        }
      } finally { movedDatabase.close() }
    } finally { sourceDatabase.close() }
  }, 30_000)

  it('repeatedly merges two evolving Libraries without duplicating the same image', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'muse-merge-'))
    cleanup.push(workspace)
    const inputRoot = join(workspace, 'inputs')
    await mkdir(inputRoot, { recursive: true })
    const shared = join(inputRoot, 'shared.jpg')
    const sharedCopy = join(inputRoot, 'shared-copy.jpg')
    const homeOnly = join(inputRoot, 'home-only.jpg')
    const officeOnly = join(inputRoot, 'office-only.jpg')
    await sharp({ create: { width: 420, height: 520, channels: 3, background: '#764ba2' } }).jpeg().toFile(shared)
    await copyFile(shared, sharedCopy)
    await sharp({ create: { width: 430, height: 530, channels: 3, background: '#2c7a7b' } }).jpeg().toFile(homeOnly)
    await sharp({ create: { width: 440, height: 540, channels: 3, background: '#b7791f' } }).jpeg().toFile(officeOnly)

    const homeLibrary = ensureLibrary(join(workspace, 'home', 'Muse Library'))
    const officeLibrary = ensureLibrary(join(workspace, 'office', 'Muse Library'))
    const homeDatabase = new DatabaseService(homeLibrary.database)
    const officeDatabase = new DatabaseService(officeLibrary.database)
    try {
      const homeAssets = new AssetRepository(homeDatabase.db, (path) => path)
      const officeAssets = new AssetRepository(officeDatabase.db, (path) => path)
      const homeImported = await new AssetImporter(homeLibrary, homeAssets).import([shared, homeOnly])
      const officeImported = await new AssetImporter(officeLibrary, officeAssets).import([sharedCopy, officeOnly])
      expect(homeImported.imported).toHaveLength(2)
      expect(officeImported.imported).toHaveLength(2)

      const sharedHome = homeImported.imported[0]!
      const homeFolder = new FolderRepository(homeDatabase.db).create('家里精选')
      homeAssets.attachToFolder([sharedHome.id], homeFolder.id)
      const homeTag = new TagRepository(homeDatabase.db).create('待整理')
      new TagRepository(homeDatabase.db).attach([sharedHome.id], homeTag.id)
      homeAssets.toggleFavorite(sharedHome.id)
      const analyzedAt = new Date().toISOString()
      homeDatabase.db.prepare(`INSERT INTO asset_ai_analysis (asset_id,status,schema_version,description,analyzed_at,updated_at,retry_count,result_version)
        VALUES (?,'completed',1,?,?,?,0,2)`).run(sharedHome.id, '家里电脑已完成的图片分析', analyzedAt, analyzedAt)
      new AssetSourceRepository(homeDatabase.db).add(sharedHome.id, {
        pageUrl: 'https://example.com/post/1', imageUrl: 'https://cdn.example.com/photo.jpg',
        pageTitle: '来源页面', collectedAt: analyzedAt, extensionVersion: 'test'
      })

      const transfer = new LibraryTransferService(officeDatabase.db, officeLibrary, 'test')
      const first = await transfer.mergeFrom(homeLibrary.root)
      expect(first).toMatchObject({ addedAssetCount: 1, duplicateAssetCount: 1, addedFolderCount: 1, addedTagCount: 1, failureCount: 0 })
      expect(existsSync(first.safetyBackupPath)).toBe(true)
      expect(officeAssets.stats()).toMatchObject({ total: 3, favorites: 1 })
      expect(new FolderRepository(officeDatabase.db).list().find((folder) => folder.name === '家里精选')?.assetCount).toBe(1)
      expect(new TagRepository(officeDatabase.db).list().find((tag) => tag.name === '待整理')?.assetCount).toBe(1)
      const sharedOfficeId = officeImported.imported[0]!.id
      expect(officeAssets.get(sharedOfficeId)?.ai?.description).toBe('家里电脑已完成的图片分析')
      expect(new AssetSourceRepository(officeDatabase.db).list(sharedOfficeId)).toHaveLength(1)

      const second = await transfer.mergeFrom(homeLibrary.root)
      expect(second).toMatchObject({ addedAssetCount: 0, duplicateAssetCount: 2, addedFolderCount: 0, addedTagCount: 0, failureCount: 0 })
      expect(officeAssets.stats().total).toBe(3)
      expect(new FolderRepository(officeDatabase.db).list().filter((folder) => folder.name === '家里精选')).toHaveLength(1)
      expect(new TagRepository(officeDatabase.db).list().filter((tag) => tag.name === '待整理')).toHaveLength(1)
      for (const asset of officeAssets.list({ limit: 20 }).items) {
        expect(officeAssets.getFilePath(asset.id)?.startsWith(officeLibrary.originals)).toBe(true)
        expect(existsSync(officeAssets.getFilePath(asset.id)!)).toBe(true)
      }
    } finally {
      homeDatabase.close()
      officeDatabase.close()
    }
  }, 30_000)
})

// A small on-disk Library lets these cases exercise real migrations, SQLite backup and file publication.
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'muse-backup-'))
  cleanup.push(root)
  const library = ensureLibrary(join(root, 'live'))
  const database = new DatabaseService(library.database)
  const db = database.db
  const transfer = new LibraryTransferService(db, library, 'test')
  const drive = join(root, 'drive')
  const assets = new AssetRepository(db, path => path)
  async function add(id: string, hash = id) {
    const name = id + '.jpg'
    const path = join(library.originals, name)
    await writeFile(path, hash)
    db.prepare(`INSERT INTO assets(id,filename,original_filename,path,mime_type,extension,width,height,size,hash,created_at,updated_at,imported_at)
      VALUES (?,?,?,?,'image/jpeg','jpg',1,1,?,?,'now','now','now')`).run(id, name, name, path, hash.length, hash)
    return path
  }
  const history = () => ['backup_targets', 'backup_runs', 'backup_items'].map(table => db.prepare(`SELECT * FROM ${table}`).all())
  return { root, drive, library, db, assets, transfer, add, history, close: () => database.close() }
}

async function makeLegacy(path: string) {
  const db = new DatabaseSync(join(path, 'muse.db'))
  try {
    db.exec("DELETE FROM settings WHERE key IN ('library.packageMeta.v1','library.identity.v1')")
  } finally { db.close() }
  await writeFile(join(path, 'muse-library.json'), JSON.stringify({ formatVersion: 1, createdAt: new Date().toISOString() }))
}

describe('per-destination backup history', () => {
  it('excludes trash and empty originals from coverage, and strips local history from full snapshots', async () => {
    const f = await fixture()
    try {
      await f.add('active')
      await f.add('trash')
      const empty = await f.add('empty')
      await writeFile(empty, '')
      f.assets.softDelete(['trash'])
      await f.transfer.backupTo(f.drive)
      f.db.exec(`INSERT INTO settings(key,value) VALUES('library.backupCheckpoint.v1','{"hashes":["trash"]}')`)
      const full = await f.transfer.backupTo(f.drive)
      expect(basename(full.path)).toMatch(/^Muse Library 完整备份 \d{4}-\d\d-\d\d \d\d-\d\d-\d\d( \(2\))?$/)
      expect(full.missingCount).toBe(1)
      expect(await readdir(join(full.path, 'originals'))).toContain('trash.jpg')
      expect(f.db.prepare('SELECT DISTINCT asset_id FROM backup_items').all()).toEqual([{ asset_id: 'active' }])
      const copy = new DatabaseSync(join(full.path, 'muse.db'), { readOnly: true })
      try {
        for (const table of ['backup_targets', 'backup_runs', 'backup_items']) expect(copy.prepare(`SELECT * FROM ${table}`).all()).toEqual([])
        expect(copy.prepare("SELECT value FROM settings WHERE key='library.backupCheckpoint.v1'").get()).toBeUndefined()
        const id = JSON.parse(String(copy.prepare("SELECT value FROM settings WHERE key='library.identity.v1'").get()?.value)).libraryId
        expect(id).toHaveLength(16)
        expect(inspectLibraryPackage(full.path).manifest).toMatchObject({ formatVersion: 2, sourceLibraryId: id, complete: true })
      } finally { copy.close() }
      await rm(join(full.path, 'muse-library.json'))
      expect(inspectLibraryPackage(full.path).kind).toBe('full-backup')
      f.assets.restore(['trash'])
      await writeFile(empty, 'recovered')
      const delta = await f.transfer.backupTo(f.drive, 'incremental')
      expect((await readdir(join(delta.path, 'originals'))).sort()).toEqual(['empty.jpg', 'trash.jpg'])
    } finally { f.close() }
  })

  it('guides a first incremental export through the actual IPC handler, with both cancellation paths', async () => {
    const f = await fixture()
    try {
      desktop.getPath.mockReturnValue(f.root)
      const location = new LibraryLocationService()
      registerIpc({
        library: f.library, libraryTransfer: f.transfer, libraryLocation: location,
        ai: { onCodexChanged: vi.fn() }, visualSimilarity: { onStatus: vi.fn() }, duplicates: { onStatus: vi.fn() },
        agent: { onEvent: vi.fn() }, webCollectorPairing: { onRequest: vi.fn() }
      } as unknown as Parameters<typeof registerIpc>[0])
      const handler = desktop.handle.mock.calls.find(([channel]) => channel === IPC.desktop.backupLibrary)![1]
      const invoke = (path: string, response: number) => {
        desktop.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [path] })
        desktop.showMessageBox.mockResolvedValueOnce({ response })
        return handler({}, 'incremental')
      }
      await f.add('original')
      expect(await invoke(f.drive, 2)).toBeNull()
      desktop.showOpenDialog.mockResolvedValue({ canceled: true, filePaths: [] })
      expect(await invoke(f.drive, 0)).toBeNull()
      expect(f.history()).toEqual([[], [], []])
      expect(existsSync(f.drive)).toBe(false)
      const full = await invoke(f.drive, 1)
      expect(full.mode).toBe('full')
      await f.add('recent')
      desktop.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [full.path] })
      expect(await invoke(join(f.root, 'other'), 0)).toMatchObject({ mode: 'incremental', assetCount: 1 })
      expect(desktop.showMessageBox).toHaveBeenCalledTimes(4)
    } finally { f.close() }
  })

  it('serializes trash purging behind a full backup', async () => {
    const f = await fixture()
    try {
      await f.add('trashed')
      f.assets.softDelete(['trashed'])
      const [full, purge] = await Promise.all([
        f.transfer.backupTo(f.drive), new TrashService(f.db, f.library).empty()
      ])
      expect(purge.deletedCount).toBe(1)
      expect(await readFile(join(full.path, 'originals', 'trashed.jpg'), 'utf8')).toBe('trashed')
      expect(f.history()[2]).toHaveLength(0)
    } finally { f.close() }
  })

  it('limits a working reference to verified pairs from the initial export and falls back to hash for remapped IDs', async () => {
    const f = await fixture()
    const reference = await fixture()
    try {
      await f.add('first', 'same')
      await reference.add('differentId', 'same')
      await f.add('next')
      const delta = await f.transfer.backupTo(f.drive, 'incremental', { referencePath: reference.library.root })
      expect(await readdir(join(delta.path, 'originals'))).toEqual(['next.jpg'])
      await f.add('later')
      await reference.add('later')
      const second = await f.transfer.backupTo(f.drive, 'incremental')
      expect(await readdir(join(second.path, 'originals'))).toEqual(['later.jpg'])
      expect(inspectLibraryPackage(second.path).manifest?.parentBackupId).toBe(inspectLibraryPackage(delta.path).manifest?.backupId)
      await rm(join(reference.library.originals, 'differentId.jpg'))
      const recovered = await f.transfer.backupTo(f.drive, 'incremental')
      expect(await readdir(join(recovered.path, 'originals'))).toEqual(['first.jpg'])
    } finally { f.close(); reference.close() }
  })

  it('keeps drives independent, heals deleted increments and rediscovers history without local runs', async () => {
    const f = await fixture()
    try {
      const other = join(f.root, 'other')
      await f.add('one')
      const first = await f.transfer.backupTo(f.drive)
      await f.transfer.backupTo(other)
      await f.add('two')
      await f.transfer.backupTo(other, 'incremental')
      expect((await f.transfer.getBackupInfo()).pendingCount).toBe(0)
      const delta = await f.transfer.backupTo(f.drive, 'incremental')
      expect(inspectLibraryPackage(delta.path).manifest).toMatchObject({
        parentBackupId: inspectLibraryPackage(first.path).manifest?.backupId, chainId: inspectLibraryPackage(first.path).manifest?.chainId
      })
      expect(await readdir(join(delta.path, 'originals'))).toEqual(['two.jpg'])
      await f.add('three')
      await f.transfer.backupTo(f.drive, 'incremental')
      const removedId = inspectLibraryPackage(delta.path).manifest!.backupId!
      await rm(delta.path, { recursive: true })
      expect(await f.transfer.getBackupInfo()).toMatchObject({ last: { targetName: 'drive' }, pendingCount: 1 })
      const healed = await f.transfer.backupTo(f.drive, 'incremental')
      expect(await readdir(join(healed.path, 'originals'))).toEqual(['two.jpg'])
      expect(f.history()[0]).toHaveLength(2)
      expect(f.db.prepare('SELECT id FROM backup_runs WHERE id=?').get(removedId)).toBeUndefined()
      f.db.exec('DELETE FROM backup_targets')
      await f.add('four')
      const rebuilt = await f.transfer.backupTo(f.drive, 'incremental')
      expect(await readdir(join(rebuilt.path, 'originals'))).toEqual(['four.jpg'])
      expect(f.history()[1]).toHaveLength(4)
    } finally { f.close() }
  }, 30000)

  it('recognizes an overlapping v1 full backup, and never trusts an unrelated one or an empty file', async () => {
    const f = await fixture()
    try {
      await f.add('old')
      const full = await f.transfer.backupTo(f.drive)
      await makeLegacy(full.path)
      f.db.exec("DELETE FROM backup_targets; DELETE FROM settings WHERE key='library.identity.v1'; UPDATE assets SET hash='different'")
      const attempt = () => f.transfer.backupTo(f.drive, 'incremental')
      await expect(attempt()).rejects.toMatchObject({ code: 'NO_TARGET_BASELINE' })
      f.db.exec("UPDATE assets SET hash='old'")
      const file = join(full.path, 'originals', 'old.jpg')
      await writeFile(file, '')
      await expect(attempt()).rejects.toMatchObject({ code: 'NO_TARGET_BASELINE' })
      await writeFile(file, 'old')
      await f.add('recent')
      const delta = await attempt()
      expect(await readdir(join(delta.path, 'originals'))).toEqual(['recent.jpg'])
    } finally { f.close() }
  })

  it('commits a reference only after success and cleans up on abort, copy errors and transaction failures', async () => {
    const f = await fixture()
    try {
      await f.add('old')
      const full = await f.transfer.backupTo(f.drive)
      await makeLegacy(full.path)
      const other = join(f.root, 'empty')
      await mkdir(other)
      const before = f.history()
      const exportToOther = (signal?: AbortSignal) => f.transfer.backupTo(other, 'incremental', { referencePath: full.path, signal })
      await expect(exportToOther()).rejects.toMatchObject({ code: 'NO_NEW_ASSETS' })
      await f.add('recent')
      await expect(exportToOther(AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' })
      expect(f.history()).toEqual(before)
      f.db.exec("CREATE TEMP TRIGGER fail BEFORE INSERT ON backup_items BEGIN SELECT RAISE(ABORT,'commit failed'); END")
      await expect(exportToOther()).rejects.toThrow('commit failed')
      f.db.exec('DROP TRIGGER fail')
      expect(f.history()).toEqual(before)
      expect(await readdir(other)).toEqual([])
      // Different stored prefixes resolve to one managed filename. EXCL must still reject a real collision.
      await f.add('collision')
      f.db.prepare("UPDATE assets SET path=? WHERE id='collision'").run('old-computer/recent.jpg')
      await expect(exportToOther()).rejects.toMatchObject({ code: 'EEXIST' })
      expect(await readdir(other)).toEqual([])
      expect(f.history()).toEqual(before)
      f.db.exec("DELETE FROM assets WHERE id='collision'")
      const delta = await exportToOther()
      expect(await readdir(join(delta.path, 'originals'))).toEqual(['recent.jpg'])
      await expect(f.transfer.backupTo(other, 'incremental')).rejects.toMatchObject({ code: 'NO_NEW_ASSETS' })
    } finally { f.close() }
  })

  it('filters increments for opening and reference, including saved paths and a missing manifest', async () => {
    const f = await fixture()
    try {
      const full = await f.transfer.backupTo(f.drive)
      const deltas = []
      for (let i = 0; i < 6; i++) {
        await f.add('photo' + i)
        deltas.push((await f.transfer.backupTo(f.drive, 'incremental')).path)
      }
      const delta = deltas[0]!
      await rm(join(delta, 'muse-library.json'))
      expect(inspectLibraryPackage(delta).kind).toBe('incremental-backup')
      expect(validateExistingLibrary(delta).valid).toBe(false)
      const partial = join(f.drive, '.muse-backup-failed.partial-1')
      await mkdir(partial)
      expect(inspectLibraryPackage(partial).kind).toBe('incomplete')
      for (const purpose of ['open', 'reference'] as const) {
        expect((await findExistingLibraries(f.drive, { purpose })).paths).toEqual([full.path])
      }
      expect((await findExistingLibraries(f.drive, { purpose: 'merge' })).paths).toHaveLength(7)
      await writeFile(join(deltas[1]!, 'muse-library.json'), '{"complete":false}')
      expect((await findExistingLibraries(f.drive, { purpose: 'merge' })).paths).toHaveLength(6)
      vi.stubEnv('MUSE_LIBRARY_PATH', '')
      desktop.getPath.mockReturnValue(f.root)
      desktop.showMessageBox.mockResolvedValue({ response: 2 })
      desktop.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [delta] })
      const location = new LibraryLocationService()
      for (const path of [delta, partial, deltas[1]!]) {
        location.remember(path)
        expect(await location.resolve()).toBeNull()
      }
      await expect(location.chooseExisting('open')).rejects.toThrow('合并另一份 Library')
      expect(await location.chooseExisting('merge')).toBe(delta)
    } finally { vi.unstubAllEnvs(); f.close() }
  }, 30000)

  it('deduplicates portable thumbnail paths, removes missing previews and resets transient jobs', async () => {
    const f = await fixture()
    try {
      await f.transfer.backupTo(f.drive)
      await f.add('alpha')
      await f.add('beta')
      await mkdir(join(f.library.thumbnails, 'al'))
      await writeFile(join(f.library.thumbnails, 'al', 'alpha-medium.webp'), 'preview')
      f.db.exec(`
        UPDATE assets SET path='Z:\\before\\alpha.jpg', thumbnail_path='/old/AL/ALPHA-MEDIUM.WEBP' WHERE id='alpha';
        UPDATE assets SET thumbnail_path='old/be/beta-medium.webp' WHERE id='beta';
        INSERT INTO thumbnails VALUES ('alpha','medium','Z:\\thumb\\al\\alpha-medium.webp',1,1,7,'now'),
          ('beta','medium','/old/be/beta-medium.webp',1,1,7,'now');
        INSERT INTO asset_ai_analysis(asset_id,status,updated_at) VALUES ('alpha','queued','now'),('beta','analyzing','now');
        INSERT INTO asset_embeddings(asset_id,provider_id,model_id,model_version,dimension,status,source_fingerprint,created_at,updated_at)
          VALUES ('alpha','p','m','1',1,'generating','f','now','now');
        INSERT INTO asset_perceptual_hashes(asset_id,algorithm,version,status,source_fingerprint,created_at,updated_at)
          VALUES ('alpha','a','1','pending','f','now','now');
      `)
      const delta = await f.transfer.backupTo(f.drive, 'incremental')
      const db = new DatabaseSync(join(delta.path, 'muse.db'), { readOnly: true })
      try {
        const preview = join(delta.path, 'thumbnails', 'al', 'alpha-medium.webp')
        expect(await readFile(preview, 'utf8')).toBe('preview')
        expect(db.prepare('SELECT path FROM thumbnails').all()).toEqual([{ path: preview }])
        expect(db.prepare("SELECT path,thumbnail_path FROM assets WHERE id='alpha'").get())
          .toEqual({ path: join(delta.path, 'originals', 'alpha.jpg'), thumbnail_path: preview })
        expect(db.prepare("SELECT thumbnail_path FROM assets WHERE id='beta'").get()?.thumbnail_path).toBeNull()
        expect(db.prepare('SELECT DISTINCT status FROM asset_ai_analysis').all()).toEqual([{ status: 'not_analyzed' }])
        expect(db.prepare('SELECT status FROM asset_embeddings').get()?.status).toBe('not_generated')
        expect(db.prepare('SELECT status FROM asset_perceptual_hashes').get()?.status).toBe('stale')
      } finally { db.close() }
    } finally { f.close() }
  })

  it('repairs missing originals and thumbnails, restores trash and preserves existing notes at the limit', async () => {
    const f = await fixture()
    try {
      const file = await f.add('asset')
      const preview = join(f.library.thumbnails, 'as', 'asset-medium.webp')
      await mkdir(join(f.library.thumbnails, 'as'))
      await writeFile(preview, 'preview')
      f.db.prepare("INSERT INTO thumbnails VALUES ('asset','medium',?,1,1,7,'now')").run(preview)
      f.assets.setNotes('asset', 'new note')
      const backup = await f.transfer.backupTo(f.drive)
      const originalNote = 'x'.repeat(3999)
      f.assets.setNotes('asset', originalNote)
      f.assets.softDelete(['asset'])
      await rm(file)
      await rm(preview)
      expect(await f.transfer.mergeFrom(backup.path)).toMatchObject({ repairedAssetCount: 1, addedAssetCount: 0 })
      expect(await readFile(file, 'utf8')).toBe('asset')
      expect(await readFile(preview, 'utf8')).toBe('preview')
      expect(f.db.prepare('SELECT path,thumbnail_path,deleted_at,notes FROM assets').get())
        .toEqual({ path: file, thumbnail_path: preview, deleted_at: null, notes: originalNote })
      expect((await f.transfer.mergeFrom(backup.path)).repairedAssetCount).toBe(0)
    } finally { f.close() }
  })

  it('preserves duplicate rows’ metadata once and never overwrites an orphan file', async () => {
    const f = await fixture()
    const target = await fixture()
    try {
      await f.add('first', 'shared')
      await f.add('second', 'shared')
      f.assets.setNotes('first', 'first note')
      f.assets.setNotes('second', 'second note')
      f.db.exec("UPDATE assets SET favorite=1,rating=5,duration_ms=4200 WHERE id='second'")
      const tags = new TagRepository(f.db)
      const folders = new FolderRepository(f.db)
      for (const id of ['first', 'second']) {
        tags.attach([id], tags.create(id).id)
        f.assets.attachToFolder([id], folders.create(id).id)
        new AssetSourceRepository(f.db).add(id, {
          pageUrl: 'https://example.org/' + id, imageUrl: 'https://example.org/' + id + '.jpg',
          pageTitle: id, collectedAt: new Date().toISOString(), extensionVersion: 'test'
        })
      }
      const orphan = join(target.library.originals, 'first.jpg')
      await writeFile(orphan, 'unrelated')
      const full = await f.transfer.backupTo(f.drive)
      for (const addedAssetCount of [1, 0]) {
        expect(await target.transfer.mergeFrom(full.path)).toMatchObject({ addedAssetCount, repairedAssetCount: 0 })
        expect(target.db.prepare('SELECT notes,favorite,rating,duration_ms FROM assets').all())
          .toEqual([{ notes: 'first note\nsecond note', favorite: 1, rating: 5, duration_ms: 4200 }])
        for (const table of ['asset_tags', 'asset_folders', 'asset_sources']) {
          expect(target.db.prepare(`SELECT DISTINCT asset_id FROM ${table}`).all()).toHaveLength(1)
          expect(target.db.prepare(`SELECT * FROM ${table}`).all()).toHaveLength(2)
        }
      }
      expect(await readFile(orphan, 'utf8')).toBe('unrelated')
      expect(target.db.prepare('SELECT id FROM assets').get()?.id).not.toBe('first')
    } finally { f.close(); target.close() }
  })
})
