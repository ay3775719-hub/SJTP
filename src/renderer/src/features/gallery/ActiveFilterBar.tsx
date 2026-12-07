import { X } from '@phosphor-icons/react'
import { COLOR_BUCKETS } from '@shared/constants/colorBuckets'
import type { AssetQuery } from '@shared/types/domain'
import { useAssetStore, type FavoriteSource } from '../../stores/useAssetStore'
import { LONG_EDGE_LABELS, ORIENTATION_LABELS } from './dimensionFilters'

export function hasFavoriteFilter(query: AssetQuery, source: FavoriteSource | undefined): boolean {
  if (query.favorite !== true) return false
  if (source) return source === 'toolbar'
  return Boolean(query.folderId || query.unclassified || query.tagIds?.length || query.recent ||
    query.smartCollectionId || query.search || query.naturalSearch || query.searchResultSetId ||
    query.deleted || query.formats?.length || query.minRating || query.colorBuckets?.length || query.similarColorHex || query.orientation || query.minLongEdge)
}

export function hasTagFilters(query: AssetQuery, primaryTagId: string | undefined): boolean {
  return query.tagIds?.some((id) => id !== primaryTagId) ?? false
}

export function clearToolbarFilters(favoriteFilter: boolean, tagFilter = false, primaryTagId?: string): Partial<AssetQuery> {
  return {
    formats: undefined, colorBuckets: undefined, similarColorHex: undefined, minRating: undefined, orientation: undefined, minLongEdge: undefined,
    ...(favoriteFilter && { favorite: undefined }),
    ...(tagFilter && { tagIds: primaryTagId ? [primaryTagId] : undefined })
  }
}

export function ActiveFilterBar(): React.JSX.Element | null {
  const query = useAssetStore((state) => state.query)
  const similarity = useAssetStore((state) => state.similarity)
  const favoriteSource = useAssetStore((state) => state.favoriteSource)
  const primaryTagId = useAssetStore((state) => state.primaryTagId)
  const tags = useAssetStore((state) => state.bootstrap?.tags)
  const toggleTagFilter = useAssetStore((state) => state.toggleTagFilter)
  const setQuery = useAssetStore((state) => state.setQuery)
  const favoriteFilter = hasFavoriteFilter(query, favoriteSource)
  const tagFilter = hasTagFilters(query, primaryTagId)
  const { colorBuckets = [], formats = [], similarColorHex, minRating, orientation, minLongEdge } = query
  const otherFilters = Boolean(colorBuckets.length || formats.length || similarColorHex || minRating || orientation || minLongEdge || favoriteFilter)
  const scopedView = query.folderId || query.unclassified || query.favorite || query.recent || query.smartCollectionId ||
    query.search || query.naturalSearch || query.searchResultSetId || query.deleted
  const visibleTagIds = tagFilter || otherFilters || scopedView ? query.tagIds ?? [] : []
  if (similarity || !(otherFilters || visibleTagIds.length)) return null

  return (
    <div className="active-filter-bar" role="group" aria-label="活跃筛选">
      {colorBuckets.map((bucket) => {
        const { label, hex } = COLOR_BUCKETS[bucket]
        return <FilterChip key={bucket} label={label} color={hex} remove={() => {
          const remaining = colorBuckets.filter((item) => item !== bucket)
          void setQuery({ colorBuckets: remaining.length ? remaining : undefined })
        }} />
      })}
      {similarColorHex && <FilterChip label={`同色系 ${similarColorHex}`} color={similarColorHex}
        remove={() => void setQuery({ similarColorHex: undefined })} />}
      {!!minRating && <FilterChip label={`${minRating}★${minRating < 5 ? '+' : ''}`} remove={() => void setQuery({ minRating: undefined })} />}
      {orientation && <FilterChip label={ORIENTATION_LABELS[orientation]} remove={() => void setQuery({ orientation: undefined })} />}
      {!!minLongEdge && <FilterChip label={LONG_EDGE_LABELS.find(([edge]) => edge === minLongEdge)?.[1] ?? `≥ ${minLongEdge}px`} remove={() => void setQuery({ minLongEdge: undefined })} />}
      {formats.map((format) => <FilterChip key={format} label={format.toUpperCase()} remove={() => {
        const remaining = formats.filter((item) => item !== format)
        void setQuery({ formats: remaining.length ? remaining : undefined })
      }} />)}
      {favoriteFilter && <FilterChip label="仅收藏" remove={() => void setQuery({ favorite: undefined })} />}
      {visibleTagIds.map((id) => <FilterChip key={id} label={`# ${tags?.find((tag) => tag.id === id)?.name ?? '标签'}`}
        remove={() => void toggleTagFilter(id)} />)}
      {(otherFilters || tagFilter) && <button type="button" className="active-filter-clear"
        onClick={() => void setQuery(clearToolbarFilters(favoriteFilter, tagFilter, primaryTagId))}>清除全部</button>}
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
