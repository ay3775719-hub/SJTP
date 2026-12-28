import type { HuntGroup, HuntItem, HuntTask } from '@shared/types/domain'
import { manualReviewOnly } from '@shared/huntPolicy'
import { AssetSourceRepository } from '../../database/repositories/AssetSourceRepository'
import type { AssetRepository } from '../../database/repositories/AssetRepository'
import { AIAnalysisRepository } from '../../database/repositories/AIAnalysisRepository'
import { FolderRepository } from '../../database/repositories/FolderRepository'
import { TagRepository } from '../../database/repositories/TagRepository'
import type { HuntRepository } from '../../database/repositories/HuntRepository'
import { MuseError } from '../../errors'
import { runTransaction } from '../../database/transaction'
import { normalizeAIAnalysis } from '../ai/normalizeAIAnalysis'
import type { AssetImporter } from '../assets/AssetImporter'
import { localRejection, type HuntStagingService } from './HuntStagingService'
import { isSilentExtensionTask } from './HuntStateMachine'

export function effectiveGroupFolderId(task: HuntTask, groupId: string, db: HuntRepository['db']): string | null {
  const override = task.checkpoint?.groupFolders?.[groupId]
  if (override === undefined) return task.folderId
  return override && db.prepare('SELECT 1 FROM folders WHERE id=?').get(override) ? override : null
}

export function taskAttribution(task: HuntTask) {
  return {
    engineId: task.config.brain?.engineId ?? 'codex-chatgpt',
    modelId: task.checkpoint?.modelId ?? task.config.brain?.modelId ?? 'auto'
  }
}

export function directImport(task: HuntTask) {
  return task.config.skipEvaluation === true && task.savePolicy !== 'stage_all' && task.savePolicy !== 'single_best'
}

function filtered(task: HuntTask, item: HuntItem) {
  const plan = task.plan!,
    flags = item.flags
  return (
    localRejection(item, plan) ||
    (flags &&
      ((flags.watermark && plan.rejectWatermark) ||
        (flags.advertisement && plan.rejectAd) ||
        (flags.collage && plan.rejectCollage) ||
        (flags.textPoster && plan.rejectTextPoster)))
  )
}

// Rank only after the whole post has settled. Never let a higher-scoring review
// or a missing analysis displace an accepted item that is safe to import.
export function singleBest(task: HuntTask, staged: HuntItem[]) {
  const ranked = staged
    .filter((item) => item.decision !== 'reject' && !filtered(task, item))
    .sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || a.position - b.position)
  return ranked.find((item) => item.decision === 'accept' && item.analysis) ?? ranked[0]
}

export function policyDecision(task: HuntTask, group: HuntGroup, item: HuntItem) {
  if (task.savePolicy === 'stage_all') return 'review'
  if (filtered(task, item)) return 'reject'
  if (!item.analysis || !item.decision) return 'review'
  if (task.savePolicy === 'smart_pick') return item.decision
  return group.coverDecision === 'review' ? 'review' : 'accept'
}

export class HuntImportService {
  private readonly sources: AssetSourceRepository
  private readonly folders: FolderRepository
  private readonly tags: TagRepository
  private readonly ai: AIAnalysisRepository
  constructor(
    private readonly repo: HuntRepository,
    private readonly staging: HuntStagingService,
    private readonly importer: AssetImporter,
    private readonly assets: AssetRepository,
    private readonly changed: (item: HuntItem) => void
  ) {
    this.sources = new AssetSourceRepository(repo.db)
    this.folders = new FolderRepository(repo.db)
    this.tags = new TagRepository(repo.db)
    this.ai = new AIAnalysisRepository(repo.db)
  }

  // Called synchronously under the importer's BEGIN IMMEDIATE or the reuse transaction.
  private attach(item: HuntItem, assetId: string, signal?: AbortSignal) {
    signal?.throwIfAborted()
    const task = this.repo.getTask(item.taskId),
      group = this.repo.getGroup(item.groupId)
    const current = this.repo.getItem(item.id)
    if (current.state !== item.state || (signal && task.state !== 'running')) throw Error('条目状态已变化')
    // A manual rescue can finish while the automatic winner is being copied.
    // Recheck under the import transaction. Explicit rescues have no task signal.
    if (signal && task.savePolicy === 'single_best' && this.repo.groupItems(item.groupId).some(
      (other) => other.role === 'media' && other.state === 'imported'
    )) throw Error('单张精选：本组已有入库素材')
    const source = this.sources.prepare(assetId, {
      pageUrl: group.pageUrl,
      imageUrl: item.mediaUrl,
      pageTitle: group.title,
      siteName: group.provider,
      altText: group.note.slice(0, 1000),
      collectedAt: item.createdAt,
      extensionVersion: 'hunt-v2'
    })
    const sourceId = this.sources.insertPrepared(source)
      ? source.id
      : this.repo.db.prepare('SELECT id FROM asset_sources WHERE source_signature=?').get(source.signature)?.id
    if (typeof sourceId !== 'string') throw Error('无法保存素材来源')
    const baseFolderId = effectiveGroupFolderId(task, group.id, this.repo.db)
    if (baseFolderId) this.assets.attachToFolderInTransaction([assetId], baseFolderId)
    if (task.createGroupSubfolders) {
      let folderId = group.folderId
      if (
        !folderId ||
        !this.repo.db.prepare('SELECT 1 FROM folders WHERE id=? AND parent_id IS ?').get(folderId, baseFolderId)
      ) {
        const base = group.title.trim().slice(0, 110) || '第 ' + (group.ordinal + 1) + ' 组'
        const taken = this.repo.db.prepare('SELECT 1 FROM folders WHERE parent_id IS ? AND name=?')
        let name = base,
          suffix = 2
        while (taken.get(baseFolderId, name)) name = base + ' (' + suffix++ + ')'
        folderId = this.folders.create(name, baseFolderId).id
      }
      if (group.folderId !== folderId) this.repo.updateGroup(group.id, { folderId })
      this.assets.attachToFolderInTransaction([assetId], folderId)
    }
    const names = new Set(task.config.presetTags ?? [])
    if (task.config.writeAiTags) for (const tag of task.plan?.suggestedTags ?? []) names.add(tag)
    if (item.analysis) {
      const result = normalizeAIAnalysis(item.analysis)
      // The original batch may predate a pause, engine switch or manual rescue.
      const { engineId, modelId } = item.analysis.attribution ?? taskAttribution(task)
      this.ai.completeInTransaction(assetId, engineId, modelId, result, 'hunt-v1')
    }
    for (const name of names) this.tags.attachInTransaction([assetId], this.tags.create(name).id)
    this.repo.updateItem(item.id, { assetId, sourceId, state: 'imported', errorMessage: null })
  }

  private handleTrashInTransaction(item: HuntItem, signal?: AbortSignal, beforeEvaluation = false) {
    const trashed = this.assets.findTrashedIdByHash(item.hash!)
    if (!trashed) return false
    if (this.repo.getItem(item.id).state !== item.state) return true
    if (isSilentExtensionTask(this.repo.getTask(item.taskId))) {
      this.assets.restoreInTransaction([trashed])
      this.attach(item, trashed, signal)
      this.repo.updateItem(item.id, { reason: '已从回收站自动恢复' })
    } else {
      // Explicit hunts still evaluate their candidates before deciding whether to import.
      if (beforeEvaluation) return false
      this.repo.updateItem(item.id, { state: 'review', errorMessage: '同一素材在回收站，请先手动恢复' })
    }
    return true
  }

  reuseInTransaction(id: string, signal: AbortSignal) {
    const item = this.repo.getItem(id)
    if (!item.hash || item.role !== 'media') return false
    const active = this.assets.findActiveIdByHash(item.hash)
    if (!active) return this.handleTrashInTransaction(item, signal, true)
    this.attach(item, active, signal)
    this.repo.updateItem(id, { reason: '图库中已存在相同素材，已跳过重复 AI 识别' })
    return true
  }

  async importItem(item: HuntItem, signal?: AbortSignal) {
    if (item.role !== 'media') throw Error('封面不能独立入库')
    const path = await this.staging.requireFile(item)
    signal?.throwIfAborted()
    const hash = item.hash!
    const reuse = runTransaction(this.repo.db, () => {
      const active = this.assets.findActiveIdByHash(hash)
      if (!active) return this.handleTrashInTransaction(item, signal)
      this.attach(item, active, signal)
      return true
    })
    if (!reuse) {
      const task = this.repo.getTask(item.taskId)
      const result = await this.importer.import([path], 'browser_extension', undefined, {
        signal,
        expectedHash: hash,
        reuseExisting: true,
        skipAutoAiAnalyze: Boolean(item.analysis) || directImport(task) || manualReviewOnly(task),
        beforeCommit: (_, assetId) => this.attach(item, assetId, signal)
      })
      signal?.throwIfAborted()
      const failure = result.failures[0]
      // An asset can move into Trash while the importer is copying its file.
      if (failure && !runTransaction(this.repo.db, () => this.handleTrashInTransaction(item, signal)))
        throw Error(failure.message)
    }
    this.changed(this.repo.getItem(item.id))
  }

  async rescueItems(ids: string[]) {
    // A rejection selected explicitly is rescuable. A rejection made while copying a previous item wins.
    const selected = [...new Set(ids)].map((id) => this.repo.getItem(id))
    for (const initial of selected) {
      const item = this.repo.getItem(initial.id)
      if (item.state === 'cache_missing') throw new MuseError('HUNT_CACHE_MISSING', '暂存文件缺失或已失效，请重新采集')
      if (item.state === initial.state && (item.state === 'review' || item.state === 'rejected')) await this.importItem(item)
    }
  }
  rejectItems(ids: string[]) {
    for (const id of new Set(ids)) {
      const item = this.repo.getItem(id)
      if (item.role === 'media' && item.state === 'review') {
        this.repo.updateItem(id, { state: 'rejected', decision: 'reject', reason: '用户淘汰' })
        this.changed(this.repo.getItem(id))
      }
    }
  }
}
