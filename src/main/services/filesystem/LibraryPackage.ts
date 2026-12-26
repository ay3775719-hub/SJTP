import { existsSync, readFileSync, statSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { LibraryBackupMode } from '@shared/types/domain'

export const MANIFEST_NAME = 'muse-library.json'
export const PACKAGE_KEY = 'library.packageMeta.v1'
export type LibraryPurpose = 'open' | 'merge' | 'reference'
export interface PackageMeta {
  formatVersion: 2
  kind: 'full-backup' | 'incremental-backup'
  mode: LibraryBackupMode
  backupId: string
  sourceLibraryId: string
  chainId: string
  parentBackupId: string | null
  createdAt: string
  complete: true
}

export interface LibraryManifest extends PackageMeta {
  appVersion: string
  assetCount: number
  folderCount: number
  tagCount: number
  smartCollectionCount: number
  missingCount: number
}

type Manifest = Partial<Omit<LibraryManifest, 'formatVersion' | 'complete'>> & {
  formatVersion: number
  complete?: boolean
}
interface Inspection {
  kind: 'library' | PackageMeta['kind'] | 'incomplete' | 'invalid'
  databasePath: string
  manifest: Manifest | null
  message: string
}

function incremental(value: Manifest | null): boolean {
  return value?.kind === 'incremental-backup' || value?.mode === 'incremental'
}

export function inspectLibraryPackage(root: string): Inspection {
  root = resolve(root)
  const legacy = join(root, 'muse.sqlite3')
  const databasePath = existsSync(legacy) ? legacy : join(root, 'muse.db')
  let manifest: Manifest | null = null
  const result = (kind: Inspection['kind'], message = ''): Inspection => ({ kind, databasePath, manifest, message })
  const incomplete = () => result('incomplete', '这份备份尚未完成，请选择已完成的备份。')
  if (/\.partial/i.test(basename(root))) return incomplete()
  let db: DatabaseSync | undefined
  try {
    const file = join(root, MANIFEST_NAME)
    if (existsSync(file)) manifest = JSON.parse(readFileSync(file, 'utf8'))
    if (manifest?.complete === false) return incomplete()
    if (!existsSync(databasePath)) return result('invalid', '所选文件夹不是 Muse Library，缺少 muse.db')
    if (!statSync(join(root, 'originals'), { throwIfNoEntry: false })?.isDirectory()) {
      return result('invalid', '所选 Library 缺少 originals 原图文件夹')
    }
    db = new DatabaseSync(databasePath, { readOnly: true })
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name))
    if (!['assets', 'folders', 'asset_folders'].every(table => tables.has(table))) {
      return result('invalid', 'Muse Library 数据库结构不完整')
    }
    const row = tables.has('settings') && db.prepare('SELECT value FROM settings WHERE key=?').get(PACKAGE_KEY)
    const meta: Manifest | null = row ? JSON.parse(String(row.value)) : null
    if (meta?.complete === false) return incomplete()
    const isIncrement = incremental(manifest) || incremental(meta)
    if (meta) manifest = { ...manifest, ...meta }
    if (isIncrement) return result('incremental-backup', '这是新增素材备份，请在目标库中使用「合并另一份 Library」。')
    if (!manifest) return result('library')
    if (manifest.formatVersion === 1 && (!manifest.mode || manifest.mode === 'full')) return result('full-backup')
    if (manifest.formatVersion === 2 && manifest.complete && manifest.kind === 'full-backup' && manifest.mode === 'full') {
      return result('full-backup')
    }
    return result('invalid', '无法识别这份备份的版本或类型')
  } catch {
    return result('invalid', 'Muse Library 数据库或备份清单无法读取')
  } finally { db?.close() }
}

export function validateExistingLibrary(root: string): { valid: true; databasePath: string } | { valid: false; message: string } {
  const info = inspectLibraryPackage(root)
  return info.kind === 'library' || info.kind === 'full-backup'
    ? { valid: true, databasePath: info.databasePath } : { valid: false, message: info.message }
}

export async function findExistingLibraries(selectedFolder: string, { purpose = 'open' }: { purpose?: LibraryPurpose } = {}) {
  const queue = [{ path: resolve(selectedFolder), depth: 0 }]
  const paths: string[] = []
  let truncated = false
  for (let index = 0; index < queue.length; index++) {
    const { path, depth } = queue[index]!
    const { kind } = inspectLibraryPackage(path)
    if (kind === 'library' || kind === 'full-backup' || (purpose === 'merge' && kind === 'incremental-backup')) paths.push(path)
    // Never descend into a recognized package, including an unfinished or excluded one.
    if (kind !== 'invalid' || depth >= 6) continue
    let entries
    try { entries = await readdir(path, { withFileTypes: true }) }
    catch { continue }
    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
      if (!entry.isDirectory() || /\.partial/i.test(entry.name)) continue
      if (queue.length >= 2000) { truncated = true; break }
      queue.push({ path: join(path, entry.name), depth: depth + 1 })
    }
  }
  return { paths, truncated }
}
