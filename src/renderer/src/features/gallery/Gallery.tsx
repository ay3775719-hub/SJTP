import { lazy, Suspense } from 'react'
import { GalleryToolbar } from './GalleryToolbar'
import { ActiveFilterBar } from './ActiveFilterBar'
import { GalleryZoomControl } from './GalleryZoomControl'
import { VirtualizedMasonry } from './VirtualizedMasonry'
import { useAssetStore } from '../../stores/useAssetStore'
import { NaturalSearchSummary } from '../search/NaturalSearchSummary'
import { useDuplicateStore } from '../../stores/useDuplicateStore'

const DuplicatePage = lazy(() => import('../duplicates/DuplicatePage').then(({ DuplicatePage }) => ({ default: DuplicatePage })))

export function Gallery(): React.JSX.Element {
  const similarity = useAssetStore((state) => state.similarity)
  const duplicatesOpen = useDuplicateStore((state) => state.open)
  const workspace = (
    <main className="asset-workspace">
      <GalleryToolbar />
      {!similarity && <NaturalSearchSummary />}
      <ActiveFilterBar />
      <VirtualizedMasonry />
      <GalleryZoomControl placement="bottom" />
    </main>
  )
  return duplicatesOpen ? <Suspense fallback={workspace}><DuplicatePage /></Suspense> : workspace
}
