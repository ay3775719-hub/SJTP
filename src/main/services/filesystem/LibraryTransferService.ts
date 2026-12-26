import { createHash } from 'node:crypto'
import { constants, existsSync, lstatSync } from 'node:fs'
import { copyFile, cp, mkdir, readdir, rename, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { backup, DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { nanoid } from 'nanoid'
import { DatabaseService } from '../../database/DatabaseService'
import { MuseError } from '../../errors'
import { backupInfo, inventory, markPackage, recordBackup, scanTarget, uncovered } from './BackupHistory'
import { exportIncrement } from './IncrementalBackup'
import { inspectLibraryPackage, MANIFEST_NAME, type LibraryManifest, type PackageMeta } from './LibraryPackage'
import type { LibraryBackupInfo, LibraryBackupMode, LibraryBackupResult, LibraryMergeResult, LibraryTransferStatus } from '@shared/types/domain'
import { managedName, thumbnailPrefix, type LibraryDirectories } from './LibraryPaths'
import { withLibraryFileLock } from './libraryFileLock'

export { inspectLibraryPackage, findExistingLibraries, validateExistingLibrary } from './LibraryPackage'

interface BackupOptions { referencePath?: string; signal?: AbortSignal }
interface PathRow { id: string; path: string; extension: string; thumbnail_path: string | null }
interface ThumbnailPathRow { asset_id: string; size_key: string; path: string }
type SqlRow = Record<string, SQLInputValue>

interface MergeAssetPlan {
  repair: boolean
  sourceOriginal: string
  source: SqlRow
  targetId: string
  targetPath: string
  thumbnailPath: string | null
  thumbnails: Array<{ row: SqlRow; sourcePath: string; targetPath: string }>
}

export class LibraryTransferService {
  private state: LibraryTransferStatus = { state: 'idle' }

  constructor(
    private readonly db: DatabaseSync,
    private readonly library: LibraryDirectories,
    private readonly appVersion: string
  ) {}

  status(): LibraryTransferStatus { return this.state }

  getBackupInfo(): Promise<LibraryBackupInfo> {
    return backupInfo(this.db, this.library.root)
  }

  async backupTo(parentDirectory: string, mode: LibraryBackupMode = 'full', options: BackupOptions = {}): Promise<LibraryBackupResult> {
    return withLibraryFileLock(this.library, () => this.backup(parentDirectory, mode, options))
  }

  private async backup(parentDirectory: string, mode: LibraryBackupMode, options: BackupOptions): Promise<LibraryBackupResult> {
    const parent = resolve(parentDirectory)
    if (isWithin(this.library.root, parent)) throw new MuseError('INVALID_DESTINATION', '备份位置不能放在当前 Library 内部')
    const { signal, referencePath } = options
    signal?.throwIfAborted()
    const active = mode === 'incremental' ? await inventory(this.db, this.library.root) : null
    const target = await scanTarget(this.db, this.library.root, parent, active ? referencePath : undefined, active?.items)
    if (mode === 'incremental' && !target.hasBaseline) {
      throw new MuseError('NO_TARGET_BASELINE', '此位置没有当前 Library 的完整备份记录。')
    }
    const pending = active && uncovered(active.items, target.runs)
    if (pending && !pending.length) throw new MuseError('NO_NEW_ASSETS', '此位置没有可备份的新增素材。')
    const previous = mode === 'incremental' ? target.runs.at(-1) : null
    const now = new Date()
    const meta: PackageMeta = {
      formatVersion: 2, kind: mode === 'full' ? 'full-backup' : 'incremental-backup', mode,
      backupId: nanoid(16), sourceLibraryId: target.sourceId, chainId: previous?.chainId ?? nanoid(16),
      parentBackupId: previous?.backupId ?? null, createdAt: now.toISOString(), complete: true
    }
    const staging = join(parent, `.muse-backup-${meta.backupId}.partial`)
    const destination = uniqueBackupDirectory(parent, mode, now)
    signal?.throwIfAborted()
    await mkdir(parent, { recursive: true })
    await mkdir(staging)
    let published = false
    this.state = { state: 'backing_up', destinationPath: destination }
    try {
      await mkdir(join(staging, 'cache'))
      await mkdir(join(staging, 'backups'))
      const file = join(staging, 'muse.db')
      if (!pending) {
        await backup(this.db, file)
        for (const folder of ['originals', 'thumbnails'] as const) {
          signal?.throwIfAborted()
          await cp(this.library[folder], join(staging, folder), { recursive: true, force: false, errorOnExist: true })
        }
      }
      const snapshot = pending ? new DatabaseService(file).db : new DatabaseSync(file)
      let manifest: LibraryManifest
      let items
      try {
        if (pending) {
          await exportIncrement(snapshot, this.library, staging, pending)
          rebuildFts(snapshot)
        }
        const copied = await inventory(snapshot, staging)
        items = copied.items
        if (pending && copied.missingCount) throw new Error('备份期间原图丢失，请重试')
        relocateManagedPaths(snapshot, destination)
        markPackage(snapshot, meta)
        manifest = {
          ...meta, appVersion: this.appVersion, missingCount: active?.missingCount ?? copied.missingCount,
          assetCount: count(snapshot, 'assets'), folderCount: count(snapshot, 'folders'),
          tagCount: count(snapshot, 'tags'), smartCollectionCount: count(snapshot, 'smart_collections')
        }
        snapshot.exec('PRAGMA journal_mode=DELETE')
      } finally { snapshot.close() }
      await writeFile(join(staging, MANIFEST_NAME), JSON.stringify(manifest, null, 2), 'utf8')
      const result: LibraryBackupResult = {
        mode, missingCount: manifest.missingCount, path: destination, createdAt: meta.createdAt,
        assetCount: manifest.assetCount, folderCount: manifest.folderCount, bytes: await directoryBytes(staging)
      }
      signal?.throwIfAborted()
      await rename(staging, destination)
      published = true
      recordBackup(this.db, target, { ...meta, path: destination, items, missingCount: manifest.missingCount })
      this.state = { state: 'completed', destinationPath: destination, result }
      return result
    } catch (error) {
      this.state = { state: 'failed', destinationPath: destination, error: error instanceof Error ? error.message : String(error) }
      await rm(published ? destination : staging, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined)
      throw error
    }
  }

  async mergeFrom(sourceRoot: string): Promise<LibraryMergeResult> {
    return withLibraryFileLock(this.library, () => this.merge(sourceRoot))
  }

  private async merge(sourceRoot: string): Promise<LibraryMergeResult> {
    if (this.state.state === 'backing_up' || this.state.state === 'merging') throw new Error('Library 正在处理，请等待当前任务完成')
    const sourcePath = resolve(sourceRoot)
    if (relative(this.library.root, sourcePath) === '') throw new Error('不能把当前 Library 合并到自身')
    const validation = inspectLibraryPackage(sourcePath)
    if (validation.kind === 'invalid' || validation.kind === 'incomplete') throw new Error(validation.message)
    this.state = { state: 'merging', sourcePath }

    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const safetyBackupPath = join(this.library.backups, `before-merge-${stamp}.db`)
    const copiedFiles: string[] = []
    let sourceDb: DatabaseSync | null = null
    try {
      await backup(this.db, safetyBackupPath)
      sourceDb = new DatabaseSync(validation.databasePath, { readOnly: true })
      sourceDb.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;')
      requireMergeTables(sourceDb)

      const targetIds = new Set<string>()
      const targetByHash = new Map<string, string>()
      const originals = new Map<string, string>()
      for (const row of this.db.prepare('SELECT id,hash,path FROM assets ORDER BY deleted_at IS NULL DESC, imported_at').all()) {
        const id = String(row.id), hash = String(row.hash)
        targetIds.add(id)
        originals.set(id, join(this.library.originals, managedName(String(row.path))))
        if (!targetByHash.has(hash)) targetByHash.set(hash, id)
      }
      const sourceAssets = sourceDb.prepare('SELECT * FROM assets WHERE deleted_at IS NULL ORDER BY imported_at,id').all() as unknown as SqlRow[]
      const sourceThumbnails = tableExists(sourceDb, 'thumbnails')
        ? sourceDb.prepare('SELECT * FROM thumbnails').all() as unknown as SqlRow[] : []
      const thumbnailsByAsset = new Map<string, SqlRow[]>()
      for (const row of sourceThumbnails) {
        const id = String(row.asset_id)
        thumbnailsByAsset.set(id, [...(thumbnailsByAsset.get(id) ?? []), row])
      }

      const assetMap = new Map<string, string>()
      const plans = new Map<string, MergeAssetPlan>()
      let duplicateAssetCount = 0, repairedAssetCount = 0, failureCount = 0
      for (const source of sourceAssets) {
        const sourceId = String(source.id), hash = String(source.hash)
        const existing = targetByHash.get(hash)
        if (existing) {
          duplicateAssetCount++
          if (plans.has(existing) || nonempty(originals.get(existing)!)) {
            assetMap.set(sourceId, existing)
            continue
          }
        }
        const sourceOriginal = join(sourcePath, 'originals', managedName(String(source.path)))
        if (!nonempty(sourceOriginal)) { failureCount++; continue }
        const extension = String(source.extension || extname(sourceOriginal).slice(1) || 'jpg').toLowerCase()
        if (!/^[a-z0-9]+$/.test(extension)) throw new Error('无效的素材扩展名')
        let targetId = existing ?? sourceId
        const originalPath = () => join(this.library.originals, managedName(`${targetId}.${extension}`))
        if (existing) {
          if (!/^[\w-]+$/.test(existing)) throw new Error('无效的目标素材 ID')
          repairedAssetCount++
        } else {
          while (!/^[\w-]+$/.test(targetId) || targetIds.has(targetId) || existsSync(originalPath())) targetId = nanoid(16)
        }
        targetIds.add(targetId)
        const targetPath = existsSync(originalPath()) ? join(this.library.originals, `${nanoid(16)}.${extension}`) : originalPath()
        const thumbnails: MergeAssetPlan['thumbnails'] = []
        for (const row of thumbnailsByAsset.get(sourceId) ?? []) {
          const sizeKey = String(row.size_key)
          if (!['small', 'medium', 'large'].includes(sizeKey)) continue
          const name = managedName(String(row.path))
          const sourceThumbnail = join(sourcePath, 'thumbnails', thumbnailPrefix(sourceId), name)
          if (!nonempty(sourceThumbnail)) continue
          const suffix = extname(name) || '.webp'
          let path = join(this.library.thumbnails, thumbnailPrefix(targetId), `${targetId}-${sizeKey}${suffix}`)
          if (existsSync(path) && (!existing || !nonempty(path))) {
            path = join(this.library.thumbnails, thumbnailPrefix(targetId), `${targetId}-${nanoid(8)}-${sizeKey}${suffix}`)
          }
          thumbnails.push({ row, sourcePath: sourceThumbnail, targetPath: path })
        }
        // Some older Libraries only have assets.thumbnail_path, without a corresponding thumbnail row.
        if (source.thumbnail_path && !thumbnails.some(item => item.row.size_key === 'medium')) {
          const name = managedName(String(source.thumbnail_path))
          const preview = join(sourcePath, 'thumbnails', thumbnailPrefix(sourceId), name)
          if (nonempty(preview) && !thumbnails.some(item => item.sourcePath === preview)) {
            const suffix = extname(name) || '.webp'
            let path = join(this.library.thumbnails, thumbnailPrefix(targetId), `${targetId}-medium${suffix}`)
            if (existsSync(path) && (!existing || !nonempty(path))) {
              path = join(this.library.thumbnails, thumbnailPrefix(targetId), `${targetId}-${nanoid(8)}-medium${suffix}`)
            }
            thumbnails.push({ row: {}, sourcePath: preview, targetPath: path })
          }
        }
        const medium = thumbnails.find(item => !item.row.size_key || item.row.size_key === 'medium')?.targetPath ?? thumbnails[0]?.targetPath ?? null
        plans.set(targetId, { repair: !!existing, source, sourceOriginal, targetId, targetPath, thumbnailPath: medium, thumbnails })
        assetMap.set(sourceId, targetId)
        targetByHash.set(hash, targetId)
      }

      for (const plan of plans.values()) {
        await mkdir(join(this.library.thumbnails, thumbnailPrefix(plan.targetId)), { recursive: true })
        await copyFile(plan.sourceOriginal, plan.targetPath, constants.COPYFILE_EXCL)
        copiedFiles.push(plan.targetPath)
        for (const thumbnail of plan.thumbnails) {
          if (plan.repair && nonempty(thumbnail.targetPath)) continue
          await copyFile(thumbnail.sourcePath, thumbnail.targetPath, constants.COPYFILE_EXCL)
          copiedFiles.push(thumbnail.targetPath)
        }
      }

      let addedFolderCount = 0, addedTagCount = 0, updatedAssetCount = 0
      this.db.exec('BEGIN IMMEDIATE')
      try {
        for (const plan of plans.values()) {
          if (plan.repair) {
            this.db.prepare('UPDATE assets SET path=?,thumbnail_path=COALESCE(?,thumbnail_path),deleted_at=NULL WHERE id=?')
              .run(plan.targetPath, plan.thumbnailPath, plan.targetId)
          } else {
            insertRow(this.db, 'assets', plan.source, { id: plan.targetId, path: plan.targetPath, thumbnail_path: plan.thumbnailPath }, 'ABORT')
          }
          for (const thumbnail of plan.thumbnails) {
            if (!thumbnail.row.size_key) continue
            this.db.prepare('DELETE FROM thumbnails WHERE asset_id=? AND size_key=?').run(plan.targetId, thumbnail.row.size_key!)
            insertRow(this.db, 'thumbnails', thumbnail.row, { asset_id: plan.targetId, path: thumbnail.targetPath }, 'ABORT')
          }
        }

        const folderResult = mergeFolders(sourceDb, this.db)
        addedFolderCount = folderResult.added
        const tagResult = mergeTags(sourceDb, this.db)
        addedTagCount = tagResult.added

        const currentNotes = this.db.prepare('SELECT notes FROM assets WHERE id=?')
        for (const source of sourceAssets) {
          const sourceId = String(source.id), targetId = assetMap.get(sourceId)
          if (!targetId) continue
          const plan = plans.get(targetId)
          if (plan?.repair || plan?.source !== source) {
            const notes = mergeNotes(String(currentNotes.get(targetId)?.notes ?? ''), String(source.notes ?? ''))
            const duration = Number(source.duration_ms) > 0 ? Number(source.duration_ms) : null
            const changed = this.db.prepare(`UPDATE assets SET favorite=MAX(favorite,?),rating=MAX(rating,?),deleted_at=NULL,
              notes=?,duration_ms=CASE WHEN COALESCE(duration_ms,0)<=0 THEN COALESCE(?,duration_ms) ELSE duration_ms END,
              last_opened_at=CASE WHEN ? IS NOT NULL AND (last_opened_at IS NULL OR ?>last_opened_at) THEN ? ELSE last_opened_at END,
              source_url=COALESCE(source_url,?),source_domain=COALESCE(source_domain,?),source_title=COALESCE(source_title,?),
              source_author=COALESCE(source_author,?),source_saved_at=COALESCE(source_saved_at,?) WHERE id=?`)
              .run(source.favorite ?? 0, source.rating ?? 0, notes, duration, source.last_opened_at ?? null, source.last_opened_at ?? null,
                source.last_opened_at ?? null, source.source_url ?? null, source.source_domain ?? null,
                source.source_title ?? null, source.source_author ?? null, source.source_saved_at ?? null, targetId)
            if (changed.changes) updatedAssetCount += 1
          }
          mergeAssetRelations(sourceDb, this.db, sourceId, targetId, folderResult.map, tagResult.map)
        }
        mergeSmartCollections(sourceDb, this.db, folderResult.map, tagResult.map)
        rebuildFts(this.db, [...new Set(assetMap.values())])
        this.db.exec('COMMIT')
      } catch (error) {
        this.db.exec('ROLLBACK')
        throw error
      }

      const result: LibraryMergeResult = {
        sourcePath, safetyBackupPath, addedAssetCount: plans.size - repairedAssetCount, repairedAssetCount, duplicateAssetCount,
        updatedAssetCount, addedFolderCount, addedTagCount, failureCount
      }
      this.state = { state: 'merge_completed', sourcePath, result }
      return result
    } catch (error) {
      await Promise.allSettled(copiedFiles.map((path) => unlink(path)))
      this.state = { state: 'failed', destinationPath: sourcePath, error: error instanceof Error ? error.message : String(error) }
      throw error
    } finally { sourceDb?.close() }
  }
}

/** Rewrites managed absolute paths after a Library folder is moved to another drive/computer. */
export function relocateManagedPaths(db: DatabaseSync, newRoot: string): number {
  const root = resolve(newRoot)
  const originals = join(root, 'originals')
  const thumbnails = join(root, 'thumbnails')
  const assets = db.prepare('SELECT id,path,extension,thumbnail_path FROM assets').all() as unknown as PathRow[]
  const thumbnailRows = db.prepare('SELECT asset_id,size_key,path FROM thumbnails').all() as unknown as ThumbnailPathRow[]
  const mediumById = new Map(thumbnailRows.filter(row => row.size_key === 'medium').map(row => [row.asset_id, row]))
  const updateAsset = db.prepare('UPDATE assets SET path=?, thumbnail_path=? WHERE id=?')
  const updateThumbnail = db.prepare('UPDATE thumbnails SET path=? WHERE asset_id=? AND size_key=?')
  let changed = 0

  db.exec('BEGIN IMMEDIATE')
  try {
    for (const asset of assets) {
      const expectedOriginal = join(originals, managedName(asset.path || `${asset.id}.${asset.extension}`))
      const medium = mediumById.get(asset.id)
      const thumbnail = medium?.path ?? asset.thumbnail_path
      const expectedThumbnail = thumbnail ? join(thumbnails, thumbnailPrefix(asset.id), managedName(thumbnail)) : null
      if (asset.path !== expectedOriginal || asset.thumbnail_path !== expectedThumbnail) {
        updateAsset.run(expectedOriginal, expectedThumbnail, asset.id)
        changed += 1
      }
    }
    for (const thumbnail of thumbnailRows) {
      const expected = join(thumbnails, thumbnailPrefix(thumbnail.asset_id), managedName(thumbnail.path))
      if (thumbnail.path !== expected) updateThumbnail.run(expected, thumbnail.asset_id, thumbnail.size_key)
    }
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
  return changed
}

function uniqueBackupDirectory(parent: string, mode: LibraryBackupMode, now: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0')
  const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`
  const base = join(parent, `Muse Library ${mode === 'full' ? '完整备份' : '新增备份'} ${stamp}`)
  if (!existsSync(base)) return base
  for (let index = 2; index < 1000; index += 1) {
    const candidate = `${base} (${index})`
    if (!existsSync(candidate)) return candidate
  }
  throw new Error('无法创建唯一的备份文件夹')
}

function count(db: DatabaseSync, table: 'assets' | 'folders' | 'tags' | 'smart_collections'): number {
  return Number((db.prepare(`SELECT COUNT(*) AS value FROM ${table}`).get() as unknown as { value: number }).value)
}

async function directoryBytes(root: string): Promise<number> {
  const entries = await readdir(root, { withFileTypes: true })
  let total = 0
  for (const entry of entries) {
    const path = join(root, entry.name)
    total += entry.isDirectory() ? await directoryBytes(path) : (await stat(path)).size
  }
  return total
}

function isWithin(root: string, candidate: string): boolean {
  const value = relative(resolve(root), resolve(candidate))
  return value === '' || (!value.startsWith(`..${sep}`) && value !== '..' && !isAbsolute(value))
}

function tableExists(db: DatabaseSync, table: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table))
}

function requireMergeTables(db: DatabaseSync): void {
  const required = ['assets', 'thumbnails', 'folders', 'asset_folders', 'tags', 'asset_tags']
  const missing = required.filter((table) => !tableExists(db, table))
  if (missing.length) throw new Error(`所选 Library 版本不兼容：缺少 ${missing.join('、')}`)
}

function nonempty(path: string): boolean {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  return !!stat?.isFile() && stat.size > 0
}

function mergeNotes(current: string, incoming: string): string {
  if (!incoming.trim() || current.includes(incoming) || incoming.length > 4000) return current
  if (!current.trim() || incoming.includes(current)) return incoming
  const combined = `${current}\n${incoming}`
  return combined.length <= 4000 ? combined : current
}

function tableColumns(db: DatabaseSync, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as unknown as Array<{ name: string }>).map((row) => row.name)
}

function insertRow(
  db: DatabaseSync,
  table: string,
  source: SqlRow,
  overrides: SqlRow = {},
  conflict: 'IGNORE' | 'REPLACE' | 'ABORT' = 'IGNORE'
): void {
  if (!tableExists(db, table)) return
  const data: SqlRow = { ...source, ...overrides }
  const columns = tableColumns(db, table).filter((column) => Object.hasOwn(data, column))
  if (!columns.length) return
  const values = columns.map((column) => data[column] ?? null)
  db.prepare(`INSERT OR ${conflict} INTO ${table} (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`).run(...values)
}

function mergeFolders(source: DatabaseSync, target: DatabaseSync): { map: Map<string, string>; added: number } {
  const rows = source.prepare('SELECT * FROM folders ORDER BY position,created_at,id').all() as unknown as SqlRow[]
  const map = new Map<string, string>()
  const pending = [...rows]
  let added = 0
  while (pending.length) {
    let progressed = false
    for (let index = pending.length - 1; index >= 0; index -= 1) {
      const row = pending[index]!, sourceId = String(row.id)
      const sourceParent = row.parent_id == null ? null : String(row.parent_id)
      if (sourceParent && !map.has(sourceParent)) continue
      const parentId = sourceParent ? map.get(sourceParent)! : null
      const existing = target.prepare('SELECT id FROM folders WHERE parent_id IS ? AND name=? COLLATE NOCASE LIMIT 1')
        .get(parentId, row.name ?? '') as unknown as { id: string } | undefined
      if (existing) map.set(sourceId, existing.id)
      else {
        const collision = target.prepare('SELECT 1 FROM folders WHERE id=?').get(sourceId)
        const targetId = collision ? nanoid(12) : sourceId
        insertRow(target, 'folders', row, { id: targetId, parent_id: parentId }, 'ABORT')
        map.set(sourceId, targetId)
        added += 1
      }
      pending.splice(index, 1)
      progressed = true
    }
    if (!progressed) throw new Error('来源 Library 的文件夹层级无法解析')
  }
  return { map, added }
}

function mergeTags(source: DatabaseSync, target: DatabaseSync): { map: Map<string, string>; added: number } {
  const rows = source.prepare('SELECT * FROM tags ORDER BY created_at,id').all() as unknown as SqlRow[]
  const map = new Map<string, string>()
  let added = 0
  for (const row of rows) {
    const sourceId = String(row.id)
    const existing = target.prepare('SELECT id FROM tags WHERE name=? COLLATE NOCASE LIMIT 1').get(row.name ?? '') as unknown as { id: string } | undefined
    if (existing) map.set(sourceId, existing.id)
    else {
      const collision = target.prepare('SELECT 1 FROM tags WHERE id=?').get(sourceId)
      const targetId = collision ? nanoid(12) : sourceId
      insertRow(target, 'tags', row, { id: targetId }, 'ABORT')
      map.set(sourceId, targetId)
      added += 1
    }
  }
  return { map, added }
}

function mergeAssetRelations(
  source: DatabaseSync,
  target: DatabaseSync,
  sourceId: string,
  targetId: string,
  folderMap: Map<string, string>,
  tagMap: Map<string, string>
): void {
  for (const row of source.prepare('SELECT * FROM asset_folders WHERE asset_id=?').all(sourceId) as unknown as SqlRow[]) {
    const folderId = folderMap.get(String(row.folder_id))
    if (folderId) insertRow(target, 'asset_folders', row, { asset_id: targetId, folder_id: folderId }, 'IGNORE')
  }
  for (const row of source.prepare('SELECT * FROM asset_tags WHERE asset_id=?').all(sourceId) as unknown as SqlRow[]) {
    const tagId = tagMap.get(String(row.tag_id))
    if (tagId) insertRow(target, 'asset_tags', row, { asset_id: targetId, tag_id: tagId }, 'IGNORE')
  }

  mergeSingleton(source, target, 'ai_metadata', sourceId, targetId, 'updated_at')
  mergeSingleton(source, target, 'asset_ai_analysis', sourceId, targetId, 'updated_at')
  mergeSingleton(source, target, 'asset_color_analysis', sourceId, targetId, 'analyzed_at')
  mergeSingleton(source, target, 'asset_perceptual_hashes', sourceId, targetId, 'updated_at')

  copyAssetRows(source, target, 'asset_colors', sourceId, targetId)
  copyAssetRows(source, target, 'asset_embeddings', sourceId, targetId)
  copyAssetRows(source, target, 'asset_ai_overrides', sourceId, targetId, 'REPLACE')
  copyAssetRows(source, target, 'asset_ai_terms', sourceId, targetId, 'IGNORE', true)
  mergeAssetSources(source, target, sourceId, targetId)
}

function mergeAssetSources(source: DatabaseSync, target: DatabaseSync, sourceId: string, targetId: string): void {
  if (!tableExists(source, 'asset_sources') || !tableExists(target, 'asset_sources')) return
  for (const row of source.prepare('SELECT * FROM asset_sources WHERE asset_id=?').all(sourceId) as unknown as SqlRow[]) {
    const page = String(row.page_url_normalized), image = String(row.image_url_normalized)
    if (target.prepare('SELECT 1 FROM asset_sources WHERE asset_id=? AND page_url_normalized=? AND image_url_normalized=?').get(targetId, page, image)) continue
    const sourceRowId = String(row.id)
    const id = target.prepare('SELECT 1 FROM asset_sources WHERE id=?').get(sourceRowId) ? nanoid(16) : sourceRowId
    const signature = createHash('sha256').update(`${targetId}\0${page}\0${image}`).digest('hex')
    insertRow(target, 'asset_sources', row, { id, asset_id: targetId, source_signature: signature }, 'IGNORE')
  }
}

function mergeSingleton(source: DatabaseSync, target: DatabaseSync, table: string, sourceId: string, targetId: string, timestamp: string): void {
  if (!tableExists(source, table) || !tableExists(target, table)) return
  const row = source.prepare(`SELECT * FROM ${table} WHERE asset_id=?`).get(sourceId) as unknown as SqlRow | undefined
  if (!row) return
  const current = target.prepare(`SELECT * FROM ${table} WHERE asset_id=?`).get(targetId) as unknown as SqlRow | undefined
  if (!current || String(row[timestamp] ?? '') > String(current[timestamp] ?? '')) insertRow(target, table, row, { asset_id: targetId }, 'REPLACE')
}

function copyAssetRows(
  source: DatabaseSync,
  target: DatabaseSync,
  table: string,
  sourceId: string,
  targetId: string,
  conflict: 'IGNORE' | 'REPLACE' = 'IGNORE',
  renewId = false
): void {
  if (!tableExists(source, table) || !tableExists(target, table)) return
  for (const row of source.prepare(`SELECT * FROM ${table} WHERE asset_id=?`).all(sourceId) as unknown as SqlRow[]) {
    const overrides: SqlRow = { asset_id: targetId }
    if (renewId && Object.hasOwn(row, 'id')) {
      const sourceRowId = String(row.id)
      overrides.id = target.prepare(`SELECT 1 FROM ${table} WHERE id=?`).get(sourceRowId) ? nanoid(18) : sourceRowId
    }
    insertRow(target, table, row, overrides, conflict)
  }
}

function mergeSmartCollections(source: DatabaseSync, target: DatabaseSync, folderMap: Map<string, string>, tagMap: Map<string, string>): void {
  if (!tableExists(source, 'smart_collections') || !tableExists(source, 'smart_collection_rules')) return
  const collections = source.prepare('SELECT * FROM smart_collections ORDER BY sort_order,created_at,id').all() as unknown as SqlRow[]
  for (const collection of collections) {
    const sourceId = String(collection.id)
    if (target.prepare('SELECT 1 FROM smart_collections WHERE name=? COLLATE NOCASE').get(collection.name ?? '')) continue
    const targetId = target.prepare('SELECT 1 FROM smart_collections WHERE id=?').get(sourceId) ? nanoid(14) : sourceId
    insertRow(target, 'smart_collections', collection, { id: targetId }, 'ABORT')
    const rules = source.prepare('SELECT * FROM smart_collection_rules WHERE smart_collection_id=? ORDER BY sort_order,id').all(sourceId) as unknown as SqlRow[]
    for (const rule of rules) {
      let value = rule.value_json
      try {
        const parsed: unknown = JSON.parse(String(value))
        if (rule.field === 'folder' && typeof parsed === 'string') value = JSON.stringify(folderMap.get(parsed) ?? parsed)
        if (rule.field === 'tag' && typeof parsed === 'string') value = JSON.stringify(tagMap.get(parsed) ?? parsed)
      } catch { /* Existing validation will surface malformed rules when opened. */ }
      const sourceRuleId = String(rule.id)
      const ruleId = target.prepare('SELECT 1 FROM smart_collection_rules WHERE id=?').get(sourceRuleId) ? nanoid(10) : sourceRuleId
      insertRow(target, 'smart_collection_rules', rule, { id: ruleId, smart_collection_id: targetId, value_json: value ?? 'null' }, 'ABORT')
    }
  }
}

function rebuildFts(db: DatabaseSync, assetIds?: string[]): void {
  const sql = `INSERT INTO assets_fts(asset_id,filename,description,tags,folders)
    SELECT a.id,a.filename,COALESCE(aia.description,''),
      COALESCE((SELECT group_concat(t.name,' ') FROM asset_tags at JOIN tags t ON t.id=at.tag_id WHERE at.asset_id=a.id),''),
      COALESCE((SELECT group_concat(f.name,' ') FROM asset_folders af JOIN folders f ON f.id=af.folder_id WHERE af.asset_id=a.id),'')
    FROM assets a LEFT JOIN asset_ai_analysis aia ON aia.asset_id=a.id`
  if (!assetIds) {
    db.exec(sql) // The fresh increment has an empty index.
    return
  }
  const remove = db.prepare('DELETE FROM assets_fts WHERE asset_id=?')
  const insert = db.prepare(sql + ' WHERE a.id=?')
  for (const id of assetIds) { remove.run(id); insert.run(id) }
}
