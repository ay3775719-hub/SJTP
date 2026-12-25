import { subscribeHunt, useHuntStore } from './features/hunt/useHuntStore'
import { lazy, Suspense, useEffect, useRef, useState } from 'react'
import { Sidebar } from './features/sidebar/Sidebar'
import { Gallery } from './features/gallery/Gallery'
import { Inspector } from './features/inspector/Inspector'
import { ErrorBoundary } from './components/ErrorBoundary'
import { MAX_INCREMENTAL_ASSET_UPDATES, useAssetStore } from './stores/useAssetStore'
import { affectsCollectionSuggestions } from '@shared/libraryChanges'
import { museApi } from './api/client'
import { useSmartCollectionEditorStore } from './features/smartCollections/useSmartCollectionEditorStore'
import { AIQueueStatusBar, VisualIndexStatusBar } from './features/settings/StatusBars'
import { useAIStore } from './stores/useAIStore'
import { useCollectionSuggestionStore } from './features/smartCollections/useCollectionSuggestionStore'
import { useVisualSimilarityStore } from './stores/useVisualSimilarityStore'
import { useDuplicateStore } from './stores/useDuplicateStore'
import { useMuseAgentStore } from './stores/useMuseAgentStore'
import { createAgentContextSync } from './features/agent/agentContextSync'
import type { WebCollectorPairingRequest } from '@shared/types/domain'
import { NoticeToast } from './components/NoticeToast'
import { showNotice } from './stores/useNoticeStore'
import { copyAssets } from './features/gallery/assetTransfer'
import { registerClipboardPaste } from './features/gallery/registerClipboardPaste'
import { useExportDialogStore } from './features/export/useExportDialogStore'
import { usePromptStudioStore } from './features/studio/usePromptStudioStore'

const PreviewOverlay = lazy(() => import('./features/preview/PreviewOverlay').then(({ PreviewOverlay }) => ({ default: PreviewOverlay })))
const CompareOverlay = lazy(() => import('./features/compare/CompareOverlay'))
const QuickActionModal = lazy(() => import('./features/command/QuickActionModal'))
const ExportDialog = lazy(() => import('./features/export/ExportDialog'))
const PromptStudioDialog = lazy(() => import('./features/studio/PromptStudioDialog'))
const SmartCollectionEditor = lazy(() => import('./features/smartCollections/SmartCollectionEditor').then(({ SmartCollectionEditor }) => ({ default: SmartCollectionEditor })))
const CollectionSuggestionPanel = lazy(() => import('./features/smartCollections/CollectionSuggestionPanel').then(({ CollectionSuggestionPanel }) => ({ default: CollectionSuggestionPanel })))
const AISettingsDialog = lazy(() => import('./features/settings/AISettingsDialog').then(({ AISettingsDialog }) => ({ default: AISettingsDialog })))
const VisualIndexSetupDialog = lazy(() => import('./features/similarity/VisualIndexSetupDialog').then(({ VisualIndexSetupDialog }) => ({ default: VisualIndexSetupDialog })))
const MuseAssistantPanel = lazy(() => import('./features/agent/MuseAssistantPanel').then(({ MuseAssistantPanel }) => ({ default: MuseAssistantPanel })))

const huntDialogOpen = () => !!document.querySelector('[data-hunt-root][role="dialog"],[data-hunt-root] [role="dialog"]')
const huntActive = () => useHuntStore.getState().open || huntDialogOpen()

type Pane = 'sidebar' | 'inspector'

export function App(): React.JSX.Element {
  const huntOpen = useHuntStore(state => state.open)
  const error = useAssetStore((state) => state.error)
  const bootstrap = useAssetStore((state) => state.bootstrap)
  const previewOpen = useAssetStore((state) => state.previewOpen)
  const compareOpen = useAssetStore((state) => state.compareAssetIds.length > 0)
  const editorOpen = useSmartCollectionEditorStore((state) => state.open)
  const suggestionsOpen = useCollectionSuggestionStore((state) => state.open)
  const settingsOpen = useAIStore((state) => state.settingsOpen)
  const setupOpen = useVisualSimilarityStore((state) => state.setupOpen)
  const assistantOpen = useMuseAgentStore((state) => state.open)
  const [sidebarWidth, setSidebarWidth] = useState(243)
  const [inspectorWidth, setInspectorWidth] = useState(402)
  const [pairing, setPairing] = useState<WebCollectorPairingRequest | null>(null)
  const [quickActionOpen, setQuickActionOpen] = useState(false)
  const exportAssetIds = useExportDialogStore((state) => state.assetIds)
  const studioIds = usePromptStudioStore(state => state.assetIds)
  const studioOpen = Boolean(studioIds)
  const quickActionTrigger = useRef<HTMLElement | null>(null)
  const [subscribeAgentContext] = useState(() => createAgentContextSync(museApi.agent.updateContext))

  useEffect(() => {
    if (!quickActionOpen) {
      quickActionTrigger.current?.focus()
      quickActionTrigger.current = null
    }
  }, [quickActionOpen])

  useEffect(() => {
    let disposed = false
    let idleId: number | undefined
    let timeoutId: number | undefined

    const clearScheduledInitialization = (): void => {
      if (idleId !== undefined) window.cancelIdleCallback(idleId)
      window.clearTimeout(timeoutId)
    }
    const initializeBackground = (): void => {
      clearScheduledInitialization()
      const suggestions = useCollectionSuggestionStore.getState()
      if (!suggestions.loading && !suggestions.result) void suggestions.refresh()
      void useDuplicateStore.getState().initialize()
      void useHuntStore.getState().refreshTasks()
      const agent = useMuseAgentStore.getState()
      if (!agent.initialized) void agent.initialize()
    }

    void useAssetStore.getState().initialize().then(() => {
      if (disposed) return
      if (typeof window.requestIdleCallback === 'function') idleId = window.requestIdleCallback(initializeBackground)
      timeoutId = window.setTimeout(initializeBackground, 180)
    })
    return () => {
      disposed = true
      clearScheduledInitialization()
    }
  }, [])
  useEffect(() => { void useAIStore.getState().initialize() }, [])
  useEffect(() => { void useVisualSimilarityStore.getState().initialize() }, [])
  useEffect(subscribeHunt, [])
  useEffect(() => museApi.webCollector.onPairingRequested(setPairing), [])
  useEffect(() => {
    if (!bootstrap) return
    setSidebarWidth(bootstrap.preferences.sidebarWidth)
    setInspectorWidth(bootstrap.preferences.inspectorWidth)
  }, [bootstrap?.preferences.sidebarWidth, bootstrap?.preferences.inspectorWidth])
  useEffect(() => {
    let refreshTimer: number | undefined
    let suggestionTimer: number | undefined
    let pending: 'all' | 'updated' | 'opened' | undefined
    let pendingOpened = false
    const pendingUpdatedIds = new Set<string>()
    let refreshing = false
    let disposed = false
    function scheduleRefresh(): void {
      if (disposed || refreshing || refreshTimer !== undefined) return
      refreshTimer = window.setTimeout(async () => {
        refreshTimer = undefined
        const store = useAssetStore.getState()
        if (store.loading) { scheduleRefresh(); return }
        const scope = pending === 'updated' && pendingOpened && store.query.recent === 'opened' ? 'all' : pending
        const updatedIds = scope === 'updated' ? [...pendingUpdatedIds] : undefined
        pending = undefined
        pendingOpened = false
        pendingUpdatedIds.clear()
        if (!scope) return
        refreshing = true
        try {
          if (scope === 'updated') await store.refreshFromDatabase(scope, updatedIds)
          else await store.refreshFromDatabase(scope)
        }
        finally {
          refreshing = false
          if (pending) scheduleRefresh()
        }
      }, 120)
    }
    const unsubscribe = museApi.app.onLibraryChanged((event) => {
      const store = useAssetStore.getState()
      if (event.kind === 'asset:opened') {
        store.recordOpened(event.assetIds[0], event.openedAt)
        pendingOpened = true
        pending ??= 'opened'
        scheduleRefresh()
        return
      }
      if ((event.kind === 'asset:deleted' && !store.query.deleted) ||
          (event.kind === 'asset:restored' && store.query.deleted)) {
        for (const id of store.compareAssetIds) {
          if (event.assetIds?.includes(id)) store.removeFromCompare(id)
        }
      }
      if (pending !== 'all') {
        if (event.kind === 'asset:updated' && event.assetIds?.length) {
          for (const id of event.assetIds) {
            pendingUpdatedIds.add(id)
            if (pendingUpdatedIds.size > MAX_INCREMENTAL_ASSET_UPDATES) break
          }
          pending = pendingUpdatedIds.size <= MAX_INCREMENTAL_ASSET_UPDATES ? 'updated' : 'all'
        } else pending = 'all'
        if (pending === 'all') pendingUpdatedIds.clear()
      }
      scheduleRefresh()
      if (useDuplicateStore.getState().open) void useDuplicateStore.getState().refresh()
      if (affectsCollectionSuggestions(event.kind)) {
        window.clearTimeout(suggestionTimer)
        suggestionTimer = window.setTimeout(() => { void useCollectionSuggestionStore.getState().refresh() }, 280)
      }
    })
    return () => {
      disposed = true
      window.clearTimeout(refreshTimer)
      window.clearTimeout(suggestionTimer)
      unsubscribe()
    }
  }, [])
  useEffect(() => museApi.app.onDesktopAction((action) => {
    if (action.type === 'web-batch-collected') {
      if (action.importedCount > 0) showNotice(`已从 ${action.domain} 保存 ${action.importedCount} 项素材到 Muse`, 'success')
      else showNotice('网页收集失败', 'error', action.errorMessage ?? '请刷新原网页后重试')
      return
    }
    const store = useAssetStore.getState()
    if (action.type === 'open-hunt-workbench') {
      useMuseAgentStore.getState().closePanel()
      void useHuntStore.getState().openWorkbench(action.taskId)
      return
    }
    if (['open-duplicates','agent-search-results','agent-similar-results'].includes(action.type)) useHuntStore.getState().closeWorkbench()
    if (action.type === 'copy-selection') {
      const target = document.activeElement
      const editing = target instanceof HTMLElement && target.matches('input, textarea, [contenteditable="true"]')
      if (editing) document.execCommand('copy')
      else if (!huntActive()) {
        const ids = [...store.selectedIds]
        if (ids.length) void copyAssets(ids)
      }
    }
    if (action.type === 'import') void store.importFromDialog()
    if (action.type === 'preview') { store.select(action.assetId, 'replace'); store.setPreviewOpen(true) }
    if (action.type === 'edit-smart-collection') useSmartCollectionEditorStore.getState().openEdit(action.smartCollectionId)
    if (action.type === 'delete-smart-collection') useSmartCollectionEditorStore.getState().requestDelete(action.smartCollectionId)
    if (action.type === 'analyze-assets') void useAIStore.getState().analyze(action.assetIds)
    if (action.type === 'find-similar') void useVisualSimilarityStore.getState().findSimilar(action.assetId)
    if (action.type === 'find-similar-group') void useVisualSimilarityStore.getState().findSimilarGroup(action.assetIds)
    if (action.type === 'open-duplicates') void useDuplicateStore.getState().openPage()
    if (action.type === 'open-ai-settings') useAIStore.getState().openSettings()
    if (action.type === 'open-muse-ai') void useMuseAgentStore.getState().openPanel()
    if (action.type === 'agent-search-results') void store.enterAgentSearch(action.title, action.resultSetId)
    if (action.type === 'agent-similar-results') store.enterSimilarity(action.result)
    if (action.type === 'web-asset-collected') showNotice(action.status === 'saved' ? `已从 ${action.domain} 保存到 Muse` : action.status === 'already_collected' ? '图片已存在，来源信息无需更新' : '图片已存在，已添加新的网页来源', 'success')
  }), [])
  useEffect(subscribeAgentContext, [subscribeAgentContext])
  useEffect(() => huntOpen || studioOpen ? undefined : registerClipboardPaste(() => useAssetStore.getState().importFromClipboard()), [huntOpen, studioOpen])
  useEffect(() => {
    const openQuickAction = (): void => {
      if (quickActionOpen) return
      quickActionTrigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
      setQuickActionOpen(true)
    }
    const onCommandKey = (event: KeyboardEvent): void => {
      if (studioOpen || huntDialogOpen() || event.isComposing || useExportDialogStore.getState().assetIds) return
      const store = useAssetStore.getState()
      if (store.previewOpen || store.compareAssetIds.length || useDuplicateStore.getState().comparison) return
      if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        if (!event.repeat) openQuickAction()
      }
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (studioOpen || useExportDialogStore.getState().assetIds) return
      const target = event.target
      const editing = target instanceof Element && Boolean(target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])'))
      const store = useAssetStore.getState()
      if (quickActionOpen) {
        if (event.key === 'Escape' && !event.isComposing) setQuickActionOpen(false)
        return
      }
      if (huntActive() || event.defaultPrevented || event.isComposing) return
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'c' && !editing) {
        const ids = [...store.selectedIds]
        if (!ids.length) return
        event.preventDefault()
        void copyAssets(ids)
        return
      }
      const duplicates = useDuplicateStore.getState()
      if (store.previewOpen || store.compareAssetIds.length > 0 || duplicates.comparison) return
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'f') { event.preventDefault(); document.getElementById('asset-search')?.focus(); return }
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'i') { event.preventDefault(); void store.importFromDialog(); return }
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'a' && !editing) { event.preventDefault(); store.selectAll(); return }
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'z' && !editing) { event.preventDefault(); void store.undo(); return }
      if (editing && !(event.key === 'Escape' && target instanceof HTMLInputElement && target.matches('.gallery-zoom-slider'))) return
      const plainKey = !event.ctrlKey && !event.metaKey && !event.altKey && !event.repeat
      const key = event.key.toLowerCase()
      if (plainKey && (key === 'g' || key === 'f' || /^[0-5]$/.test(key))) {
        const hasOverlay = studioOpen || editorOpen || suggestionsOpen || settingsOpen || setupOpen || assistantOpen || pairing || Boolean(document.querySelector(
          '[aria-modal="true"], [role="menu"], .input-dialog-backdrop, .filter-popover, .sort-popover, .selection-popover, .search-history-popover, .inspector-more-menu'
        ))
        if (!hasOverlay && key === 'g') { event.preventDefault(); openQuickAction(); return }
        if (!hasOverlay && !store.query.deleted && !store.loading && !duplicates.open && store.selectedIds.size) {
          if (/^[0-5]$/.test(key)) { event.preventDefault(); void store.setRating([...store.selectedIds], Number(key)); return }
          if (key === 'f') {
            const allFavorite = store.assets.filter(({ id, favorite }) => favorite && store.selectedIds.has(id)).length === store.selectedIds.size
            event.preventDefault()
            void store.setSelectedFavorite(!allFavorite)
            return
          }
        }
      }
      if (event.key.toLowerCase() === 'c' && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey &&
          !event.isComposing && !event.repeat && store.selectedIds.size >= 2 && store.selectedIds.size <= 4 &&
          !(target instanceof HTMLElement && target.closest('select, [contenteditable]:not([contenteditable="false"])'))) {
        event.preventDefault()
        store.openCompare()
        return
      }
      if (event.key === 'Delete' || event.key === 'Backspace') {
        event.preventDefault()
        if (!store.query.deleted) void store.removeSelected()
      }
      if (event.key === ' ' && !(target instanceof Element && target.closest('button'))) {
        event.preventDefault()
        if (!event.repeat) store.setPreviewOpen(true)
      }
      if (event.key === 'Escape') store.clearSelection()
      if (event.key === 'ArrowLeft') store.moveFocus(-1)
      if (event.key === 'ArrowRight') store.moveFocus(1)
      const step = Math.max(1, store.galleryColumnCount)
      if (event.key === 'ArrowUp') store.moveFocus(-step)
      if (event.key === 'ArrowDown') store.moveFocus(step)
    }
    window.addEventListener('keydown', onCommandKey, true)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('keydown', onCommandKey, true)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [studioOpen, quickActionOpen, editorOpen, suggestionsOpen, settingsOpen, setupOpen, assistantOpen, pairing])

  const startResize = (pane: Pane, event: React.PointerEvent): void => {
    event.currentTarget.setPointerCapture(event.pointerId)
    const startX = event.clientX
    const startWidth = pane === 'sidebar' ? sidebarWidth : inspectorWidth
    let currentWidth = startWidth
    const move = (moveEvent: PointerEvent): void => {
      const delta = moveEvent.clientX - startX
      currentWidth = pane === 'sidebar' ? Math.min(360, Math.max(190, startWidth + delta)) : Math.min(520, Math.max(300, startWidth - delta))
      if (pane === 'sidebar') setSidebarWidth(currentWidth)
      else setInspectorWidth(currentWidth)
    }
    const end = (): void => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', end)
      const patch = pane === 'sidebar' ? { sidebarWidth: currentWidth } : { inspectorWidth: currentWidth }
      void museApi.app.updatePreferences(patch)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', end)
  }

  return (
    <ErrorBoundary>
      <div className="app-shell" inert={studioOpen || compareOpen || quickActionOpen || Boolean(exportAssetIds)} style={{ gridTemplateColumns: huntOpen ? 'var(--sidebar-width) 4px minmax(0, 1fr)' : undefined, '--sidebar-width': `${sidebarWidth}px`, '--inspector-width': `${inspectorWidth}px` } as React.CSSProperties}>
        <Sidebar />
        <div className="pane-resizer sidebar-resizer" onPointerDown={(event) => startResize('sidebar', event)} />
        <Gallery />
        {!huntOpen && <>
          <div className="pane-resizer inspector-resizer" onPointerDown={(event) => startResize('inspector', event)} />
          <Inspector />
        </>}
      </div>
      {previewOpen && <Suspense fallback={null}><PreviewOverlay /></Suspense>}
      {compareOpen && <Suspense fallback={null}><CompareOverlay /></Suspense>}
      {quickActionOpen && <Suspense fallback={null}><QuickActionModal onClose={() => setQuickActionOpen(false)} /></Suspense>}
      {studioIds && <Suspense fallback={null}><PromptStudioDialog assetIds={studioIds} /></Suspense>}
      {exportAssetIds && <Suspense fallback={null}><ExportDialog assetIds={exportAssetIds} onClose={() => useExportDialogStore.getState().close()} /></Suspense>}
      {editorOpen && <Suspense fallback={null}><SmartCollectionEditor /></Suspense>}
      {suggestionsOpen && <Suspense fallback={null}><CollectionSuggestionPanel /></Suspense>}
      <SmartCollectionDeleteConfirmation />
      {settingsOpen && <Suspense fallback={null}><AISettingsDialog /></Suspense>}
      {setupOpen && <Suspense fallback={null}><VisualIndexSetupDialog /></Suspense>}
      <div className="floating-status-stack" style={{ left: sidebarWidth + 14 }}>
        <VisualIndexStatusBar />
        <AIQueueStatusBar />
      </div>
      {assistantOpen && <Suspense fallback={null}><MuseAssistantPanel /></Suspense>}
      {pairing && <div className="input-dialog-backdrop"><div className="input-dialog web-pairing-dialog"><strong>浏览器扩展请求连接到 Muse</strong><p>{pairing.browserName}<br /><span>Extension ID: {pairing.extensionId}</span></p><small>允许后，扩展只能提交网页图片采集请求，不能访问文件、命令或 SQLite。</small><div><button onClick={() => { void museApi.webCollector.resolvePairing(pairing.id, false); setPairing(null) }}>拒绝</button><button className="primary" onClick={() => { void museApi.webCollector.resolvePairing(pairing.id, true); setPairing(null) }}>允许</button></div></div></div>}
      <NoticeToast />
      {error && <div className="error-toast" role="alert">{error}</div>}
    </ErrorBoundary>
  )
}

function SmartCollectionDeleteConfirmation(): React.JSX.Element | null {
  const pendingId = useSmartCollectionEditorStore((state) => state.pendingDeleteId)
  const cancel = useSmartCollectionEditorStore((state) => state.cancelDelete)
  const confirm = useSmartCollectionEditorStore((state) => state.confirmDelete)
  const collection = useAssetStore((state) => state.bootstrap?.smartCollections.find((item) => item.id === pendingId))
  if (!pendingId) return null
  return <div className="input-dialog-backdrop"><div className="input-dialog delete-confirm"><strong>删除智能集合“{collection?.name ?? ''}”？</strong><p>其中的素材不会被删除。</p><div><button onClick={cancel}>取消</button><button className="danger-button" onClick={() => void confirm()}>删除</button></div></div></div>
}
