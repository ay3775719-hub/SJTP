import type { DatabaseSync } from 'node:sqlite'
import { nanoid } from 'nanoid'
import type { Folder } from '@shared/types/domain'

interface FolderRow { id: string; name: string; parent_id: string | null; created_at: string; asset_count: number }

export class FolderRepository {
  constructor(private readonly db: DatabaseSync) {}

  list(): Folder[] {
    const rows = this.db.prepare(`
      WITH RECURSIVE subtree(root_id, id) AS (
        SELECT id, id FROM folders
        UNION
        SELECT s.root_id, child.id FROM subtree s JOIN folders child ON child.parent_id = s.id
      )
      SELECT f.id, f.name, f.parent_id, f.created_at,
        COUNT(DISTINCT CASE WHEN a.deleted_at IS NULL THEN af.asset_id END) AS asset_count
      FROM folders f
      JOIN subtree s ON s.root_id = f.id
      LEFT JOIN asset_folders af ON af.folder_id = s.id
      LEFT JOIN assets a ON a.id = af.asset_id
      GROUP BY f.id
      ORDER BY f.position, f.created_at
    `).all() as unknown as FolderRow[]
    return rows.map((row) => ({ id: row.id, name: row.name, parentId: row.parent_id, createdAt: row.created_at, assetCount: row.asset_count }))
  }

  create(name: string, parentId: string | null = null): Folder {
    if (parentId !== null && !this.db.prepare('SELECT 1 FROM folders WHERE id = ?').get(parentId)) {
      throw new Error('Parent folder not found')
    }
    const id = nanoid(12)
    const now = new Date().toISOString()
    const position = (this.db.prepare('SELECT COALESCE(MAX(position), -1) + 1 AS next FROM folders WHERE parent_id IS ?').get(parentId) as unknown as { next: number }).next
    this.db.prepare('INSERT INTO folders (id, name, parent_id, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, name, parentId, position, now, now)
    return { id, name, parentId, createdAt: now, assetCount: 0 }
  }

  // Keep the generated folder and its memberships intact when its destination changes.
  moveInTransaction(id: string, parentId: string | null): void {
    const folder = this.db.prepare('SELECT name, parent_id FROM folders WHERE id=?').get(id)
    if (!folder || folder.parent_id === parentId) return
    if (parentId && this.db.prepare(`
      WITH RECURSIVE subtree(id) AS (
        SELECT ? UNION SELECT f.id FROM folders f JOIN subtree s ON f.parent_id=s.id
      ) SELECT 1 FROM subtree WHERE id=?
    `).get(id, parentId)) throw Error('不能将自动子文件夹移入自身或下级文件夹')
    const taken = this.db.prepare('SELECT 1 FROM folders WHERE parent_id IS ? AND name=?')
    const base = String(folder.name)
    let name = base, suffix = 2
    while (taken.get(parentId, name)) name = base.slice(0, 110) + ' (' + suffix++ + ')'
    this.db.prepare(`UPDATE folders SET parent_id=?, name=?, updated_at=?,
      position=(SELECT COALESCE(MAX(position), -1)+1 FROM folders WHERE parent_id IS ?) WHERE id=?`)
      .run(parentId, name, new Date().toISOString(), parentId, id)
  }

  rename(id: string, name: string): Folder {
    this.db.prepare("UPDATE folders SET name = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?").run(name, id)
    const folder = this.list().find((item) => item.id === id)
    if (!folder) throw new Error('Folder not found')
    return folder
  }

  remove(id: string): void {
    this.db.prepare('DELETE FROM folders WHERE id = ?').run(id)
  }
}
