export const IPC = {
  app: { getBootstrap: 'app:get-bootstrap', updatePreferences: 'app:update-preferences', libraryChanged: 'library:changed', desktopAction: 'desktop:action' },
  ai: {
    getSettings: 'ai:get-settings', updateSettings: 'ai:update-settings', listProviders: 'ai:list-providers',
    detectLocalProviders: 'ai:detect-local-providers', testConnection: 'ai:test-connection', listModels: 'ai:list-models',
    setProviderSecret: 'ai:set-provider-secret', clearProviderSecret: 'ai:clear-provider-secret',
    analyzeAssets: 'ai:analyze-assets', cancel: 'ai:cancel', pause: 'ai:pause', resume: 'ai:resume', getQueueStatus: 'ai:get-queue-status',
    clearQueue: 'ai:clear-queue',
    queueChanged: 'ai:queue-changed', addTerm: 'ai:add-term', removeTerm: 'ai:remove-term', suggestions: 'ai:suggestions',
    codexAccount: 'ai:codex-account', codexLogin: 'ai:codex-login', codexLogout: 'ai:codex-logout', codexUsage: 'ai:codex-usage', codexChanged: 'ai:codex-changed'
  },
  window: {
    minimize: 'window:minimize', toggleMaximize: 'window:toggle-maximize', close: 'window:close', toggleFullscreen: 'window:toggle-fullscreen',
    setOpacity: 'window:set-opacity', setAlwaysOnTop: 'window:set-always-on-top'
  },
  studio: {
    getBoardData: 'studio:get-board-data',
    generatePromptBrief: 'studio:generate-prompt-brief',
    copyBoardImage: 'studio:copy-board-image',
    exportBoardPng: 'studio:export-board-png',
    saveBoardToLibrary: 'studio:save-board-to-library'
  },
  assets: {
    list: 'assets:list',
    get: 'assets:get',
    pickAndImport: 'assets:pick-and-import',
    importPaths: 'assets:import-paths',
    saveCapturedFrame: 'assets:save-captured-frame',
    importClipboard: 'assets:import-clipboard',
    toggleFavorite: 'assets:toggle-favorite',
    setFavorite: 'assets:set-favorite',
    setRating: 'assets:set-rating',
    setNotes: 'assets:set-notes',
    appendNotes: 'assets:append-notes',
    export: 'assets:export',
    rename: 'assets:rename',
    remove: 'assets:remove',
    restore: 'assets:restore',
    emptyTrash: 'assets:empty-trash',
    markOpened: 'assets:mark-opened',
    showContextMenu: 'assets:show-context-menu',
    sources: 'assets:sources'
  },
  hunt: {
    pickReferenceAssets: 'hunt:pick-reference-assets',
    planPrompt: 'hunt:plan-prompt',
    createAndStart: 'hunt:create-and-start',
    listTasks: 'hunt:list-tasks',
    getTaskDetail: 'hunt:get-task-detail',
    pauseTask: 'hunt:pause-task',
    resumeTask: 'hunt:resume-task',
    stopTask: 'hunt:stop-task',
    archiveTask: 'hunt:archive-task',
    deleteTask: 'hunt:delete-task',
    deleteGroup: 'hunt:delete-group',
    updateTaskConfig: 'hunt:update-task-config',
    rescueItems: 'hunt:rescue-items',
    rejectItems: 'hunt:reject-items',
    assignGroupFolder: 'hunt:assign-group-folder',
    assignTaskFolder: 'hunt:assign-task-folder',
    continueMoreGroups: 'hunt:continue-more-groups',
    trashTaskAssets: 'hunt:trash-task-assets',
    approveGroup: 'hunt:approve-group',
    cleanupExpiredCache: 'hunt:cleanup-expired-cache',
    getBrainConfig:'hunt:get-brain-config',
    setCollectorConfig: 'hunt:set-collector-config',
    refreshCollectors: 'hunt:refresh-collectors',
    setBrainConfig:'hunt:set-brain-config',
    listEngineModels:'hunt:list-engine-models',
    testEngineVision:'hunt:test-engine-vision',
    getCapabilities: 'hunt:get-capabilities',
    submitExtensionGroup: 'hunt:submit-extension-group',
    event: 'hunt:event',
  },
  webCollector: {
    status: 'web-collector:status', revoke: 'web-collector:revoke', resolvePairing: 'web-collector:resolve-pairing',
    pairingRequested: 'web-collector:pairing-requested'
  },
  files: { getPath: 'files:get-path' },
  desktop: {
    openFileDialog: 'desktop:open-file-dialog', openFolderDialog: 'desktop:open-folder-dialog',
    pinAsset: 'desktop:pin-asset', openLastExportFolder: 'desktop:open-last-export-folder',
    showItemInFolder: 'desktop:show-item-in-folder', openExternal: 'desktop:open-external',
    copyFile: 'desktop:copy-file', copyImage: 'desktop:copy-image', copyAssets: 'desktop:copy-assets', startAssetDrag: 'desktop:start-asset-drag', getLibraryPath: 'desktop:get-library-path',
    openLibraryFolder: 'desktop:open-library-folder', getPlatform: 'desktop:get-platform',
    inspectLibraryHealth: 'desktop:inspect-library-health',
    cleanupOrphanThumbnails: 'desktop:cleanup-orphan-thumbnails',
    compactDatabase: 'desktop:compact-database',
    libraryTransferStatus: 'desktop:library-transfer-status', getBackupInfo: 'desktop:backup-info',
    backupLibrary: 'desktop:backup-library', mergeLibrary: 'desktop:merge-library', openExistingLibrary: 'desktop:open-existing-library'
  },
  folders: {
    list: 'folders:list', create: 'folders:create', rename: 'folders:rename', remove: 'folders:remove',
    attachAssets: 'folders:attach-assets', detachAssets: 'folders:detach-assets', moveAssets: 'folders:move-assets'
  },
  tags: {
    list: 'tags:list', create: 'tags:create', rename: 'tags:rename', remove: 'tags:remove', merge: 'tags:merge',
    attach: 'tags:attach', detach: 'tags:detach'
  },
  smartCollections: {
    list: 'smart-collections:list', create: 'smart-collections:create', update: 'smart-collections:update',
    remove: 'smart-collections:remove', duplicate: 'smart-collections:duplicate', preview: 'smart-collections:preview',
    showContextMenu: 'smart-collections:show-context-menu'
  },
  collectionSuggestions: {
    list: 'collection-suggestions:list', create: 'collection-suggestions:create', ignore: 'collection-suggestions:ignore',
    listIgnored: 'collection-suggestions:list-ignored', restore: 'collection-suggestions:restore'
  },
  search: {
    parse: 'search:parse', history: 'search:history', removeCondition: 'search:remove-condition', saveAsSmartCollection: 'search:save-as-smart-collection'
  },
  visualSimilarity: {
    getStatus: 'visual-similarity:get-status', prepare: 'visual-similarity:prepare', findSimilar: 'visual-similarity:find-similar',
    findSimilarGroup: 'visual-similarity:find-similar-group',
    pause: 'visual-similarity:pause', resume: 'visual-similarity:resume', rebuild: 'visual-similarity:rebuild',
    regenerate: 'visual-similarity:regenerate', updatePreferences: 'visual-similarity:update-preferences', statusChanged: 'visual-similarity:status-changed'
  },
  duplicates: {
    status: 'duplicates:status', list: 'duplicates:list', get: 'duplicates:get', scan: 'duplicates:scan', cancel: 'duplicates:cancel',
    ignore: 'duplicates:ignore', moveOthersToTrash: 'duplicates:move-others-to-trash', statusChanged: 'duplicates:status-changed'
  },
  agent: {
    state: 'agent:state', conversations: 'agent:conversations', createConversation: 'agent:create-conversation', archiveConversation: 'agent:archive-conversation',
    messages: 'agent:messages', send: 'agent:send', stop: 'agent:stop', updateContext: 'agent:update-context', resolveApproval: 'agent:resolve-approval',
    event: 'agent:event'
  }
} as const
