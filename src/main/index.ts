import { PromptStudioService } from './services/studio/PromptStudioService'
import { StructuredEngineRegistry } from './services/ai/engines/StructuredEngineRegistry'
import { HuntService } from './services/hunt/HuntService'
import { HuntLocalPrefilterService } from './services/hunt/HuntLocalPrefilter'
import { app, BrowserWindow, Menu, net, protocol, session } from 'electron'
import { existsSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { basename, extname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { IPC } from '@shared/constants/ipc'
import { idSchema } from '@shared/schemas/ipc'
import { affectsCollectionSuggestions, affectsDuplicateScan } from '@shared/libraryChanges'
import type { DesktopAction, LibraryChangeKind } from '@shared/types/domain'
import { DatabaseService } from './database/DatabaseService'
import { AssetRepository } from './database/repositories/AssetRepository'
import { FolderRepository } from './database/repositories/FolderRepository'
import { TagRepository } from './database/repositories/TagRepository'
import { SettingsRepository } from './database/repositories/SettingsRepository'
import { SmartCollectionRepository } from './database/repositories/SmartCollectionRepository'
import { SmartCollectionService } from './services/smartCollections/SmartCollectionService'
import { CollectionSuggestionRepository } from './database/repositories/CollectionSuggestionRepository'
import { CollectionSuggestionService } from './services/smartCollections/CollectionSuggestionService'
import { ensureLibrary, isWithin, type LibraryDirectories } from './services/filesystem/LibraryPaths'
import { AssetImporter } from './services/assets/AssetImporter'
import { AssetExportService } from './services/assets/AssetExportService'
import { createElectronVideoExtractor, VIDEO_POSTER_PAGE, VIDEO_POSTER_PARTITION } from './services/assets/VideoPosterExtractor'
import { streamMediaResponse } from './services/assets/mediaResponse'
import { videoMimeTypes } from './services/assets/videoMetadata'
import { TrashService } from './services/assets/TrashService'
import { WindowStateService } from './services/desktop/WindowStateService'
import { PinWindowService } from './services/desktop/PinWindowService'
import { attachQaCaptureHarness } from './services/desktop/qaCaptureHarness'
import { LibraryLocationService } from './services/desktop/LibraryLocationService'
import { LibraryHealthService } from './services/desktop/LibraryHealthService'
import { registerIpc } from './ipc/registerIpc'
import { logger, serializeError } from './logger'
import { AIAnalysisRepository } from './database/repositories/AIAnalysisRepository'
import { AIAnalysisService } from './services/ai/AIService'
import { AICredentialStore } from './services/ai/AICredentialStore'
import { LocalColorAnalysisService } from './services/ai/LocalColorAnalysisService'
import { CodexAppServerManager } from './services/ai/codex/CodexAppServerManager'
import { NaturalSearchRepository } from './database/repositories/NaturalSearchRepository'
import { NaturalLanguageSearchService } from './services/search/NaturalLanguageSearchService'
import { SearchEntityResolver } from './services/search/SearchEntityResolver'
import { EmbeddingRepository } from './database/repositories/EmbeddingRepository'
import { EmbeddingModelManager, BUILTIN_EMBEDDING_MODEL } from './services/embeddings/EmbeddingModelManager'
import { EmbeddingWorkerClient } from './services/embeddings/EmbeddingWorkerClient'
import { VisualEmbeddingService } from './services/embeddings/VisualEmbeddingService'
import { DuplicateRepository } from './database/repositories/DuplicateRepository'
import { DuplicateDetectionService } from './services/duplicates/DuplicateDetectionService'
import { MuseAgentRepository } from './database/repositories/MuseAgentRepository'
import { MuseAgentContextService } from './services/agent/MuseAgentContextService'
import { MuseAgentApprovalService } from './services/agent/MuseAgentApprovalService'
import { MuseToolRegistry } from './services/agent/MuseToolRegistry'
import { CodexToolBridge } from './services/agent/CodexToolBridge'
import { MuseAgentService } from './services/agent/MuseAgentService'
import { SemanticSearchModelManager, SEMANTIC_SEARCH_MODEL } from './services/search/SemanticSearchModelManager'
import { SemanticSearchWorkerClient } from './services/search/SemanticSearchWorkerClient'
import { LocalSemanticSearchService } from './services/search/LocalSemanticSearchService'
import { HybridSearchService } from './services/search/HybridSearchService'
import { AssetSourceRepository } from './database/repositories/AssetSourceRepository'
import { WebCollectorRepository } from './database/repositories/WebCollectorRepository'
import { WebCollectorPairingService } from './services/webCollector/WebCollectorPairingService'
import { WebImageDownloader } from './services/webCollector/WebImageDownloader'
import { WebAssetFormatNormalizer } from './services/webCollector/WebAssetFormatNormalizer'
import { WebCollectorService } from './services/webCollector/WebCollectorService'
import { WebCollectorBridge } from './services/webCollector/WebCollectorBridge'
import { WebCollectorNativeBridge } from './services/webCollector/WebCollectorNativeBridge'
import { registerNativeMessagingHost } from './services/webCollector/NativeMessagingRegistration'
import { LibraryTransferService, relocateManagedPaths } from './services/filesystem/LibraryTransferService'

if (process.env.MUSE_DISABLE_HARDWARE_ACCELERATION === '1') app.disableHardwareAcceleration()
protocol.registerSchemesAsPrivileged([{ scheme: 'muse', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } }])

let database: DatabaseService | null = null
let mainWindow: BrowserWindow | null = null
let pinWindows: PinWindowService | null = null
let library: LibraryDirectories | null = null
let videoExtractor: ReturnType<typeof createElectronVideoExtractor> | null = null
let codexManager: CodexAppServerManager | null = null
let visualEmbedding: VisualEmbeddingService | null = null
let localSemanticSearch: LocalSemanticSearchService | null = null
let webCollectorBridge: WebCollectorBridge | null = null
let huntCleanupTimer: ReturnType<typeof setTimeout> | undefined
let huntService: HuntService | null = null
let webCollectorNativeBridge: WebCollectorNativeBridge | null = null

const customUserDataPath = process.env.MUSE_USER_DATA_PATH?.trim()
if (customUserDataPath) app.setPath('userData', customUserDataPath)

const singleInstance = app.requestSingleInstanceLock()
if (!singleInstance) app.quit()
else app.on('second-instance', () => {
  const window = mainWindow
  if (window) { if (window.isMinimized()) window.restore(); window.show(); window.focus() }
})

function sendDesktopAction(action: DesktopAction): void {
  mainWindow?.webContents.send(IPC.app.desktopAction, action)
}

function resolveBundledSibling(directory: 'preload' | 'renderer', filename: string): string {
  const direct = join(__dirname, '..', directory, filename)
  return existsSync(direct) ? direct : join(__dirname, '..', '..', directory, filename)
}

function installApplicationMenu(): void {
  const isMac = process.platform === 'darwin'
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(isMac ? [{ role: 'appMenu' as const }] : []),
    {
      label: '文件', submenu: [
        { label: '导入图片与视频…', accelerator: 'CmdOrCtrl+I', click: () => sendDesktopAction({ type: 'import' }) },
        { label: '打开 Library 文件夹', click: () => { if (library) void import('electron').then(({ shell }) => shell.openPath(library!.root)) } },
        { type: 'separator' }, { role: isMac ? 'close' : 'quit' }
      ]
    },
    { label: '编辑', submenu: [{ role: 'undo' }, { role: 'redo' }, { type: 'separator' }, { role: 'cut' }, { label: '复制', click: () => sendDesktopAction({ type: 'copy-selection' }) }, { role: 'paste' }, { role: 'selectAll' }] },
    { label: '显示', submenu: [{ role: 'reload' }, ...(app.isPackaged ? [] : [{ role: 'toggleDevTools' as const }]), { type: 'separator' }, { role: 'togglefullscreen' }] },
    { label: '窗口', submenu: [{ role: 'minimize' }, { role: 'zoom' }, ...(isMac ? [{ type: 'separator' as const }, { role: 'front' as const }] : [])] }
  ]))
}

function createWindow(stateService: WindowStateService): BrowserWindow {
  const state = stateService.load()
  const isMac = process.platform === 'darwin'
  const window = new BrowserWindow({
    ...state,
    minWidth: 1120,
    minHeight: 700,
    title: 'Muse',
    icon: app.isPackaged ? join(process.resourcesPath, 'icon.png') : join(app.getAppPath(), 'build', 'icons', 'icon.png'),
    show: false,
    frame: isMac,
    titleBarStyle: isMac ? 'hiddenInset' : 'hidden',
    trafficLightPosition: isMac ? { x: 15, y: 18 } : undefined,
    backgroundColor: '#15171a',
    webPreferences: {
      preload: resolveBundledSibling('preload', 'index.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  })

  mainWindow = window
  window.once('closed', () => {
    mainWindow = null
    pinWindows?.closeAll()
  })
  stateService.track(window)
  if (state.maximized) window.maximize()
  window.webContents.on('console-message', (_event, level, message) => logger.info(`Renderer[${level}]: ${message}`))
  window.webContents.on('did-fail-load', (_event, code, description) => logger.error('Renderer failed to load', { code, description }))
  window.once('ready-to-show', () => {
    window.show()
  })
  if (process.env.MUSE_CAPTURE_PATH) attachQaCaptureHarness(window, sendDesktopAction)
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', (event) => event.preventDefault())
  window.webContents.on('context-menu', (event) => event.preventDefault())
  if (process.env.ELECTRON_RENDERER_URL) void window.loadURL(process.env.ELECTRON_RENDERER_URL)
  else void window.loadFile(resolveBundledSibling('renderer', 'index.html'))
  return window
}

app.whenReady().then(async () => {
  if (!singleInstance) return
  const isE2eMode = process.env.MUSE_E2E_MODE === '1'
  const defaultSession = session.defaultSession
  defaultSession.setPermissionCheckHandler((_webContents, permission, _origin, details) =>
    details.isMainFrame && permission === 'clipboard-sanitized-write')
  defaultSession.setPermissionRequestHandler((_webContents, permission, callback, details) => {
    callback(details.isMainFrame && permission === 'clipboard-sanitized-write')
  })
  const libraryLocation = new LibraryLocationService()
  const libraryRoot = await libraryLocation.resolve()
  if (!libraryRoot) { app.quit(); return }
  library = ensureLibrary(libraryRoot)
  const canonicalLibraryRoot = await realpath(library.root)
  const originalsRoot = library.originals
  const huntStagingRoot = join(library.cache, 'hunt-staging')
  const canonicalHuntRoot = join(canonicalLibraryRoot, 'cache', 'hunt-staging')
  database = new DatabaseService(library.database)
  const relocatedAssets = relocateManagedPaths(database.db, library.root)
  if (relocatedAssets) logger.info('Relocated managed Library paths', { root: library.root, assets: relocatedAssets })
  const assets = new AssetRepository(database.db, (_path, id, kind) => `muse://local/${kind}/${encodeURIComponent(id)}`)
  const libraryHealth = new LibraryHealthService(database.db, library)
  const assetExport = new AssetExportService(assets)
  pinWindows = new PinWindowService(assets, resolveBundledSibling('preload', 'index.cjs'), resolveBundledSibling('renderer', 'index.html'))
  await new WebAssetFormatNormalizer(database.db, library.backups).normalizeLegacyAssets()
  const trash = new TrashService(database.db, library)
  const folders = new FolderRepository(database.db)
  const tags = new TagRepository(database.db)
  const settings = new SettingsRepository(database.db)
  const smartCollections = new SmartCollectionService(new SmartCollectionRepository(database.db), assets)
  const collectionSuggestions = new CollectionSuggestionService(new CollectionSuggestionRepository(database.db), assets, smartCollections)
  codexManager = new CodexAppServerManager({ userDataPath: app.getPath('userData'), resourcesPath: process.resourcesPath, projectRoot: app.isPackaged ? undefined : process.cwd() })
  const searchResolver = new SearchEntityResolver(() => folders.list(), () => tags.list())
  const semanticModelRoot = process.env.MUSE_SEMANTIC_MODEL_ROOT?.trim() || join(app.getPath('userData'), 'models', 'semantic-search')
  const semanticRepository = new EmbeddingRepository(database.db, { providerId: SEMANTIC_SEARCH_MODEL.providerId, modelId: SEMANTIC_SEARCH_MODEL.modelId, modelVersion: SEMANTIC_SEARCH_MODEL.modelVersion, dimension: SEMANTIC_SEARCH_MODEL.dimension })
  localSemanticSearch = new LocalSemanticSearchService(semanticRepository, new SemanticSearchModelManager(semanticModelRoot), new SemanticSearchWorkerClient({ modelsRoot: semanticModelRoot, localModelId: SEMANTIC_SEARCH_MODEL.localModelId, dimension: SEMANTIC_SEARCH_MODEL.dimension }))
  const hybridSearch = new HybridSearchService(assets, searchResolver, localSemanticSearch)
  const search = new NaturalLanguageSearchService(
    database.db, new NaturalSearchRepository(database.db), assets, smartCollections,
    searchResolver, codexManager, join(app.getPath('userData'), 'codex-search-workspace'), hybridSearch
  )
  const emitLibraryChange = (kind: LibraryChangeKind, assetIds?: string[]): void => {
    if (affectsCollectionSuggestions(kind)) collectionSuggestions.invalidate()
    if (affectsDuplicateScan(kind)) duplicates.invalidate()
    BrowserWindow.getAllWindows().forEach((window) => window.webContents.send(IPC.app.libraryChanged, { kind, assetIds }))
  }
  const engines = new StructuredEngineRegistry(database.db, codexManager, isE2eMode)
  const ai = new AIAnalysisService(new AIAnalysisRepository(database.db), assets, settings, new AICredentialStore(app.getPath('userData')), codexManager, join(app.getPath('userData'), 'codex-batch-workspaces'), (assetId) => emitLibraryChange('ai:updated', [assetId]), engines)
  const embeddingRepository = new EmbeddingRepository(database.db, {
    providerId: BUILTIN_EMBEDDING_MODEL.providerId, modelId: BUILTIN_EMBEDDING_MODEL.modelId,
    modelVersion: BUILTIN_EMBEDDING_MODEL.modelVersion, dimension: BUILTIN_EMBEDDING_MODEL.dimension
  })
  const visualModelRoot = process.env.MUSE_VISUAL_MODEL_ROOT?.trim() || join(app.getPath('userData'), 'models', 'visual-embedding')
  const embeddingModelManager = new EmbeddingModelManager(visualModelRoot)
  const embeddingWorker = new EmbeddingWorkerClient({
    modelsRoot: visualModelRoot, localModelId: BUILTIN_EMBEDDING_MODEL.localModelId, databasePath: library.database, model: embeddingRepository.model
  })
  visualEmbedding = new VisualEmbeddingService(embeddingRepository, assets, settings, embeddingModelManager, embeddingWorker)
  await visualEmbedding.initialize()
  const duplicateRepository = new DuplicateRepository(database.db, assets, embeddingRepository.model)
  const duplicates = new DuplicateDetectionService(duplicateRepository, assets, embeddingRepository)
  const agentRepository = new MuseAgentRepository(database.db)
  const agentContext = new MuseAgentContextService()
  const agentApproval = new MuseAgentApprovalService()
  visualEmbedding.onStatus((status) => { if (status.modelState === 'ready' && status.queued === 0 && status.generating === 0) duplicates.invalidate() })
  ai.queue.onStatus((status) => BrowserWindow.getAllWindows().forEach((window) => window.webContents.send(IPC.ai.queueChanged, status)))
  // Only the extractor's isolated session can request an original before its ID is committed.
  const pendingVideos = new Map<string, string>()
  const posterSession = session.fromPartition(VIDEO_POSTER_PARTITION)
  posterSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
  posterSession.setPermissionCheckHandler(() => false)
  posterSession.protocol.handle('muse', async (request) => {
    if (request.url === VIDEO_POSTER_PAGE) {
      return new Response('<!doctype html><meta charset="utf-8"><title>Muse</title>', {
        headers: { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': "default-src 'none'; media-src 'self'" }
      })
    }
    const path = pendingVideos.get(request.url)
    const staged = path && isWithin(huntStagingRoot, path)
    const canonicalPath = path && (isWithin(originalsRoot, path) || staged) ? await realpath(path).catch(() => null) : null
    if (staged && (!canonicalPath || !isWithin(canonicalHuntRoot, canonicalPath))) return new Response('Media unavailable', { status: 404 })
    if (!canonicalPath || !isWithin(canonicalLibraryRoot, canonicalPath)) return new Response('Media unavailable', { status: 404 })
    return streamMediaResponse(canonicalPath, request)
  })
  const posterUrl = (path: string): string => `muse://local/import-video/${encodeURIComponent(basename(path))}`
  const extractor = createElectronVideoExtractor(posterUrl)
  videoExtractor = extractor
  const extractVideo = async (path: string) => {
    const url = posterUrl(path)
    pendingVideos.set(url, path)
    try { return await extractor(path) }
    finally { pendingVideos.delete(url) }
  }
  const importer = new AssetImporter(library, assets, (assetIds, options) => {
    if (!options?.skipAutoAiAnalyze) ai.autoAnalyze(assetIds)
    // Keep local inference outside the import transaction and never allow a
    // background model failure to become an unhandled rejection in Electron
    // Main. Sequential work also keeps CPU and memory pressure predictable.
    void (async () => {
      try { await visualEmbedding?.onAssetsImported(assetIds) }
      catch (error) { logger.warn('Imported visual indexing failed', { assetIds, error: serializeError(error) }) }
      if (!isE2eMode) {
        try { await localSemanticSearch?.onAssetsImported(assetIds) }
        catch (error) { logger.warn('Imported semantic indexing failed', { assetIds, error: serializeError(error) }) }
      }
      duplicates.invalidate()
    })()
  }, extractVideo)
  const fixtureOrigin = isE2eMode ? process.env.MUSE_E2E_HUNT_ORIGIN : undefined
  const hunt = new HuntService({
    localPrefilter: new HuntLocalPrefilterService(visualEmbedding, embeddingRepository, duplicateRepository, assets),
    engines,
    offline: isE2eMode,
    db: database.db, library, assets, importer, extractVideo,
    // Offline E2E must never call the user's account, request a model or spend a turn.
    codex: isE2eMode ? {
      scheduler: codexManager.scheduler,
      listModels: async () => [],
      runBatchTurn: async () => { throw new Error('E2E 不启用在线识别') },
      runStructuredTextTurn: async () => { throw new Error('E2E 不启用在线规划') }
    } : codexManager,
    // Restrict the offline E2E process to the two fixtures on its random loopback port.
    validateUrl: fixtureOrigin ? async url => {
      if (url.origin !== fixtureOrigin || url.protocol !== 'http:' || url.hostname !== '127.0.0.1' ||
          !url.port || url.username || url.password || !['/frame.png','/clip.webm'].includes(url.pathname)) {
        throw new Error('仅允许本次测试的本地夹具')
      }
    } : undefined,
    emit: event => BrowserWindow.getAllWindows().forEach(window => window.webContents.send(IPC.hunt.event, event)),
    onImported: id => emitLibraryChange('asset:created', [id]),
    onExtensionCollected: info => sendDesktopAction({ type: 'web-batch-collected', ...info })
  })
  let agent!: MuseAgentService
  const agentRegistry = new MuseToolRegistry({
    hunt, assets, folders, tags, smartCollections, search, visualSimilarity: visualEmbedding, duplicates,
    context: agentContext, approval: agentApproval, repository: agentRepository,
    emitAction: (action) => BrowserWindow.getAllWindows().forEach((window) => window.webContents.send(IPC.app.desktopAction, action)),
    emitLibraryChange,
    emitActivity: (context, toolName, label, active) => agent.emitActivity(context, toolName, label, active)
  })
  const agentBridge = new CodexToolBridge(codexManager, agentRegistry)
  agent = new MuseAgentService(agentRepository, codexManager, agentBridge, agentApproval, agentContext, join(app.getPath('userData'), 'muse-agent-workspace'))
  huntService = hunt
  await hunt.detectMissingCache()
  const assetSources = new AssetSourceRepository(database.db)
  const webCollectorRepository = new WebCollectorRepository(database.db)
  const webCollectorPairing = new WebCollectorPairingService(webCollectorRepository)
  const libraryTransfer = new LibraryTransferService(database.db, library, app.getVersion())
  const webCollector = new WebCollectorService(
    new WebImageDownloader(join(library.cache, 'web-collector')),
    importer, assets, assetSources,
    (assetId, status, domain) => {
      emitLibraryChange(status === 'saved' ? 'asset:created' : 'asset:updated', [assetId])
      BrowserWindow.getAllWindows().forEach((window) => {
        window.webContents.send(IPC.app.desktopAction, { type: 'web-asset-collected', assetId, status, domain })
      })
    }
  )
  webCollectorBridge = new WebCollectorBridge(webCollectorRepository, webCollectorPairing, webCollector)
  webCollectorNativeBridge = new WebCollectorNativeBridge(webCollectorRepository, webCollector, hunt)
  const localColors = new LocalColorAnalysisService(assets, (assetId) => emitLibraryChange('ai:updated', [assetId]))

  protocol.handle('muse', async (request) => {
    try {
      const url = new URL(request.url)
      const [, kind, encodedId, ...extra] = url.pathname.split('/')
      if (url.host === 'local' && (kind === 'hunt-preview' || kind === 'hunt-media') && encodedId && !extra.length) {
        if (request.method !== 'GET') return new Response('Read only', { status: 405 })
        const itemId = idSchema.parse(decodeURIComponent(encodedId))
        const path = kind === 'hunt-media' ? await hunt.mediaPath(itemId) : await hunt.previewPath(itemId)
        const canonical = path && isWithin(huntStagingRoot, path) ? await realpath(path).catch(() => null) : null
        if (!canonical || !isWithin(canonicalHuntRoot, canonical)) return new Response('Media unavailable', { status: 404 })
        if (kind === 'hunt-media') {
          if (!/\.(mp4|mov|webm)$/i.test(canonical)) return new Response('Media unavailable', { status: 404 })
          return await streamMediaResponse(canonical, request)
        }
        if (!canonical.endsWith('.preview.jpg')) {
          return new Response('Media unavailable', { status: 404 })
        }
        return net.fetch(pathToFileURL(canonical).toString())
      }
      if (url.host !== 'local' || (kind !== 'preview' && kind !== 'thumbnail') || !encodedId || extra.length) {
        return new Response('Bad request', { status: 400 })
      }
      const id = idSchema.parse(decodeURIComponent(encodedId))
      const path = assets.getFilePath(id, kind)
      const canonicalPath = path && isWithin(libraryRoot, path) ? await realpath(path).catch(() => null) : null
      if (!canonicalPath || !isWithin(canonicalLibraryRoot, canonicalPath)) return new Response('Media unavailable', { status: 404 })
      if (videoMimeTypes[extname(canonicalPath).toLowerCase()] || request.headers.has('range')) {
        return await streamMediaResponse(canonicalPath, request)
      }
      return await net.fetch(pathToFileURL(canonicalPath).toString())
    } catch (error) {
      logger.warn('Invalid muse protocol request', serializeError(error))
      return new Response('Bad request', { status: 400 })
    }
  })

  const studio = new PromptStudioService({ assets, folders, importer, engines, settings, library })
  registerIpc({ studio, hunt, assets, assetExport, pinWindows, trash, importer, folders, tags, settings, smartCollections, collectionSuggestions, library, ai, search, visualSimilarity: visualEmbedding, duplicates, agent, assetSources, webCollector: webCollectorBridge, webCollectorPairing, libraryTransfer, libraryLocation, libraryHealth })
  ai.queue.start()
  localColors.startBackfill()
  if (!isE2eMode) {
    void localSemanticSearch.initialize().catch((error) => logger.warn('Local semantic search initialization deferred', serializeError(error)))
  }
  installApplicationMenu()
  const stateService = new WindowStateService(join(app.getPath('userData'), 'window-state.json'))
  createWindow(stateService)
  if (!isE2eMode) {
    huntCleanupTimer = setTimeout(() => {
      void hunt.cleanupExpiredCache().catch((error) => logger.warn('Hunt cache cleanup failed', serializeError(error)))
    }, 15_000)
    await webCollectorBridge.start()
    await webCollectorNativeBridge.start()
    void registerNativeMessagingHost().catch((error) => logger.warn('Native Messaging host registration failed', serializeError(error)))
  }
  duplicates.invalidate()
  app.on('activate', () => { if (!mainWindow) createWindow(stateService) })
}).catch((error) => {
  logger.error('App initialization failed', serializeError(error))
  app.quit()
})

app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit() })
app.on('before-quit', () => {
  clearTimeout(huntCleanupTimer)
  huntService?.dispose()
  videoExtractor?.dispose()
  pinWindows?.closeAll()
  database?.close()
})
app.on('before-quit', () => { void codexManager?.shutdown() })
app.on('before-quit', () => { void visualEmbedding?.dispose() })
app.on('before-quit', () => { void localSemanticSearch?.dispose() })
app.on('before-quit', () => { void webCollectorBridge?.stop() })
app.on('before-quit', () => { void webCollectorNativeBridge?.stop() })
