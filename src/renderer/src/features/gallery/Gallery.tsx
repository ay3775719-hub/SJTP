import { useHuntStore } from '../hunt/useHuntStore'
import { lazy, Suspense } from 'react'
import { GalleryToolbar } from './GalleryToolbar'
import { ActiveFilterBar } from './ActiveFilterBar'
import { GalleryZoomControl } from './GalleryZoomControl'
import { VirtualizedMasonry } from './VirtualizedMasonry'
import { useAssetStore } from '../../stores/useAssetStore'
import { NaturalSearchSummary } from '../search/NaturalSearchSummary'
import { useDuplicateStore } from '../../stores/useDuplicateStore'

const HuntWorkbench = lazy(() => import('../hunt/HuntWorkbench').then(({ HuntWorkbench }) => ({ default: HuntWorkbench })))
const DuplicatePage = lazy(() => import('../duplicates/DuplicatePage').then(({ DuplicatePage }) => ({ default: DuplicatePage })))

export function Gallery(): React.JSX.Element {
  const similarity = useAssetStore((state) => state.similarity)
  const hasDock = useAssetStore((state) => state.selectedIds.size >= 2)
  const duplicatesOpen = useDuplicateStore((state) => state.open)
  const huntOpen = useHuntStore(state => state.open)
  if (huntOpen) return <Suspense fallback={<main className="asset-workspace" aria-busy="true" />}><HuntWorkbench /></Suspense>
  const workspace = (
    <main className={hasDock ? 'asset-workspace has-selection-dock' : 'asset-workspace'}>
      <GalleryToolbar />
      {!similarity && <NaturalSearchSummary />}
      <ActiveFilterBar />
      <VirtualizedMasonry />
      {!hasDock && <GalleryZoomControl placement="bottom" />}
    </main>
  )
  return duplicatesOpen ? <Suspense fallback={workspace}><DuplicatePage /></Suspense> : workspace
}
