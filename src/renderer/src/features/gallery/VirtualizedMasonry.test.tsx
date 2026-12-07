// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useAssetStore } from '../../stores/useAssetStore'
import { VirtualizedMasonry } from './VirtualizedMasonry'

const list = vi.hoisted(() => vi.fn())
vi.mock('../../api/client', () => ({ museApi: { assets: { list } } }))

let root: Root
let container: HTMLDivElement
let gallery: HTMLDivElement
let frame: FrameRequestCallback
const requestFrame = vi.fn((callback: FrameRequestCallback) => { frame = callback; return 1 })
const cancelFrame = vi.fn()

beforeEach(() => {
  vi.clearAllMocks()
  list.mockResolvedValue({ items: [], total: 0, nextCursor: null })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('requestAnimationFrame', requestFrame)
  vi.stubGlobal('cancelAnimationFrame', cancelFrame)
  vi.stubGlobal('ResizeObserver', class { observe(): void {} disconnect(): void {} })

  useAssetStore.setState({ ...useAssetStore.getInitialState(), loading: false, query: { folderId: 'first' } })
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  act(() => root.render(<VirtualizedMasonry />))
  gallery = container.querySelector<HTMLDivElement>('.gallery-scroll')!
  Object.defineProperties(gallery, { scrollHeight: { value: 3000 }, clientHeight: { value: 500 } })
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
})

function scrollTo(top: number): void {
  gallery.scrollTop = top
  gallery.dispatchEvent(new Event('scroll'))
}

describe('Gallery empty states', () => {
  it('shows an accessible skeleton until an initially empty gallery finishes loading', () => {
    act(() => useAssetStore.setState({ loading: true }))
    expect(container.querySelector('[role="status"][aria-label="正在读取 Library"]')?.children).toHaveLength(12)
    expect(container.querySelector('.empty-library')).toBeNull()
    act(() => useAssetStore.setState({ loading: false }))
    expect(container.querySelector('.gallery-skeleton')).toBeNull()
    expect(container.querySelector('.empty-library')).not.toBeNull()
  })

  it('clears toolbar filters while retaining the current search and its ranked result set', async () => {
    act(() => useAssetStore.setState({ query: {
      search: 'sample', searchResultSetId: 'ranked', formats: ['png'], minRating: 3, colorBuckets: ['green']
    } }))
    expect(container.querySelector('.empty-library h2')?.textContent).toBe('没有符合当前筛选条件的素材')
    const clear = container.querySelector<HTMLButtonElement>('.empty-library button')!
    expect(clear.textContent).toBe('清除筛选')
    await act(async () => clear.click())
    expect(list).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      search: 'sample', searchResultSetId: 'ranked', formats: undefined, minRating: undefined, colorBuckets: undefined
    }))
    expect(container.querySelector('.empty-library h2')?.textContent).toBe('没有找到相关素材')
  })

  it('explains the empty unclassified view once toolbar filters are cleared', async () => {
    act(() => useAssetStore.setState({ query: { unclassified: true, colorBuckets: ['green'] } }))
    expect(container.querySelector('.empty-library h2')?.textContent).toBe('没有符合当前筛选条件的素材')
    await act(async () => container.querySelector<HTMLButtonElement>('.empty-library button')!.click())
    expect(container.querySelector('.empty-library h2')?.textContent).toBe('所有素材都已归类')
    expect(container.querySelector('.empty-library button')).toBeNull()
  })
})

describe('Gallery scroll batching', () => {
  it('commits only the latest scroll position in a frame and still loads near the bottom', () => {
    const loadMore = vi.fn().mockResolvedValue(undefined)
    act(() => useAssetStore.setState({ loadMore }))
    act(() => {
      scrollTo(200)
      scrollTo(1600)
      expect(loadMore).not.toHaveBeenCalled()
      scrollTo(1601)
    })

    expect(requestFrame).toHaveBeenCalledTimes(1)
    expect(useAssetStore.getState().galleryScrollTop).toBe(0)
    expect(loadMore).toHaveBeenCalledTimes(1)
    act(() => frame(0))
    expect(useAssetStore.getState().galleryScrollTop).toBe(1601)
  })

  it('remembers a pending position when navigation starts before the frame', async () => {
    act(() => scrollTo(350))
    await act(async () => useAssetStore.getState().setQuery({ folderId: 'second' }))

    expect(cancelFrame).toHaveBeenCalledWith(1)
    expect(useAssetStore.getState().galleryScrollTop).toBe(0)
    expect(gallery.scrollTop).toBe(0)

    await act(async () => useAssetStore.getState().setQuery({ folderId: 'first' }))
    expect(useAssetStore.getState().galleryScrollTop).toBe(350)
    expect(gallery.scrollTop).toBe(350)
  })

  it('cancels a pending frame on unmount and saves the current view position', () => {
    act(() => scrollTo(520))
    act(() => root.unmount())

    expect(cancelFrame).toHaveBeenCalledWith(1)
    expect(useAssetStore.getState().galleryScrollTop).toBe(520)
  })
})
