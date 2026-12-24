import type { HuntGroup, HuntItem, HuntTask } from '@shared/types/domain'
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

export function taskAttribution(task: HuntTask) {
  return {
    engineId: task.config.brain?.engineId ?? 'codex-chatgpt',
    modelId: task.checkpoint?.modelId ?? task.config.brain?.modelId ?? 'auto'
  }
}

export function directImport(task: HuntTask) {
  return task.config.skipEvaluation === true && task.savePolicy !== 'stage_all'
}

export function policyDecision(task: HuntTask, group: HuntGroup, item: HuntItem) {
  const plan = task.plan!,
    flags = item.flags
  if (task.savePolicy === 'stage_all') return 'review'
  if (
    localRejection(item, plan) ||
    (flags &&
      ((flags.watermark && plan.rejectWatermark) ||
        (flags.advertisement && plan.rejectAd) ||
        (flags.collage && plan.rejectCollage) ||
        (flags.textPoster && plan.rejectTextPoster)))
  )
    return 'reject'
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
    if (task.folderId) this.assets.attachToFolderInTransaction([assetId], task.folderId)
    if (task.createGroupSubfolders) {
      let folderId = group.folderId
      if (
        !folderId ||
        !this.repo.db.prepare('SELECT 1 FROM folders WHERE id=? AND parent_id IS ?').get(folderId, task.folderId)
      ) {
        const base = group.title.trim().slice(0, 110) || '第 ' + (group.ordinal + 1) + ' 组'
        const taken = this.repo.db.prepare('SELECT 1 FROM folders WHERE parent_id IS ? AND name=?')
        let name = base,
          suffix = 2
        while (taken.get(task.folderId, name)) name = base + ' (' + suffix++ + ')'
        folderId = this.folders.create(name, task.folderId).id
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

  reuseInTransaction(id: string, signal: AbortSignal) {
    const item = this.repo.getItem(id)
    if (!item.hash || item.role !== 'media') return false
    const active = this.assets.findActiveIdByHash(item.hash)
    if (!active) return false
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
      if (active) this.attach(item, active, signal)
      else if (this.assets.findTrashedIdByHash(hash)) {
        this.repo.updateItem(item.id, { state: 'review', errorMessage: '同一素材在回收站，请先手动恢复' })
        return true
      }
      return Boolean(active)
    })
    if (!reuse) {
      const result = await this.importer.import([path], 'browser_extension', undefined, {
        signal,
        expectedHash: hash,
        reuseExisting: true,
        skipAutoAiAnalyze: Boolean(item.analysis) || directImport(this.repo.getTask(item.taskId)),
        beforeCommit: (_, assetId) => this.attach(item, assetId, signal)
      })
      signal?.throwIfAborted()
      const failure = result.failures[0]
      if (failure) {
        if (!this.assets.findTrashedIdByHash(hash)) throw Error(failure.message)
        this.repo.updateItem(item.id, { state: 'review', errorMessage: '同一素材在回收站，请先手动恢复' })
      }
    }
    this.changed(this.repo.getItem(item.id))
  }

  async rescueItems(ids: string[]) {
    for (const id of new Set(ids)) {
      const item = this.repo.getItem(id)
      if (item.state === 'cache_missing') throw new MuseError('HUNT_CACHE_MISSING', '暂存文件缺失或已失效，请重新采集')
      if (item.state === 'review' || item.state === 'rejected') await this.importItem(item)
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
