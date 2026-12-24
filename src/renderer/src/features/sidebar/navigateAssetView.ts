import { useHuntStore } from '../hunt/useHuntStore'
import type { AssetQuery } from '@shared/types/domain'
import { useAssetStore } from '../../stores/useAssetStore'
import { useDuplicateStore } from '../../stores/useDuplicateStore'
import { useNaturalSearchStore } from '../../stores/useNaturalSearchStore'

export const cleanView: Partial<AssetQuery> = {
  huntTaskId: undefined, mediaType: undefined, search: undefined, naturalSearch: undefined, searchResultSetId: undefined,
  favorite: undefined, deleted: false, folderId: undefined, unclassified: undefined,
  tagIds: undefined, recent: undefined, smartCollectionId: undefined
}

export function navigateAssetView(patch: Partial<AssetQuery> = {}): Promise<void> {
  useHuntStore.getState().closeWorkbench()
  useDuplicateStore.getState().closePage()
  useNaturalSearchStore.getState().resetPresentation()
  const { setQuery } = useAssetStore.getState()
  const query = { ...cleanView, ...patch }
  if (patch.tagIds?.length === 1) return setQuery(query, undefined, patch.tagIds[0])
  return setQuery(query, patch.favorite ? 'sidebar' : undefined)
}
