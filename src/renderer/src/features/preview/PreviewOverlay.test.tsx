// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Asset } from '@shared/types/domain'
import { useAssetStore } from '../../stores/useAssetStore'
import { useNoticeStore } from '../../stores/useNoticeStore'
import { useVisualSimilarityStore } from '../../stores/useVisualSimilarityStore'
import { PreviewOverlay } from './PreviewOverlay'

const api = vi.hoisted(() => ({
  app: { getBootstrap: vi.fn() },
  assets: { markOpened: vi.fn(), toggleFavorite: vi.fn(), remove: vi.fn(), restore: vi.fn(), list: vi.fn(), saveCapturedFrame: vi.fn() },
  desktop: { copyAssets: vi.fn() }
}))
vi.mock('../../api/client', () => ({ museApi: api }))

const assets = ['previous', 'current', 'next'].map((id) => ({
  id, filename: `${id}.png`, previewUrl: `muse://local/${id}.png`, width: 800, height: 600, favorite: false
} as Asset))
const current = assets[1]!
const preload = vi.fn()
let container: HTMLDivElement
let root: Root

beforeEach(() => {
  vi.resetAllMocks()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe(): void {} disconnect(): void {} })
  vi.stubGlobal('Image', class { set src(url: string) { preload(url) } })
  api.assets.markOpened.mockResolvedValue(undefined)
  api.assets.list.mockResolvedValue({ items: [], total: 0, nextCursor: null })
  api.app.getBootstrap.mockResolvedValue({ smartCollections: [] })
  api.assets.remove.mockResolvedValue(undefined)
  api.assets.restore.mockResolvedValue(undefined)
  api.assets.toggleFavorite.mockResolvedValue({ ...current, favorite: true })
  api.desktop.copyAssets.mockResolvedValue({ count: 1 })
  useNoticeStore.setState(useNoticeStore.getInitialState())
  useVisualSimilarityStore.setState(useVisualSimilarityStore.getInitialState())
  useAssetStore.setState({ ...useAssetStore.getInitialState(), assets, focusedId: current.id, previewOpen: true })
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('Video preview', () => {
  const videoAsset = { ...current, filename: 'current.webm', previewUrl: 'muse://local/preview/current', mediaType: 'video' } as const

  it('plays the original and saves the current PNG frame with its playback timestamp', async () => {
    useAssetStore.setState({ assets: [videoAsset] })
    api.assets.saveCapturedFrame.mockResolvedValue({ id: 'frame' })
    const drawImage = vi.fn()
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D)
    const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAE='
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockImplementation(function (this: HTMLCanvasElement) {
      expect([this.width, this.height]).toEqual([160, 90])
      return `data:image/png;base64,${pngBase64}`
    })

    render()
    const video = container.querySelector<HTMLVideoElement>('video.preview-video')!
    expect(video.getAttribute('src')).toBe(videoAsset.previewUrl)
    expect(video.controls && video.autoplay && video.loop && video.playsInline).toBe(true)
    expect(video.crossOrigin).toBe('anonymous')
    expect(container.querySelector('.preview-image-stage')).toBeNull()
    Object.defineProperties(video, {
      readyState: { value: 2 },
      videoWidth: { value: 160 },
      videoHeight: { value: 90 },
      currentTime: { value: 12.345 }
    })
    await act(async () => button('截取当前帧存为图片').click())
    expect(drawImage).toHaveBeenCalledExactlyOnceWith(video, 0, 0)
    expect(api.assets.saveCapturedFrame).toHaveBeenCalledExactlyOnceWith({ sourceAssetId: videoAsset.id, timestampMs: 12_345, pngBase64 })
    expect(useNoticeStore.getState().notice?.message).toBe('已截取视频帧并保存到素材库')
  })

  it.each([' ', 'Escape'])('closes on %s when the video has focus', (key) => {
    useAssetStore.setState({ assets: [videoAsset] })
    render()
    const video = container.querySelector<HTMLVideoElement>('video.preview-video')!
    video.focus()
    expect(document.activeElement).toBe(video)
    act(() => { expect(press(key, {}, video).defaultPrevented).toBe(true) })
    expect(container.querySelector('.preview-overlay')).toBeNull()
  })
})

function render(): void {
  act(() => root.render(<PreviewOverlay />))
}

function press(key: string, options: KeyboardEventInit = {}, target: EventTarget = window): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...options })
  target.dispatchEvent(event)
  return event
}

const filename = (): string | null | undefined => container.querySelector('.preview-top > span:first-child')?.textContent
const button = (name: string): HTMLButtonElement => container.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)!

describe('Large image preview', () => {
  it('preloads both adjacent originals and preserves the capture selector and dimensions', () => {
    render()
    expect(preload.mock.calls).toEqual([[assets[2]!.previewUrl], [assets[0]!.previewUrl]])
    expect(filename()).toBe(current.filename)
    expect(container.querySelector('.preview-top > span:nth-child(2)')?.textContent).toBe('800 × 600')

    act(() => useAssetStore.setState({ assets: [{ ...assets[0]!, previewUrl: '' }, current, { ...assets[2]!, previewUrl: current.previewUrl }] }))
    expect(preload).toHaveBeenCalledTimes(2)
  })

  it('closes on Space and prevents its default action', () => {
    render()
    act(() => { press(' ', { code: 'Space', repeat: true }) })
    expect(useAssetStore.getState().previewOpen).toBe(true)
    act(() => { expect(press(' ', { code: 'Space' }).defaultPrevented).toBe(true) })
    expect(useAssetStore.getState().previewOpen).toBe(false)
    expect(container.querySelector('.preview-overlay')).toBeNull()
  })

  it('handles zoom and arrow keys, then closes on Escape', () => {
    render()
    const stage = container.querySelector<HTMLElement>('.preview-image-stage')!
    act(() => { press('1') })
    expect(stage.dataset.zoomMode).toBe('actual-size')
    act(() => { press('+') })
    const zoomed = Number(stage.dataset.zoom)
    expect(zoomed).toBeGreaterThan(1)
    act(() => { press('-') })
    expect(Number(stage.dataset.zoom)).toBeLessThan(zoomed)
    act(() => { press('0') })
    expect(stage.dataset.zoomMode).toBe('fit')
    act(() => { press('ArrowRight') })
    expect(filename()).toBe('next.png')
    act(() => { press('ArrowLeft') })
    expect(filename()).toBe(current.filename)
    act(() => { press('Escape') })
    expect(filename()).toBeUndefined()
  })

  it('toggles favorite with F in a dedicated preview and skips modified or editing input', async () => {
    useAssetStore.setState({ loading: false, assets: [], focusedId: null })
    useAssetStore.getState().openPreviewContext(assets, current.id)
    render()
    const input = document.createElement('input')
    container.append(input)
    act(() => { press('f', {}, input); press('F', { ctrlKey: true }); press('f', { metaKey: true }); press('f', { altKey: true }) })
    expect(api.assets.toggleFavorite).not.toHaveBeenCalled()
    await act(async () => { press('F', { shiftKey: true }) })
    expect(api.assets.toggleFavorite).toHaveBeenCalledExactlyOnceWith(current.id)
    expect(button('收藏').getAttribute('aria-pressed')).toBe('true')
    expect(useAssetStore.getState().previewContext?.assets[1]?.favorite).toBe(true)
    await act(async () => useAssetStore.getState().refreshFromDatabase())
    expect(button('收藏').getAttribute('aria-pressed')).toBe('true')
  })

  it('copies the current original and opens similarity search for its ID', async () => {
    render()
    await act(async () => button('复制图片').click())
    expect(api.desktop.copyAssets).toHaveBeenCalledExactlyOnceWith([current.id])
    expect(useNoticeStore.getState().notice?.message).toBe('已复制 1 张图片')
    act(() => button('查找相似图片').click())
    expect(useVisualSimilarityStore.getState().pendingAssetId).toBe(current.id)
    expect(useAssetStore.getState().previewOpen).toBe(false)
  })

  it.each([
    ['next', assets, 'Delete', 'next.png'],
    ['previous', assets.slice(0, 2), 'Backspace', 'previous.png'],
    ['close', [current], 'button', undefined]
  ] as const)('moves to %s before trashing and offers an undo', async (_, gallery, trigger, nextFilename) => {
    useAssetStore.setState({ assets: [...gallery] })
    api.assets.remove.mockImplementation(async () => {
      expect(useAssetStore.getState().previewOpen).toBe(Boolean(nextFilename))
      if (nextFilename) expect(useAssetStore.getState().assets.find(({ id }) => id === useAssetStore.getState().focusedId)?.filename).toBe(nextFilename)
    })
    render()
    await act(async () => { if (trigger === 'button') button('移到回收站').click(); else press(trigger) })
    expect(api.assets.remove).toHaveBeenCalledExactlyOnceWith([current.id])
    expect(filename()).toBe(nextFilename)
    expect(useNoticeStore.getState().notice?.actionLabel).toBe('撤销')
    await act(async () => { await useNoticeStore.getState().notice?.action?.() })
    expect(api.assets.restore).toHaveBeenCalledExactlyOnceWith([current.id])
  })

  it.each(['trash', 'context'] as const)('blocks the trash action in %s previews', (view) => {
    if (view === 'trash') useAssetStore.setState({ query: { deleted: true } })
    else useAssetStore.getState().openPreviewContext(assets, current.id)
    render()
    expect(button('移到回收站')).toBeNull()
    act(() => { press('Delete'); press('Backspace') })
    expect(api.assets.remove).not.toHaveBeenCalled()
  })
})
