import type { DatabaseSync } from 'node:sqlite'
import { nanoid } from 'nanoid'
import type { Tag } from '@shared/types/domain'
import { MuseError } from '../../errors'
import { runTransaction } from '../transaction'

interface TagRow { id: string; name: string; type: Tag['type']; asset_count: number }

const TAG_COUNTS_SQL = `
  SELECT t.id, t.name, t.type, COUNT(CASE WHEN a.deleted_at IS NULL THEN a.id END) AS asset_count
  FROM tags t
  LEFT JOIN asset_tags at ON at.tag_id = t.id
  LEFT JOIN assets a ON a.id = at.asset_id
`

const toTag = (row: TagRow): Tag => ({ id: row.id, name: row.name, type: row.type, assetCount: row.asset_count })

export class TagRepository {
  constructor(private readonly db: DatabaseSync) {}

  list(): Tag[] {
    const rows = this.db.prepare(`${TAG_COUNTS_SQL} GROUP BY t.id ORDER BY asset_count DESC, t.name COLLATE NOCASE`).all() as unknown as TagRow[]
    return rows.map(toTag)
  }

  private requireTag(id: string): Tag {
    const row = this.db.prepare(`${TAG_COUNTS_SQL} WHERE t.id = ? GROUP BY t.id`).get(id) as unknown as TagRow | undefined
    if (!row) throw new MuseError('TAG_NOT_FOUND', 'Tag not found')
    return toTag(row)
  }

  create(name: string): Tag {
    const existing = this.db.prepare('SELECT id, name, type FROM tags WHERE name = ? COLLATE NOCASE').get(name) as unknown as Tag | undefined
    if (existing) return existing
    const tag: Tag = { id: nanoid(12), name, type: 'manual', assetCount: 0 }
    this.db.prepare('INSERT INTO tags (id, name, type, created_at) VALUES (?, ?, ?, ?)').run(tag.id, tag.name, tag.type, new Date().toISOString())
    return tag
  }

  rename(id: string, name: string): Tag {
    const trimmed = name.trim()
    return runTransaction(this.db, () => {
      this.requireTag(id)
      const existing = this.db.prepare('SELECT name FROM tags WHERE name = ? COLLATE NOCASE AND id != ?').get(trimmed, id)
      if (existing) throw new MuseError('TAG_NAME_EXISTS', `已存在同名标签“${existing.name}”，可使用合并功能`)
      this.db.prepare('UPDATE tags SET name = ? WHERE id = ?').run(trimmed, id)
      return this.requireTag(id)
    })
  }

  remove(id: string): void {
    this.db.prepare('DELETE FROM tags WHERE id = ?').run(id)
  }

  merge(sourceId: string, targetId: string): Tag {
    if (sourceId === targetId) throw new Error('不能把标签合并到自身')
    return runTransaction(this.db, () => {
      this.requireTag(sourceId)
      this.requireTag(targetId)
      this.db.prepare(`
        INSERT OR IGNORE INTO asset_tags (asset_id, tag_id, confidence, source, created_at)
        SELECT asset_id, ?, confidence, source, created_at FROM asset_tags WHERE tag_id = ?
      `).run(targetId, sourceId)
      this.remove(sourceId)
      return this.requireTag(targetId)
    })
  }

  attach(assetIds: string[], tagId: string): void {
    runTransaction(this.db, () => this.attachInTransaction(assetIds, tagId))
  }

  attachInTransaction(assetIds: string[], tagId: string): void {
    const statement = this.db.prepare(`
      INSERT OR IGNORE INTO asset_tags (asset_id, tag_id, confidence, source, created_at) VALUES (?, ?, NULL, 'manual', ?)
    `)
    const now = new Date().toISOString()
    assetIds.forEach((assetId) => statement.run(assetId, tagId, now))
  }

  detach(assetIds: string[], tagId: string): void {
    const statement = this.db.prepare('DELETE FROM asset_tags WHERE asset_id = ? AND tag_id = ?')
    runTransaction(this.db, () => assetIds.forEach((assetId) => statement.run(assetId, tagId)))
  }
}
