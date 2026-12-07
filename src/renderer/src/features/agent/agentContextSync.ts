import type { MuseAgentContextSnapshot } from '@shared/types/domain'
import { useAssetStore } from '../../stores/useAssetStore'
import { useDuplicateStore } from '../../stores/useDuplicateStore'

type ContextAssets = Pick<ReturnType<typeof useAssetStore.getState>, 'query' | 'similarity' | 'agentResultTitle' | 'selectedIds' | 'focusedId'>

function getSnapshot(assets: ContextAssets, duplicatesOpen: boolean): MuseAgentContextSnapshot {
  let currentViewType: MuseAgentContextSnapshot['currentViewType'] = 'library'
  let currentViewId: string | null = null
  if (duplicatesOpen) currentViewType = 'duplicates'
  else if (assets.similarity) { currentViewType = 'similar'; currentViewId = assets.similarity.source.id }
  else if (assets.agentResultTitle || assets.query.search || assets.query.naturalSearch) currentViewType = 'search'
  else if (assets.query.smartCollectionId) { currentViewType = 'smart-collection'; currentViewId = assets.query.smartCollectionId }
  else if (assets.query.folderId) { currentViewType = 'folder'; currentViewId = assets.query.folderId }
  return {
    currentViewType, currentViewId,
    selectionCount: assets.selectedIds.size,
    selectedAssetIds: [...assets.selectedIds],
    focusedAssetId: assets.focusedId
  }
}

export function createAgentContextSync(send: (snapshot: MuseAgentContextSnapshot) => Promise<void>): () => () => void {
  let lastSent: MuseAgentContextSnapshot | undefined
  const update = (): void => {
    const snapshot = getSnapshot(useAssetStore.getState(), useDuplicateStore.getState().open)
    const previous = lastSent
    if (previous && previous.currentViewType === snapshot.currentViewType && previous.currentViewId === snapshot.currentViewId &&
      previous.focusedAssetId === snapshot.focusedAssetId && previous.selectionCount === snapshot.selectionCount &&
      previous.selectedAssetIds.every((id, index) => id === snapshot.selectedAssetIds[index])) return
    lastSent = snapshot
    void send(snapshot)
  }

  return () => {
    const unsubscribeAssets = useAssetStore.subscribe((state, previous) => {
      if (state.query !== previous.query || state.similarity?.source.id !== previous.similarity?.source.id ||
        state.agentResultTitle !== previous.agentResultTitle || state.selectedIds !== previous.selectedIds ||
        state.focusedId !== previous.focusedId) update()
    })
    const unsubscribeDuplicates = useDuplicateStore.subscribe((state, previous) => {
      if (state.open !== previous.open) update()
    })
    update()
    return () => { unsubscribeAssets(); unsubscribeDuplicates() }
  }
}
