import { statSync } from 'node:fs'
import { lstat, readdir, realpath, stat, unlink } from 'node:fs/promises'
import { join, relative, resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { DatabaseCompactResult, LibraryHealthReport, OrphanCleanupResult } from '@shared/types/domain'
import { MuseError } from '../../errors'
import { isWithin, type LibraryDirectories } from '../filesystem/LibraryPaths'
import { withLibraryFileLock } from '../filesystem/libraryFileLock'

interface ThumbnailFile { path: string; bytes: number }

export class LibraryHealthService {
  constructor(
    private readonly db: DatabaseSync,
    private readonly library: LibraryDirectories
  ) {}

  async inspect(): Promise<LibraryHealthReport> {
    return withLibraryFileLock(this.library, () => this.inspectFiles())
  }

  private async inspectFiles(): Promise<LibraryHealthReport> {
    const originals = this.db.prepare(`
      SELECT a.id AS assetId, a.filename, a.path, aia.status AS aiStatus
      FROM assets a LEFT JOIN asset_ai_analysis aia ON aia.asset_id = a.id
      WHERE a.deleted_at IS NULL ORDER BY a.id
    `).all() as Array<{ assetId: string; filename: string; path: string; aiStatus: string | null }>
    const missingOriginals: LibraryHealthReport['missingOriginals'] = []
    let missingOriginalCount = 0
    for (let offset = 0; offset < originals.length; offset += 64) {
      const missing = await Promise.all(originals.slice(offset, offset + 64).map(async ({ assetId, filename, path }) => {
        const file = isWithin(this.library.originals, path) ? await stat(path).catch(ignoreMissing) : undefined
        return file?.isFile() ? null : { assetId, filename }
      }))
      for (const asset of missing) {
        if (!asset) continue
        missingOriginalCount += 1
        if (missingOriginals.length < 20) missingOriginals.push(asset)
      }
    }
    const root = await this.thumbnailRoot()
    const orphans = root ? await this.orphanThumbnails(root) : []
    const pages = this.db.prepare('PRAGMA freelist_count').get()?.freelist_count
    const pageSize = this.db.prepare('PRAGMA page_size').get()?.page_size
    return {
      totalAssets: originals.length, missingOriginals, missingOriginalCount,
      orphanThumbnailCount: orphans.length,
      orphanThumbnailBytes: orphans.reduce((bytes, file) => bytes + file.bytes, 0),
      databaseBytes: this.databaseBytes(),
      reclaimableDbBytes: Number(pages) * Number(pageSize),
      unanalyzedAiCount: originals.filter(({ aiStatus }) => aiStatus !== 'completed').length,
      checkedAt: new Date().toISOString()
    }
  }

  async cleanupOrphanThumbnails(): Promise<OrphanCleanupResult> {
    return withLibraryFileLock(this.library, async () => {
      const result: OrphanCleanupResult = { removedCount: 0, freedBytes: 0 }
      const root = await this.thumbnailRoot()
      if (!root) return result
      for (const { path } of await this.orphanThumbnails(root)) {
        if (!isWithin(this.library.thumbnails, path)) continue
        try {
          const canonicalPath = await realpath(path)
          if (!isWithin(root, canonicalPath) || normalizedPath(canonicalPath) !== normalizedPath(join(root, relative(this.library.thumbnails, path)))) continue
          const file = await lstat(canonicalPath)
          if (!file.isFile()) continue
          await unlink(canonicalPath)
          result.removedCount += 1
          result.freedBytes += file.size
        } catch (error) { ignoreMissing(error) }
      }
      return result
    })
  }

  async compactDatabase(): Promise<DatabaseCompactResult> {
    return withLibraryFileLock(this.library, () => this.compact())
  }

  private compact(): DatabaseCompactResult {
    const beforeBytes = this.databaseBytes()
    const checkpoint = this.db.prepare('PRAGMA wal_checkpoint(TRUNCATE)')
    if (checkpoint.get()?.busy) throw new MuseError('LIBRARY_BUSY', '数据库正在使用，请稍后重试')
    this.db.exec('PRAGMA optimize; VACUUM;')
    // VACUUM writes the rebuilt database to WAL before checkpointing it.
    checkpoint.get()
    const afterBytes = this.databaseBytes()
    return { beforeBytes, afterBytes, freedBytes: Math.max(0, beforeBytes - afterBytes) }
  }

  private databaseBytes(): number {
    return ['', '-wal', '-shm'].reduce((bytes, suffix) =>
      bytes + (statSync(this.library.database + suffix, { throwIfNoEntry: false })?.size ?? 0), 0)
  }

  private async thumbnailRoot(): Promise<string | undefined> {
    const [libraryRoot, thumbnailRoot] = await Promise.all([
      realpath(this.library.root), realpath(this.library.thumbnails).catch(ignoreMissing)
    ])
    if (!thumbnailRoot || !isWithin(libraryRoot, thumbnailRoot)) return undefined
    const expected = join(libraryRoot, relative(this.library.root, this.library.thumbnails))
    return normalizedPath(thumbnailRoot) === normalizedPath(expected) ? thumbnailRoot : undefined
  }

  private async orphanThumbnails(root: string): Promise<ThumbnailFile[]> {
    // Keep the thumbnails of assets in the trash so they can be restored.
    const rows = this.db.prepare('SELECT path FROM thumbnails UNION SELECT thumbnail_path AS path FROM assets WHERE thumbnail_path IS NOT NULL')
      .all() as Array<{ path: string }>
    const references = new Set(rows.map(({ path }) => normalizedPath(path)))
    for (let offset = 0; offset < rows.length; offset += 64) {
      const realReferences = await Promise.all(rows.slice(offset, offset + 64).map(({ path }) => realpath(path).catch(ignoreMissing)))
      for (const path of realReferences) {
        if (path && isWithin(root, path)) references.add(normalizedPath(path))
      }
    }
    const orphans: ThumbnailFile[] = []
    const scan = async (directory: string): Promise<void> => {
      const entries = await readdir(directory, { withFileTypes: true }).catch(ignoreMissing)
      for (const entry of entries ?? []) {
        const path = join(directory, entry.name)
        if (entry.isDirectory()) await scan(path)
        else if (entry.isFile() && !references.has(normalizedPath(path))
          && !references.has(normalizedPath(join(root, relative(this.library.thumbnails, path))))) {
          const file = await lstat(path).catch(ignoreMissing)
          if (file?.isFile()) orphans.push({ path, bytes: file.size })
        }
      }
    }
    await scan(this.library.thumbnails)
    return orphans
  }
}

function ignoreMissing(error: unknown): undefined {
  const code = (error as NodeJS.ErrnoException).code
  if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error
  return undefined
}

function normalizedPath(path: string): string {
  const absolute = resolve(path)
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute
}
