// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { COLOR_BUCKETS } from '@shared/constants/colorBuckets'
import type { Asset, AssetQuery, BootstrapPayload } from '@shared/types/domain'
import { useAssetStore } from '../../stores/useAssetStore'
import { GalleryToolbar } from './GalleryToolbar'
import { useHuntStore } from '../hunt/useHuntStore'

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
  it('toggles tag chips inside a folder and joins tag names outside that scope', () => {
    const bootstrap = {
      folders: [{ id: 'wardrobe', name: '服装' }],
      tags: [{ id: 'a', name: '冷调', type: 'manual' }, { id: 'b', name: '棚拍', type: 'manual' }]
    } as BootstrapPayload
    act(() => useAssetStore.setState({ bootstrap, query: { folderId: 'wardrobe' } }))
    act(() => container.querySelector<HTMLButtonElement>('button[title="筛选"]')!.click())
    const [cold, studio] = [...container.querySelectorAll<HTMLButtonElement>('[aria-label="标签筛选"] button')]
    act(() => { cold!.click(); studio!.click() })
    expect(setQuery).toHaveBeenLastCalledWith({ tagIds: ['a', 'b'] })
    expect([cold, studio].map((button) => button?.getAttribute('aria-pressed'))).toEqual(['true', 'true'])
    expect(container.querySelector('.gallery-title strong')?.textContent).toBe('服装')

    act(() => useAssetStore.setState({ query: { tagIds: ['a', 'b'] } }))
    expect(container.querySelector('.gallery-title strong')?.textContent).toBe('冷调 + 棚拍')
    act(() => cold!.click())
    expect(setQuery).toHaveBeenLastCalledWith({ tagIds: ['b'] })
  })

  it('shows a thumbnail stack and a reference count for a group search', () => {
    const sources = ['a', 'b', 'c'].map((id) => ({ id, filename: `${id}.png`, thumbnailUrl: `muse://${id}` }) as Asset)
    act(() => useAssetStore.getState().enterSimilarity({
      source: sources[0]!, sources, results: [], indexedCount: 3, totalEligible: 3, pendingCount: 0, searchMs: 1
    }))
    expect(container.querySelectorAll('.similarity-source-stack img')).toHaveLength(3)
    expect(container.querySelector('.gallery-title')?.textContent).toContain('基于 3 张参考图 · 0 项')
  })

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
    expect(filter.querySelector('.filter-count')?.textContent).toBe('4')
    act(() => filter.click())
    act(() => container.querySelector<HTMLButtonElement>('.filter-reset')!.click())
    expect(setQuery).toHaveBeenCalledExactlyOnceWith({ favorite: undefined, formats: undefined, minRating: undefined, colorBuckets: undefined, orientation: undefined, minLongEdge: undefined, similarColorHex: undefined })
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

  it('toggles orientation and long-edge filters independently', () => {
    act(() => container.querySelector<HTMLButtonElement>('button[title="筛选"]')!.click())
    const options = (label: string): HTMLButtonElement[] => [...container.querySelectorAll<HTMLButtonElement>(`[aria-label="${label}"] button`)]
    const directions = options('构图方向')
    const clarity = options('清晰度')
    expect(directions.map(({ textContent }) => textContent)).toEqual(['不限', '竖图', '横图', '方图'])
    expect(clarity.map(({ textContent }) => textContent)).toEqual(['不限', '1080p+', '2K+', '4K+'])
    act(() => directions[1]!.click())
    expect(setQuery).toHaveBeenLastCalledWith({ orientation: 'portrait' })
    act(() => clarity[2]!.click())
    expect(setQuery).toHaveBeenLastCalledWith({ minLongEdge: 2000 })
    expect(container.querySelector('.has-active-filters')?.getAttribute('title')).toBe('筛选（2 项已启用）')
    expect(directions[1]!.getAttribute('aria-pressed')).toBe('true')
    expect(clarity[2]!.getAttribute('aria-pressed')).toBe('true')
    act(() => directions[1]!.click())
    expect(setQuery).toHaveBeenLastCalledWith({ orientation: undefined })
    act(() => clarity[2]!.click())
    expect(setQuery).toHaveBeenLastCalledWith({ minLongEdge: undefined })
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

describe('Gallery selection dock', () => {
  it.each([2, 3, 4, 5])('offers a board for 2–4 active images only (%i)', count => {
    const assets = Array.from({ length: count }, (_, i) => ({ id: String(i), mediaType: 'image' } as Asset))
    const trigger = () => container.querySelector('[aria-label="参考板"]')
    act(() => useAssetStore.setState({ assets, selectedIds: new Set(assets.map(item => item.id)) }))
    expect(Boolean(trigger())).toBe(count <= 4)
    act(() => useAssetStore.setState({ assets: [{ ...assets[0]!, mediaType: 'video' }, ...assets.slice(1)] }))
    expect(trigger()).toBeNull()
    act(() => useAssetStore.setState({ assets, query: { deleted: true } }))
    expect(trigger()).toBeNull()
  })
  it.each([2, 3, 4])('starts a style search with %i selected references and their shared folder', (count) => {
    const references = Array.from({ length: count }, (_, i) => ({
      id: 'pic-' + i, filename: i + '.jpg', thumbnailUrl: 'muse://local/thumbnail/pic-' + i, folderIds: [String(i), 'shared'],
      mediaType: i === 0 ? 'video' : 'image'
    }))
    const open = vi.spyOn(useHuntStore.getState(), 'openCreateWithReferences').mockResolvedValue()
    try {
      act(() => useAssetStore.setState({
        assets: references.map((item) => ({ ...item, rating: 5 }) as Asset),
        selectedIds: new Set(references.map((item) => item.id))
      }))
      const find = () => container.querySelector<HTMLButtonElement>('button[aria-label="按样图找图"]')
      act(() => find()!.click())
      expect(open).toHaveBeenCalledExactlyOnceWith(references, 'shared')
      act(() => useAssetStore.setState({ query: { deleted: true } }))
      expect(find()).toBeNull()
    } finally {
      open.mockRestore()
    }
  })
  it('retains the toolbar and opens filters and sorting for single and multiple selections', () => {
    const toolbar = container.querySelector('.gallery-toolbar')!
    expect(container.querySelector('.selection-action-bar')).toBeNull()
    for (const ids of [['a'], ['a', 'b']]) {
      act(() => useAssetStore.setState({ selectedIds: new Set(ids) }))
      expect(Boolean(container.querySelector('.selection-action-bar'))).toBe(ids.length >= 2)
      expect(toolbar.querySelector('.selection-action-bar')).toBeNull()
      expect(toolbar.querySelector('.gallery-title strong')?.textContent).toBe('全部素材')
      expect(toolbar.querySelector('.gallery-zoom-slider')).not.toBeNull()
      act(() => toolbar.querySelector<HTMLButtonElement>('button[title="筛选"]')!.click())
      expect(toolbar.querySelector('.filter-popover')).not.toBeNull()
      const sort = toolbar.querySelector<HTMLButtonElement>('button[title="排序方式"]')!
      act(() => sort.click())
      expect(toolbar.querySelector('.sort-popover')).not.toBeNull()
      act(() => sort.click())
    }
  })

  it('focuses the remaining selection after toggling off the last addition', () => {
    const { select } = useAssetStore.getState()
    act(() => { select('a', 'replace'); select('b', 'toggle') })
    expect(useAssetStore.getState().focusedId).toBe('b')
    act(() => select('b', 'toggle'))
    expect(useAssetStore.getState().focusedId).toBe('a')
    expect(container.querySelector('.selection-action-bar')).toBeNull()
    act(() => select('a', 'toggle'))
    expect(useAssetStore.getState().focusedId).toBeNull()
  })

  it.each(['文件夹', '标签'])('closes %s on Escape before letting the app clear selection', (label) => {
    act(() => useAssetStore.setState({ selectedIds: new Set(['a', 'b']) }))
    const trigger = [...container.querySelectorAll<HTMLButtonElement>('.selection-action-bar > button')].find((button) => button.textContent === label)!
    act(() => trigger.click())
    expect(container.querySelector('.selection-popover')).not.toBeNull()
    const escape = (): void => act(() => {
      document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    escape()
    expect(container.querySelector('.selection-popover')).toBeNull()
    expect(document.activeElement).toBe(trigger)
    expect(onGlobalKeyDown).not.toHaveBeenCalled()
    expect(useAssetStore.getState().selectedIds.size).toBe(2)
    onGlobalKeyDown.mockImplementationOnce(() => useAssetStore.getState().clearSelection())
    escape()
    expect(onGlobalKeyDown).toHaveBeenCalledTimes(1)
    expect(container.querySelector('.selection-action-bar')).toBeNull()
  })

  it.each([1, 2, 3, 4, 5])('shows the button only for a 2–4 item selection (%i)', (count) => {
    const ids = Array.from({ length: count }, (_, index) => `asset-${index}`)
    const openCompare = vi.fn()
    act(() => useAssetStore.setState({ selectedIds: new Set(ids), openCompare }))
    const dock = container.querySelector('.selection-action-bar')
    expect(dock?.querySelector('strong')?.textContent).toBe(count >= 2 ? `已选择 ${count} 项` : undefined)
    expect(Boolean(dock?.querySelector('[aria-label="找相似"]'))).toBe(count >= 2 && count <= 4)
    expect(Boolean(dock?.querySelector('[aria-label="按样图找图"]'))).toBe(count >= 2 && count <= 4)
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
