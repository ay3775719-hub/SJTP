import { useHuntStore } from '../hunt/useHuntStore'
import { ArrowLeft, ArrowsOutSimple, Check, Funnel, GridFour, SlidersHorizontal, SquaresFour, Trash, WarningCircle } from '@phosphor-icons/react'
import { useEffect, useRef, useState } from 'react'
import { COLOR_BUCKETS, type ColorBucket } from '@shared/constants/colorBuckets'
import type { AssetOrientation, AssetQuery } from '@shared/types/domain'
import { useAssetStore } from '../../stores/useAssetStore'
import { museApi } from '../../api/client'
import { useNaturalSearchStore } from '../../stores/useNaturalSearchStore'
import { GalleryZoomControl } from './GalleryZoomControl'
import { GallerySelectionBar } from './GallerySelectionBar'
import { clearToolbarFilters, hasFavoriteFilter, hasTagFilters } from './ActiveFilterBar'
import { LONG_EDGE_LABELS, ORIENTATION_LABELS } from './dimensionFilters'

const SORT_OPTIONS: ReadonlyArray<readonly [NonNullable<AssetQuery['sort']>, string]> = [
  ['imported-desc', '最新采集在前'],
  ['imported-asc', '最早采集在前'],
  ['name-asc', '文件名 A–Z'],
  ['name-desc', '文件名 Z–A'],
  ['size-desc', '文件从大到小'],
  ['width-desc', '宽度从大到小'],
  ['height-desc', '高度从大到小']
]

export function GalleryToolbar(): React.JSX.Element {
  const total = useAssetStore((state) => state.total)
  const query = useAssetStore((state) => state.query)
  const favoriteSource = useAssetStore((state) => state.favoriteSource)
  const primaryTagId = useAssetStore((state) => state.primaryTagId)
  const bootstrap = useAssetStore((state) => state.bootstrap)
  const setQuery = useAssetStore((state) => state.setQuery)
  const toggleTagFilter = useAssetStore((state) => state.toggleTagFilter)
  const setZoom = useAssetStore((state) => state.setZoom)
  const viewMode = useAssetStore((state) => state.viewMode)
  const setViewMode = useAssetStore((state) => state.setViewMode)
  const [filterOpen, setFilterOpen] = useState(false)
  const [sortOpen, setSortOpen] = useState(false)
  const actionsRef = useRef<HTMLDivElement>(null)
  const naturalQuery = useNaturalSearchStore((state) => state.queryText)
  const similarity = useAssetStore((state) => state.similarity)
  const agentResultTitle = useAssetStore((state) => state.agentResultTitle)
  const exitSimilarity = useAssetStore((state) => state.exitSimilarity)
  const exitAgentResult = useAssetStore((state) => state.exitAgentResult)
  const selectedCount = useAssetStore((state) => state.selectedIds.size)
  const previewOpen = useAssetStore((state) => state.previewOpen)
  const compareOpen = useAssetStore((state) => state.compareAssetIds.length > 0)
  const emptyTrash = useAssetStore((state) => state.emptyTrash)
  const [confirmEmptyTrash, setConfirmEmptyTrash] = useState(false)
  const [emptyingTrash, setEmptyingTrash] = useState(false)
  const canShowPopovers = !similarity && !previewOpen && !compareOpen
  const favoriteFilter = hasFavoriteFilter(query, favoriteSource)
  const tagFilter = hasTagFilters(query, primaryTagId)
  const favoriteView = query.favorite === true && !favoriteFilter
  const activeFilterCount = (query.formats?.length ? 1 : 0) + (query.minRating ? 1 : 0)
    + (query.colorBuckets?.length ? 1 : 0) + (favoriteFilter ? 1 : 0)
    + (query.orientation ? 1 : 0) + (query.minLongEdge ? 1 : 0) + (query.similarColorHex ? 1 : 0) + (tagFilter ? 1 : 0)

  useEffect(() => {
    if (!filterOpen && !sortOpen) return
    const close = (): void => {
      setFilterOpen(false)
      setSortOpen(false)
    }
    if (!canShowPopovers) { close(); return }
    const onPointerDown = (event: PointerEvent): void => {
      if (!actionsRef.current?.contains(event.target as Node)) close()
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || actionsRef.current?.closest('[inert]')) return
      event.preventDefault()
      event.stopImmediatePropagation()
      close()
    }
    window.addEventListener('pointerdown', onPointerDown)
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      window.removeEventListener('pointerdown', onPointerDown)
      window.removeEventListener('keydown', onKeyDown, true)
    }
  }, [filterOpen, sortOpen, canShowPopovers])

  const huntTitle = useHuntStore(state =>
    query.huntTaskId ? state.tasks.find(task => task.id === query.huntTaskId)?.title : undefined
  )
  let title = '全部素材'
  if (similarity) title = '相似图片'
  else if (agentResultTitle) title = agentResultTitle
  else if (query.huntTaskId) title = 'AI 找图结果：' + (huntTitle ?? '已导入素材')
  else if (query.tagIds?.length && !query.folderId) title = query.tagIds.map((id) => bootstrap?.tags.find((tag) => tag.id === id)?.name ?? '标签').join(' + ')
  else if (query.naturalSearch) title = `搜索：${naturalQuery || '自然语言'}`
  else if (query.search) title = `搜索：${query.search}`
  else if (query.smartCollectionId) title = bootstrap?.smartCollections.find((collection) => collection.id === query.smartCollectionId)?.name ?? '智能集合'
  else if (query.folderId) title = bootstrap?.folders.find((folder) => folder.id === query.folderId)?.name ?? '文件夹'
  else if (query.mediaType === 'video' && !query.deleted) title = '视频'
  else if (query.unclassified) title = '未分类'
  else if (favoriteView) title = '收藏'
  else if (query.deleted) title = '回收站'
  else if (query.recent === 'added') title = '最近添加'
  else if (query.recent === 'opened') title = '最近使用'

  const confirmEmpty = async (): Promise<void> => {
    setEmptyingTrash(true)
    const result = await emptyTrash()
    setEmptyingTrash(false)
    if (result) setConfirmEmptyTrash(false)
  }

  return <>
    <header
      className="gallery-toolbar app-drag-region"
      onDoubleClick={(event) => {
        if (!(event.target instanceof Element && event.target.closest('.no-drag'))) museApi.window.toggleMaximize()
      }}
    >
      <div className={`gallery-title no-drag ${similarity ? 'similarity-title' : ''}`}>
        {query.huntTaskId && !similarity && (
          <button className="similarity-back" title="退出找图结果，返回全部素材"
            onClick={() => void useAssetStore.getState().loadAssets({ sort: 'imported-desc', limit: 160 })}>
            <ArrowLeft size={16} />
          </button>
        )}
        {(similarity || agentResultTitle) && <button className="similarity-back" onClick={similarity ? exitSimilarity : exitAgentResult} title="返回之前的素材视图"><ArrowLeft size={16} /></button>}
        {similarity && <span className="similarity-source-stack">
          {similarity.sources.slice(0, 4).map((asset) => <img key={asset.id} className="similarity-source-thumb" src={asset.thumbnailUrl} alt="" title={asset.filename} />)}
        </span>}
        <div><strong>{title}</strong><span>{similarity
          ? `基于 ${similarity.sources.length > 1 ? `${similarity.sources.length} 张参考图` : similarity.source.filename} · ${total.toLocaleString('zh-CN')} 项`
          : `${total.toLocaleString('zh-CN')} 项素材`}</span></div>
      </div>
      <div className="toolbar-actions no-drag" ref={actionsRef}>
        {query.deleted && <div className="trash-actions">
          <button className="danger" aria-label="清空回收站" title="清空回收站" disabled={!total} onClick={() => setConfirmEmptyTrash(true)}><Trash size={16} weight="duotone" /><span>清空回收站</span></button>
        </div>}
        <GalleryZoomControl placement="toolbar" />
        <div className="segmented-control" aria-label="布局模式">
          <button aria-pressed={viewMode === 'masonry'} className={viewMode === 'masonry' ? 'active' : ''} onClick={() => setViewMode('masonry')} title="瀑布流（保留原始比例）"><GridFour size={17} weight={viewMode === 'masonry' ? 'duotone' : 'regular'} /></button>
          <button aria-pressed={viewMode === 'grid'} className={viewMode === 'grid' ? 'active' : ''} onClick={() => setViewMode('grid')} title="整齐网格（按顺序对齐）"><SquaresFour size={17} weight={viewMode === 'grid' ? 'duotone' : 'regular'} /></button>
        </div>
        {!similarity && <div className="segmented-control">
          <button title="适合窗口" onClick={() => setZoom(0.48)}><ArrowsOutSimple size={17} /></button>
          <button
            type="button"
            className={[filterOpen && 'active', activeFilterCount > 0 && 'has-active-filters'].filter(Boolean).join(' ')}
            aria-expanded={filterOpen}
            title={activeFilterCount ? `筛选（${activeFilterCount} 项已启用）` : '筛选'}
            onClick={() => { setSortOpen(false); setFilterOpen((open) => !open) }}
          >
            <Funnel size={17} weight={activeFilterCount ? 'duotone' : 'regular'} />
            {activeFilterCount > 0 && <span aria-hidden="true" className="filter-count">{activeFilterCount}</span>}
          </button>
          <button aria-expanded={sortOpen} className={sortOpen ? 'active' : ''} title="排序方式" onClick={() => { setFilterOpen(false); setSortOpen((open) => !open) }}><SlidersHorizontal size={17} /></button>
        </div>}
        {!similarity && filterOpen && <div className="filter-popover">
          <div className="filter-header">
            <div className="filter-title">筛选</div>
            {activeFilterCount > 0 && <button type="button" className="filter-reset" onClick={() => void setQuery(clearToolbarFilters(favoriteFilter, tagFilter, primaryTagId))}>重置筛选</button>}
          </div>
          {!favoriteView && <label><input type="checkbox" checked={favoriteFilter} onChange={(event) => void setQuery({ favorite: event.target.checked || undefined }, 'toolbar')} /> 仅收藏</label>}
          <div className="filter-title">格式</div>
          <div className="filter-chips">{['jpg', 'png', 'webp', 'gif', 'mp4', 'mov', 'webm'].map((format) => {
            const active = query.formats?.includes(format) ?? false
            const nextFormats = active ? query.formats?.filter((item) => item !== format) : [...(query.formats ?? []), format]
            return <button key={format} className={active ? 'active' : ''} onClick={() => void setQuery({ formats: nextFormats?.length ? nextFormats : undefined })}>{format.toUpperCase()}</button>
          })}</div>
          {!!bootstrap?.tags.length && <div className="rating-filter" role="group" aria-label="标签筛选">
            <div className="filter-title">标签</div>
            <div className="filter-chips tag-filter-chips">{bootstrap.tags.map((tag) => {
              const active = query.tagIds?.includes(tag.id) ?? false
              return <button type="button" key={tag.id} className={active ? 'active' : ''} aria-pressed={active} title={tag.name}
                onClick={() => void toggleTagFilter(tag.id)}>{tag.name}</button>
            })}</div>
          </div>}
          <div className="rating-filter" role="group" aria-label="构图方向">
            <div className="filter-title">构图方向</div>
            <div className="filter-chips">
              <button type="button" className={!query.orientation ? 'active' : ''} aria-pressed={!query.orientation} onClick={() => void setQuery({ orientation: undefined })}>不限</button>
              {(Object.keys(ORIENTATION_LABELS) as AssetOrientation[]).map((orientation) => {
                const active = query.orientation === orientation
                return <button type="button" key={orientation} className={active ? 'active' : ''} aria-pressed={active} onClick={() => void setQuery({ orientation: active ? undefined : orientation })}>{ORIENTATION_LABELS[orientation]}</button>
              })}
            </div>
          </div>
          <div className="rating-filter" role="group" aria-label="清晰度">
            <div className="filter-title">清晰度</div>
            <div className="filter-chips">
              <button type="button" className={!query.minLongEdge ? 'active' : ''} aria-pressed={!query.minLongEdge} onClick={() => void setQuery({ minLongEdge: undefined })}>不限</button>
              {LONG_EDGE_LABELS.map(([edge, label]) => {
                const active = query.minLongEdge === edge
                return <button type="button" key={edge} className={active ? 'active' : ''} aria-pressed={active} onClick={() => void setQuery({ minLongEdge: active ? undefined : edge })}>{label}</button>
              })}
            </div>
          </div>
          <div className="rating-filter" role="group" aria-label="最低评分">
            <div className="filter-title">最低评分</div>
            <div className="filter-chips">
              <button type="button" className={!query.minRating ? 'active' : ''} aria-pressed={!query.minRating} onClick={() => void setQuery({ minRating: undefined })}>不限</button>
              {[1, 2, 3, 4, 5].map((level) => {
                const active = query.minRating === level
                return <button type="button" key={level} className={active ? 'active' : ''} aria-pressed={active} onClick={() => void setQuery({ minRating: active ? undefined : level })}>{level}★{level < 5 ? '+' : ''}</button>
              })}
            </div>
          </div>
          <div className="color-filter" role="group" aria-label="颜色">
            <div className="filter-title">颜色</div>
            <div className="color-filter-swatches">
              {(Object.entries(COLOR_BUCKETS) as [ColorBucket, (typeof COLOR_BUCKETS)[ColorBucket]][]).map(([bucket, { label, hex }]) => {
                const selected = query.colorBuckets ?? []
                const active = selected.includes(bucket)
                return <button
                  type="button" key={bucket} className="color-filter-swatch" aria-label={label} title={label}
                  aria-pressed={active} style={{ backgroundColor: hex }}
                  onClick={() => {
                    const colorBuckets = active ? selected.filter((item) => item !== bucket) : [...selected, bucket]
                    void setQuery({ colorBuckets: colorBuckets.length ? colorBuckets : undefined })
                  }}
                >{active && <Check size={14} weight="bold" />}</button>
              })}
            </div>
          </div>
        </div>}
        {!similarity && sortOpen && <div className="sort-popover"><div className="filter-title">排列方式</div>{SORT_OPTIONS.map(([value, label]) => <button key={value} className={(query.sort ?? 'imported-desc') === value ? 'active' : ''} onClick={() => { setSortOpen(false); void setQuery({ sort: value }) }}><span>{label}</span>{(query.sort ?? 'imported-desc') === value && <Check size={14} />}</button>)}</div>}
      </div>
    </header>
    {confirmEmptyTrash && <div className="input-dialog-backdrop"><div className="input-dialog delete-confirm trash-empty-confirm">
      <strong><WarningCircle size={18} />清空回收站？</strong>
      <p>将永久删除回收站中的 <b>{total.toLocaleString('zh-CN')}</b> 项素材、原图和缩略图。</p>
      <p>此操作无法撤销。</p>
      <div><button disabled={emptyingTrash} onClick={() => setConfirmEmptyTrash(false)}>取消</button><button className="danger-button" disabled={emptyingTrash} onClick={() => void confirmEmpty()}>{emptyingTrash ? '正在清理…' : '永久删除'}</button></div>
    </div></div>}
    {selectedCount >= 2 && <GallerySelectionBar />}
  </>
}
