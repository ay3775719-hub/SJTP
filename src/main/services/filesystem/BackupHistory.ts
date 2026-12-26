import { createHash } from 'node:crypto'
import { lstat, readdir } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { nanoid } from 'nanoid'
import type { LibraryBackupInfo } from '@shared/types/domain'
import { runTransaction } from '../../database/transaction'
import { MuseError } from '../../errors'
import { inspectLibraryPackage, PACKAGE_KEY, type PackageMeta } from './LibraryPackage'
import { managedName } from './LibraryPaths'

const IDENTITY = 'library.identity.v1'
const LEGACY = 'library.backupCheckpoint.v1'

interface Item { id: string; hash: string }
export interface Original extends Item { path: string; size: number }
interface Run {
  backupId: string
  chainId: string
  parentBackupId: string | null
  mode: 'full' | 'incremental' | 'reference'
  path: string
  createdAt: string
  items: Item[]
  missingCount: number
}

function setting(db: DatabaseSync, key: string): Record<string, unknown> | undefined {
  const row = db.prepare('SELECT value FROM settings WHERE key=?').get(key)
  if (row) {
    try { return JSON.parse(String(row.value)) } catch { /* Ignore invalid legacy settings. */ }
  }
}

function put(db: DatabaseSync, key: string, value: object): void {
  db.prepare('INSERT OR REPLACE INTO settings(key,value,updated_at) VALUES (?,?,?)')
    .run(key, JSON.stringify(value), new Date().toISOString())
}

export function markPackage(db: DatabaseSync, meta: PackageMeta): void {
  db.exec('PRAGMA secure_delete=ON; DELETE FROM backup_items; DELETE FROM backup_runs; DELETE FROM backup_targets')
  db.prepare('DELETE FROM settings WHERE key=?').run(LEGACY)
  if (meta.mode === 'full') put(db, IDENTITY, { libraryId: meta.sourceLibraryId })
  put(db, PACKAGE_KEY, meta)
}

function targetKey(path: string): string {
  const key = resolve(path)
  return process.platform === 'win32' ? key.toLowerCase() : key
}

// Never trust the absolute path stored on another computer. Bound concurrent stats on large drives.
export async function inventory(db: DatabaseSync, root: string) {
  const rows = db.prepare('SELECT id,hash,path FROM assets WHERE deleted_at IS NULL').all() as unknown as Original[]
  const items: Original[] = []
  for (let offset = 0; offset < rows.length; offset += 64) {
    const batch = rows.slice(offset, offset + 64)
    const sizes = await Promise.all(batch.map(async row => {
      try {
        const file = await lstat(join(root, 'originals', managedName(row.path)))
        return file.isFile() ? file.size : 0
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0
        throw error
      }
    }))
    batch.forEach((row, i) => { if (sizes[i]) items.push({ ...row, size: sizes[i]! }) })
  }
  return { items, missingCount: rows.length - items.length }
}

async function readRun(path: string, sourceId: string, current: () => Promise<Set<string>>, reference = false): Promise<Run | null> {
  const { kind, manifest, databasePath } = inspectLibraryPackage(path)
  if (reference ? kind !== 'library' && kind !== 'full-backup' : kind !== 'full-backup' && kind !== 'incremental-backup') return null
  const legacy = manifest?.formatVersion === 1 && kind === 'full-backup' && !manifest.sourceLibraryId
  if (!reference && !legacy && (manifest?.formatVersion !== 2 || !manifest.complete ||
      manifest.sourceLibraryId !== sourceId || !manifest.backupId || !manifest.chainId)) return null
  if (!reference && !Number.isFinite(Date.parse(manifest?.createdAt ?? ''))) return null
  const db = new DatabaseSync(databasePath, { readOnly: true })
  try {
    const { items, missingCount } = await inventory(db, path)
    if (!reference && legacy) {
      const hashes = await current()
      if (!items.some(item => hashes.has(item.hash))) return null
    }
    const createdAt = manifest?.createdAt ?? new Date().toISOString()
    const backupId = manifest?.backupId ?? createHash('sha256').update(targetKey(path) + (manifest?.createdAt ?? '')).digest('hex').slice(0, 24)
    return {
      backupId, path, items: items.map(({ id, hash }) => ({ id, hash })), missingCount: manifest?.missingCount ?? missingCount, createdAt,
      mode: reference ? 'reference' : kind === 'full-backup' ? 'full' : 'incremental',
      chainId: manifest?.chainId ?? backupId, parentBackupId: manifest?.parentBackupId ?? null
    }
  } finally { db.close() }
}

export async function scanTarget(db: DatabaseSync, root: string, parent: string, referencePath?: string, active?: Original[]) {
  const identity = setting(db, IDENTITY)?.libraryId
  // Persist a new identity only with the first successful export. Cancelling the picker changes nothing.
  const sourceId = typeof identity === 'string' && identity ? identity : nanoid(16)
  const key = targetKey(parent)
  const target = db.prepare('SELECT id FROM backup_targets WHERE target_key=? AND source_library_id=?').get(key, sourceId)
  const targetId = target ? String(target.id) : nanoid(16)
  let currentHashes: Set<string> | undefined
  const current = async () => currentHashes ??= new Set((active ?? (await inventory(db, root)).items).map(item => item.hash))
  const runs: Run[] = []
  const entries = await readdir(parent, { withFileTypes: true }).catch(error => {
    if (error.code === 'ENOENT') return []
    throw error
  })
  for (const entry of entries) {
    if (!entry.isDirectory() || /\.partial/i.test(entry.name)) continue
    const path = join(parent, entry.name)
    if (targetKey(path) === targetKey(root)) continue
    const run = await readRun(path, sourceId, current)
    if (run) runs.push(run)
  }
  const saved = db.prepare("SELECT id,package_path,created_at,chain_id FROM backup_runs WHERE target_id=? AND mode='reference'").get(targetId)
  const reference = referencePath || (saved && String(saved.package_path))
  if (reference) {
    const run = targetKey(reference) !== targetKey(root) && await readRun(resolve(reference), sourceId, current, true)
    if (!run && referencePath) throw new MuseError('INVALID_REFERENCE', '请选择其他 Library 或已有完整备份作为参照。')
    if (run) {
      // A reference can itself be a working Library. Later additions to it were never part of the chosen baseline.
      if (saved && !referencePath) {
        const known = new Map(db.prepare('SELECT asset_id,hash FROM backup_items WHERE backup_id=?').all(saved.id!)
          .map(row => [row.asset_id, row.hash]))
        run.items = run.items.filter(item => known.get(item.id) === item.hash)
        run.createdAt = String(saved.created_at)
        run.chainId = String(saved.chain_id)
      }
      runs.push(run)
    }
  }
  // A reference is the starting point even when its timestamp equals or postdates the first increment.
  runs.sort((a, b) => Number(b.mode === 'reference') - Number(a.mode === 'reference') ||
    Date.parse(a.createdAt) - Date.parse(b.createdAt))
  return { parent, key, targetId, sourceId, runs, hasBaseline: !!target || runs.some(run => run.mode !== 'incremental') }
}

type Target = Awaited<ReturnType<typeof scanTarget>>

export function uncovered(items: Original[], runs: Run[]): Original[] {
  // Keep asset identity for unchanged rows and fall back to content after re-imports or ID remapping.
  const byId = new Map<string, string>()
  const hashes = new Set<string>()
  for (const run of runs) {
    for (const item of run.items) {
      byId.set(item.id, item.hash)
      hashes.add(item.hash)
    }
  }
  return items.filter(item => byId.get(item.id) !== item.hash && !hashes.has(item.hash))
}

export function recordBackup(db: DatabaseSync, target: Target, run: Run): void {
  const { parent, key, targetId, sourceId } = target
  const now = new Date().toISOString()
  runTransaction(db, () => {
    if (setting(db, IDENTITY)?.libraryId !== sourceId) put(db, IDENTITY, { libraryId: sourceId })
    db.prepare('DELETE FROM settings WHERE key=?').run(LEGACY)
    db.prepare('DELETE FROM backup_targets WHERE target_key=? AND source_library_id<>?').run(key, sourceId)
    db.prepare(`INSERT INTO backup_targets
      (id,source_library_id,chain_id,target_key,display_name,last_known_path,last_backup_id,last_backup_mode,last_backup_at,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(target_key) DO UPDATE SET
      chain_id=excluded.chain_id,display_name=excluded.display_name,last_known_path=excluded.last_known_path,
      last_backup_id=excluded.last_backup_id,last_backup_mode=excluded.last_backup_mode,
      last_backup_at=excluded.last_backup_at,updated_at=excluded.updated_at`)
      .run(targetId, sourceId, run.chainId, key, basename(parent) || parent, parent, run.backupId, run.mode, run.createdAt, now, now)
    // Keep untouched rows (including their actual completion times) and prune only absent packages.
    const stale = new Set(db.prepare('SELECT id FROM backup_runs WHERE target_id=?').all(targetId).map(row => String(row.id)))
    const insertRun = db.prepare(`INSERT INTO backup_runs
      (id,target_id,parent_backup_id,chain_id,mode,package_path,asset_count,missing_count,created_at,completed_at)
      VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET package_path=excluded.package_path,
      asset_count=excluded.asset_count,missing_count=excluded.missing_count`)
    const insertItem = db.prepare('INSERT INTO backup_items(backup_id,asset_id,hash) VALUES (?,?,?)')
    const used = db.prepare('SELECT 1 FROM backup_runs WHERE id=?')
    const saved = db.prepare('SELECT asset_id,hash FROM backup_items WHERE backup_id=?')
    const removeItem = db.prepare('DELETE FROM backup_items WHERE backup_id=? AND asset_id=?')
    for (const entry of [...target.runs, run]) {
      if (entry.mode === 'reference' && run.mode === 'full') continue
      // A user may have copied the same physical package to several drives.
      let id = entry.backupId
      if (!stale.has(id) && used.get(id)) {
        id = createHash('sha256').update(JSON.stringify([targetId, id, entry.path, entry.mode])).digest('hex')
      }
      const known = new Map<string, string>()
      if (stale.delete(id)) {
        for (const item of saved.iterate(id)) known.set(String(item.asset_id), String(item.hash))
      }
      insertRun.run(id, targetId, entry.parentBackupId, entry.chainId, entry.mode, entry.path, entry.items.length,
        entry.missingCount, entry.createdAt, entry === run ? now : entry.createdAt)
      for (const item of entry.items) {
        if (known.get(item.id) !== item.hash) {
          if (known.has(item.id)) removeItem.run(id, item.id)
          insertItem.run(id, item.id, item.hash)
        }
        known.delete(item.id)
      }
      for (const itemId of known.keys()) removeItem.run(id, itemId)
    }
    const removeRun = db.prepare('DELETE FROM backup_runs WHERE target_id=? AND id=?')
    for (const id of stale) removeRun.run(targetId, id)
  })
}

export async function backupInfo(db: DatabaseSync, root: string): Promise<LibraryBackupInfo> {
  const row = db.prepare('SELECT * FROM backup_targets ORDER BY updated_at DESC, rowid DESC LIMIT 1').get()
  const { items, missingCount } = await inventory(db, root)
  let pending = items
  let last: LibraryBackupInfo['last'] = null
  if (row) {
    last = { targetName: String(row.display_name), mode: row.last_backup_mode as Run['mode'], createdAt: String(row.last_backup_at) }
    const path = String(row.last_known_path)
    if (await lstat(path).then(stat => stat.isDirectory(), () => false)) {
      pending = uncovered(items, (await scanTarget(db, root, path, undefined, items)).runs)
    } else {
      const cached = db.prepare(`SELECT 1 FROM backup_items i JOIN backup_runs r ON r.id=i.backup_id
        WHERE r.target_id=? AND i.hash=? LIMIT 1`)
      pending = items.filter(item => !cached.get(row.id!, item.hash))
    }
  } else {
    // Legacy checkpoints have no destination, so never use them to suppress an export.
    const old = setting(db, LEGACY)
    if (old && (old.mode === 'full' || old.mode === 'incremental' || old.mode === 'reference') && typeof old.createdAt === 'string') {
      last = { targetName: '旧版记录，位置未知', mode: old.mode, createdAt: old.createdAt }
    }
  }
  return { last, pendingCount: pending.length, pendingBytes: pending.reduce((sum, item) => sum + item.size, 0), missingCount }
}
