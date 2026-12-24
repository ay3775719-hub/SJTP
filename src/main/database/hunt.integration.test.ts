import { legacyLibraryFixture } from './legacyLibraryFixture'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, expect, it } from 'vitest'
import { DatabaseService } from './DatabaseService'
import { HuntRepository } from './repositories/HuntRepository'
import { huntFixture, groupPayload } from '../services/hunt/huntFixture'

let database: DatabaseService
afterEach(() => {
  if (database?.db.isOpen) database.close()
})

it('upgrades a v16 library, enforces unique positions, FK cascade and turn cap', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'muse-17-'))
  t.onTestFinished(() => rm(root, { recursive: true, force: true, maxRetries: 3 }))
  const file = join(root, 'library.sqlite')
  const legacy = legacyLibraryFixture(file, 16)
  expect(legacy.prepare('SELECT MAX(version) AS v FROM schema_migrations').get()?.v).toBe(16)
  legacy.close()
  database = new DatabaseService(file)
  expect(database.db.prepare('SELECT name FROM schema_migrations WHERE version=17').get()?.name).toBe('017_hunt_tasks')
  const repo = new HuntRepository(database.db)
  const task = repo.createTask({ prompt: '建筑', turnCap: 2 })
  expect([1, 2, 3].map(() => repo.reserveTurn(task.id))).toEqual([true, true, false])
  const group = repo.createGroup(task.id, groupPayload('one'))
  const media = groupPayload('one').items[0]!
  repo.createItem(task.id, group.id, media)
  expect(() => repo.createItem(task.id, group.id, media)).toThrow(/UNIQUE/)
  expect(() => database.db.prepare("UPDATE hunt_items SET media_type='binary'").run()).toThrow()
  repo.deleteTask(task.id)
  expect(repo.listItems(task.id)).toEqual([])
  expect(repo.listGroups(task.id)).toEqual([])
})

it('recovers running and planning to restart checkpoints without losing completed items or turns', () => {
  database = new DatabaseService(':memory:')
  const repo = new HuntRepository(database.db)
  for (const state of ['running', 'planning'] as const) {
    const task = repo.createTask({ prompt: '户外' })
    repo.updateTask(task.id, { state })
    const group = repo.createGroup(task.id, groupPayload(state))
    repo.updateGroup(group.id, { state: 'fetching' })
    const item = repo.createItem(task.id, group.id, groupPayload(state).items[0]!)
    repo.updateItem(item.id, { state: 'downloading' })
    repo.reserveTurn(task.id)
    repo.recoverInterruptedTasks()
    expect(repo.getTask(task.id)).toMatchObject({ state: 'paused', pauseReason: 'restart_checkpoint', turnsUsed: 1 })
    expect(repo.getGroup(group.id).state).toBe('discovered')
    expect(repo.getItem(item.id).state).toBe('pending')
  }
})

it('commits sources, subfolders, tags, analysis and item atomically, keeps local indexing, deduplicates active and protects trash', async (t) => {
  const f = await huntFixture(t)
  const folderId = f.folders.create('目标').id
  const task = await f.service.createAndStart({
    links: ['a', 'b', 'c'].map((k) => 'https://example.com/' + k),
    folderId,
    presetTags: ['摄影'],
    createGroupSubfolders: true
  })
  await f.service.idle(task.id)
  const detail = f.service.getTaskDetail(task.id)
  expect(detail.stats).toMatchObject({ imported: 3, discoveredGroups: 3, completedGroups: 3 })
  const { assetId, hash } = detail.items[0]!
  expect(f.assets.findActiveIdByHash(hash!)).toBe(assetId)
  expect(f.assets.stats().total).toBe(1)
  expect(f.cloud).not.toHaveBeenCalled()
  expect(f.local).toHaveBeenCalledTimes(1)
  expect(f.db.prepare('SELECT status FROM asset_ai_analysis WHERE asset_id=?').get(assetId!)?.status).toBe('completed')
  for (const [table, count] of [
    ['asset_sources', 3],
    ['asset_tags', 1],
    ['asset_folders', 4]
  ] as const)
    expect(f.db.prepare('SELECT * FROM ' + table).all().length).toBeGreaterThanOrEqual(count)
  expect(detail.items.every((i) => i.assetId === assetId && i.sourceId)).toBe(true)
  f.assets.softDelete([assetId!])
  expect(f.assets.findTrashedIdByHash(hash!)).toBe(assetId)
  const receipt = f.service.submitExtensionGroup('trash', groupPayload('trash'))
  await f.service.idle(receipt.taskId)
  expect(f.service.getTaskDetail(receipt.taskId).items[0]).toMatchObject({ state: 'review', assetId: null })
  expect(f.assets.stats().total).toBe(0)
  f.db.prepare('DELETE FROM assets WHERE id=?').run(assetId!)
  expect(f.service.getTaskDetail(task.id).items.every((i) => !i.assetId && !i.sourceId)).toBe(true)
})

it('rolls back the entire import if the last item write fails', async (t) => {
  const f = await huntFixture(t)
  f.db.exec(
    "CREATE TRIGGER fail_hunt BEFORE UPDATE OF asset_id ON hunt_items WHEN new.asset_id IS NOT NULL BEGIN SELECT RAISE(ABORT, 'fixture'); END"
  )
  const r = f.service.submitExtensionGroup('rollback', groupPayload('fail'))
  await f.service.idle(r.taskId)
  for (const table of ['assets', 'asset_sources', 'asset_tags', 'asset_ai_analysis'])
    expect(f.db.prepare('SELECT * FROM ' + table).all()).toHaveLength(0)
  expect(f.local).not.toHaveBeenCalled()
})
