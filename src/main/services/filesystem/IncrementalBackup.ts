import { constants } from 'node:fs'
import { copyFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { managedName, thumbnailPrefix, type LibraryDirectories } from './LibraryPaths'
import type { Original } from './BackupHistory'

function copyRows(db: DatabaseSync, table: string, condition: string): void {
  const columns = (schema: string) => db.prepare(`PRAGMA ${schema}.table_info(${table})`).all().map(row => String(row.name))
  const source = new Set(columns('source'))
  const common = columns('main').filter(name => source.has(name)).map(name => `"${name.replaceAll('"', '""')}"`).join(',')
  if (common) db.exec(`INSERT INTO main.${table} (${common}) SELECT ${common} FROM source.${table} WHERE ${condition}`)
}

// Start with a fresh schema. Only selected assets, their relations and folder ancestors cross the boundary.
export async function exportIncrement(db: DatabaseSync, library: LibraryDirectories, destination: string, pending: Original[]) {
  db.prepare('ATTACH DATABASE ? AS source').run(library.database)
  db.exec('CREATE TEMP TABLE selected(id TEXT PRIMARY KEY, hash TEXT NOT NULL); BEGIN')
  const select = db.prepare('INSERT INTO selected(id,hash) VALUES (?,?)')
  for (const row of pending) select.run(row.id, row.hash)
  copyRows(db, 'assets', 'deleted_at IS NULL AND (id,hash) IN (SELECT id,hash FROM selected)')
  if (db.prepare('SELECT COUNT(*) AS n FROM assets').get()?.n !== pending.length) throw new Error('备份期间素材发生变化，请重试')
  copyRows(db, 'folders', `id IN (
    WITH RECURSIVE needed(id) AS (
      SELECT folder_id FROM source.asset_folders WHERE asset_id IN (SELECT id FROM selected)
      UNION
      SELECT f.parent_id FROM source.folders f JOIN needed n ON n.id=f.id WHERE f.parent_id IS NOT NULL
    ) SELECT id FROM needed)`)
  copyRows(db, 'tags', 'id IN (SELECT tag_id FROM source.asset_tags WHERE asset_id IN (SELECT id FROM selected))')
  for (const table of ['thumbnails', 'asset_folders', 'asset_tags', 'ai_metadata', 'asset_colors',
    'asset_ai_analysis', 'asset_ai_terms', 'asset_ai_overrides', 'asset_color_analysis',
    'asset_embeddings', 'asset_perceptual_hashes', 'asset_sources']) {
    copyRows(db, table, 'asset_id IN (SELECT id FROM selected)')
  }
  db.exec(`
    UPDATE asset_ai_analysis SET status='not_analyzed',started_at=NULL WHERE status IN ('queued','analyzing');
    UPDATE asset_embeddings SET status='not_generated' WHERE status IN ('queued','generating');
    UPDATE asset_perceptual_hashes SET status='stale' WHERE status='pending';
    UPDATE ai_metadata SET semantic_embedding_status='disabled' WHERE semantic_embedding_status IN ('pending','processing');
    UPDATE ai_metadata SET visual_embedding_status='disabled' WHERE visual_embedding_status IN ('pending','processing');
    COMMIT; DETACH DATABASE source;
  `)

  const originals = join(destination, 'originals')
  await mkdir(originals)
  for (const row of pending) {
    const name = managedName(row.path)
    await copyFile(join(library.originals, name), join(originals, name), constants.COPYFILE_EXCL)
  }
  await copyThumbnails(db, library.thumbnails, join(destination, 'thumbnails'))
}

async function copyThumbnails(db: DatabaseSync, source: string, destination: string): Promise<void> {
  await mkdir(destination)
  type Preview = { asset_id: string; size_key: string | null; path: string }
  const plan = new Map<string, { prefix: string; name: string; rows: Preview[] }>()
  const previews = db.prepare(`SELECT asset_id,size_key,path FROM thumbnails UNION ALL
    SELECT id,NULL,thumbnail_path FROM assets WHERE thumbnail_path IS NOT NULL`).all() as unknown as Preview[]
  for (const row of previews) {
    const prefix = thumbnailPrefix(row.asset_id)
    const name = managedName(row.path)
    const key = `${prefix}/${name}`.toLowerCase()
    const entry = plan.get(key) ?? { prefix, name, rows: [] }
    entry.rows.push(row)
    plan.set(key, entry)
  }
  const remove = db.prepare('DELETE FROM thumbnails WHERE asset_id=? AND size_key=?')
  const update = db.prepare('UPDATE assets SET thumbnail_path=? WHERE id=?')
  for (const { prefix, name, rows } of plan.values()) {
    const path = join(destination, prefix, name)
    await mkdir(join(destination, prefix), { recursive: true })
    try {
      await copyFile(join(source, prefix, name), path, constants.COPYFILE_EXCL)
      for (const row of rows) if (!row.size_key && managedName(row.path) !== name) update.run(name, row.asset_id)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      for (const row of rows) {
        if (row.size_key) remove.run(row.asset_id, row.size_key)
        else update.run(null, row.asset_id)
      }
    }
  }
}
