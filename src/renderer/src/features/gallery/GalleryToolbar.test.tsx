// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { COLOR_BUCKETS } from '@shared/constants/colorBuckets'
import type { AssetQuery } from '@shared/types/domain'
import { useAssetStore } from '../../stores/useAssetStore'
import { GalleryToolbar } from './GalleryToolbar'

vi.mock('../../api/client', () => ({ museApi: { window: { toggleMaximize: vi.fn() } } }))

const setQuery = vi.fn().mockResolvedValue(undefined)
const onGlobalKeyDown = vi.fn()
let container: HTMLDivElement
let root: Root

beforeEach(() => {
  vi.clearAllMocks()
  setQuery.mockImplementation(async (patch: Partial<AssetQuery>) => {
    useAssetStore.setState((state) => ({ query: { ...state.query, ...patch } }))
  })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  useAssetStore.setState({ ...useAssetStore.getInitialState(), setQuery })
  window.addEventListener('keydown', onGlobalKeyDown)
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  act(() => root.render(<GalleryToolbar />))
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  window.removeEventListener('keydown', onGlobalKeyDown)
  vi.unstubAllGlobals()
})

describe('Gallery toolbar popovers', () => {
  it('toggles multiple palette colors and clears the query field after the last color is removed', () => {
    act(() => container.querySelector<HTMLButtonElement>('button[title="筛选"]')!.click())
    const swatches = [...container.querySelectorAll<HTMLButtonElement>('[aria-label="颜色"] button')]
    expect(swatches.map((button) => button.getAttribute('aria-label'))).toEqual(Object.values(COLOR_BUCKETS).map(({ label }) => label))
    const green = swatches.find((button) => button.title === '绿色')!
    const blue = swatches.find((button) => button.title === '蓝色')!

    act(() => green.click())
    expect(setQuery).toHaveBeenLastCalledWith({ colorBuckets: ['green'] })
    act(() => blue.click())
    expect(setQuery).toHaveBeenLastCalledWith({ colorBuckets: ['green', 'blue'] })
    expect(green.getAttribute('aria-pressed')).toBe('true')
    expect(blue.getAttribute('aria-pressed')).toBe('true')
    expect(container.querySelector('.has-active-filters')?.getAttribute('title')).toBe('筛选（1 项已启用）')

    act(() => green.click())
    expect(setQuery).toHaveBeenLastCalledWith({ colorBuckets: ['blue'] })
    act(() => blue.click())
    expect(setQuery).toHaveBeenLastCalledWith({ colorBuckets: undefined })
    expect(container.querySelector('.has-active-filters')).toBeNull()
  })

  it('shows the unclassified title and resets toolbar filters without leaving the view', () => {
    act(() => useAssetStore.setState({ query: { unclassified: true, formats: ['png'], minRating: 3, colorBuckets: ['green'], favorite: true } }))
    expect(container.querySelector('.gallery-title strong')?.textContent).toBe('未分类')
    const filter = container.querySelector<HTMLButtonElement>('.has-active-filters')!
    expect(filter.title).toBe('筛选（4 项已启用）')
    act(() => filter.click())
    act(() => container.querySelector<HTMLButtonElement>('.filter-reset')!.click())
    expect(setQuery).toHaveBeenCalledExactlyOnceWith({ favorite: undefined, formats: undefined, minRating: undefined, colorBuckets: undefined })
    expect(useAssetStore.getState().query).toEqual({ unclassified: true })
  })

  it('applies a minimum rating and clears it when the active filter is clicked again', () => {
    act(() => container.querySelector<HTMLButtonElement>('button[title="筛选"]')!.click())
    const group = container.querySelector('[aria-label="最低评分"]')!
    const options = [...group.querySelectorAll<HTMLButtonElement>('button')]
    expect(options.map((button) => button.textContent)).toEqual(['不限', '1★+', '2★+', '3★+', '4★+', '5★'])
    expect(options[0]!.getAttribute('aria-pressed')).toBe('true')
    const third = options[3]!
    act(() => third.click())
    expect(setQuery).toHaveBeenLastCalledWith({ minRating: 3 })

    expect(third.getAttribute('aria-pressed')).toBe('true')
    act(() => third.click())
    expect(setQuery).toHaveBeenLastCalledWith({ minRating: undefined })
    expect(setQuery).toHaveBeenCalledTimes(2)
  })

  it('keeps the filter open on an inside click and closes it on an outside click', () => {
    act(() => container.querySelector<HTMLButtonElement>('button[title="筛选"]')!.click())
    const popover = container.querySelector('.filter-popover')!
    act(() => { popover.dispatchEvent(new Event('pointerdown', { bubbles: true })) })
    expect(popover.isConnected).toBe(true)

    act(() => { document.body.dispatchEvent(new Event('pointerdown', { bubbles: true })) })
    expect(popover.isConnected).toBe(false)
  })

  it('handles Escape before the global handler only while a popover is open', () => {
    const button = container.querySelector<HTMLButtonElement>('button[title="排序方式"]')!
    act(() => button.click())
    expect(container.querySelector('.sort-popover')).not.toBeNull()
    act(() => { button.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    expect(container.querySelector('.sort-popover')).toBeNull()
    expect(onGlobalKeyDown).not.toHaveBeenCalled()

    act(() => { button.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    expect(onGlobalKeyDown).toHaveBeenCalledTimes(1)
  })

  it('closes open popovers when preview opens so Escape is not swallowed', () => {
    act(() => container.querySelector<HTMLButtonElement>('button[title="筛选"]')!.click())
    expect(container.querySelector('.filter-popover')).not.toBeNull()
    act(() => useAssetStore.setState({ previewOpen: true }))
    expect(container.querySelector('.filter-popover')).toBeNull()
    act(() => { document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    expect(onGlobalKeyDown).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['文件从大到小', 'size-desc'],
    ['宽度从大到小', 'width-desc'],
    ['高度从大到小', 'height-desc']
  ])('submits the sort option %s', (label, sort) => {
    act(() => container.querySelector<HTMLButtonElement>('button[title="排序方式"]')!.click())
    const options = [...container.querySelectorAll<HTMLButtonElement>('.sort-popover button')]
    expect(options).toHaveLength(7)
    act(() => options.find((button) => button.textContent === label)!.click())
    expect(setQuery).toHaveBeenCalledExactlyOnceWith({ sort })
    expect(container.querySelector('.sort-popover')).toBeNull()
  })
})

describe('Gallery selection comparison entry', () => {
  it.each([1, 2, 3, 4, 5])('shows the button only for a 2–4 item selection (%i)', (count) => {
    const ids = Array.from({ length: count }, (_, index) => `asset-${index}`)
    const openCompare = vi.fn()
    act(() => useAssetStore.setState({ selectedIds: new Set(ids), openCompare }))
    const button = container.querySelector<HTMLButtonElement>('button[title="并排对比 (C)"]')
    if (count === 1 || count === 5) {
      expect(button).toBeNull()
    } else {
      expect(button?.textContent).toBe('并排对比')
      act(() => button!.click())
      expect(openCompare).toHaveBeenCalledExactlyOnceWith(ids)
    }
  })
})
