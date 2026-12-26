import type { BoardData, PromptBrief } from './domain'
import type { BoardDataInput, CopyBoardInput, ExportBoardInput, GenerateBriefInput, SaveBoardInput } from '../schemas/studio'
import type { HuntReferenceAsset, HuntPickReferenceAssetsInput } from './domain'
import type { HuntTask, HuntInput, HuntPatch, HuntDeleteGroupResult, HuntGroupFolderInput, HuntSummary, HuntDetail, HuntCapabilities, HuntSubmission, HuntReceipt, HuntEvent } from './domain'
import type { AIModelInfo, AIProviderId, AIProviderInfo, AIQueueStatus, AISettings, AISmartCollectionSuggestion, AITermType, AppPreferences, Asset, AssetPage, AssetQuery, AssetWebSource, BootstrapPayload, CodexAccountState, CodexLoginStartResult, CodexUsageState, CollectionSuggestionResult, DesktopAction, DuplicateGroup, DuplicateGroupKind, DuplicateScanStatus, Folder, IgnoredCollectionSuggestion, ImportResult, LibraryBackupInfo, LibraryBackupMode, LibraryBackupResult, LibraryChangeEvent, LibraryMergeResult, LibraryTransferStatus, MuseAgentContextSnapshot, MuseAgentConversation, MuseAgentEvent, MuseAgentMessage, MuseAgentState, NaturalSearchChip, NaturalSearchHistoryItem, NaturalSearchIntent, NaturalSearchParseResult, ProviderConnectionResult, SmartCollection, SmartCollectionInput, Tag, TrashPurgeResult, VisualIndexStatus, VisualSimilarityResult, WebCollectorPairingRequest, WebCollectorStatus } from './domain'

import type { AssetExportOptions, AssetExportResult, DatabaseCompactResult, LibraryHealthReport, OrphanCleanupResult } from './domain'

export interface SaveCapturedFrameInput {
  sourceAssetId: string
  pngBase64: string
  timestampMs: number
}

export interface MuseAPI {
  studio: {
    getBoardData(input: BoardDataInput): Promise<BoardData>
    generatePromptBrief(input: GenerateBriefInput): Promise<PromptBrief>
    copyBoardImage(input: CopyBoardInput): Promise<void>
    exportBoardPng(input: ExportBoardInput): Promise<{ canceled: boolean; filePath?: string }>
    saveBoardToLibrary(input: SaveBoardInput): Promise<Asset>
  }
  app: {
    getBootstrap(): Promise<BootstrapPayload>
    updatePreferences(patch: Partial<AppPreferences>): Promise<AppPreferences>
    onLibraryChanged(listener: (event: LibraryChangeEvent) => void): () => void
    onDesktopAction(listener: (action: DesktopAction) => void): () => void
  }
  window: {
    minimize(): void
    toggleMaximize(): void
    close(): void
    toggleFullscreen(): void
    setOpacity(opacity: number): Promise<void>
    setAlwaysOnTop(value: boolean): Promise<void>
  }
  ai: {
    getSettings(): Promise<AISettings>
    updateSettings(patch: Partial<Omit<AISettings, 'configured' | 'secretConfigured'>>): Promise<AISettings>
    listProviders(): Promise<AIProviderInfo[]>
    detectLocalProviders(): Promise<ProviderConnectionResult[]>
    testConnection(providerId: AIProviderId): Promise<ProviderConnectionResult>
    listModels(providerId: AIProviderId): Promise<AIModelInfo[]>
    setProviderSecret(providerId: AIProviderId, secret: string): Promise<AISettings>
    clearProviderSecret(providerId: AIProviderId): Promise<AISettings>
    analyzeAssets(assetIds: string[], force?: boolean): Promise<AIQueueStatus>
    cancel(assetIds: string[]): Promise<void>
    pause(): Promise<AIQueueStatus>
    resume(): Promise<AIQueueStatus>
    clearQueue(): Promise<AIQueueStatus>
    getQueueStatus(): Promise<AIQueueStatus>
    addTerm(assetId: string, type: AITermType, value: string): Promise<void>
    removeTerm(assetId: string, type: AITermType, value: string): Promise<void>
    suggestions(): Promise<AISmartCollectionSuggestion[]>
    onQueueChanged(listener: (status: AIQueueStatus) => void): () => void
    codexAccount(): Promise<CodexAccountState>
    codexLogin(deviceCode?: boolean): Promise<CodexLoginStartResult>
    codexLogout(): Promise<void>
    codexUsage(): Promise<CodexUsageState>
    onCodexChanged(listener: () => void): () => void
  }
  assets: {
    list(query?: AssetQuery): Promise<AssetPage>
    get(id: string): Promise<Asset | null>
    pickAndImport(folderId?: string): Promise<ImportResult>
    importPaths(paths: string[], folderId?: string): Promise<ImportResult>
    saveCapturedFrame(input: SaveCapturedFrameInput): Promise<Asset>
    importClipboard(folderId?: string): Promise<ImportResult>
    toggleFavorite(id: string): Promise<Asset>
    setFavorite(assetIds: string[], favorite: boolean): Promise<number>
    setRating(assetIds: string[], rating: number): Promise<number>
    setNotes(id: string, notes: string): Promise<Asset>
    appendNotes(id: string, text: string): Promise<Asset>
    export(options: AssetExportOptions): Promise<AssetExportResult>
    rename(id: string, filename: string): Promise<Asset>
    remove(ids: string[]): Promise<void>
    restore(ids: string[]): Promise<void>
    emptyTrash(): Promise<TrashPurgeResult>
    markOpened(id: string): Promise<void>
    showContextMenu(assetId: string, selectedAssetIds: string[]): Promise<void>
    sources(assetId: string): Promise<AssetWebSource[]>
  }
  hunt: {
    pickReferenceAssets(input: HuntPickReferenceAssetsInput): Promise<HuntReferenceAsset[]>
    planPrompt(input: HuntInput): Promise<HuntTask>
    createAndStart(input: HuntInput | { taskId: string }): Promise<HuntTask>
    listTasks(): Promise<HuntSummary[]>
    getTaskDetail(taskId: string): Promise<HuntDetail>
    pauseTask(taskId: string): Promise<HuntTask>
    resumeTask(taskId: string): Promise<HuntTask>
    stopTask(taskId: string): Promise<HuntTask>
    archiveTask(taskId: string): Promise<HuntTask>
    deleteTask(taskId: string): Promise<void>
    updateTaskConfig(taskId: string, patch: HuntPatch): Promise<HuntTask>
    rescueItems(itemIds: string[]): Promise<void>
    rejectItems(itemIds: string[]): Promise<void>
    deleteGroup(groupId: string, trashAssets?: boolean): Promise<HuntDeleteGroupResult>
    assignGroupFolder(groupId: string, input: HuntGroupFolderInput): Promise<string[]>
    assignTaskFolder(taskId:string,folderId:string): Promise<number>
    continueMoreGroups(taskId:string): Promise<HuntTask>
    trashTaskAssets(taskId:string,assetIds:string[]): Promise<number>
    approveGroup(groupId: string): Promise<void>
    cleanupExpiredCache(): Promise<number>
    getBrainConfig(): Promise<import('./domain').BrainConfig>
    setBrainConfig(input:import('./domain').EngineSelection): Promise<import('./domain').BrainConfig>
    listEngineModels(input:{engineId:import('./domain').EngineId;forceRefresh?:boolean}):Promise<import('./domain').EngineCatalog>
    testEngineVision(input:import('./domain').EngineSelection):Promise<import('./domain').EngineModel['visionSupport']>
    setCollectorConfig(collector:import('./domain').CollectorId): Promise<HuntCapabilities>
    refreshCollectors(): Promise<HuntCapabilities>
    getCapabilities(): Promise<HuntCapabilities>
    submitExtensionGroup(requestId: string, payload: HuntSubmission): Promise<HuntReceipt>
    onEvent(listener: (event: HuntEvent) => void): () => void
  }
  webCollector: {
    status(): Promise<WebCollectorStatus>
    revoke(extensionId: string): Promise<boolean>
    resolvePairing(id: string, approved: boolean): Promise<boolean>
    onPairingRequested(listener: (request: WebCollectorPairingRequest) => void): () => void
  }
  files: {
    getPath(file: File): string
  }
  desktop: {
    inspectLibraryHealth(): Promise<LibraryHealthReport>
    cleanupOrphanThumbnails(): Promise<OrphanCleanupResult>
    compactDatabase(): Promise<DatabaseCompactResult>
    openFileDialog(folderId?: string): Promise<ImportResult>
    openFolderDialog(): Promise<string | null>
    pinAsset(assetId: string): Promise<void>
    openLastExportFolder(): Promise<void>
    showItemInFolder(assetId: string): Promise<void>
    openExternal(url: string): Promise<void>
    copyFile(assetId: string): Promise<void>
    copyImage(assetId: string): Promise<void>
    copyAssets(assetIds: string[]): Promise<{ count: number; mode: 'image-and-files' | 'files' | 'image' | 'paths' }>
    startAssetDrag(assetIds: string[]): void
    getLibraryPath(): Promise<string>
    openLibraryFolder(): Promise<void>
    getPlatform(): Promise<'win32' | 'darwin' | 'linux'>
    libraryTransferStatus(): Promise<LibraryTransferStatus>
    getBackupInfo(): Promise<LibraryBackupInfo>
    backupLibrary(mode?: LibraryBackupMode): Promise<LibraryBackupResult | null>
    mergeLibrary(): Promise<LibraryMergeResult | null>
    openExistingLibrary(): Promise<{ switched: boolean; path?: string }>
  }
  folders: {
    list(): Promise<Folder[]>
    create(name: string, parentId?: string | null): Promise<Folder>
    rename(id: string, name: string): Promise<Folder>
    remove(id: string): Promise<void>
    attachAssets(assetIds: string[], folderId: string): Promise<void>
    detachAssets(assetIds: string[], folderId: string): Promise<void>
    moveAssets(assetIds: string[], sourceFolderId: string, targetFolderId: string): Promise<void>
  }
  tags: {
    list(): Promise<Tag[]>
    create(name: string): Promise<Tag>
    rename(id: string, name: string): Promise<Tag>
    remove(id: string): Promise<void>
    merge(sourceId: string, targetId: string): Promise<Tag>
    attach(assetIds: string[], tagId: string): Promise<void>
    detach(assetIds: string[], tagId: string): Promise<void>
  }
  smartCollections: {
    list(): Promise<SmartCollection[]>
    create(input: SmartCollectionInput): Promise<SmartCollection>
    update(id: string, input: SmartCollectionInput): Promise<SmartCollection>
    remove(id: string): Promise<void>
    duplicate(id: string): Promise<SmartCollection>
    preview(input: SmartCollectionInput): Promise<AssetPage>
    showContextMenu(id: string): Promise<void>
  }
  collectionSuggestions: {
    list(): Promise<CollectionSuggestionResult>
    create(ruleSignature: string): Promise<SmartCollection>
    ignore(ruleSignature: string): Promise<void>
    listIgnored(): Promise<IgnoredCollectionSuggestion[]>
    restore(ruleSignature: string): Promise<void>
  }
  search: {
    parse(query: string, forceNatural?: boolean): Promise<NaturalSearchParseResult>
    history(limit?: number): Promise<NaturalSearchHistoryItem[]>
    removeCondition(intent: NaturalSearchIntent, signature: string): Promise<{ intent: NaturalSearchIntent | null; chips: NaturalSearchChip[]; canSaveAsSmartCollection: boolean }>
    saveAsSmartCollection(queryText: string, intent: NaturalSearchIntent): Promise<SmartCollection>
  }
  visualSimilarity: {
    getStatus(): Promise<VisualIndexStatus>
    prepare(): Promise<VisualIndexStatus>
    findSimilar(sourceAssetId: string, limit?: number, minimumScore?: number): Promise<VisualSimilarityResult>
    findSimilarGroup(sourceAssetIds: string[], limit?: number, minimumScore?: number): Promise<VisualSimilarityResult>
    pause(): Promise<VisualIndexStatus>
    resume(): Promise<VisualIndexStatus>
    rebuild(): Promise<VisualIndexStatus>
    regenerate(assetIds: string[]): Promise<VisualIndexStatus>
    updatePreferences(autoIndexOnImport: boolean): Promise<VisualIndexStatus>
    onStatusChanged(listener: (status: VisualIndexStatus) => void): () => void
  }
  duplicates: {
    status(): Promise<DuplicateScanStatus>
    list(kind?: DuplicateGroupKind): Promise<DuplicateGroup[]>
    get(id: string): Promise<DuplicateGroup | null>
    scan(): Promise<DuplicateScanStatus>
    cancel(): Promise<DuplicateScanStatus>
    ignore(groupId: string): Promise<DuplicateScanStatus>
    moveOthersToTrash(groupId: string, keepAssetId: string): Promise<void>
    onStatusChanged(listener: (status: DuplicateScanStatus) => void): () => void
  }
  agent: {
    state(): Promise<MuseAgentState>
    conversations(includeArchived?: boolean): Promise<MuseAgentConversation[]>
    createConversation(): Promise<MuseAgentConversation>
    archiveConversation(conversationId: string): Promise<void>
    messages(conversationId: string, limit?: number): Promise<MuseAgentMessage[]>
    send(conversationId: string, text: string): Promise<void>
    stop(conversationId: string): Promise<void>
    updateContext(snapshot: MuseAgentContextSnapshot): Promise<void>
    resolveApproval(requestId: string, approved: boolean): Promise<boolean>
    onEvent(listener: (event: MuseAgentEvent) => void): () => void
  }
}
