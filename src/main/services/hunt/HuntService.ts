import { OpenCliHuntProvider, checkOpenCliSupport } from './providers/OpenCliHuntProvider'
import { manualReviewOnly } from '@shared/huntPolicy'
import { collectorIdSchema, defaultCollector, defaultBrain } from '@shared/schemas/hunt'
import type { CollectorId, CollectorStatus, EngineSelection, EngineId } from '@shared/types/domain'
import type { HuntCodex } from '../ai/engines/CodexStructuredEngine'
import { StructuredEngineRegistry } from '../ai/engines/StructuredEngineRegistry'
import { EngineError } from '../ai/engines/StructuredEngine'
import type { DatabaseSync } from 'node:sqlite'
import { realpath, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type {
  HuntCapabilities,
  HuntDetail,
  HuntEvent,
  HuntGroup,
  HuntGroupFolderInput,
  HuntInput,
  HuntItem,
  HuntPatch,
  HuntPlan,
  HuntPickReferenceAssetsInput,
  HuntReferenceAsset,
  HuntReceipt,
  HuntSubmission,
  HuntTask
} from '@shared/types/domain'
import { defaultPlan, huntConfigPatch, huntGroupFolderSchema, huntGroupSchema, huntPickReferenceAssetsSchema, huntPlanSchema, huntStartSchema } from '@shared/schemas/hunt'
import { MuseError } from '../../errors'
import { FolderRepository } from '../../database/repositories/FolderRepository'
import { HuntRepository } from '../../database/repositories/HuntRepository'
import type { AssetRepository } from '../../database/repositories/AssetRepository'
import { runTransaction } from '../../database/transaction'
import { isWithin, type LibraryDirectories } from '../filesystem/LibraryPaths'
import type { AssetImporter } from '../assets/AssetImporter'
import type { VideoMetadataExtractor } from '../assets/videoMetadata'
import { HuntIntentPlanner, type HuntTurn } from './HuntIntentPlanner'
import { HuntImageEvaluator } from './HuntImageEvaluator'
import { needsEvaluation, prioritize, type HuntLocalPrefilter, type PrefilterResult } from './HuntLocalPrefilter'
import { HuntCoverClassifier } from './HuntCoverClassifier'
import { directImport, effectiveGroupFolderId, HuntImportService, policyDecision, singleBest, taskAttribution } from './HuntImportService'
import { HuntStagingService, AuthRequired, localRejection, type DownloadOptions } from './HuntStagingService'
import { assertTransition, groupState, HuntPause, isSilentExtensionTask } from './HuntStateMachine'
import { HuntScheduler, inBatches } from './HuntScheduler'
import { EgoBrowserHuntProvider } from './providers/EgoBrowserHuntProvider'
import {
  discoverySchema,
  MediaFiltered,
  platformForUrl,
  postKeyForUrl,
  postKeysFor,
  type Challenge,
  type StagedMedia,
  type HuntProvider
} from './providers/HuntProvider'

interface Dependencies extends DownloadOptions {
  localPrefilter?: HuntLocalPrefilter
  engines?: StructuredEngineRegistry
  db: DatabaseSync
  library: LibraryDirectories
  assets: AssetRepository
  importer: AssetImporter
  extractVideo: VideoMetadataExtractor
  provider?: HuntProvider
  providers?: Record<CollectorId, HuntProvider>
  offline?: boolean
  rateLimitRetryDelayMs?: number
  codex: HuntCodex
  emit?: (event: HuntEvent) => void
  onImported?: (id: string) => void
  onExtensionCollected?: (info: { domain: string; importedCount: number; errorMessage?: string }) => void
}

const message = (error: unknown) => (error instanceof Error ? error.message : '找图操作失败')
const kind = (items: HuntSubmission['items']) =>
  items.some((i) => i.mediaType !== items[0]?.mediaType) ? 'mixed' : items[0]!.mediaType
const mediaOnly = (i: HuntItem) => i.role === 'media'

function stagedFields(item: HuntItem, data: StagedMedia, task: HuntTask): Partial<HuntItem> {
  if (data.previewUnavailable) {
    const { previewUnavailable: _, ...fields } = data
    return { ...fields, state: 'review', decision: 'review', reason: '本机无法预览，原件已暂存，请手动确认', errorMessage: null }
  }
  const reason = mediaOnly(item) ? localRejection({ ...item, ...data }, task.plan!) : null
  const state = reason ? (task.savePolicy === 'stage_all' ? 'review' : 'rejected') : 'staged'
  return { ...data, state, reason, errorMessage: null, decision: reason ? 'reject' : null }
}

function publicationCutoff(period: HuntPlan['publishTime']) {
  const date = new Date()
  if (period === 'anytime') return 0
  if (period === 'half-year') date.setUTCMonth(date.getUTCMonth() - 6)
  else date.setUTCDate(date.getUTCDate() - (period === 'week' ? 7 : 1))
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate())
}
function applyPlan(plan: HuntPlan, patch: HuntPatch) {
  const next = { ...plan }
  for (const [key, value] of Object.entries(patch))
    if (value !== undefined && Object.hasOwn(plan, key)) Object.assign(next, { [key]: value })
  return huntPlanSchema.parse(next)
}

export class HuntService {
  readonly engines: StructuredEngineRegistry
  private readonly repo: HuntRepository
  private readonly staging: HuntStagingService
  private readonly imports: HuntImportService
  private readonly providers: Record<CollectorId, HuntProvider>
  private readonly planner: HuntIntentPlanner
  private readonly evaluator: HuntImageEvaluator
  private readonly classifier: HuntCoverClassifier
  private readonly publications = new Map<string, Promise<void>>()
  private readonly scheduler = new HuntScheduler((id, signal) => this.run(id, signal))

  constructor(private readonly deps: Dependencies) {
    this.engines = deps.engines ?? new StructuredEngineRegistry(deps.db, deps.codex, deps.offline)
    this.repo = new HuntRepository(deps.db)
    this.repo.recoverInterruptedTasks()
    this.staging = new HuntStagingService(this.repo, deps.library, deps.extractVideo, deps)
    this.providers = deps.providers ?? {
      'ego-browser': deps.provider ?? new EgoBrowserHuntProvider(deps.offline),
      opencli: new OpenCliHuntProvider(this.staging, { offline: deps.offline })
    }
    this.imports = new HuntImportService(this.repo, this.staging, deps.importer, deps.assets, (item) => {
      this.emitItem(item)
      this.refreshGroup(item.groupId)
      if (item.assetId) deps.onImported?.(item.assetId)
    })
    this.planner = new HuntIntentPlanner()
    this.evaluator = new HuntImageEvaluator()
    this.classifier = new HuntCoverClassifier()
  }

  private emit(event: HuntEvent, task?: HuntTask) {
    if (!this.deps.emit || isSilentExtensionTask(task ?? this.repo.getTask(event.taskId))) return
    this.deps.emit(event)
  }
  private emitItem(item: HuntItem) {
    this.emit({ type: 'item', taskId: item.taskId, groupId: item.groupId, itemId: item.id })
  }
  private item(item: HuntItem, patch: Partial<HuntItem>) {
    this.repo.updateItem(item.id, patch)
    this.emitItem(item)
  }
  private group(group: HuntGroup, patch: Partial<HuntGroup>) {
    this.repo.updateGroup(group.id, patch)
    this.emit({ type: 'group', taskId: group.taskId, groupId: group.id })
  }
  private refreshGroup(id: string) {
    const items = this.repo.groupItems(id).filter(mediaOnly)
    if (items.length) this.group(this.repo.getGroup(id), { state: groupState(items) })
  }
  private reportExtensionCollection(task: HuntTask) {
    if (!this.deps.onExtensionCollected || !isSilentExtensionTask(task)) return
    const group = this.repo.listGroups(task.id)[0]
    const domain = (group && URL.canParse(group.pageUrl) && new URL(group.pageUrl).hostname) || '网页'
    const items = this.repo.listItems(task.id).filter(mediaOnly)
    const importedCount = items.filter((item) => item.state === 'imported').length
    if (importedCount) {
      this.deps.onExtensionCollected({ domain, importedCount })
      return
    }
    const errorMessage = task.pauseReason === 'auth_or_captcha'
      ? '源站拒绝直接下载该媒体（可能受防盗链限制或链接已过期），请刷新原网页后重试'
      : items.find((item) => item.errorMessage)?.errorMessage || task.errorMessage || group?.errorMessage || '请刷新原网页后重试'
    this.deps.onExtensionCollected({ domain, importedCount, errorMessage })
  }
  private transition(id: string, state: HuntTask['state'], patch: Partial<HuntTask> = {}) {
    assertTransition(this.repo.getTask(id).state, state)
    this.repo.updateTask(id, { state, pauseReason: null, errorMessage: null, ...patch })
    const task = this.repo.getTask(id)
    this.emit({ type: 'task', taskId: id }, task)
    if (state === 'completed' || state === 'failed' || (state === 'paused' && task.pauseReason !== 'user'))
      this.reportExtensionCollection(task)
    return task
  }
  private checkpoint(id: string, data: HuntTask['checkpoint']) {
    this.repo.updateTask(id, { checkpoint: { ...this.repo.getTask(id).checkpoint, ...data } })
  }

  listTasks() {
    return this.repo.listTasks().filter((t) => !isSilentExtensionTask(t)).map((t) => ({ ...t, stats: this.repo.stats(t.id) }))
  }
  getTaskDetail(id: string): HuntDetail {
    return {
      ...this.repo.getTask(id),
      stats: this.repo.stats(id),
      activeAssetIds: this.repo.activeAssetIds(id),
      groups: this.repo.listGroups(id),
      items: this.repo.listItems(id)
    }
  }
  getBrainConfig() {
    return this.engines.config
  }
  setBrainConfig(selection: EngineSelection) {
    return this.engines.set(selection)
  }
  listEngineModels(id: EngineId, force?: boolean) {
    return this.engines.list(id, force)
  }
  testEngineVision(selection: EngineSelection) {
    return this.engines.testVision(selection)
  }
  getDefaultBrain() {
    return this.engines.current
  }
  getDefaultCollector(): CollectorId {
    const row = this.deps.db.prepare("SELECT value FROM settings WHERE key='hunt.collector'").get()
    return row?.value === 'opencli' ? 'opencli' : defaultCollector
  }
  setCollectorConfig(value: CollectorId) {
    const collector = collectorIdSchema.parse(value)
    this.deps.db
      .prepare(
        "INSERT INTO settings(key,value,updated_at) VALUES('hunt.collector',?,datetime('now')) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at"
      )
      .run(collector)
    return this.collectorSnapshot()
  }
  refreshCollectors() {
    return this.collectorSnapshot(true)
  }
  private providerFor(task: HuntTask) {
    return this.providers[task.config.collector ?? defaultCollector]
  }
  async getCapabilities(): Promise<HuntCapabilities> {
    await this.engines.refreshAccount()
    return this.collectorSnapshot()
  }
  private async collectorSnapshot(force = false): Promise<HuntCapabilities> {
    const describe = async (id: CollectorId): Promise<CollectorStatus> => {
      const provider = this.providers[id]
      if (provider.checkHealth) return provider.checkHealth(force)
      const available = provider.capabilities.available
      return {
        id,
        available,
        connected: available,
        supportedPlatforms:
          id === 'opencli' ? ['xiaohongshu', 'douyin', 'instagram'] : ['xiaohongshu', 'douyin', 'instagram', 'web']
      }
    }
    const [ego, opencli] = await Promise.all([describe('ego-browser'), describe('opencli')])
    const brain = this.engines.config
    const codex = brain.statuses['codex-chatgpt']
    return {
      brain,
      activeEngine: { ...brain.selections[brain.engineId], ...brain.statuses[brain.engineId] },
      collector: this.getDefaultCollector(),
      collectors: { 'ego-browser': ego, opencli },
      visualIndex: this.deps.localPrefilter?.status(),
      egoBrowserAvailable: ego.available,
      codexConnected: codex.connected,
      codexUsage: codex.usage ?? null,
      schedulerStatus: this.engines.scheduler.status()
    }
  }
  idle(id: string) {
    return this.scheduler.idle(id)
  }
  previewPath(itemId: string) {
    return this.staging.path(this.repo.getItem(itemId), true)
  }
  mediaPath(itemId: string) {
    const item = this.repo.getItem(itemId)
    if (
      item.role !== 'media' ||
      item.mediaType !== 'video' ||
      item.state === 'cache_missing' ||
      (item.expiresAt && Date.parse(item.expiresAt) <= Date.now())
    )
      return null
    return this.staging.path(item)
  }
  async deleteGroup(groupId: string, trashAssets = false) {
    const { task, items, trashedAssetIds } = runTransaction(this.deps.db, () => {
      const group = this.repo.getGroup(groupId)
      const task = this.repo.getTask(group.taskId)
      if (task.state === 'planning' || task.state === 'running')
        throw new MuseError('HUNT_GROUP_LOCKED', '请先暂停任务再删除分组')

      const items = this.repo.groupItems(groupId)
      const trashedAssetIds = trashAssets ? this.repo.exclusiveGroupAssetIds(groupId) : []
      if (trashedAssetIds.length) this.deps.assets.softDeleteInTransaction(trashedAssetIds)

      const keys = postKeysFor(group)
      this.repo.rememberExcludedPosts(keys)
      const groupFolders = { ...task.checkpoint?.groupFolders }
      delete groupFolders[groupId]
      const requests = Object.entries(task.checkpoint?.requests ?? {}).filter(([, id]) => id !== groupId)
      this.checkpoint(task.id, {
        groupFolders,
        requests: Object.fromEntries(requests),
        excludedPostKeys: [...new Set([...(task.checkpoint?.excludedPostKeys ?? []), ...keys])]
      })
      this.repo.deleteGroup(groupId)
      return { task, items, trashedAssetIds }
    })
    // The only remaining references to the staged files are in this committed snapshot.
    await Promise.all(items.map((item) => this.staging.remove(item)))
    this.emit({ type: 'task', taskId: task.id }, task)
    return { taskId: task.id, trashedAssetIds }
  }

  assignGroupFolder(groupId: string, input: HuntGroupFolderInput) {
    const { mode, folderId } = huntGroupFolderSchema.parse({ ...input, groupId })
    const { db, assets } = this.deps
    const result = runTransaction(db, () => {
      const group = this.repo.getGroup(groupId)
      const task = this.repo.getTask(group.taskId)
      const previous = effectiveGroupFolderId(task, groupId, db)
      const groupFolders = { ...task.checkpoint?.groupFolders }
      if (mode === 'folder') {
        if (!folderId || !db.prepare('SELECT 1 FROM folders WHERE id=?').get(folderId)) throw Error('文件夹已不存在')
        groupFolders[groupId] = folderId
      } else if (mode === 'none') groupFolders[groupId] = null
      else delete groupFolders[groupId]
      this.checkpoint(task.id, { groupFolders })
      const next = effectiveGroupFolderId(this.repo.getTask(task.id), groupId, db)
      const rows = this.repo.activeGroupAssets(task.id)
      const assetIds = rows.filter((r) => r.groupId === groupId).map((r) => r.assetId)
      if (previous && previous !== next) {
        // An asset can have multiple source posts but just one link to a given folder.
        const siblings = new Set(this.repo.listGroups(task.id)
          .filter((g) => g.id !== groupId && effectiveGroupFolderId(task, g.id, db) === previous)
          .map((g) => g.id))
        const retained = new Set(rows.filter((r) => siblings.has(r.groupId)).map((r) => r.assetId))
        assets.detachFromFolderInTransaction(assetIds.filter((id) => !retained.has(id)), previous)
      }
      if (next) assets.attachToFolderInTransaction(assetIds, next)
      if (task.createGroupSubfolders && group.folderId) {
        new FolderRepository(db).moveInTransaction(group.folderId, next)
      }
      return { assetIds, taskId: task.id }
    })
    this.emit({ type: 'task', taskId: result.taskId })
    return result.assetIds
  }

  assignTaskFolder(id: string, folderId: string) {
    const count = runTransaction(this.deps.db, () => {
      const task = this.repo.getTask(id)
      if (!this.deps.db.prepare('SELECT 1 FROM folders WHERE id=?').get(folderId)) throw Error('文件夹已不存在')
      const inheritedIds = this.repo.activeGroupAssets(id)
        .filter(({ groupId }) => task.checkpoint?.groupFolders?.[groupId] === undefined)
        .map(({ assetId }) => assetId)
      const changed = this.deps.assets.attachToFolderInTransaction([...new Set(inheritedIds)], folderId)
      this.repo.updateTask(id, { folderId, config: { ...task.config, folderId } })
      return changed
    })
    this.emit({ type: 'task', taskId: id })
    return count
  }
  trashTaskAssets(id: string, expectedIds: string[]) {
    const ids = this.repo.activeAssetIds(id)
    const expected = new Set(expectedIds)
    if (ids.length !== expected.size || ids.some((assetId) => !expected.has(assetId)))
      throw Error('任务素材已变化，请刷新后重新确认')
    if (ids.length) this.deps.assets.softDelete(ids)
    this.emit({ type: 'task', taskId: id })
    return ids.length
  }
  continueMoreGroups(id: string) {
    const source = this.repo.getTask(id)
    if (!['completed', 'stopped'].includes(source.state) || source.mode !== 'keyword' || !source.plan)
      throw Error('只能续抓已有方案的已完成或已停止关键词任务')
    const next = runTransaction(this.deps.db, () => {
      const task = this.createTask({
        ...source.config,
        mode: 'keyword',
        title: source.title,
        prompt: source.prompt,
        requestKey: undefined,
        platforms: source.platforms,
        folderId: source.folderId,
        savePolicy: source.savePolicy,
        autoRun: true,
        dedupeAcrossTasks: true,
        brain: source.config.brain ?? defaultBrain,
        collector: source.config.collector ?? defaultCollector
      })
      this.repo.updateTask(task.id, {
        plan: source.plan,
        checkpoint: { modelId: source.checkpoint?.modelId, modelName: source.checkpoint?.modelName }
      })
      return task
    })
    return this.start(next.id)
  }
  cleanupExpiredCache() {
    return this.staging.cleanupExpired()
  }
  detectMissingCache() {
    return this.staging.cleanupExpired(true)
  }
  rescueItems(ids: string[]) {
    return this.imports.rescueItems(ids)
  }
  rejectItems(ids: string[]) {
    this.imports.rejectItems(ids)
  }
  approveGroup(id: string) {
    const onlyPending = manualReviewOnly(this.repo.getTask(this.repo.getGroup(id).taskId))
    return this.rescueItems(
      this.repo
        .groupItems(id)
        .filter((i) => mediaOnly(i) && (i.state === 'review' || (!onlyPending && i.state === 'rejected')))
        .map((i) => i.id)
    )
  }

  private createTask(input: HuntInput) {
    const brain = input.brain ?? this.engines.current
    const collector = input.collector ?? this.getDefaultCollector()
    if (collector === 'opencli' && input.mode !== 'current_page') {
      const links = input.links ?? []
      if (input.mode === 'links' || (!input.mode && links.length)) {
        for (const url of links) checkOpenCliSupport(platformForUrl(url), false)
      } else {
        if (!input.platforms) input = { ...input, platforms: ['xiaohongshu', 'douyin'] }
        for (const platform of input.platforms ?? []) checkOpenCliSupport(platform, true)
      }
    }
    return this.repo.createTask({ ...input, brain, collector }, this.engines.modelName(brain.engineId, brain.modelId))
  }

  private async resolveReferences(input: HuntPickReferenceAssetsInput, signal?: AbortSignal) {
    const { assetIds, folderId, limit } = huntPickReferenceAssetsSchema.parse(input)
    const images: Array<{ assetId: string; path: string }> = []
    const { assets, library } = this.deps
    const root = await realpath(library.root).catch(() => null)
    if (!root) return images
    // Page past missing files without holding a SQLite cursor across filesystem awaits.
    const pageSize = 32
    for (let offset = 0; images.length < limit; offset += pageSize) {
      const ids = assetIds?.length ? assetIds : this.repo.referenceCandidates(folderId!, offset, pageSize)
      for (const assetId of ids) {
        signal?.throwIfAborted()
        const source = assets.getAnalysisImagePath(assetId)
        if (!source || assets.isTrashed(assetId) || !isWithin(library.root, source)) continue
        const path = await realpath(source).catch(() => null)
        if (!path || !isWithin(root, path)) continue
        const file = await stat(path).catch(() => null)
        if (file?.isFile() && file.size > 0) images.push({ assetId, path })
        if (images.length === limit) break
      }
      if (ids.length < pageSize) break
    }
    return images.filter(({ assetId }) => !assets.isTrashed(assetId) && assets.getAnalysisImagePath(assetId))
  }

  async pickReferenceAssets(input: HuntPickReferenceAssetsInput): Promise<HuntReferenceAsset[]> {
    const images = await this.resolveReferences(input)
    return this.deps.assets.getMany(images.map((image) => image.assetId)).map(({ id, filename, mediaType, folderIds }) => ({
      id, filename, mediaType, folderIds, thumbnailUrl: `muse://local/thumbnail/${encodeURIComponent(id)}`
    }))
  }

  planPrompt(input: HuntInput) {
    return this.createAndStart({ ...input, autoRun: false })
  }
  async createAndStart(raw: HuntInput | { taskId: string }): Promise<HuntTask> {
    const input = huntStartSchema.parse(raw)
    if ('taskId' in input) {
      const task = this.repo.getTask(input.taskId)
      if (task.state !== 'draft' || !task.plan) throw Error('请先确认已生成的草案')
      await this.updateTaskConfig(task.id, { autoRun: true })
      return this.start(task.id)
    }
    const existing = input.requestKey && this.repo.findTask(input.requestKey)
    if (existing) return existing
    const task = this.createTask(input)
    const hasReferences = Boolean(task.config.referenceAssetIds?.length || task.config.referenceFolderId)
    if (!input.prompt && !hasReferences) {
      this.savePlan(task, defaultPlan(''))
      if (!input.autoRun || task.mode === 'current_page') return this.repo.getTask(task.id)
    }
    const started = this.start(task.id)
    if (!input.autoRun) {
      await this.idle(task.id)
      return this.repo.getTask(task.id)
    }
    return started
  }
  private start(id: string) {
    const task = this.repo.getTask(id)
    if (task.plan && task.mode === 'current_page' && !this.repo.listGroups(id).length) return task
    const next = this.transition(id, task.plan ? 'running' : 'planning')
    this.scheduler.enqueue(id)
    return next
  }
  pauseTask(id: string) {
    return this.pause(id, 'user')
  }
  private pause(id: string, reason: string) {
    const task = this.transition(id, 'paused', { pauseReason: reason })
    this.scheduler.cancel(id)
    this.repo.resetWork(id)
    return task
  }
  resumeTask(id: string) {
    const task = this.repo.getTask(id)
    if (!['paused', 'failed'].includes(task.state)) throw Error('任务未暂停')
    if (task.state === 'failed' && task.config.collector === 'opencli') {
      for (const g of this.repo.listGroups(id)) {
        if (g.state === 'failed' && !this.repo.groupItems(g.id).some(mediaOnly))
          this.group(g, { state: 'discovered', errorMessage: null })
      }
    }
    return this.start(id)
  }
  stopTask(id: string) {
    const task = this.transition(id, 'stopped')
    this.scheduler.cancel(id)
    this.repo.resetWork(id)
    if (!task.checkpoint?.spaceName)
      void this.providerFor(task)
        .dispose(id)
        .catch(() => undefined)
    return task
  }
  archiveTask(id: string) {
    return this.transition(id, 'archived')
  }
  async deleteTask(id: string) {
    const task = this.repo.getTask(id)
    const provider = this.providerFor(task)
    const items = this.repo.listItems(id)
    this.scheduler.cancel(id)
    this.repo.deleteTask(id)
    this.emit({ type: 'deleted', taskId: id }, task)
    await Promise.all(items.map((item) => this.staging.remove(item)))
    await provider.dispose(id).catch(() => undefined)
  }
  async updateTaskConfig(id: string, raw: HuntPatch) {
    const patch = huntConfigPatch.parse(raw)
    let task = this.repo.getTask(id)
    const manual = manualReviewOnly(task)
    const { brain } = patch
    if (!brain) delete patch.brain // Explicit undefined over IPC must preserve the task snapshot.
    if (!patch.savePolicy) delete patch.savePolicy
    if (patch.localPrefilter === undefined) delete patch.localPrefilter
    if (patch.skipEvaluation === undefined) {
      delete patch.skipEvaluation
      if (patch.savePolicy && (patch.savePolicy !== task.savePolicy || (task.state === 'draft' && manual)))
        patch.skipEvaluation = false
    }
    if (brain && !['draft', 'paused', 'failed'].includes(task.state)) {
      throw new MuseError('HUNT_ENGINE_LOCKED', '请先暂停任务再切换 AI 引擎')
    }
    const nextManual = manualReviewOnly({
      ...task, savePolicy: patch.savePolicy ?? task.savePolicy, config: { ...task.config, ...patch }
    })
    if (patch.skipEvaluation && !nextManual) throw Error('跳过 AI 识别时请选择人工审核')
    if (manual && !nextManual && task.state !== 'draft') throw Error('任务启动后不能取消人工审核')
    const switching = !manual && nextManual
    if (switching && !['draft', 'planning', 'running', 'paused', 'failed'].includes(task.state))
      throw Error('当前任务状态不支持切换为人工审核')

    // A planning turn still owns the search plan. It reads the latest config when saving it.
    const restart = switching && !!task.plan && (task.state === 'running' || task.state === 'paused')
    if (restart) {
      // Pin both fields even when the caller only supplied the flag. Other edits can arrive during idle().
      patch.savePolicy = 'stage_all'
      const state = task.state
      const idle = this.scheduler.idle(id)
      this.scheduler.cancel(id)
      await idle
      task = this.repo.getTask(id)
      if (task.state !== state || manualReviewOnly(task)) return task
    }
    try {
      this.persistTaskConfig(task, patch, restart)
    } catch (error) {
      // A failed config transaction must not leave a running task without a writer.
      if (restart && task.state === 'running') this.pause(id, 'config_update_failed')
      throw error
    }
    if (restart && task.state === 'paused') return this.resumeTask(id)
    if (restart) this.scheduler.enqueue(id)
    this.emit({ type: 'task', taskId: id })
    return this.repo.getTask(id)
  }

  private persistTaskConfig(task: HuntTask, patch: HuntPatch, resetWork: boolean) {
    const { id } = task
    const { turnCap, savePolicy, folderId, createGroupSubfolders, mediaFilter, brain } = patch
    runTransaction(this.deps.db, () => {
      let checkpoint: HuntTask['checkpoint'] | undefined
      if (brain) {
        // Older evaluations had no item-level attribution. Pin it before replacing the task snapshot.
        for (const item of this.repo.listItems(id)) {
          if (item.analysis && !item.analysis.attribution) {
            this.repo.updateItem(item.id, { analysis: { ...item.analysis, attribution: taskAttribution(task) } })
          }
        }
        checkpoint = {
          ...task.checkpoint,
          modelId: brain.modelId === 'auto' ? undefined : brain.modelId,
          modelName: this.engines.modelName(brain.engineId, brain.modelId)
        }
      }
      this.repo.updateTask(id, {
        turnCap,
        savePolicy,
        folderId,
        createGroupSubfolders,
        mediaFilter,
        checkpoint,
        pauseReason:
          brain && task.state === 'paused' && /^(engine_|codex_)/.test(task.pauseReason ?? '')
            ? 'engine_changed'
            : undefined,
        config: { ...task.config, ...patch },
        plan: task.plan && applyPlan(task.plan, patch)
      })
      if (resetWork) this.repo.resetWork(id)
    })
  }

  submitExtensionGroup(requestId: string, raw: HuntSubmission): HuntReceipt {
    const input = huntGroupSchema.parse(raw)
    const receipt = runTransaction(this.deps.db, () => {
      const requestKey = 'extension-' + requestId
      const task = input.taskId
        ? this.repo.getTask(input.taskId)
        : (this.repo.findTask(requestKey) ??
          this.createTask({
            requestKey,
            title: input.title,
            mode: 'current_page',
            skipEvaluation: true,
            platforms: [input.provider],
            perGroupLimit: Math.max(12, input.items.length)
          }))
      const groups = this.repo.listGroups(task.id)
      const previous = task.checkpoint?.requests?.[requestId]
      const existing = groups.find(
        (g) => g.id === previous || (g.provider === input.provider && g.postKey === input.postKey)
      )
      if (existing)
        return {
          accepted: true as const,
          taskId: task.id,
          groupId: existing.id,
          itemCount: this.repo.groupItems(existing.id).filter(mediaOnly).length,
          added: false
        }
      if (!['draft', 'running', 'completed'].includes(task.state)) throw Error('任务无法接收新组')
      const items = input.items
        .filter((item) => task.mediaFilter === 'all' || item.mediaType === task.mediaFilter)
        .sort((a, b) => a.position - b.position)
        .slice(0, task.config.perGroupLimit)
      const truncated = items.length < input.items.length
      if (
        groups.length >= task.config.targetGroups ||
        this.repo.listItems(task.id).filter(mediaOnly).length + items.length > task.config.maxTotalItems
      )
        throw Error('组图超过当前任务上限')
      const group = this.repo.createGroup(task.id, {
        ...input,
        mediaKind: kind(items.length ? items : input.items),
        coverage: truncated ? 'partial' : input.coverage,
        expectedCount: input.expectedCount ?? (truncated ? input.items.length : undefined)
      })
      if (!items.length && task.mediaFilter !== 'all')
        this.repo.updateGroup(group.id, { state: 'rejected', errorMessage: new MediaFiltered(task.mediaFilter).message })
      for (const item of items) this.repo.createItem(task.id, group.id, item)
      if (!task.plan) this.savePlan(task, defaultPlan(''))
      this.checkpoint(task.id, { requests: { ...task.checkpoint?.requests, [requestId]: group.id } })
      this.repo.updateTask(task.id, {
        state: 'running',
        mode: task.state === 'draft' ? 'current_page' : task.mode,
        config: { ...task.config, autoRun: true }
      })
      return { accepted: true as const, taskId: task.id, groupId: group.id, itemCount: items.length, added: true }
    })
    const { added, ...result } = receipt
    if (added) {
      this.emit({ type: 'group', taskId: result.taskId, groupId: result.groupId })
      this.emit({ type: 'task', taskId: result.taskId })
      this.scheduler.enqueue(result.taskId)
    }
    return result
  }

  private savePlan(task: HuntTask, raw: HuntPlan) {
    const c = task.config
    const { platforms: _, ...settings } = c
    const plan = applyPlan(raw, {
      ...settings,
      ...(c.negativeCriteria?.length && {
        negativeCriteria: [...new Set([...c.negativeCriteria, ...raw.negativeCriteria])].slice(0, 40)
      }),
      mediaFilter: c.mediaFilter === 'all' ? raw.mediaFilter : c.mediaFilter,
      targetGroups: c.targetGroups === 10 ? raw.targetGroups : c.targetGroups,
      perGroupLimit: c.perGroupLimit === 12 ? raw.perGroupLimit : c.perGroupLimit
    })
    if (task.mode === 'links' && c.targetGroups === 10)
      plan.targetGroups = Math.min(30, Math.max(plan.targetGroups, c.links.length))
    if (c.platforms.join(',') !== defaultPlan('').platforms.join(',') || task.mode !== 'keyword')
      plan.platforms = c.platforms
    const suggestedName = plan.suggestedFolderName.trim()
    if (task.mode === 'keyword' && !plan.searchKeywords.length)
      plan.searchKeywords = [(task.prompt.slice(0, 120) || suggestedName || task.title).slice(0, 120)]
    this.repo.updateTask(task.id, {
      title: !task.prompt && !c.title && (c.referenceAssetIds.length || c.referenceFolderId) && suggestedName
        ? suggestedName.slice(0, 80) : undefined,
      plan,
      platforms: plan.platforms,
      mediaFilter: plan.mediaFilter,
      config: {
        ...c,
        platforms: plan.platforms,
        mediaFilter: plan.mediaFilter,
        targetGroups: plan.targetGroups,
        perGroupLimit: plan.perGroupLimit
      }
    })
  }

  private async withRateRetry<T>(id: string, signal: AbortSignal, run: () => Promise<T>): Promise<T> {
    try {
      return await run()
    } catch (error) {
      signal.throwIfAborted()
      const code = (error as { code?: string })?.code
      if (code !== 'engine_rate_limit' && code !== 'CODEX_RATE_LIMITED') throw error
      const task = this.repo.getTask(id)
      if (task.turnsUsed >= task.turnCap) throw new HuntPause('turn_cap')
      const wait = this.deps.rateLimitRetryDelayMs ?? (this.deps.offline || process.env.VITEST ? 10 : 10_000)
      await delay(wait, undefined, { signal })
      signal.throwIfAborted()
      // Re-enter the scheduler once. Only beforeTurn may reserve an actual attempt.
      return run()
    }
  }

  private async turn(id: string, signal: AbortSignal): Promise<HuntTurn> {
    signal.throwIfAborted()
    const task = this.repo.getTask(id)
    if (task.turnsUsed >= task.turnCap) throw new HuntPause('turn_cap')
    const snapshot = task.config.brain ?? defaultBrain
    const { engineId, modelId, effort } = await this.engines.resolve({
      ...snapshot,
      modelId: task.checkpoint?.modelId ?? snapshot.modelId
    })
    signal.throwIfAborted()
    if (!task.checkpoint?.modelId)
      this.checkpoint(id, { modelId, modelName: this.engines.modelName(engineId, modelId) ?? task.checkpoint?.modelName })
    const engine = this.engines.turns(engineId, (actual) => {
      signal.throwIfAborted()
      if (this.repo.getTask(id).checkpoint?.modelId !== actual)
        this.checkpoint(id, { modelId: actual, modelName: this.engines.modelName(engineId, actual) })
    })
    return {
      engine: {
        runBatchTurn: (input) => this.withRateRetry(id, signal, () => engine.runBatchTurn(input)),
        runStructuredTextTurn: (input) => this.withRateRetry(id, signal, () => engine.runStructuredTextTurn(input))
      },
      modelId,
      workspacePath: join(this.deps.library.cache, 'hunt-codex'),
      signal,
      effort,
      priority: 'hunt',
      beforeTurn: () => {
        signal.throwIfAborted()
        if (!this.repo.reserveTurn(id)) throw new HuntPause('turn_cap')
        const { turnsUsed, turnCap } = this.repo.getTask(id)
        this.emit({ type: 'budget', taskId: id, turnsUsed, turnCap })
      }
    }
  }
  private challenge(id: string, data: Challenge): never {
    this.checkpoint(id, { spaceName: data.spaceName, pageUrl: data.pageUrl })
    throw new HuntPause('auth_or_captcha')
  }
  private async run(id: string, signal: AbortSignal) {
    try {
      let task = this.repo.getTask(id)
      if (!['planning', 'running'].includes(task.state)) return
      if (!task.plan) {
        const { referenceAssetIds, referenceFolderId } = task.config
        const references = referenceAssetIds.length || referenceFolderId
          ? await this.resolveReferences({ assetIds: referenceAssetIds, folderId: referenceFolderId ?? undefined }, signal)
          : []
        signal.throwIfAborted()
        if (!references.length && !task.prompt)
          throw Error('所选参考图已移入回收站或不存在，请重新选择参考图或填写找图描述')
        if (references.length && references.length !== referenceAssetIds.length) {
          task = this.repo.getTask(id)
          task.config.referenceAssetIds = references.map((image) => image.assetId)
          this.repo.updateTask(id, { config: task.config })
        }
        const plan = await this.planner.plan(task, await this.turn(id, signal), references)
        signal.throwIfAborted()
        this.savePlan(this.repo.getTask(id), plan)
        if (!this.repo.getTask(id).config.autoRun || task.mode === 'current_page') {
          this.transition(id, 'draft')
          return
        }
        task = this.transition(id, 'running')
      }
      if (!directImport(task) && !manualReviewOnly(task)) this.engines.assertCloud()
      // Resume publication before any new network request can pause this task again.
      await this.publishEvaluated(id, signal)
      signal.throwIfAborted()
      if (manualReviewOnly(task)) await this.reviewStaged(task, signal)
      signal.throwIfAborted()
      const spaceName = task.checkpoint?.spaceName
      if (spaceName) {
        const auth = await this.providerFor(task).checkAuthStatus({ taskId: id, spaceName, signal })
        signal.throwIfAborted()
        if (auth.paused) this.challenge(id, auth)
      }
      await this.discover(task, signal)
      signal.throwIfAborted()
      if (!manualReviewOnly(task)) await this.covers(id, signal)
      signal.throwIfAborted()
      await this.fetchGroups(id, signal)
      signal.throwIfAborted()
      do {
        await this.processMedia(id, signal)
        signal.throwIfAborted()
      } while (this.repo.listItems(id).some((i) => mediaOnly(i) && i.state === 'pending'))
      this.checkpoint(id, { spaceName: undefined, pageUrl: undefined })
      this.transition(id, 'completed')
      await this.providerFor(task)
        .dispose(id)
        .catch(() => undefined)
    } catch (error) {
      if (signal.aborted) return
      if (error instanceof EngineError) {
        this.pause(id, error.code)
        return
      }
      if (error instanceof HuntPause) {
        this.pause(id, error.reason)
        return
      }
      if (error instanceof AuthRequired) {
        this.pause(id, 'auth_or_captcha')
        return
      }
      const code = (error as { code?: string })?.code
      if (code === 'CODEX_RATE_LIMITED' || code === 'CODEX_USAGE_LIMIT' || code === 'CODEX_AUTH_REQUIRED') {
        this.pause(
          id,
          code === 'CODEX_RATE_LIMITED'
            ? 'engine_rate_limit'
            : code === 'CODEX_USAGE_LIMIT'
              ? 'engine_quota'
              : 'codex_auth_required'
        )
        return
      }
      this.scheduler.cancel(id)
      this.repo.resetWork(id)
      this.transition(id, 'failed', { errorMessage: message(error) })
    }
  }

  private async discover(task: HuntTask, signal: AbortSignal) {
    const id = task.id
    if (task.mode === 'current_page') return
    const excluded = new Set(task.checkpoint?.excludedPostKeys ?? [])
    const known = new Set(this.repo.listGroups(id).map((g) => g.provider + ':' + g.postKey))
    const add = (raw: unknown) => {
      const post = discoverySchema.parse(raw),
        key = post.provider + ':' + post.postKey
      if (known.has(key) || known.size >= this.repo.getTask(id).config.targetGroups) return
      if (excluded.size && [...postKeysFor(post)].some((value) => excluded.has(value))) return
      const group = runTransaction(this.deps.db, () => {
        const group = this.repo.createGroup(id, post)
        if (post.coverUrl && !manualReviewOnly(task))
          this.repo.createItem(id, group.id, { position: 0, mediaType: 'image', mediaUrl: post.coverUrl }, 'cover')
        return group
      })
      known.add(key)
      this.emit({ type: 'group', taskId: id, groupId: group.id })
    }
    if (task.mode === 'links') {
      for (const pageUrl of task.config.links)
        add({ pageUrl, postKey: postKeyForUrl(pageUrl), provider: platformForUrl(pageUrl), title: '', coverage: 'unknown' })
      return
    }
    const plan = task.plan!
    const history = task.config.dedupeAcrossTasks === false ? new Set<string>() : this.repo.listKnownPostKeys(id)
    for (const key of excluded) history.add(key)
    const platforms = [...new Set(task.platforms)]
    const skipDouyin = task.config.collector === 'opencli' && task.mediaFilter === 'image'
    if (!known.size && skipDouyin && platforms.length === 1 && platforms[0] === 'douyin')
      throw Error('OpenCLI 的抖音关键词搜索目前仅支持视频；抓图文请同时勾选小红书，或将采集通道切换为 ego-browser')
    const historySize = new Map<string, number>()
    for (const key of history) {
      const provider = key.slice(0, key.indexOf(':'))
      historySize.set(provider, (historySize.get(provider) ?? 0) + 1)
    }
    const cutoff = publicationCutoff(plan.publishTime)
    let skipped = 0,
      filtered = 0
    // Publish a whole keyword round together. A challenge never advances past an unsearched platform.
    for (let index = task.checkpoint?.discoveryIndex ?? 0; index < plan.searchKeywords.length * platforms.length; ) {
      const remaining = this.repo.getTask(id).config.targetGroups - known.size
      if (remaining <= 0) break
      const keyword = plan.searchKeywords[Math.floor(index / platforms.length)]!
      const queues = []
      for (const provider of platforms.slice(index % platforms.length)) {
        if (skipDouyin && provider === 'douyin') {
          index++
          continue
        }
        const result = await this.providerFor(task).discoverByKeyword({
          taskId: id,
          signal,
          spaceName: task.checkpoint?.spaceName,
          provider,
          keyword,
          limit: Math.min(30, remaining * 2 + (historySize.get(provider) ?? 0)),
          publishTime: plan.publishTime,
          sort: plan.sort,
          minLikes: plan.minLikes,
          mediaFilter: task.mediaFilter
        })
        signal.throwIfAborted()
        if (!Array.isArray(result)) this.challenge(id, result)
        const rows = result.filter((post) => {
          const key = provider + ':' + post.postKey
          if (post.provider !== provider || known.has(key)) return false
          if ([...postKeysFor(post)].some((value) => history.has(value))) {
            skipped++
            return false
          }
          if (
            (task.mediaFilter === 'image' && post.mediaKind === 'video') ||
            (task.mediaFilter === 'video' && post.mediaKind === 'image') ||
            (post.likes !== undefined && post.likes < plan.minLikes) ||
            (cutoff && post.publishedAt && Date.parse(post.publishedAt) < cutoff)
          ) {
            filtered++
            return false
          }
          return true
        })
        if (plan.sort === 'most-liked') rows.sort((a, b) => (b.likes ?? -1) - (a.likes ?? -1))
        if (plan.sort === 'most-collected') rows.sort((a, b) => (b.collections ?? -1) - (a.collections ?? -1))
        if (plan.sort === 'latest')
          rows.sort((a, b) => (Date.parse(b.publishedAt ?? '') || 0) - (Date.parse(a.publishedAt ?? '') || 0))
        queues.push(rows)
        index++
      }
      while (queues.some((q) => q.length) && known.size < this.repo.getTask(id).config.targetGroups) {
        for (const q of queues) {
          const row = q.shift()
          if (row) add(row)
        }
      }
      if (known.size) this.checkpoint(id, { discoveryIndex: index })
    }
    if (!known.size && excluded.size) return
    if (!known.size && skipped) throw Error('本次符合条件的作品此前均已采集过，可关闭“跳过历史重复”或更换关键词')
    if (!known.size && filtered) throw Error('未发现满足媒体类型、点赞和发布时间条件的新作品，请放宽筛选或更换关键词')
    if (!known.size) throw Error('未发现可用作品，请检查登录状态、关键词或作品链接')
  }

  private limits(id: string) {
    const task = this.repo.getTask(id)
    return {
      batchSize: task.config.batchSize,
      concurrency: Math.min(task.config.concurrency, Math.max(1, task.turnCap - task.turnsUsed))
    }
  }

  private saveStaged(item: HuntItem, data: StagedMedia, task: HuntTask, signal: AbortSignal) {
    this.repo.updateItem(item.id, { ...stagedFields(item, data, task), attempts: Math.max(1, item.attempts) })
    // For manual review and single_best, only the eventual selection may attach a hash match.
    if (mediaOnly(item) && !manualReviewOnly(task) && task.savePolicy !== 'single_best' && task.config.dedupeAcrossTasks !== false)
      this.imports.reuseInTransaction(item.id, signal)
  }
  private stagedEvent(item: HuntItem) {
    this.emitItem(item)
    if (item.assetId) this.deps.onImported?.(item.assetId)
  }
  private async stageItems(id: string, items: HuntItem[], signal: AbortSignal) {
    await inBatches(
      items.filter((i) => i.state === 'pending'),
      () => ({ batchSize: 1, concurrency: this.repo.getTask(id).config.concurrency }),
      signal,
      async (batch) => {
        const item = batch[0]!
        // A task resumed from an older build may already have incompatible pending items.
        const filter = this.repo.getTask(id).mediaFilter
        if (mediaOnly(item) && filter !== 'all' && filter !== item.mediaType) {
          this.item(item, { state: 'rejected', decision: 'reject', reason: '媒体类型不符合任务要求' })
          return
        }
        this.item(item, { state: 'downloading', attempts: item.attempts + 1 })
        try {
          const data = await this.staging.stage(item, signal)
          if (signal.aborted) {
            await this.staging.remove({ ...item, ...data })
            signal.throwIfAborted()
          }
          const task = this.repo.getTask(id)
          runTransaction(this.deps.db, () => {
            this.repo.updateTask(id, { bytesUsed: task.bytesUsed + data.bytes })
            this.saveStaged(this.repo.getItem(item.id), data, task, signal)
          })
          this.stagedEvent(this.repo.getItem(item.id))
        } catch (error) {
          signal.throwIfAborted()
          if (error instanceof AuthRequired) throw error
          this.item(item, { state: 'failed', errorMessage: message(error) })
          if (!mediaOnly(item))
            this.group(this.repo.getGroup(item.groupId), { coverDecision: 'review', coverReason: '封面不可用' })
        }
      }
    )
  }
  private async covers(id: string, signal: AbortSignal) {
    await this.stageItems(
      id,
      this.repo.listItems(id).filter((i) => !mediaOnly(i)),
      signal
    )
    signal.throwIfAborted()
    const items = this.repo.listItems(id).filter((i) => i.role === 'cover' && i.state === 'staged' && !i.decision)
    await inBatches(
      items,
      () => this.limits(id),
      signal,
      async (batch) => {
        const images = await Promise.all(
          batch.map(async (i) => ({ assetId: i.groupId, path: await this.staging.requireFile(i, true) }))
        )
        const turn = await this.turn(id, signal)
        signal.throwIfAborted()
        const task = this.repo.getTask(id)
        const results = await this.classifier.classify(images, task.plan!, turn)
        signal.throwIfAborted()
        for (const { groupId, decision, score, reason } of results) {
          const item = batch.find((i) => i.groupId === groupId)!
          const skip = decision === 'reject' && task.savePolicy !== 'stage_all'
          this.group(this.repo.getGroup(groupId), {
            coverDecision: decision,
            coverReason: reason,
            state: skip ? 'rejected' : 'discovered'
          })
          this.item(item, { state: skip ? 'rejected' : 'staged', decision, score, reason })
        }
      }
    )
  }
  private async fetchGroups(id: string, signal: AbortSignal) {
    for (const group of this.repo.listGroups(id)) {
      signal.throwIfAborted()
      if (group.state !== 'discovered' || this.repo.groupItems(group.id).some(mediaOnly)) continue
      const remaining = this.repo.getTask(id).config.maxTotalItems - this.repo.listItems(id).filter(mediaOnly).length
      if (remaining <= 0) {
        this.group(group, { state: 'rejected', errorMessage: '已达总条目上限' })
        continue
      }
      const task = this.repo.getTask(id)
      const limit = Math.min(remaining, task.config.perGroupLimit)
      this.group(group, { state: 'fetching' })
      let staged: StagedMedia[] = []
      const published = new Set<StagedMedia>()
      try {
        const result = await this.providerFor(task).fetchGroupByUrl({
          taskId: id,
          provider: group.provider,
          pageUrl: group.pageUrl,
          mediaFilter: task.mediaFilter,
          limit,
          spaceName: task.checkpoint?.spaceName,
          signal
        })
        if ('paused' in result) {
          signal.throwIfAborted()
          this.challenge(id, result)
        }
        const { staged: local, ...submission } = result
        staged = local ?? []
        signal.throwIfAborted()
        const post = huntGroupSchema.parse(submission)
        if (local && local.length !== post.items.length) throw Error('暂存条目数量不匹配')
        const currentLimit = this.repo.getTask(id).config
        const allowed = Math.min(
          currentLimit.perGroupLimit,
          currentLimit.maxTotalItems - this.repo.listItems(id).filter(mediaOnly).length
        )
        if (allowed <= 0) {
          this.group(group, { state: 'rejected', errorMessage: '已达总条目上限' })
          continue
        }
        // Bind local files to their original entries before filtering, sorting or applying limits.
        const selected = post.items
          .map((media, index) => ({ media, data: local?.[index] }))
          .filter(({ media }) => task.mediaFilter === 'all' || media.mediaType === task.mediaFilter)
          .sort((a, b) => a.media.position - b.media.position)
          .slice(0, allowed)
        if (!selected.length && task.mediaFilter !== 'all') throw new MediaFiltered(task.mediaFilter)
        const items = selected.map(({ media }) => media)
        runTransaction(this.deps.db, () => {
          const current = this.repo.getTask(id)
          let bytes = 0
          for (const { media, data } of selected) {
            const item = this.repo.createItem(id, group.id, media)
            if (data) {
              bytes += data.bytes
              this.saveStaged(item, data, current, signal)
            }
          }
          if (bytes) this.repo.updateTask(id, { bytesUsed: current.bytesUsed + bytes })
          this.repo.updateGroup(group.id, {
            title: post.title || group.title,
            note: post.note,
            author: post.author,
            mediaKind: kind(items),
            expectedCount: post.expectedCount,
            coverage: items.length < (post.expectedCount ?? post.items.length) ? 'partial' : post.coverage,
            state: 'staged',
            errorMessage: null
          })
        })
        // Only retain files after the transaction has committed successfully.
        for (const { data } of selected) if (data) published.add(data)
        this.emit({ type: 'group', taskId: id, groupId: group.id })
        if (local) for (const item of this.repo.groupItems(group.id).filter(mediaOnly)) this.stagedEvent(item)
      } catch (error) {
        signal.throwIfAborted()
        if (error instanceof HuntPause || error instanceof AuthRequired) throw error
        if (error instanceof MediaFiltered) {
          this.group(group, {
            state: 'rejected',
            mediaKind: error.filter === 'image' ? 'video' : 'image',
            errorMessage: error.message
          })
          continue
        }
        this.group(group, { state: 'failed', errorMessage: message(error) })
        if (task.config.collector === 'opencli' && this.repo.listGroups(id).every((g) => g.state === 'failed')) throw error
      } finally {
        await Promise.all(
          staged.filter((data) => !published.has(data)).map((data) => this.staging.remove({ taskId: id, ...data }))
        )
      }
    }
  }

  private commitPrefilter(id: string, result: PrefilterResult, signal: AbortSignal) {
    return runTransaction(this.deps.db, () => {
      signal.throwIfAborted()
      const task = this.repo.getTask(id)
      const changed: HuntItem[] = []
      if (task.state !== 'running' || directImport(task) || isSilentExtensionTask(task) ||
          task.config.localPrefilter === false || task.config.dedupeAcrossTasks === false) return changed
      const skipped = { ...task.checkpoint?.localPrefilter?.skipped }
      const review = task.savePolicy === 'stage_all'
      for (const [itemId, match] of result.matches) {
        const item = this.repo.getItem(itemId)
        if (item.taskId !== id || !needsEvaluation(item) || item.mediaType !== 'image' ||
            !this.deps.assets.isActive(match.id, match.hash)) continue
        this.repo.updateItem(itemId, {
          state: review ? 'review' : 'rejected',
          decision: review ? 'review' : 'reject',
          reason: '本地视觉去重：与库中已有素材高度相似，已省去 AI 识别'
        })
        skipped[itemId] = { kind: 'near_duplicate', matchedAssetId: match.id }
        changed.push(item)
      }
      if (changed.length) this.checkpoint(id, { localPrefilter: { skipped, policyVersion: result.policyVersion } })
      return changed
    })
  }

  private async prefilter(task: HuntTask, signal: AbortSignal) {
    const { id } = task
    const pending = () => this.repo.listItems(id).filter(needsEvaluation)
    const items = pending()
    const local = this.deps.localPrefilter
    if (!local || !items.length || task.config.localPrefilter === false || isSilentExtensionTask(task)) return items
    let result: PrefilterResult
    try {
      result = await local.inspect(task, items, this.staging, signal)
    } catch {
      signal.throwIfAborted()
      return pending()
    }
    signal.throwIfAborted()
    const changed = result.matches.size ? this.commitPrefilter(id, result, signal) : []
    if (changed.length) {
      for (const item of changed) this.emitItem(item)
      for (const groupId of new Set(changed.map((item) => item.groupId))) this.refreshGroup(groupId)
      if (this.repo.getTask(id).savePolicy === 'single_best') await this.publishEvaluated(id, signal)
    }
    signal.throwIfAborted()
    const current = this.repo.getTask(id)
    return current.config.localPrefilter === false ? pending() : prioritize(pending(), result.scores, current.savePolicy)
  }

  private async reviewStaged(task: HuntTask, signal: AbortSignal) {
    const staged = await this.prefilter(task, signal)
    signal.throwIfAborted()
    if (!staged.length) return
    const changed = runTransaction(this.deps.db, () => {
      const pending = staged.filter((item) => needsEvaluation(this.repo.getItem(item.id)))
      for (const item of pending) this.repo.updateItem(item.id, { state: 'review', decision: 'review' })
      return pending
    })
    for (const item of changed) this.emitItem(item)
    for (const groupId of new Set(changed.map((item) => item.groupId))) this.refreshGroup(groupId)
  }

  private async processMedia(id: string, signal: AbortSignal) {
    await this.stageItems(id, this.repo.listItems(id).filter(mediaOnly), signal)
    signal.throwIfAborted()
    const task = this.repo.getTask(id)
    // A resumed group's last pending download may have just failed a local filter.
    // It can now be ready even if there is nothing left for an AI batch.
    if (task.savePolicy === 'single_best' || directImport(task)) await this.publishEvaluated(id, signal)
    if (manualReviewOnly(task)) await this.reviewStaged(task, signal)
    if (directImport(task) || manualReviewOnly(task)) {
      signal.throwIfAborted()
      for (const group of this.repo.listGroups(id)) this.refreshGroup(group.id)
      return
    }
    const staged = await this.prefilter(task, signal)
    await inBatches(
      staged,
      () => this.limits(id),
      signal,
      async (batch) => {
        const images = await Promise.all(
          batch.map(async (i) => ({ assetId: i.id, path: await this.staging.requireFile(i, true) }))
        )
        const turn = await this.turn(id, signal)
        signal.throwIfAborted()
        for (const item of batch) this.item(item, { state: 'evaluating' })
        for (const groupId of new Set(batch.map((i) => i.groupId))) this.refreshGroup(groupId)
        const task = this.repo.getTask(id)
        const { results, modelId } = await this.evaluator.evaluate(images, task.plan!, turn)
        const attribution = { engineId: task.config.brain?.engineId ?? defaultBrain.engineId, modelId }
        // Persist the complete batch before any asynchronous import. A restart
        // replays only publication, never another paid turn for a saved decision.
        const savedIds = runTransaction(this.deps.db, () => {
          signal.throwIfAborted()
          const current = this.repo.getTask(id)
          if (current.state !== 'running' || manualReviewOnly(current)) return []
          const ids: string[] = []
          for (const r of results) {
            if (this.repo.getItem(r.itemId).state !== 'evaluating') continue
            this.repo.updateItem(r.itemId, {
              state: 'staged',
              decision: r.decision,
              score: r.matchScore,
              reason: r.reasons.join('，'),
              flags: r.flags,
              analysis: r.analysis && { ...r.analysis, attribution }
            })
            ids.push(r.itemId)
          }
          return ids
        })
        if (savedIds.length) await this.publishEvaluated(id, signal, savedIds)
      },
      'settle-in-flight'
    )
    signal.throwIfAborted()
    for (const group of this.repo.listGroups(id)) this.refreshGroup(group.id)
  }

  private async publishSingleBest(task: HuntTask, groupId: string, signal: AbortSignal) {
    const media = this.repo.groupItems(groupId).filter(mediaOnly)
    if (media.some((item) =>
      ['pending', 'downloading', 'evaluating'].includes(item.state) || (item.state === 'staged' && !item.decision)
    )) return

    const staged = media.filter((item) => item.state === 'staged')
    if (!staged.length) return
    const existing = media.some((item) => item.state === 'imported')
    const winner = existing ? undefined : singleBest(task, staged)
    let note = existing ? '单张精选：本组已有入库素材' : '单张精选：本组无符合条件的素材'
    let review = false
    if (winner) {
      if (winner.decision === 'accept' && winner.analysis) {
        try {
          await this.imports.importItem(winner, signal)
        } catch (error) {
          signal.throwIfAborted()
          if (!this.repo.groupItems(groupId).some((item) => mediaOnly(item) && item.state === 'imported')) {
            this.item(winner, { state: 'failed', errorMessage: message(error) })
          }
        }
        signal.throwIfAborted()
      } else {
        review = true
      }
      const state = this.repo.getItem(winner.id).state
      if (review || state === 'review') note = '单张精选：本组第 #' + (winner.position + 1) + ' 项待审核'
      else if (state === 'imported') note = '单张精选：本组已保留第 #' + (winner.position + 1) + ' 项'
      else if (state === 'failed') note = '单张精选：本组最佳项入库失败'
      else note = '单张精选：本组已有入库素材'
    }

    // Publish the review choice and all runners-up together. An interrupted
    // import can safely resume here because the imported winner is durable.
    const remaining = this.repo.groupItems(groupId).filter((item) => mediaOnly(item) && item.state === 'staged')
    runTransaction(this.deps.db, () => {
      for (const item of remaining) {
        this.repo.updateItem(item.id, review && item.id === winner?.id
          ? { state: 'review' }
          : { state: 'rejected', reason: [item.reason, note].filter(Boolean).join(' · ') })
      }
    })
    for (const item of remaining) this.emitItem(item)
    this.refreshGroup(groupId)
  }

  private async publishEvaluated(id: string, signal: AbortSignal, itemIds?: string[]) {
    const previous = this.publications.get(id) ?? Promise.resolve()
    const current = previous
      .catch(() => undefined)
      .then(async () => {
        signal.throwIfAborted()
        const items = itemIds ? itemIds.map((itemId) => this.repo.getItem(itemId)) : this.repo.listItems(id)
        const checkedGroups = new Set<string>()
        for (const item of items) {
          signal.throwIfAborted()
          if (!mediaOnly(item) || item.state !== 'staged' || checkedGroups.has(item.groupId)) continue
          const task = this.repo.getTask(id)
          if (task.savePolicy === 'single_best') {
            checkedGroups.add(item.groupId)
            await this.publishSingleBest(task, item.groupId, signal)
            continue
          }
          const direct = directImport(task)
          if (!direct && !item.decision) continue
          const decision = direct ? 'accept' : policyDecision(task, this.repo.getGroup(item.groupId), item)
          if (decision === 'accept') {
            try {
              // importItem uses attribution saved atomically with this item's decision.
              await this.imports.importItem(item, signal)
              continue // the importer emits and refreshes the group after commit
            } catch (error) {
              signal.throwIfAborted()
              this.item(item, { state: 'failed', errorMessage: message(error) })
            }
          } else {
            this.item(item, { state: decision === 'review' ? 'review' : 'rejected' })
          }
          this.refreshGroup(item.groupId)
        }
      })
    this.publications.set(id, current)
    try {
      await current
    } finally {
      if (this.publications.get(id) === current) this.publications.delete(id)
    }
  }
  dispose() {
    this.scheduler.dispose()
  }
}
