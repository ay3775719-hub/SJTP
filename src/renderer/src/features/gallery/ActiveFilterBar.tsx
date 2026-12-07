import { X } from '@phosphor-icons/react'
import { COLOR_BUCKETS } from '@shared/constants/colorBuckets'
import type { AssetQuery } from '@shared/types/domain'
import { useAssetStore, type FavoriteSource } from '../../stores/useAssetStore'

export function hasFavoriteFilter(query: AssetQuery, source: FavoriteSource | undefined): boolean {
  if (query.favorite !== true) return false
  if (source) return source === 'toolbar'
  return Boolean(query.folderId || query.unclassified || query.tagIds?.length || query.recent ||
    query.smartCollectionId || query.search || query.naturalSearch || query.searchResultSetId ||
    query.deleted || query.formats?.length || query.minRating || query.colorBuckets?.length)
}

export function clearToolbarFilters(favoriteFilter: boolean): Partial<AssetQuery> {
  return { formats: undefined, colorBuckets: undefined, minRating: undefined, ...(favoriteFilter && { favorite: undefined }) }
}

export function ActiveFilterBar(): React.JSX.Element | null {
  const query = useAssetStore((state) => state.query)
  const similarity = useAssetStore((state) => state.similarity)
  const favoriteSource = useAssetStore((state) => state.favoriteSource)
  const setQuery = useAssetStore((state) => state.setQuery)
  const favoriteFilter = hasFavoriteFilter(query, favoriteSource)
  const { colorBuckets = [], formats = [], minRating } = query
  if (similarity || !(colorBuckets.length || formats.length || minRating || favoriteFilter)) return null

  return (
    <div className="active-filter-bar" role="group" aria-label="活跃筛选">
      {colorBuckets.map((bucket) => {
        const { label, hex } = COLOR_BUCKETS[bucket]
        return <FilterChip key={bucket} label={label} color={hex} remove={() => {
          const remaining = colorBuckets.filter((item) => item !== bucket)
          void setQuery({ colorBuckets: remaining.length ? remaining : undefined })
        }} />
      })}
      {!!minRating && <FilterChip label={`${minRating}★${minRating < 5 ? '+' : ''}`} remove={() => void setQuery({ minRating: undefined })} />}
      {formats.map((format) => <FilterChip key={format} label={format.toUpperCase()} remove={() => {
        const remaining = formats.filter((item) => item !== format)
        void setQuery({ formats: remaining.length ? remaining : undefined })
      }} />)}
      {favoriteFilter && <FilterChip label="仅收藏" remove={() => void setQuery({ favorite: undefined })} />}
      <button type="button" className="active-filter-clear" onClick={() => void setQuery(clearToolbarFilters(favoriteFilter))}>清除全部</button>
    </div>
  )
}

function FilterChip({ label, color, remove }: { label: string; color?: string; remove: () => void }): React.JSX.Element {
  return <span className="active-filter-chip">
    {color && <span className="active-filter-swatch" style={{ backgroundColor: color }} aria-hidden="true" />}
    <span>{label}</span>
    <button type="button" title={`移除筛选：${label}`} aria-label={`移除筛选：${label}`} onClick={remove}><X size={11} /></button>
  </span>
}
