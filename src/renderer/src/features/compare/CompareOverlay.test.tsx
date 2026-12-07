// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Asset } from '@shared/types/domain'
import { useAssetStore } from '../../stores/useAssetStore'
import { useNoticeStore } from '../../stores/useNoticeStore'
import CompareOverlay from './CompareOverlay'

const api = vi.hoisted(() => ({ setRating: vi.fn(), toggleFavorite: vi.fn(), remove: vi.fn() }))
vi.mock('../../api/client', () => ({ museApi: { assets: api } }))

const assets = Array.from({ length: 4 }, (_, index): Asset => ({
  id: `asset-${index}`, filename: `Look ${index + 1}.png`, originalFilename: `Look ${index + 1}.png`, extension: 'png',
  mimeType: 'image/png', width: 1920, height: 1080, size: 1000, favorite: false, rating: 0,
  createdAt: '', importedAt: '', lastOpenedAt: null, sourceUrl: null, sourceDomain: null, sourceTitle: null,
  sourceAuthor: null, sourceSavedAt: null, importSource: 'local', thumbnailUrl: '', previewUrl: `muse://asset/${index}`,
  colors: [], colorAnalysis: null, folderIds: [], tags: [], ai: null
}))

let root: Root
let container: HTMLDivElement
const button = (label: string, scope: ParentNode = container): HTMLButtonElement => scope.querySelector(`button[aria-label="${label}"]`)!
const pane = (index: number): HTMLElement => container.querySelectorAll<HTMLElement>('.compare-pane')[index]!
const viewport = (index: number): HTMLDivElement => pane(index).querySelector('.compare-viewport')!
const zoom = (): string | null | undefined => container.querySelector('output')?.textContent
const scales = (): string[] => [...container.querySelectorAll<HTMLImageElement>('.compare-image img')].map((img) => img.style.transform)
const positions = (): string[] => [...container.querySelectorAll<HTMLElement>('.compare-image')].map((img) => img.style.left)
const key = (value: string, options: KeyboardEventInit = {}): void => {
  act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: value, cancelable: true, ...options })) })
}

function render(count: number, inTrash = false): void {
  useAssetStore.setState({ assets, loading: false, query: { deleted: inTrash } })
  useAssetStore.getState().openCompare(assets.slice(0, count).map((asset) => asset.id))
  act(() => root.render(<CompareOverlay />))
}

beforeEach(() => {
  vi.resetAllMocks()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe(): void {} disconnect(): void {} })
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(960)
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(540)
  useAssetStore.setState(useAssetStore.getInitialState())
  useNoticeStore.setState(useNoticeStore.getInitialState())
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

describe('CompareOverlay', () => {
  it.each([2, 3, 4])('uses the %i-image layout and renders the original images with metadata', (count) => {
    render(count)
    const grid = container.querySelector(`.compare-grid-${count}`)!
    expect(grid.children).toHaveLength(count)
    expect(container.querySelector('h2')?.textContent).toBe(`并排对比 · ${count} 张`)
    for (const [index, asset] of assets.slice(0, count).entries()) {
      expect(pane(index).querySelector('img')?.getAttribute('src')).toBe(asset.previewUrl)
      expect(pane(index).querySelector('.compare-filename')?.getAttribute('title')).toBe(asset.filename)
      expect(pane(index).querySelector('.compare-filename')?.textContent).toBe(asset.filename)
      expect(pane(index).querySelector('.compare-resolution')?.textContent).toBe('1920 × 1080 · PNG')
    }
  })

  it('saves and clears star ratings and toggles the heart through the existing asset actions', async () => {
    render(2)
    api.setRating.mockResolvedValue(1)
    api.toggleFavorite.mockResolvedValue({ ...assets[0], favorite: true })
    const first = pane(0)
    for (const level of [1, 2, 3, 4, 5]) {
      const star = button(`${level} 星`, first)
      await act(async () => star.click())
      expect(api.setRating).toHaveBeenLastCalledWith([assets[0]!.id], level)
      expect(star.getAttribute('aria-pressed')).toBe('true')
    }
    await act(async () => button('5 星', first).click())
    expect(api.setRating).toHaveBeenLastCalledWith([assets[0]!.id], 0)
    expect(first.querySelector('.rated')).toBeNull()
    await act(async () => button('收藏', first).click())
    expect(api.toggleFavorite).toHaveBeenCalledExactlyOnceWith(assets[0]!.id)
    expect(button('收藏', first).getAttribute('aria-pressed')).toBe('true')
  })

  it('keeps the last pane available for preview and uses the undoable trash action', async () => {
    render(3)
    act(() => button('移出对比', pane(2)).click())
    expect(useAssetStore.getState().compareAssetIds).toEqual(['asset-0', 'asset-1'])
    expect(api.remove).not.toHaveBeenCalled()

    api.remove.mockResolvedValue(undefined)
    await act(async () => button('移到回收站', pane(0)).click())
    expect(api.remove).toHaveBeenCalledExactlyOnceWith(['asset-0'])
    expect(useAssetStore.getState().undoDeletedIds).toEqual(['asset-0'])
    expect(useNoticeStore.getState().notice?.actionLabel).toBe('撤销')
    expect(container.querySelector('.compare-grid-1')?.children).toHaveLength(1)
    expect(container.querySelector('.compare-last span')?.textContent).toBe('仅剩 1 张')

    act(() => container.querySelector<HTMLButtonElement>('.compare-last button')!.click())
    expect(useAssetStore.getState()).toMatchObject({ compareAssetIds: [], previewOpen: true, focusedId: 'asset-1' })
    expect([...useAssetStore.getState().selectedIds]).toEqual(['asset-1'])
  })

  it('keeps trash panes read-only with a separate remove-from-comparison action', () => {
    render(2, true)
    expect(button('收藏', pane(0)).disabled).toBe(true)
    expect(button('1 星', pane(0)).disabled).toBe(true)
    expect(button('移到回收站', pane(0))).toBeNull()
    act(() => button('移出对比', pane(0)).click())
    act(() => button('移出对比', pane(0)).click())
    expect(container.querySelector('[role="dialog"]')).toBeNull()
  })

  it('links the zoom buttons by default and supports independent scaling and keyboard controls', () => {
    render(2)
    const sync = container.querySelector<HTMLButtonElement>('.compare-sync')!
    expect(sync.getAttribute('aria-pressed')).toBe('true')
    expect(zoom()).toBe('50%')
    act(() => button('放大').click())
    expect(scales()).toEqual(['scale(0.625)', 'scale(0.625)'])
    act(() => button('缩小').click())
    expect(zoom()).toBe('50%')
    act(() => sync.click())
    expect(sync.getAttribute('aria-pressed')).toBe('false')
    key('1')
    expect(zoom()).toBe('100%')
    expect(scales()).toEqual(['scale(1)', 'scale(0.5)'])
    key('+', { shiftKey: true })
    expect(zoom()).toBe('125%')
    key('-')
    expect(zoom()).toBe('100%')
    act(() => button('适应窗口').click())
    expect(zoom()).toBe('50%')
    key('S', { shiftKey: true })
    expect(sync.getAttribute('aria-pressed')).toBe('true')
    key('=')
    expect(scales()).toEqual(['scale(0.625)', 'scale(0.625)'])
    key('0')
    expect(scales()).toEqual(['scale(0.5)', 'scale(0.5)'])
    key('Escape')
    expect(useAssetStore.getState().compareAssetIds).toEqual([])
  })

  it('links wheel zoom and dragging and supports double-clicking an independent pane', () => {
    render(2)
    const first = viewport(0)
    vi.spyOn(first, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 960, 540))
    first.setPointerCapture = vi.fn()
    const wheel = new WheelEvent('wheel', { deltaY: -100, clientX: 480, clientY: 270, bubbles: true, cancelable: true })
    act(() => { first.dispatchEvent(wheel) })
    expect(wheel.defaultPrevented).toBe(true)
    expect(scales()[0]).not.toBe('scale(0.5)')
    expect(scales()[0]).toBe(scales()[1])
    act(() => {
      first.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 1, clientX: 200, clientY: 200, bubbles: true }))
      first.dispatchEvent(new PointerEvent('pointermove', { pointerId: 1, clientX: 248, clientY: 200, bubbles: true }))
      first.dispatchEvent(new PointerEvent('pointerup', { pointerId: 1, bubbles: true }))
    })
    expect(positions()).toEqual(['55%', '55%'])
    key('0')
    key('s')
    act(() => { viewport(1).dispatchEvent(new MouseEvent('dblclick', { bubbles: true })) })
    expect(scales()).toEqual(['scale(0.5)', 'scale(1)'])
    act(() => { viewport(1).dispatchEvent(new MouseEvent('dblclick', { bubbles: true })) })
    expect(scales()).toEqual(['scale(0.5)', 'scale(0.5)'])
  })
})
