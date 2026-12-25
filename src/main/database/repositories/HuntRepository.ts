import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import { nanoid } from 'nanoid'
import type { HuntTask, HuntGroup, HuntItem, HuntStats, HuntMedia, HuntInput, HuntSubmission } from '@shared/types/domain'
import { platformForUrl, postKeyForUrl } from '../../services/hunt/providers/HuntProvider'
import { huntPlanSchema, huntCreateSchema } from '@shared/schemas/hunt'
import { runTransaction } from '../transaction'

const jsonKeys = new Set(['platforms', 'plan', 'config', 'checkpoint', 'analysis', 'flags'])
type Table = 'hunt_tasks' | 'hunt_groups' | 'hunt_items'
const now = () => new Date().toISOString()

// SQL identifiers come only from repository code. IPC and provider objects are
// projected onto explicit fields before being written.
function columns(values: object): [string, SQLInputValue][] {
  return Object.entries(values)
    .filter(([, v]) => v !== undefined)
    .map(([key, value]) => {
      if (!/^[a-zA-Z]+$/.test(key)) throw Error('无效字段')
      const name = key.replace(/[A-Z]/g, (s) => '_' + s.toLowerCase())
      if (jsonKeys.has(key)) return [name + '_json', value === null ? null : JSON.stringify(value)]
      return [name, typeof value === 'boolean' ? Number(value) : value]
    })
}

// The v17 CHECK permits only the three original policies. Keep the exact choice
// in config_json and make older Muse builds stage for review instead of importing a whole post.
function storedPolicy(policy: HuntTask['savePolicy']) {
  return policy === 'single_best' ? 'stage_all' : policy
}

function hydrate<T>(row: Record<string, unknown>): T {
  const record = Object.fromEntries(
    Object.entries(row).map(([key, value]) => [
      key.replace(/_json$/, '').replace(/_([a-z])/g, (_, c: string) => c.toUpperCase()),
      key.endsWith('_json') && value !== null
        ? key === 'plan_json'
          ? huntPlanSchema.parse(JSON.parse(String(value)))
          : JSON.parse(String(value))
        : key === 'create_group_subfolders'
          ? Boolean(value)
          : value
    ])
  )
  if (record.savePolicy === 'stage_all' && record.config?.savePolicy === 'single_best') {
    record.savePolicy = 'single_best'
  }
  if (record.config) {
    record.config.referenceAssetIds ??= []
    record.config.referenceFolderId ??= null
    record.config.localPrefilter ??= true
  }
  return record as T
}

export class HuntRepository {
  constructor(readonly db: DatabaseSync) {}

  private get<T>(table: Table, id: string): T {
    const row = this.db.prepare(`SELECT * FROM ${table} WHERE id=?`).get(id)
    if (!row) throw Error('找图记录不存在或已删除')
    return hydrate<T>(row)
  }

  private insert(table: Table, values: object): string {
    const id = nanoid(16),
      stamp = now()
    const pairs = columns({ id, ...values, createdAt: stamp, updatedAt: stamp })
    this.db
      .prepare(`INSERT INTO ${table} (${pairs.map(([k]) => k)}) VALUES (${pairs.map(() => '?')})`)
      .run(...pairs.map(([, v]) => v))
    return id
  }

  private update(table: Table, id: string, values: object): void {
    const pairs = columns({ ...values, updatedAt: now() })
    if (
      !this.db.prepare(`UPDATE ${table} SET ${pairs.map(([k]) => k + '=?')} WHERE id=?`).run(...pairs.map(([, v]) => v), id)
        .changes
    )
      throw Error('找图记录不存在或已删除')
  }

  referenceCandidates(folderId: string, offset: number, limit: number): string[] {
    return this.db.prepare(`
      WITH RECURSIVE subtree(id) AS (
        SELECT id FROM folders WHERE id=?
        UNION
        SELECT f.id FROM folders f JOIN subtree s ON f.parent_id=s.id
      )
      SELECT a.id FROM assets a
      WHERE a.deleted_at IS NULL
        AND (a.mime_type LIKE 'image/%' OR (a.mime_type LIKE 'video/%' AND a.thumbnail_path IS NOT NULL))
        AND a.id IN (SELECT af.asset_id FROM asset_folders af JOIN subtree s ON s.id=af.folder_id)
      ORDER BY a.favorite DESC, a.rating DESC, a.imported_at DESC, a.id
      LIMIT ? OFFSET ?
    `).all(folderId, limit, offset).map((row) => String(row.id))
  }

  createTask(input: HuntInput, modelName?: string): HuntTask {
    const config = huntCreateSchema.parse(input)
    const { prompt, platforms, mediaFilter, savePolicy, folderId, createGroupSubfolders, turnCap } = config
    let title = config.title || prompt.slice(0, 80)
    if (!title && config.referenceFolderId) {
      const folder = this.db.prepare('SELECT name FROM folders WHERE id=?').get(config.referenceFolderId)
      if (folder) title = `按「${folder.name}」风格找图`
    }
    if (!title && config.referenceAssetIds.length) title = `按参考样图找图（${config.referenceAssetIds.length} 张）`
    return this.getTask(
      this.insert('hunt_tasks', {
        requestKey: config.requestKey ?? nanoid(),
        title: title || '网页采集',
        prompt,
        mode: config.mode ?? (config.links.length ? 'links' : 'keyword'),
        platforms,
        mediaFilter,
        savePolicy: storedPolicy(savePolicy),
        state: 'draft',
        checkpoint: modelName ? { modelName } : null,
        config,
        folderId,
        createGroupSubfolders,
        turnCap
      })
    )
  }
  getTask(id: string) {
    return this.get<HuntTask>('hunt_tasks', id)
  }
  findTask(requestKey: string) {
    const row = this.db.prepare('SELECT * FROM hunt_tasks WHERE request_key=?').get(requestKey)
    return row ? hydrate<HuntTask>(row) : null
  }
  updateTask(id: string, patch: Partial<HuntTask>) {
    if (patch.savePolicy !== undefined) {
      const config = { ...(patch.config ?? this.getTask(id).config), savePolicy: patch.savePolicy }
      this.update('hunt_tasks', id, { ...patch, config, savePolicy: storedPolicy(patch.savePolicy) })
      return
    }
    this.update('hunt_tasks', id, patch)
  }
  listTasks() {
    return this.db
      .prepare('SELECT * FROM hunt_tasks ORDER BY updated_at DESC,rowid DESC')
      .all()
      .map(hydrate<HuntTask>)
  }
  deleteTask(id: string) {
    this.db.prepare('DELETE FROM hunt_tasks WHERE id=?').run(id)
  }

  createGroup(taskId: string, input: Omit<HuntSubmission, 'items'> & { mediaKind?: HuntGroup['mediaKind'] }): HuntGroup {
    const { provider, postKey, pageUrl, title, author, note, expectedCount, coverage, mediaKind } = input
    const ordinal = this.db.prepare('SELECT COALESCE(MAX(ordinal),-1)+1 n FROM hunt_groups WHERE task_id=?').get(taskId)!.n
    return this.getGroup(
      this.insert('hunt_groups', {
        taskId,
        provider,
        postKey,
        ordinal,
        pageUrl,
        title,
        author,
        note,
        expectedCount,
        coverage,
        mediaKind,
        state: 'discovered'
      })
    )
  }
  getGroup(id: string) {
    return this.get<HuntGroup>('hunt_groups', id)
  }
  listGroups(taskId: string) {
    return this.db
      .prepare('SELECT * FROM hunt_groups WHERE task_id=? ORDER BY ordinal')
      .all(taskId)
      .map(hydrate<HuntGroup>)
  }
  updateGroup(id: string, patch: Partial<HuntGroup>) {
    this.update('hunt_groups', id, patch)
  }
  deleteGroup(id: string) {
    this.db.prepare('DELETE FROM hunt_groups WHERE id=?').run(id)
  }

  createItem(taskId: string, groupId: string, input: HuntMedia, role: HuntItem['role'] = 'media'): HuntItem {
    const { position, mediaUrl, mediaType, posterUrl, width, height } = input
    return this.getItem(
      this.insert('hunt_items', {
        taskId,
        groupId,
        role,
        position,
        mediaUrl,
        mediaType,
        posterUrl,
        width,
        height,
        state: 'pending'
      })
    )
  }
  getItem(id: string) {
    return this.get<HuntItem>('hunt_items', id)
  }
  listItems(taskId: string) {
    return this.db
      .prepare(
        `SELECT i.* FROM hunt_items i JOIN hunt_groups g ON g.id=i.group_id
      WHERE i.task_id=? ORDER BY g.ordinal,i.role,i.position`
      )
      .all(taskId)
      .map(hydrate<HuntItem>)
  }
  groupItems(groupId: string) {
    return this.db
      .prepare('SELECT * FROM hunt_items WHERE group_id=? ORDER BY role,position')
      .all(groupId)
      .map(hydrate<HuntItem>)
  }
  cachedItems(expiredAt?: string) {
    return this.db
      .prepare('SELECT * FROM hunt_items WHERE cache_key IS NOT NULL' + (expiredAt ? ' AND expires_at<=?' : ''))
      .all(...(expiredAt ? [expiredAt] : []))
      .map(hydrate<HuntItem>)
  }
  updateItem(id: string, patch: Partial<HuntItem>) {
    this.update('hunt_items', id, patch)
  }
  deleteItem(id: string) {
    this.db.prepare('DELETE FROM hunt_items WHERE id=?').run(id)
  }

  exclusiveGroupAssetIds(groupId: string) {
    return this.db.prepare(`
      SELECT DISTINCT i.asset_id FROM hunt_items i JOIN assets a ON a.id=i.asset_id
      WHERE i.group_id=? AND i.role='media' AND i.state='imported' AND a.deleted_at IS NULL
        AND i.asset_id NOT IN (
          SELECT asset_id FROM hunt_items WHERE group_id<>? AND role='media'
            AND state='imported' AND asset_id IS NOT NULL
        )
      ORDER BY i.asset_id
    `).all(groupId, groupId).map((row) => String(row.asset_id))
  }

  private excludedPosts() {
    const rows = this.db.prepare(`
      SELECT entry.value FROM settings s,
        json_each(CASE WHEN json_valid(s.value) THEN s.value ELSE '[]' END) entry
      WHERE s.key='hunt.excluded_posts' AND entry.type='text' ORDER BY entry.key
    `).all()
    return new Set(rows.map((row) => String(row.value)))
  }

  rememberExcludedPosts(keys: Set<string>) {
    const recent = this.excludedPosts()
    for (const key of keys) {
      recent.delete(key)
      recent.add(key)
    }
    this.db.prepare(`INSERT INTO settings(key,value,updated_at) VALUES('hunt.excluded_posts',?,?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`)
      .run(JSON.stringify([...recent].slice(-2000)), now())
  }

  listKnownPostKeys(excludeTaskId: string) {
    const keys = this.excludedPosts()
    const exclusions = this.db.prepare(`
      SELECT entry.value FROM hunt_tasks t, json_each(t.checkpoint_json, '$.excludedPostKeys') entry
      WHERE t.state<>'draft' AND entry.type='text'
    `)
    for (const row of exclusions.iterate()) keys.add(String(row.value))
    const groups = this.db
      .prepare(`SELECT g.provider,g.post_key,g.page_url FROM hunt_groups g JOIN hunt_tasks t ON t.id=g.task_id
      WHERE t.id<>? AND t.state<>'draft' AND g.state IN ('staged','evaluating','review','rejected','imported')
      AND EXISTS (SELECT 1 FROM hunt_items i WHERE i.group_id=g.id AND i.role='media'
        AND (i.hash IS NOT NULL OR i.state IN ('imported','review','rejected')))`)
    const remember = (value: unknown) => {
      if (typeof value !== 'string' || !URL.canParse(value)) return
      const platform = platformForUrl(value)
      keys.add(platform + ':' + postKeyForUrl(value))
    }
    for (const row of groups.iterate(excludeTaskId)) {
      keys.add(String(row.provider) + ':' + row.post_key)
      remember(row.page_url)
    }
    const sources = this.db.prepare(`SELECT DISTINCT page_url FROM asset_sources WHERE page_url IS NOT NULL AND id NOT IN
      (SELECT source_id FROM hunt_items WHERE task_id=? AND source_id IS NOT NULL)`)
    for (const row of sources.iterate(excludeTaskId)) remember(row.page_url)
    return keys
  }

  activeAssetIds(taskId: string): string[] {
    return [...new Set(this.activeGroupAssets(taskId).map(({ assetId }) => assetId))]
  }

  activeGroupAssets(taskId: string) {
    return this.db
      .prepare(
        `SELECT DISTINCT i.group_id, i.asset_id FROM hunt_items i JOIN assets a ON a.id=i.asset_id
      WHERE i.task_id=? AND i.role='media' AND i.state='imported' AND a.deleted_at IS NULL ORDER BY i.asset_id`
      )
      .all(taskId)
      .map((row) => ({ groupId: String(row.group_id), assetId: String(row.asset_id) }))
  }

  stats(taskId: string): HuntStats {
    const groups = this.db
      .prepare(
        `SELECT count(*) discoveredGroups,
      count(*) FILTER(WHERE state IN ('imported','review','rejected','failed')) completedGroups FROM hunt_groups WHERE task_id=?`
      )
      .get(taskId)
    const items = this.db
      .prepare(
        `SELECT count(*) FILTER(WHERE state='imported') imported,
      count(*) FILTER(WHERE state='review') review,count(*) FILTER(WHERE state='rejected') rejected,
      count(*) FILTER(WHERE state IN ('failed','cache_missing')) failed FROM hunt_items WHERE task_id=? AND role='media'`
      )
      .get(taskId)
    return { ...groups, ...items } as unknown as HuntStats
  }

  reserveTurn(taskId: string): boolean {
    return (
      this.db
        .prepare('UPDATE hunt_tasks SET turns_used=turns_used+1,updated_at=? WHERE id=? AND turns_used<turn_cap')
        .run(now(), taskId).changes === 1
    )
  }

  resetWork(taskId: string): void {
    this.db
      .prepare(
        `UPDATE hunt_groups SET state=CASE WHEN state IN ('fetching','paused') THEN 'discovered' ELSE 'staged' END,
      updated_at=? WHERE task_id=? AND state IN ('fetching','evaluating','paused')`
      )
      .run(now(), taskId)
    this.db
      .prepare(
        `UPDATE hunt_items SET state=CASE WHEN cache_key IS NULL THEN 'pending' ELSE 'staged' END,
      updated_at=? WHERE task_id=? AND state IN ('downloading','evaluating')`
      )
      .run(now(), taskId)
  }

  recoverInterruptedTasks(): void {
    runTransaction(this.db, () => {
      const interrupted = this.db.prepare("SELECT id FROM hunt_tasks WHERE state IN ('running','planning')").all()
      for (const { id } of interrupted) {
        this.resetWork(String(id))
        this.updateTask(String(id), { state: 'paused', pauseReason: 'restart_checkpoint' })
      }
    })
  }
}
