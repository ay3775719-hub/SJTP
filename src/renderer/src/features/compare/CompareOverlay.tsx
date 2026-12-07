import { ArrowsOutSimple, Heart, MagnifyingGlass, Minus, Plus, Star, Trash, X } from '@phosphor-icons/react'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { Asset } from '@shared/types/domain'
import { museApi } from '../../api/client'
import { WindowControls } from '../../components/WindowControls'
import { useAssetStore } from '../../stores/useAssetStore'

interface View {
  mode: 'fit' | 'actual'
  scale: number
  x: number
  y: number
}

interface Size { width: number; height: number }
interface Drag { id: string; pointerId: number; x: number; y: number }

const FIT: View = { mode: 'fit', scale: 1, x: 0, y: 0 }
const ACTUAL: View = { ...FIT, mode: 'actual' }
const ZOOM_STEP = 1.25
const STARS = [1, 2, 3, 4, 5]

function zoomView(view: View, factor: number, x = view.x, y = view.y): View {
  const scale = Math.min(8, Math.max(0.25, view.scale * factor))
  const ratio = scale / view.scale
  return { ...view, scale, x: x + (view.x - x) * ratio, y: y + (view.y - y) * ratio }
}

function fitScale(asset: Asset, size?: Size): number {
  if (!size?.width || !size.height) return 1
  return Math.min(1, size.width / Math.max(1, asset.width), size.height / Math.max(1, asset.height))
}

function isCenteredAtBaseScale(view: View, mode: View['mode']): boolean {
  return view.mode === mode && view.scale === 1 && view.x === 0 && view.y === 0
}

export default function CompareOverlay(): React.JSX.Element | null {
  const ids = useAssetStore((state) => state.compareAssetIds)
  const comparedAssets = useAssetStore((state) => state.comparedAssets)
  const gallery = useAssetStore((state) => state.assets)
  const inTrash = useAssetStore((state) => state.query.deleted === true)
  const close = useAssetStore((state) => state.closeCompare)
  const overlay = useRef<HTMLDivElement>(null)
  const drag = useRef<Drag | null>(null)
  const [syncZoom, setSyncZoom] = useState(true)
  const [activeId, setActiveId] = useState(ids[0])
  const [views, setViews] = useState<Record<string, View>>({})
  const [sizes, setSizes] = useState<Record<string, Size>>({})
  const assets = useMemo(() => ids.flatMap((id) => {
    const asset = comparedAssets.find((item) => item.id === id) ?? gallery.find((item) => item.id === id)
    return asset ? [asset] : []
  }), [ids, comparedAssets, gallery])
  const activeAsset = assets.find((asset) => asset.id === activeId) ?? assets[0]
  const currentId = activeAsset?.id
  const activeView = currentId ? views[currentId] ?? FIT : FIT
  const percent = activeAsset
    ? Math.round(activeView.scale * (activeView.mode === 'actual' ? 1 : fitScale(activeAsset, sizes[activeAsset.id])) * 100)
    : 100

  const updateView = useCallback((id: string, update: (view: View) => View): void => {
    setActiveId(id)
    setViews((previous) => {
      const next = update(previous[id] ?? FIT)
      return syncZoom ? Object.fromEntries(ids.map((imageId) => [imageId, next])) : { ...previous, [id]: next }
    })
  }, [ids, syncZoom])

  const toggleSync = useCallback((): void => {
    if (!syncZoom && currentId) {
      setViews((previous) => Object.fromEntries(ids.map((id) => [id, previous[currentId] ?? FIT])))
    }
    setSyncZoom(!syncZoom)
  }, [syncZoom, currentId, ids])

  useLayoutEffect(() => {
    overlay.current?.focus()
  }, [])

  useLayoutEffect(() => {
    if (drag.current && !ids.includes(drag.current.id)) drag.current = null
    const viewports = overlay.current?.querySelectorAll<HTMLDivElement>('[data-compare-viewport]')
    if (!viewports?.length) return
    const measure = (): void => setSizes(Object.fromEntries([...viewports].map((viewport) => [
      viewport.dataset.compareViewport!,
      { width: viewport.clientWidth, height: viewport.clientHeight }
    ])))
    measure()
    const observer = new ResizeObserver(measure)
    viewports.forEach((viewport) => observer.observe(viewport))
    return () => observer.disconnect()
  }, [ids])

  useEffect(() => {
    const element = overlay.current
    if (!element) return
    const onWheel = (event: WheelEvent): void => {
      const viewport = event.target instanceof Element
        ? event.target.closest<HTMLDivElement>('[data-compare-viewport]')
        : null
      const id = viewport?.dataset.compareViewport
      if (!viewport || !id || !event.deltaY) return
      event.preventDefault()
      const { left, top, width, height } = viewport.getBoundingClientRect()
      if (!width || !height) return
      const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? height : 1)
      const factor = Math.exp(-Math.max(-300, Math.min(300, delta)) * 0.002)
      updateView(id, (view) => zoomView(view, factor, (event.clientX - left) / width - 0.5, (event.clientY - top) / height - 0.5))
    }
    element.addEventListener('wheel', onWheel, { passive: false })
    return () => element.removeEventListener('wheel', onWheel)
  }, [updateView])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.isComposing || event.ctrlKey || event.metaKey || event.altKey) return
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopImmediatePropagation()
        close()
        return
      }
      if (!currentId) return
      switch (event.key.toLowerCase()) {
        case '+':
        case '=': updateView(currentId, (view) => zoomView(view, ZOOM_STEP)); break
        case '-':
        case '_': updateView(currentId, (view) => zoomView(view, 1 / ZOOM_STEP)); break
        case '0': updateView(currentId, () => FIT); break
        case '1': updateView(currentId, () => ACTUAL); break
        case 's': if (!event.repeat) toggleSync(); break
        default: return
      }
      event.preventDefault()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [close, currentId, toggleSync, updateView])

  const openPreview = (id: string): void => {
    const { select, setPreviewOpen, openPreviewContext } = useAssetStore.getState()
    if (!gallery.some((item) => item.id === id)) {
      openPreviewContext(assets, id)
      return
    }
    select(id, 'replace')
    setPreviewOpen(true)
  }
  const endDrag = (event: React.PointerEvent): void => {
    if (drag.current?.pointerId === event.pointerId) drag.current = null
  }

  if (!activeAsset) return null
  return (
    <div ref={overlay} className="compare-overlay" role="dialog" aria-modal="true" aria-labelledby="compare-title" tabIndex={-1}>
      <header
        className="compare-hud app-drag-region"
        onDoubleClick={(event) => {
          if (!(event.target instanceof Element && event.target.closest('.no-drag'))) museApi.window.toggleMaximize()
        }}
      >
        <div className="compare-heading">
          <h2 id="compare-title">并排对比 · {assets.length} 张</h2>
          {assets.length === 1 && <div className="compare-last no-drag">
            <span>仅剩 1 张</span>
            <button type="button" onClick={() => openPreview(activeAsset.id)}><MagnifyingGlass size={14} />大图预览</button>
          </div>}
        </div>
        <div className="compare-zoom no-drag" role="group" aria-label="缩放控制">
          <button type="button" className="compare-sync" title="切换同步缩放 (S)" aria-pressed={syncZoom} onClick={toggleSync}>同步缩放</button>
          <span className="compare-divider" aria-hidden="true" />
          <button type="button" title="缩小 (-)" aria-label="缩小" onClick={() => updateView(activeAsset.id, (view) => zoomView(view, 1 / ZOOM_STEP))}><Minus size={16} /></button>
          <output aria-label="当前缩放比例">{percent}%</output>
          <button type="button" title="放大 (+)" aria-label="放大" onClick={() => updateView(activeAsset.id, (view) => zoomView(view, ZOOM_STEP))}><Plus size={16} /></button>
          <button type="button" title="适应窗口 (0)" aria-label="适应窗口" aria-pressed={isCenteredAtBaseScale(activeView, 'fit')} onClick={() => updateView(activeAsset.id, () => FIT)}><ArrowsOutSimple size={15} /></button>
          <button type="button" title="实际大小 (1)" aria-label="实际大小" aria-pressed={isCenteredAtBaseScale(activeView, 'actual')} onClick={() => updateView(activeAsset.id, () => ACTUAL)}>1:1</button>
        </div>
        <div className="compare-close-group no-drag">
          <button type="button" className="compare-close" title="关闭对比 (Esc)" aria-label="关闭对比" onClick={close}><X size={18} /></button>
          <WindowControls />
        </div>
      </header>
      <div className={`compare-grid compare-grid-${assets.length}`}>
        {assets.map((asset) => {
          const { id } = asset
          const view = views[id] ?? FIT
          const scale = view.scale * (view.mode === 'fit' ? fitScale(asset, sizes[id]) : 1)
          return (
            <article key={id} className={`compare-pane${id === activeAsset.id ? ' active' : ''}`} aria-label={asset.filename} onFocusCapture={() => setActiveId(id)}>
              <div className="compare-viewport" data-compare-viewport={id}
                onPointerDown={(event) => {
                  if (event.button !== 0 || drag.current) return
                  event.currentTarget.setPointerCapture(event.pointerId)
                  drag.current = { id, pointerId: event.pointerId, x: event.clientX, y: event.clientY }
                  setActiveId(id)
                }}
                onPointerMove={(event) => {
                  const previous = drag.current
                  if (previous?.id !== id || previous.pointerId !== event.pointerId) return
                  const x = (event.clientX - previous.x) / Math.max(1, event.currentTarget.clientWidth)
                  const y = (event.clientY - previous.y) / Math.max(1, event.currentTarget.clientHeight)
                  drag.current = { id, pointerId: event.pointerId, x: event.clientX, y: event.clientY }
                  updateView(id, (value) => ({ ...value, x: value.x + x, y: value.y + y }))
                }}
                onPointerUp={endDrag} onPointerCancel={endDrag} onLostPointerCapture={endDrag}
                onDoubleClick={() => updateView(id, (value) => isCenteredAtBaseScale(value, 'fit') ? { ...FIT, scale: 2 } : FIT)}>
                <CompareImage asset={asset} scale={scale} x={view.x} y={view.y} />
              </div>
              <CompareActions asset={asset} inTrash={inTrash} openPreview={openPreview} />
            </article>
          )
        })}
      </div>
    </div>
  )
}

function CompareImage({ asset, scale, x, y }: { asset: Asset; scale: number; x: number; y: number }): React.JSX.Element {
  const [failedUrl, setFailedUrl] = useState<string>()
  const isVideo = asset.mediaType === 'video'
  const source = isVideo ? asset.thumbnailUrl : asset.previewUrl
  if (failedUrl === source) return <span className="compare-image-error" role="status">{isVideo ? '无法加载视频封面' : '无法加载原图'}</span>
  return <div className="compare-image" style={{ left: `${50 + x * 100}%`, top: `${50 + y * 100}%` }}>
    <img src={source} alt={asset.filename} width={asset.width} height={asset.height}
      style={{ transform: `scale(${scale})` }} decoding="async" draggable={false} onError={() => setFailedUrl(source)} />
  </div>
}

function CompareActions({ asset, inTrash, openPreview }: { asset: Asset; inTrash: boolean; openPreview: (id: string) => void }): React.JSX.Element {
  const { id, filename, width, height, extension, rating, favorite } = asset
  return (
    <footer className="compare-actions">
      <div className="compare-file">
        <span className="compare-filename" title={filename}>{filename}</span>
        <span className="compare-resolution">{width} × {height} · {extension.toUpperCase()}</span>
      </div>
      <div className="compare-stars" role="group" aria-label="评分">
        {STARS.map((level) => <button key={level} type="button" title={`${level} 星`} aria-label={`${level} 星`}
          aria-pressed={rating === level} className={rating >= level ? 'rated' : ''} disabled={inTrash}
          onClick={() => void useAssetStore.getState().setRating([id], rating === level ? 0 : level)}>
          <Star size={13} weight={rating >= level ? 'fill' : 'regular'} />
        </button>)}
      </div>
      <button type="button" className="compare-favorite" title="收藏" aria-label="收藏" aria-pressed={favorite} disabled={inTrash}
        onClick={() => void useAssetStore.getState().toggleFavorite(id)}><Heart size={15} weight={favorite ? 'fill' : 'regular'} /></button>
      <button type="button" title="大图预览" aria-label="大图预览" onClick={() => openPreview(id)}><MagnifyingGlass size={15} /></button>
      <button type="button" title="移出对比" aria-label="移出对比" onClick={() => useAssetStore.getState().removeFromCompare(id)}><X size={15} /></button>
      {!inTrash && <button type="button" className="compare-trash" title="移到回收站" aria-label="移到回收站"
        onClick={() => void useAssetStore.getState().removeAssets([id])}><Trash size={15} /></button>}
    </footer>
  )
}
