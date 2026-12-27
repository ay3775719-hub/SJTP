import { ArrowLeft, ArrowRight, Camera, Copy, MagnifyingGlass, PushPin, Star, Trash, X } from '@phosphor-icons/react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useAssetStore } from '../../stores/useAssetStore'
import { museApi } from '../../api/client'
import { showNotice } from '../../stores/useNoticeStore'
import { useVisualSimilarityStore } from '../../stores/useVisualSimilarityStore'
import { ImageViewer, type ImageViewerActions } from './ImageViewer'
import { pinAsset } from '../pin/pinAsset'

export function PreviewOverlay(): React.JSX.Element | null {
  const open = useAssetStore((state) => state.previewOpen)
  const setOpen = useAssetStore((state) => state.setPreviewOpen)
  const galleryAssets = useAssetStore((state) => state.assets)
  const galleryFocusedId = useAssetStore((state) => state.focusedId)
  const previewContext = useAssetStore((state) => state.previewContext)
  const inTrash = useAssetStore((state) => state.query.deleted === true)
  const moveFocus = useAssetStore((state) => state.movePreviewFocus)
  const toggleFavorite = useAssetStore((state) => state.toggleFavorite)
  const removeAssets = useAssetStore((state) => state.removeAssets)
  const actionsRef = useRef<ImageViewerActions | null>(null)
  const videoRef = useRef<HTMLVideoElement>(null)
  const [capturing, setCapturing] = useState(false)
  const removingRef = useRef(false)
  const receiveActions = useCallback((actions: ImageViewerActions) => { actionsRef.current = actions }, [])
  const assets = previewContext?.assets ?? galleryAssets
  const focusedId = previewContext?.focusedId ?? galleryFocusedId
  const index = assets.findIndex((item) => item.id === focusedId)
  const asset = assets[index]
  const previous = index >= 0 ? assets[index - 1] : undefined
  const next = index >= 0 ? assets[index + 1] : undefined
  const assetId = asset?.id
  const isVideo = asset?.mediaType === 'video'
  const hasPrevious = previous !== undefined
  const hasNext = next !== undefined
  const currentUrl = asset?.previewUrl
  const previousUrl = previous?.mediaType === 'video' ? previous.thumbnailUrl : previous?.previewUrl
  const nextUrl = next?.mediaType === 'video' ? next.thumbnailUrl : next?.previewUrl
  const canRemove = !inTrash && !previewContext

  const removeCurrent = useCallback(async (): Promise<void> => {
    if (!canRemove || !assetId || removingRef.current) return
    removingRef.current = true
    if (hasNext) moveFocus(1)
    else if (hasPrevious) moveFocus(-1)
    else setOpen(false)
    try { await removeAssets([assetId]) }
    finally { removingRef.current = false }
  }, [canRemove, assetId, hasNext, hasPrevious, moveFocus, setOpen, removeAssets])

  useEffect(() => { if (open && assetId) void museApi.assets.markOpened(assetId) }, [open, assetId])
  useEffect(() => {
    if (!open || index < 0) return
    for (const url of new Set([nextUrl, previousUrl])) {
      if (url && url !== currentUrl) new Image().src = url
    }
  }, [open, index, currentUrl, nextUrl, previousUrl])

  useEffect(() => {
    if (!open || !assetId) return
    const keydown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.isComposing) return
      if (event.repeat && ['ArrowLeft', 'ArrowRight'].includes(event.key)) return
      const target = event.target
      const editing = target instanceof HTMLElement && target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])')
      if (event.key === 'Escape' || (event.key === ' ' && !editing)) {
        event.preventDefault()
        event.stopImmediatePropagation()
        if (event.key === 'Escape' || !event.repeat) setOpen(false)
        return
      }
      if (editing || (isVideo && target instanceof HTMLVideoElement)) return
      if (!event.ctrlKey && !event.metaKey && !event.altKey) {
        if (event.key === 'f' || event.key === 'F') {
          event.preventDefault()
          if (!event.repeat) void toggleFavorite(assetId)
          return
        }
        if (canRemove && !event.shiftKey && (event.key === 'Delete' || event.key === 'Backspace')) {
          event.preventDefault()
          if (!event.repeat) void removeCurrent()
          return
        }
      }
      if (event.key === 'ArrowLeft') { event.preventDefault(); moveFocus(-1); return }
      if (event.key === 'ArrowRight') { event.preventDefault(); moveFocus(1); return }
      if (isVideo) return
      if (event.key === '+' || event.key === '=') { event.preventDefault(); actionsRef.current?.zoomIn(); return }
      if (event.key === '-' || event.key === '_') { event.preventDefault(); actionsRef.current?.zoomOut(); return }
      if (event.key === '0') { event.preventDefault(); actionsRef.current?.fit(); return }
      if (event.key === '1') { event.preventDefault(); actionsRef.current?.actual() }
    }
    window.addEventListener('keydown', keydown, true)
    return () => window.removeEventListener('keydown', keydown, true)
  }, [open, assetId, isVideo, canRemove, moveFocus, setOpen, toggleFavorite, removeCurrent])
  if (!open || !asset) return null

  const copy = async (): Promise<void> => {
    try {
      const result = await museApi.desktop.copyAssets([asset.id])
      showNotice(isVideo ? `已复制 ${result.count} 个视频` : `已复制 ${result.count} 张图片`, 'success')
    } catch (error) { showNotice('复制失败', 'error', error instanceof Error ? error.message : String(error)) }
  }

  const captureFrame = async (): Promise<void> => {
    const video = videoRef.current
    if (capturing) return
    if (!video || video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA || video.seeking) {
      showNotice('当前视频帧尚未就绪', 'error')
      return
    }
    setCapturing(true)
    try {
      const canvas = document.createElement('canvas')
      canvas.width = video.videoWidth
      canvas.height = video.videoHeight
      const context = canvas.getContext('2d')
      if (!context) throw new Error('无法读取当前视频帧')
      const timestampMs = Math.round(video.currentTime * 1000)
      context.drawImage(video, 0, 0)
      const pngBase64 = canvas.toDataURL('image/png').split(',')[1]
      if (!pngBase64) throw new Error('无法生成 PNG')
      if (pngBase64.length > 25_000_000) throw new Error('当前视频帧超过 PNG 保存大小上限')
      await museApi.assets.saveCapturedFrame({ sourceAssetId: asset.id, pngBase64, timestampMs })
      showNotice('已截取视频帧并保存到素材库', 'success')
    } catch (error) { showNotice('截帧保存失败', 'error', error instanceof Error ? error.message : String(error)) }
    finally { setCapturing(false) }
  }

  const copyLabel = isVideo ? '复制视频' : '复制图片'
  return (
    <div className="preview-overlay" role="dialog" aria-modal="true" aria-label={`预览 ${asset.filename}`}>
      <div className="preview-top">
        <span>{asset.filename}</span><span className="preview-dimensions">{asset.width} × {asset.height}</span>
        <div className="preview-top-actions" role="group" aria-label="预览操作">
          <button type="button" className={asset.favorite ? 'active' : ''} title="收藏 (F)" aria-label="收藏" aria-pressed={asset.favorite} onClick={() => void toggleFavorite(asset.id)}><Star size={18} weight={asset.favorite ? 'fill' : 'regular'} /></button>
          <button type="button" title={copyLabel} aria-label={copyLabel} onClick={() => void copy()}><Copy size={18} /></button>
          {isVideo && !inTrash && <button type="button" title="截取当前帧存为图片" aria-label="截取当前帧存为图片"
            disabled={capturing} onClick={() => void captureFrame()}><Camera size={18} /></button>}
          <button type="button" title="置顶参考小窗" aria-label="置顶参考小窗" onClick={() => void pinAsset(asset.id)}><PushPin size={18} /></button>
          <button type="button" title="查找相似图片" aria-label="查找相似图片" onClick={() => { setOpen(false); void useVisualSimilarityStore.getState().findSimilar(asset.id) }}><MagnifyingGlass size={18} /></button>
          {canRemove && <button type="button" className="danger" title="移到回收站 (Delete)" aria-label="移到回收站" onClick={() => void removeCurrent()}><Trash size={18} /></button>}
          <button type="button" title="关闭预览" aria-label="关闭预览" onClick={() => setOpen(false)}><X size={20} /></button>
        </div>
      </div>
      <button className="preview-arrow left" onClick={() => moveFocus(-1)} aria-label="上一张"><ArrowLeft size={25} /></button>
      {isVideo
        ? <video key={asset.id} ref={videoRef} className="preview-video" crossOrigin="anonymous"
          src={asset.previewUrl} controls playsInline autoPlay loop tabIndex={0} aria-label={asset.filename}
          onError={() => showNotice('本机无法预览，原件已保留。请检查文件或换用支持该编码的播放器。', 'error')} />
        : <ImageViewer key={asset.id} asset={asset} onActions={receiveActions} />}
      <button className="preview-arrow right" onClick={() => moveFocus(1)} aria-label="下一张"><ArrowRight size={25} /></button>
    </div>
  )
}
