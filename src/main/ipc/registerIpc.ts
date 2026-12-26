import type { PromptStudioService } from '../services/studio/PromptStudioService'
import { appendNotesSchema, boardDataSchema, copyBoardSchema, exportBoardSchema, generateBriefSchema, saveBoardSchema } from '@shared/schemas/studio'
import type { HuntService } from '../services/hunt/HuntService'
import { huntPickReferenceAssetsSchema } from '@shared/schemas/hunt'
import { collectorIdSchema, engineSelectionSchema, engineListSchema, huntInputSchema, huntStartSchema, huntUpdateSchema, huntItemIds, huntDeleteGroupSchema, huntGroupFolderSchema, huntGroupSchema } from '@shared/schemas/hunt'
import { app, BrowserWindow, Menu, clipboard, dialog, ipcMain, nativeImage, shell } from 'electron'
import type { IpcMainInvokeEvent, WebContents } from 'electron'
import { z } from 'zod'
import { IPC } from '@shared/constants/ipc'
import { affectsCollectionSuggestions, affectsDuplicateScan } from '@shared/libraryChanges'
import { assetQuerySchema, createFolderSchema, createTagSchema, exportAssetsSchema, folderAssetSchema, idSchema, importPathsSchema, mergeTagSchema, moveFolderAssetsSchema, renameAssetSchema, renameFolderSchema, renameTagSchema, setFavoriteSchema, setNotesSchema, setRatingSchema, tagAssetSchema } from '@shared/schemas/ipc'
import { saveCapturedFrameSchema } from '@shared/schemas/ipc'
import type { AppPreferences, DesktopAction, LibraryChangeEvent, LibraryChangeKind } from '@shared/types/domain'
import type { AssetImporter } from '../services/assets/AssetImporter'
import type { AssetRepository } from '../database/repositories/AssetRepository'
import type { FolderRepository } from '../database/repositories/FolderRepository'
import type { TagRepository } from '../database/repositories/TagRepository'
import type { SettingsRepository } from '../database/repositories/SettingsRepository'
import type { SmartCollectionService } from '../services/smartCollections/SmartCollectionService'
import type { CollectionSuggestionService } from '../services/smartCollections/CollectionSuggestionService'
import { smartCollectionInputSchema, smartCollectionPreviewSchema, smartCollectionUpdateSchema } from '@shared/schemas/smartCollections'
import type { LibraryDirectories } from '../services/filesystem/LibraryPaths'
import { logger, serializeError } from '../logger'
import { MuseError, toPublicError } from '../errors'
import type { AIAnalysisService } from '../services/ai/AIService'
import { aiAnalyzeAssetsSchema, aiProviderRequestSchema, aiProviderSecretSchema, aiSettingsPatchSchema, aiTermMutationSchema } from '@shared/schemas/ai'
import { ruleSignatureSchema } from '@shared/schemas/collectionSuggestions'
import { naturalSearchHistoryLimitSchema, naturalSearchParseRequestSchema, naturalSearchRemoveChipSchema, naturalSearchSaveSchema } from '@shared/schemas/naturalSearch'
import type { NaturalLanguageSearchService } from '../services/search/NaturalLanguageSearchService'
import type { VisualEmbeddingService } from '../services/embeddings/VisualEmbeddingService'
import { findSimilarGroupSchema, findSimilarSchema, regenerateEmbeddingSchema, visualIndexPreferenceSchema } from '@shared/schemas/visualSimilarity'
import { duplicateCleanupSchema, duplicateKindSchema } from '@shared/schemas/duplicates'
import type { DuplicateDetectionService } from '../services/duplicates/DuplicateDetectionService'
import type { MuseAgentService } from '../services/agent/MuseAgentService'
import type { TrashService } from '../services/assets/TrashService'
import type { AssetSourceRepository } from '../database/repositories/AssetSourceRepository'
import type { WebCollectorBridge } from '../services/webCollector/WebCollectorBridge'
import type { WebCollectorPairingService } from '../services/webCollector/WebCollectorPairingService'
import { museAgentApprovalResolutionSchema, museAgentContextSchema, museAgentConversationListSchema, museAgentMessageListSchema, museAgentSendSchema } from '@shared/schemas/museAgent'
import { ClipboardService } from '../services/clipboard/ClipboardService'
import { ClipboardImportService } from '../services/clipboard/ClipboardImportService'
import type { LibraryTransferService } from '../services/filesystem/LibraryTransferService'
import { validateExistingLibrary } from '../services/filesystem/LibraryTransferService'
import type { LibraryLocationService } from '../services/desktop/LibraryLocationService'
import { validateExportDirectory, type AssetExportService } from '../services/assets/AssetExportService'
import type { PinWindowService } from '../services/desktop/PinWindowService'
import type { LibraryHealthService } from '../services/desktop/LibraryHealthService'
import { saveCapturedFrame } from '../services/assets/saveCapturedFrame'

interface IpcDependencies {
  assets: AssetRepository
  assetExport: AssetExportService
  pinWindows: PinWindowService
  trash: TrashService
  importer: AssetImporter
  folders: FolderRepository
  tags: TagRepository
  settings: SettingsRepository
  smartCollections: SmartCollectionService
  collectionSuggestions: CollectionSuggestionService
  library: LibraryDirectories
  ai: AIAnalysisService
  search: NaturalLanguageSearchService
  visualSimilarity: VisualEmbeddingService
  duplicates: DuplicateDetectionService
  agent: MuseAgentService
  assetSources: AssetSourceRepository
  hunt: HuntService
  studio: PromptStudioService
  webCollector: WebCollectorBridge
  webCollectorPairing: WebCollectorPairingService
  libraryTransfer: LibraryTransferService
  libraryLocation: LibraryLocationService
  libraryHealth: LibraryHealthService
}

const idListSchema = z.array(idSchema).min(1).max(5000)
const contextMenuSchema = z.object({ assetId: idSchema, selectedAssetIds: idListSchema })
const codexLoginSchema = z.object({ deviceCode: z.boolean().default(false) })
const preferenceSchema = z.object({
  sidebarWidth: z.number().min(190).max(360).optional(),
  inspectorWidth: z.number().min(300).max(520).optional(),
  galleryZoom: z.number().min(0).max(1).optional(),
  galleryView: z.enum(['masonry', 'grid']).optional()
})

export function registerIpc(dependencies: IpcDependencies): void {
  const clipboardService = new ClipboardService()
  const clipboardImporter = new ClipboardImportService(clipboardService, dependencies.importer, dependencies.library)
  const exportDirectories = new WeakMap<WebContents, { selected: string; canonical: string }>()
  const emitChange = (kind: LibraryChangeKind, assetIds?: string[]): void => {
    if (affectsCollectionSuggestions(kind)) dependencies.collectionSuggestions.invalidate()
    if (affectsDuplicateScan(kind)) dependencies.duplicates.invalidate()
    const payload: LibraryChangeEvent = { kind, assetIds }
    BrowserWindow.getAllWindows().forEach((window) => window.webContents.send(IPC.app.libraryChanged, payload))
  }
  const emitAction = (window: BrowserWindow, action: DesktopAction): void => window.webContents.send(IPC.app.desktopAction, action)
  const moveAssetsToTrash = (ids: string[]): void => {
    if (!ids.length) return
    dependencies.assets.softDelete(ids)
    dependencies.ai.queue.cancel(ids)
    emitChange('asset:deleted', ids)
  }
  const handle = <T>(channel: string, schema: z.ZodType<T>, handler: (value: T, event: IpcMainInvokeEvent) => unknown): void => {
    ipcMain.handle(channel, async (event, payload) => {
      try { return await handler(schema.parse(payload), event) }
      catch (error) {
        if (error instanceof z.ZodError && (channel.startsWith('studio:') || channel === IPC.assets.appendNotes)) {
          const message = error.issues.some(issue => issue.path[0] === 'pngBytes')
            ? '参考板必须是有效的 PNG 图片，大小不能超过 24 MB。'
            : '请检查样图数量、标题、备注长度及引擎设置。'
          throw toPublicError(new MuseError('INVALID_STUDIO_INPUT', message))
        }
        logger.error(`IPC handler failed: ${channel}`, serializeError(error))
        throw toPublicError(error)
      }
    })
  }
  handle(IPC.hunt.pickReferenceAssets, huntPickReferenceAssetsSchema, (input) => dependencies.hunt.pickReferenceAssets(input))
  handle(IPC.hunt.planPrompt, huntInputSchema, (input) => dependencies.hunt.planPrompt(input))
  handle(IPC.hunt.createAndStart, huntStartSchema, (input) => dependencies.hunt.createAndStart(input))
  handle(IPC.hunt.listTasks, z.undefined(), () => dependencies.hunt.listTasks())
  handle(IPC.hunt.getTaskDetail, idSchema, (taskId) => dependencies.hunt.getTaskDetail(taskId))
  handle(IPC.hunt.pauseTask, idSchema, (taskId) => dependencies.hunt.pauseTask(taskId))
  handle(IPC.hunt.resumeTask, idSchema, (taskId) => dependencies.hunt.resumeTask(taskId))
  handle(IPC.hunt.stopTask, idSchema, (taskId) => dependencies.hunt.stopTask(taskId))
  handle(IPC.hunt.archiveTask, idSchema, (taskId) => dependencies.hunt.archiveTask(taskId))
  handle(IPC.hunt.deleteTask, idSchema, (taskId) => dependencies.hunt.deleteTask(taskId))
  handle(IPC.hunt.updateTaskConfig, huntUpdateSchema, ({ taskId, patch }) => dependencies.hunt.updateTaskConfig(taskId, patch))
  handle(IPC.hunt.rescueItems, huntItemIds, (itemIds) => dependencies.hunt.rescueItems(itemIds))
  handle(IPC.hunt.rejectItems, huntItemIds, (itemIds) => dependencies.hunt.rejectItems(itemIds))
  handle(IPC.hunt.deleteGroup, huntDeleteGroupSchema, async ({ groupId, trashAssets }) => {
    const result = await dependencies.hunt.deleteGroup(groupId, trashAssets)
    if (result.trashedAssetIds.length) {
      dependencies.ai.queue.cancel(result.trashedAssetIds)
      emitChange('asset:deleted', result.trashedAssetIds)
    }
    return result
  })
  handle(IPC.hunt.assignGroupFolder, huntGroupFolderSchema, ({ groupId, ...input }) => {
    const assetIds = dependencies.hunt.assignGroupFolder(groupId, input)
    if (assetIds.length) emitChange('asset:updated', assetIds)
    return assetIds
  })
  handle(IPC.hunt.assignTaskFolder, z.strictObject({ taskId: idSchema, folderId: idSchema }), ({ taskId, folderId }) => {
    const count = dependencies.hunt.assignTaskFolder(taskId, folderId)
    if (count) emitChange('asset:updated', dependencies.hunt.getTaskDetail(taskId).activeAssetIds)
    return count
  })
  handle(IPC.hunt.continueMoreGroups, idSchema, taskId => dependencies.hunt.continueMoreGroups(taskId))
  handle(IPC.hunt.trashTaskAssets, z.strictObject({ taskId: idSchema, assetIds: huntItemIds }), ({ taskId, assetIds }) => {
    const count = dependencies.hunt.trashTaskAssets(taskId, assetIds)
    if (count) {
      dependencies.ai.queue.cancel(assetIds)
      emitChange('asset:deleted', assetIds)
    }
    return count
  })
  handle(IPC.hunt.approveGroup, idSchema, (groupId) => dependencies.hunt.approveGroup(groupId))
  handle(IPC.hunt.cleanupExpiredCache, z.undefined(), () => dependencies.hunt.cleanupExpiredCache())
  handle(IPC.hunt.getBrainConfig, z.undefined(), () => dependencies.hunt.getBrainConfig())
  handle(IPC.hunt.setCollectorConfig, collectorIdSchema, collector => dependencies.hunt.setCollectorConfig(collector))
  handle(IPC.hunt.refreshCollectors, z.undefined(), () => dependencies.hunt.refreshCollectors())
  handle(IPC.hunt.setBrainConfig, engineSelectionSchema, input => dependencies.hunt.setBrainConfig(input))
  handle(IPC.hunt.listEngineModels, engineListSchema, input => dependencies.hunt.listEngineModels(input.engineId,input.forceRefresh))
  handle(IPC.hunt.testEngineVision, engineSelectionSchema, input => dependencies.hunt.testEngineVision(input))
  handle(IPC.hunt.getCapabilities, z.undefined(), () => dependencies.hunt.getCapabilities())
  handle(IPC.hunt.submitExtensionGroup, z.strictObject({ requestId: z.string().uuid(), payload: huntGroupSchema }), ({ requestId, payload }) => dependencies.hunt.submitExtensionGroup(requestId, payload))

  const importWithDialog = async (folderId?: string) => {
    const images = ['jpg', 'jpeg', 'png', 'webp', 'gif']
    const videos = ['mp4', 'mov', 'webm']
    const result = await dialog.showOpenDialog({
      title: '导入图片与视频到 Muse', properties: ['openFile', 'multiSelections'],
      filters: [
        { name: '图片与视频', extensions: [...images, ...videos] },
        { name: '图片', extensions: images },
        { name: '视频', extensions: videos }
      ]
    })
    if (result.canceled) return { imported: [], duplicateIds: [], failures: [] }
    const imported = await dependencies.importer.import(result.filePaths, 'local', folderId)
    if (imported.imported.length) emitChange('asset:created', imported.imported.map((asset) => asset.id))
    return imported
  }

  ipcMain.handle(IPC.app.getBootstrap, () => ({
    appVersion: app.getVersion(),
    libraryName: 'Muse Library', libraryPath: dependencies.library.root,
    stats: dependencies.assets.stats(), folders: dependencies.folders.list(), tags: dependencies.tags.list(), smartCollections: dependencies.smartCollections.list(),
    platform: normalizePlatform(), preferences: dependencies.settings.getPreferences()
  }))
  handle(IPC.app.updatePreferences, preferenceSchema, (patch) => dependencies.settings.updatePreferences(patch as Partial<AppPreferences>))
  ipcMain.handle(IPC.ai.getSettings, () => dependencies.ai.getSettings())
  handle(IPC.ai.updateSettings, aiSettingsPatchSchema, (patch) => dependencies.ai.updateSettings(patch))
  ipcMain.handle(IPC.ai.listProviders, () => dependencies.ai.listProviders())
  ipcMain.handle(IPC.ai.detectLocalProviders, () => dependencies.ai.detectLocalProviders())
  handle(IPC.ai.testConnection, aiProviderRequestSchema, ({ providerId }) => dependencies.ai.testConnection(providerId))
  handle(IPC.ai.listModels, aiProviderRequestSchema, ({ providerId }) => dependencies.ai.listModels(providerId))
  handle(IPC.ai.setProviderSecret, aiProviderSecretSchema, ({ providerId, secret }) => dependencies.ai.setProviderSecret(providerId, secret))
  handle(IPC.ai.clearProviderSecret, aiProviderRequestSchema, ({ providerId }) => dependencies.ai.clearProviderSecret(providerId))
  handle(IPC.ai.analyzeAssets, aiAnalyzeAssetsSchema, ({ assetIds, force }) => dependencies.ai.analyze(assetIds, force))
  handle(IPC.ai.cancel, idListSchema, (ids) => dependencies.ai.queue.cancel(ids))
  ipcMain.handle(IPC.ai.pause, () => { dependencies.ai.queue.pause(); return dependencies.ai.queue.status() })
  ipcMain.handle(IPC.ai.resume, () => { dependencies.ai.queue.resume(); return dependencies.ai.queue.status() })
  handle(IPC.ai.clearQueue, z.undefined(), () => dependencies.ai.queue.clear())
  ipcMain.handle(IPC.ai.getQueueStatus, () => dependencies.ai.queue.status())
  ipcMain.handle(IPC.ai.suggestions, () => dependencies.ai.suggestions())
  ipcMain.handle(IPC.ai.codexAccount, () => dependencies.ai.codexAccount())
  handle(IPC.ai.codexLogin, codexLoginSchema, async ({ deviceCode }) => {
    const result = await dependencies.ai.codexLogin(deviceCode)
    const url = result.type === 'chatgpt' ? result.authUrl : result.verificationUrl
    if (url) await shell.openExternal(url)
    return result
  })
  ipcMain.handle(IPC.ai.codexLogout, () => dependencies.ai.codexLogout())
  ipcMain.handle(IPC.ai.codexUsage, () => dependencies.ai.codexUsage())
  dependencies.ai.onCodexChanged(() => BrowserWindow.getAllWindows().forEach((window) => window.webContents.send(IPC.ai.codexChanged)))
  handle(IPC.ai.addTerm, aiTermMutationSchema, ({ assetId, type, value }) => { dependencies.ai.addManualTerm(assetId, type, value); emitChange('ai:updated', [assetId]) })
  handle(IPC.ai.removeTerm, aiTermMutationSchema, ({ assetId, type, value }) => { dependencies.ai.removeTerm(assetId, type, value); emitChange('ai:updated', [assetId]) })

  handle(IPC.assets.list, assetQuerySchema, (query) => query.search || query.naturalSearch || query.searchResultSetId ? dependencies.search.listHybridAssets(query) : query.smartCollectionId ? dependencies.smartCollections.listAssets(query.smartCollectionId, query) : dependencies.assets.list(query))
  handle(IPC.assets.get, idSchema, (id) => dependencies.assets.get(id))
  handle(IPC.assets.sources, idSchema, (id) => dependencies.assetSources.list(id))
  handle(IPC.assets.toggleFavorite, idSchema, (id) => { const asset = dependencies.assets.toggleFavorite(id); emitChange('asset:updated', [id]); return asset })
  handle(IPC.assets.setFavorite, setFavoriteSchema, ({ assetIds, favorite }) => {
    const affectedCount = dependencies.assets.setFavorite(assetIds, favorite)
    emitChange('asset:updated', assetIds)
    return affectedCount
  })
  handle(IPC.assets.setRating, setRatingSchema, ({ assetIds, rating }) => {
    const affectedCount = dependencies.assets.setRating(assetIds, rating)
    emitChange('asset:updated', assetIds)
    return affectedCount
  })
  handle(IPC.studio.getBoardData, boardDataSchema, input => dependencies.studio.getBoardData(input))
  handle(IPC.studio.generatePromptBrief, generateBriefSchema, input => dependencies.studio.generatePromptBrief(input))
  handle(IPC.studio.copyBoardImage, copyBoardSchema, input => dependencies.studio.copyBoardImage(input))
  handle(IPC.studio.exportBoardPng, exportBoardSchema, input => dependencies.studio.exportBoardPng(input))
  handle(IPC.studio.saveBoardToLibrary, saveBoardSchema, async input => {
    const asset = await dependencies.studio.saveBoardToLibrary(input)
    emitChange('asset:created', [asset.id])
    return asset
  })
  handle(IPC.assets.appendNotes, appendNotesSchema, ({ id, text }) => {
    const asset = dependencies.assets.appendNotes(id, text)
    emitChange('asset:updated', [id])
    return asset
  })
  handle(IPC.assets.setNotes, setNotesSchema, ({ id, notes }) => {
    const asset = dependencies.assets.setNotes(id, notes)
    emitChange('asset:updated', [id])
    return asset
  })
  handle(IPC.assets.export, exportAssetsSchema, (options, event) => {
    const directory = exportDirectories.get(event.sender)
    if (options.destinationDir !== directory?.selected) {
      throw new MuseError('INVALID_EXPORT_DIRECTORY', '请先选择导出文件夹')
    }
    return dependencies.assetExport.export(options, directory.canonical)
  })
  handle(IPC.assets.rename, renameAssetSchema, ({ id, filename }) => {
    const asset = dependencies.assets.rename(id, filename)
    emitChange('asset:updated', [id])
    return asset
  })
  handle(IPC.assets.remove, idListSchema, moveAssetsToTrash)
  handle(IPC.assets.restore, idListSchema, (ids) => { dependencies.assets.restore(ids); emitChange('asset:restored', ids) })
  ipcMain.handle(IPC.assets.emptyTrash, async () => {
    try {
      const result = await dependencies.trash.empty()
      emitChange('asset:deleted')
      return result
    } catch (error) {
      logger.error(`IPC handler failed: ${IPC.assets.emptyTrash}`, serializeError(error))
      throw toPublicError(error)
    }
  })
  handle(IPC.assets.markOpened, idSchema, (id) => {
    const openedAt = dependencies.assets.markOpened(id)
    const payload: LibraryChangeEvent = { kind: 'asset:opened', assetIds: [id], openedAt }
    BrowserWindow.getAllWindows().forEach((window) => window.webContents.send(IPC.app.libraryChanged, payload))
  })
  handle(IPC.assets.importPaths, importPathsSchema, async ({ paths, source, folderId }) => {
    const result = await dependencies.importer.import(paths, source, folderId)
    if (result.imported.length) emitChange('asset:created', result.imported.map((asset) => asset.id))
    return result
  })
  handle(IPC.assets.saveCapturedFrame, saveCapturedFrameSchema, async (input) => {
    const created = await saveCapturedFrame(input, dependencies.assets, dependencies.importer, dependencies.library.cache)
    emitChange('asset:created', [created.id])
    return created
  })
  handle(IPC.assets.pickAndImport, idSchema.optional(), importWithDialog)
  handle(IPC.assets.importClipboard, idSchema.optional(), async (folderId) => {
    const result = await clipboardImporter.import(folderId)
    if (result.imported.length) emitChange('asset:created', result.imported.map((asset) => asset.id))
    return result
  })
  handle(IPC.desktop.openFileDialog, idSchema.optional(), importWithDialog)

  ipcMain.handle(IPC.folders.list, () => dependencies.folders.list())
  handle(IPC.folders.create, createFolderSchema, ({ name, parentId }) => { const folder = dependencies.folders.create(name, parentId ?? null); emitChange('folder:created'); return folder })
  handle(IPC.folders.rename, renameFolderSchema, ({ id, name }) => { const folder = dependencies.folders.rename(id, name); emitChange('folder:updated'); return folder })
  handle(IPC.folders.remove, idSchema, (id) => { dependencies.folders.remove(id); emitChange('folder:deleted') })
  handle(IPC.folders.attachAssets, folderAssetSchema, ({ assetIds, folderId }) => { dependencies.assets.attachToFolder(assetIds, folderId); emitChange('asset:updated', assetIds) })
  handle(IPC.folders.detachAssets, folderAssetSchema, ({ assetIds, folderId }) => { dependencies.assets.detachFromFolder(assetIds, folderId); emitChange('asset:updated', assetIds) })
  handle(IPC.folders.moveAssets, moveFolderAssetsSchema, ({ assetIds, sourceFolderId, targetFolderId }) => {
    dependencies.assets.moveBetweenFolders(assetIds, sourceFolderId, targetFolderId)
    emitChange('asset:updated', assetIds)
  })

  ipcMain.handle(IPC.tags.list, () => dependencies.tags.list())
  handle(IPC.tags.create, createTagSchema, ({ name }) => { const tag = dependencies.tags.create(name); emitChange('tag:created'); return tag })
  handle(IPC.tags.rename, renameTagSchema, ({ id, name }) => {
    const tag = dependencies.tags.rename(id, name)
    emitChange('tag:updated')
    return tag
  })
  handle(IPC.tags.remove, idSchema, (id) => {
    dependencies.tags.remove(id)
    emitChange('tag:deleted')
  })
  handle(IPC.tags.merge, mergeTagSchema, ({ sourceId, targetId }) => {
    const target = dependencies.tags.merge(sourceId, targetId)
    emitChange('tag:deleted')
    return target
  })
  handle(IPC.tags.attach, tagAssetSchema, ({ assetIds, tagId }) => { dependencies.tags.attach(assetIds, tagId); emitChange('asset:updated', assetIds) })
  handle(IPC.tags.detach, tagAssetSchema, ({ assetIds, tagId }) => { dependencies.tags.detach(assetIds, tagId); emitChange('asset:updated', assetIds) })

  ipcMain.handle(IPC.smartCollections.list, () => dependencies.smartCollections.list())
  handle(IPC.smartCollections.create, smartCollectionInputSchema, (input) => { const collection = dependencies.smartCollections.create(input); emitChange('smart-collection:created'); return collection })
  handle(IPC.smartCollections.update, smartCollectionUpdateSchema, ({ id, input }) => { const collection = dependencies.smartCollections.update(id, input); emitChange('smart-collection:updated'); return collection })
  handle(IPC.smartCollections.remove, idSchema, (id) => { dependencies.smartCollections.remove(id); emitChange('smart-collection:deleted') })
  handle(IPC.smartCollections.duplicate, idSchema, (id) => { const collection = dependencies.smartCollections.duplicate(id); emitChange('smart-collection:created'); return collection })
  handle(IPC.smartCollections.preview, smartCollectionPreviewSchema, (input) => dependencies.smartCollections.preview(input))
  handle(IPC.smartCollections.showContextMenu, idSchema, (id) => {
    const window = BrowserWindow.getFocusedWindow()
    const collection = dependencies.smartCollections.list().find((item) => item.id === id)
    if (!window || !collection) return
    Menu.buildFromTemplate([
      { label: '编辑智能集合', click: () => emitAction(window, { type: 'edit-smart-collection', smartCollectionId: id }) },
      { label: '重命名', click: () => emitAction(window, { type: 'edit-smart-collection', smartCollectionId: id }) },
      { label: '复制', click: () => { dependencies.smartCollections.duplicate(id); emitChange('smart-collection:created') } },
      { type: 'separator' },
      { label: '删除智能集合…', click: () => emitAction(window, { type: 'delete-smart-collection', smartCollectionId: id }) }
    ]).popup({ window })
  })

  ipcMain.handle(IPC.collectionSuggestions.list, () => dependencies.collectionSuggestions.list())
  handle(IPC.collectionSuggestions.create, ruleSignatureSchema, (signature) => {
    const collection = dependencies.collectionSuggestions.create(signature)
    emitChange('smart-collection:created')
    return collection
  })
  handle(IPC.collectionSuggestions.ignore, ruleSignatureSchema, (signature) => {
    dependencies.collectionSuggestions.ignore(signature)
    emitChange('smart-collection:updated')
  })
  ipcMain.handle(IPC.collectionSuggestions.listIgnored, () => dependencies.collectionSuggestions.listIgnored())
  handle(IPC.collectionSuggestions.restore, ruleSignatureSchema, (signature) => {
    dependencies.collectionSuggestions.restore(signature)
    emitChange('smart-collection:updated')
  })

  handle(IPC.search.parse, naturalSearchParseRequestSchema, ({ query, forceNatural }) => dependencies.search.parse(query, forceNatural))
  handle(IPC.search.history, naturalSearchHistoryLimitSchema, (limit) => dependencies.search.history(limit))
  handle(IPC.search.removeCondition, naturalSearchRemoveChipSchema, ({ intent, signature }) => dependencies.search.removeCondition(intent, signature))
  handle(IPC.search.saveAsSmartCollection, naturalSearchSaveSchema, ({ queryText, intent }) => {
    const collection = dependencies.search.saveAsSmartCollection(queryText, intent)
    emitChange('smart-collection:created')
    return collection
  })

  ipcMain.handle(IPC.visualSimilarity.getStatus, () => dependencies.visualSimilarity.status())
  ipcMain.handle(IPC.visualSimilarity.prepare, () => dependencies.visualSimilarity.prepare())
  handle(IPC.visualSimilarity.findSimilar, findSimilarSchema, ({ sourceAssetId, limit, minimumScore }) => dependencies.visualSimilarity.findSimilar(sourceAssetId, limit, minimumScore))
  handle(IPC.visualSimilarity.findSimilarGroup, findSimilarGroupSchema, ({ sourceAssetIds, limit, minimumScore }) => dependencies.visualSimilarity.findSimilarGroup(sourceAssetIds, limit, minimumScore))
  ipcMain.handle(IPC.visualSimilarity.pause, () => dependencies.visualSimilarity.pause())
  ipcMain.handle(IPC.visualSimilarity.resume, () => dependencies.visualSimilarity.resume())
  ipcMain.handle(IPC.visualSimilarity.rebuild, () => dependencies.visualSimilarity.rebuild())
  handle(IPC.visualSimilarity.regenerate, regenerateEmbeddingSchema, ({ assetIds }) => dependencies.visualSimilarity.regenerate(assetIds))
  handle(IPC.visualSimilarity.updatePreferences, visualIndexPreferenceSchema, ({ autoIndexOnImport }) => dependencies.visualSimilarity.setAutoIndexOnImport(autoIndexOnImport))
  dependencies.visualSimilarity.onStatus((status) => BrowserWindow.getAllWindows().forEach((window) => window.webContents.send(IPC.visualSimilarity.statusChanged, status)))

  ipcMain.handle(IPC.duplicates.status, () => dependencies.duplicates.status())
  handle(IPC.duplicates.list, duplicateKindSchema, (kind) => dependencies.duplicates.list(kind))
  handle(IPC.duplicates.get, idSchema, (id) => dependencies.duplicates.get(id))
  ipcMain.handle(IPC.duplicates.scan, () => dependencies.duplicates.scan())
  ipcMain.handle(IPC.duplicates.cancel, () => dependencies.duplicates.cancel())
  handle(IPC.duplicates.ignore, idSchema, (id) => dependencies.duplicates.ignore(id))
  handle(IPC.duplicates.moveOthersToTrash, duplicateCleanupSchema, async ({ groupId, keepAssetId }) => {
    const group = dependencies.duplicates.get(groupId)
    const removedIds = group?.members.map((member) => member.asset.id).filter((id) => id !== keepAssetId) ?? []
    // The service moves assets synchronously before it awaits the duplicate rescan.
    const removal = dependencies.duplicates.moveOthersToTrash(groupId, keepAssetId)
    try {
      const trashedIds = removedIds.filter((id) => dependencies.assets.isTrashed(id))
      if (trashedIds.length) dependencies.ai.queue.cancel(trashedIds)
    } finally {
      await removal
    }
    emitChange('asset:deleted', removedIds)
  })
  dependencies.duplicates.onStatus((status) => BrowserWindow.getAllWindows().forEach((window) => window.webContents.send(IPC.duplicates.statusChanged, status)))

  ipcMain.handle(IPC.agent.state, () => dependencies.agent.state())
  handle(IPC.agent.conversations, museAgentConversationListSchema, ({ includeArchived }) => dependencies.agent.conversations(includeArchived))
  ipcMain.handle(IPC.agent.createConversation, () => dependencies.agent.createConversation())
  handle(IPC.agent.archiveConversation, idSchema, (id) => dependencies.agent.archiveConversation(id))
  handle(IPC.agent.messages, museAgentMessageListSchema, ({ conversationId, limit }) => dependencies.agent.messages(conversationId, limit))
  handle(IPC.agent.send, museAgentSendSchema, ({ conversationId, text }) => dependencies.agent.send(conversationId, text))
  handle(IPC.agent.stop, idSchema, (conversationId) => dependencies.agent.stop(conversationId))
  handle(IPC.agent.updateContext, museAgentContextSchema, (snapshot) => dependencies.agent.updateContext(snapshot))
  handle(IPC.agent.resolveApproval, museAgentApprovalResolutionSchema, ({ requestId, approved }) => dependencies.agent.resolveApproval(requestId, approved))
  dependencies.agent.onEvent((event) => BrowserWindow.getAllWindows().forEach((window) => window.webContents.send(IPC.agent.event, event)))

  ipcMain.handle(IPC.webCollector.status, () => dependencies.webCollector.status())
  handle(IPC.webCollector.revoke, idSchema, (extensionId) => dependencies.webCollector.revoke(extensionId))
  handle(IPC.webCollector.resolvePairing, z.object({ id: idSchema, approved: z.boolean() }), ({ id, approved }) => dependencies.webCollectorPairing.resolve(id, approved))
  dependencies.webCollectorPairing.onRequest((request) => BrowserWindow.getAllWindows().forEach((window) => window.webContents.send(IPC.webCollector.pairingRequested, request)))

  handle(IPC.desktop.showItemInFolder, idSchema, (id) => { const path = requireAssetPath(dependencies.assets, id); shell.showItemInFolder(path) })
  handle(IPC.desktop.copyFile, idSchema, (id) => clipboard.writeText(requireAssetPath(dependencies.assets, id)))
  handle(IPC.desktop.copyImage, idSchema, (id) => clipboard.writeImage(nativeImage.createFromPath(requireAssetPath(dependencies.assets, id))))
  handle(IPC.desktop.copyAssets, idListSchema, (ids) => clipboardService.copyAssetPaths(ids.map((id) => requireAssetPath(dependencies.assets, id))))
  ipcMain.on(IPC.desktop.startAssetDrag, (event, payload) => {
    try {
      const ids = idListSchema.parse(payload)
      const files = [...new Set(ids.map((id) => requireAssetPath(dependencies.assets, id)))]
      clipboardService.startAssetDrag(event.sender, files)
    } catch (error) {
      logger.error(`IPC handler failed: ${IPC.desktop.startAssetDrag}`, serializeError(error))
    }
  })
  handle(IPC.desktop.openExternal, z.string().url(), async (url) => { if (!/^https?:/i.test(url)) throw new Error('Only http(s) links are allowed'); await shell.openExternal(url) })
  handle(IPC.desktop.openFolderDialog, z.undefined(), async (_value, event) => {
    const parent = BrowserWindow.fromWebContents(event.sender)
    const options: Electron.OpenDialogOptions = { properties: ['openDirectory', 'createDirectory'] }
    const result = await (parent ? dialog.showOpenDialog(parent, options) : dialog.showOpenDialog(options))
    const selected = result.canceled ? undefined : result.filePaths[0]
    if (!selected) return null
    const canonical = await validateExportDirectory(selected)
    exportDirectories.set(event.sender, { selected, canonical })
    return selected
  })
  handle(IPC.desktop.pinAsset, idSchema, (id) => dependencies.pinWindows.open(id))
  handle(IPC.desktop.openLastExportFolder, z.undefined(), async () => {
    const directory = await dependencies.assetExport.getLastExportDirectory()
    if (!directory || await shell.openPath(directory)) {
      throw new MuseError('EXPORT_FOLDER_UNAVAILABLE', '无法打开最近的导出文件夹')
    }
  })
  ipcMain.handle(IPC.desktop.getLibraryPath, () => dependencies.library.root)
  ipcMain.handle(IPC.desktop.openLibraryFolder, () => shell.openPath(dependencies.library.root))
  ipcMain.handle(IPC.desktop.getPlatform, () => normalizePlatform())
  ipcMain.handle(IPC.desktop.libraryTransferStatus, () => dependencies.libraryTransfer.status())
  handle(IPC.desktop.inspectLibraryHealth, z.undefined(), () => dependencies.libraryHealth.inspect())
  handle(IPC.desktop.cleanupOrphanThumbnails, z.undefined(), () => dependencies.libraryHealth.cleanupOrphanThumbnails())
  handle(IPC.desktop.compactDatabase, z.undefined(), () => dependencies.libraryHealth.compactDatabase())
  handle(IPC.desktop.getBackupInfo, z.undefined(), () => dependencies.libraryTransfer.getBackupInfo())
  handle(IPC.desktop.backupLibrary, z.enum(['full', 'incremental']).default('full'), async mode => {
    const selected = await dialog.showOpenDialog({
      title: mode === 'incremental' ? '选择新增素材备份保存位置' : '选择 Muse Library 备份保存位置',
      buttonLabel: '备份到这里',
      properties: ['openDirectory', 'createDirectory']
    })
    if (selected.canceled || !selected.filePaths[0]) return null
    const parent = selected.filePaths[0]
    try {
      return await dependencies.libraryTransfer.backupTo(parent, mode)
    } catch (error) {
      if (!(error instanceof MuseError) || error.code !== 'NO_TARGET_BASELINE') throw error
      const choice = await dialog.showMessageBox({
        type: 'question', title: '首次备份到此位置', message: error.message,
        detail: '选择一份已有完整备份，只导出其中没有的素材。也可以在此位置创建完整备份。',
        buttons: ['选择已有完整备份作为参照', '改为备份整个 Library', '取消'],
        defaultId: 0, cancelId: 2, noLink: true
      })
      if (choice.response === 1) return dependencies.libraryTransfer.backupTo(parent, 'full')
      if (choice.response !== 0) return null
      const referencePath = await dependencies.libraryLocation.chooseExisting('reference')
      if (!referencePath) return null
      return dependencies.libraryTransfer.backupTo(parent, 'incremental', { referencePath })
    }
  })
  ipcMain.handle(IPC.desktop.mergeLibrary, async () => {
    const selected = await dependencies.libraryLocation.chooseExisting('merge')
    if (!selected) return null
    if (selected === dependencies.library.root) throw new Error('不能把当前 Library 合并到自身')
    const confirmation = await dialog.showMessageBox({
      type: 'question',
      title: '增量合并 Library',
      message: '把这份 Library 合并到当前 Library？',
      detail: `来源：\n${selected}\n\nMuse 会按图片内容去重：重复素材会合并备注、收藏、标签、分组、网页来源和较新的 AI 数据，并修复缺失的原图。开始前会自动备份当前数据库。`,
      buttons: ['开始合并', '取消'],
      defaultId: 0,
      cancelId: 1,
      noLink: true
    })
    if (confirmation.response !== 0) return null
    try {
      const result = await dependencies.libraryTransfer.mergeFrom(selected)
      emitChange('asset:created')
      return result
    } catch (error) {
      logger.error('Library merge failed', serializeError(error))
      throw toPublicError(error)
    }
  })
  ipcMain.handle(IPC.desktop.openExistingLibrary, async () => {
    const selected = await dependencies.libraryLocation.chooseExisting('open')
    if (!selected) return { switched: false }
    const validation = validateExistingLibrary(selected)
    if (!validation.valid) throw new Error(validation.message)
    if (selected === dependencies.library.root) return { switched: false, path: selected }
    const confirmation = await dialog.showMessageBox({
      type: 'question',
      title: '打开已有 Muse Library',
      message: '已找到 Muse Library，切换并重新启动 Muse？',
      detail: `找到的 Library：\n${selected}\n\n原图、分组、标签、收藏和 AI 数据会从这里读取。当前 Library 不会被删除。`,
      buttons: ['打开并重启', '取消'],
      defaultId: 0,
      cancelId: 1,
      noLink: true
    })
    if (confirmation.response !== 0) return { switched: false }
    dependencies.libraryLocation.remember(selected)
    setTimeout(() => { app.relaunch(); app.exit(0) }, 180)
    return { switched: true, path: selected }
  })

  handle(IPC.assets.showContextMenu, contextMenuSchema, ({ assetId, selectedAssetIds }, event) => {
    const window = BrowserWindow.fromWebContents(event.sender)
    const asset = dependencies.assets.get(assetId)
    if (!window || !asset) return
    const selected = selectedAssetIds.includes(assetId) ? [...new Set(selectedAssetIds)] : [assetId]
    const aiProviderId = dependencies.ai.getSettings().providerId
    const revealLabel = process.platform === 'darwin' ? '在 Finder 中显示' : '在文件资源管理器中显示'
    const pinItem = { label: '置顶参考小窗', click: () => {
      try { dependencies.pinWindows.open(assetId) }
      catch (error) { logger.warn('Failed to open pinned reference', serializeError(error)) }
    } }
    if (dependencies.assets.isTrashed(assetId)) {
      Menu.buildFromTemplate([
        { label: '打开预览', click: () => emitAction(window, { type: 'preview', assetId }) },
        pinItem,
        { label: `复制图片${selected.length > 1 ? ` (${selected.length})` : ''}`, click: () => { void clipboardService.copyAssetPaths(selected.map((id) => requireAssetPath(dependencies.assets, id))) } },
        { label: revealLabel, click: () => shell.showItemInFolder(requireAssetPath(dependencies.assets, assetId)) },
        { type: 'separator' },
        { label: `恢复${selected.length > 1 ? ` (${selected.length})` : ''}`, click: () => { dependencies.assets.restore(selected); emitChange('asset:restored', selected) } }
      ]).popup({ window })
      return
    }
    const similarItems: Electron.MenuItemConstructorOptions[] = []
    if (selected.length === 1) {
      similarItems.push({ label: '查找相似图片', click: () => emitAction(window, { type: 'find-similar', assetId }) })
    } else if (selected.length <= 4) {
      similarItems.push({ label: `联合查找相似图片 (${selected.length} 张)`, click: () => emitAction(window, { type: 'find-similar-group', assetIds: selected }) })
    }
    Menu.buildFromTemplate([
      { label: '打开预览', click: () => emitAction(window, { type: 'preview', assetId }) },
      pinItem,
      ...similarItems,
      { label: asset.favorite ? '取消收藏' : '收藏', click: () => { dependencies.assets.toggleFavorite(assetId); emitChange('asset:updated', [assetId]) } },
      { label: `${aiProviderId === 'codex-chatgpt' ? '使用 Codex 智能识别' : 'AI 分析'}${selected.length > 1 ? ` (${selected.length})` : ''}`, click: () => emitAction(window, { type: 'analyze-assets', assetIds: selected }) },
      { type: 'separator' },
      { label: '添加到文件夹', submenu: dependencies.folders.list().map((folder) => ({ label: `${folder.name} (${folder.assetCount})`, click: () => { dependencies.assets.attachToFolder(selected, folder.id); emitChange('asset:updated', selected) } })) },
      { label: '添加标签', submenu: dependencies.tags.list().map((tag) => ({ label: `${tag.name} (${tag.assetCount ?? 0})`, click: () => { dependencies.tags.attach(selected, tag.id); emitChange('asset:updated', selected) } })) },
      { label: `复制图片${selected.length > 1 ? ` (${selected.length})` : ''}`, click: () => { void clipboardService.copyAssetPaths(selected.map((id) => requireAssetPath(dependencies.assets, id))) } },
      { label: revealLabel, click: () => shell.showItemInFolder(requireAssetPath(dependencies.assets, assetId)) },
      { type: 'separator' },
      { label: '移到回收站', click: () => moveAssetsToTrash(selected) }
    ]).popup({ window })
  })

  ipcMain.on(IPC.window.minimize, (event) => BrowserWindow.fromWebContents(event.sender)?.minimize())
  ipcMain.on(IPC.window.toggleMaximize, (event) => { const window = BrowserWindow.fromWebContents(event.sender); if (window) window.isMaximized() ? window.unmaximize() : window.maximize() })
  ipcMain.on(IPC.window.toggleFullscreen, (event) => { const window = BrowserWindow.fromWebContents(event.sender); if (window) window.setFullScreen(!window.isFullScreen()) })
  ipcMain.on(IPC.window.close, (event) => BrowserWindow.fromWebContents(event.sender)?.close())
  handle(IPC.window.setOpacity, z.number().min(0.2).max(1), (opacity, event) => {
    BrowserWindow.fromWebContents(event.sender)?.setOpacity(opacity)
  })
  handle(IPC.window.setAlwaysOnTop, z.boolean(), (alwaysOnTop, event) => {
    BrowserWindow.fromWebContents(event.sender)?.setAlwaysOnTop(alwaysOnTop)
  })
}

function requireAssetPath(assets: AssetRepository, id: string): string {
  const path = assets.getFilePath(id)
  if (!path) throw new Error('Asset file not found')
  return path
}

function normalizePlatform(): 'win32' | 'darwin' | 'linux' {
  return process.platform === 'darwin' ? 'darwin' : process.platform === 'win32' ? 'win32' : 'linux'
}
