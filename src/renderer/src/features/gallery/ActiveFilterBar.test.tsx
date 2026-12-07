// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { COLOR_BUCKETS } from '@shared/constants/colorBuckets'
import type { AssetQuery, BootstrapPayload } from '@shared/types/domain'
import { useAssetStore } from '../../stores/useAssetStore'
import { ActiveFilterBar } from './ActiveFilterBar'

vi.mock('../../api/client', () => ({ museApi: {} }))

let container: HTMLDivElement
let root: Root
const setQuery = vi.fn(async (patch: Partial<AssetQuery>) => {
  useAssetStore.setState((state) => ({ query: { ...state.query, ...patch } }))
})
const chip = (label: string): HTMLButtonElement => container.querySelector(`button[aria-label="移除筛选：${label}"]`)!
const clear = (): HTMLButtonElement => container.querySelector('.active-filter-clear')!

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  useAssetStore.setState({ ...useAssetStore.getInitialState(), setQuery })
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
})

describe('ActiveFilterBar', () => {
  it('removes one intersecting tag at a time, retaining the folder scope', () => {
    const bootstrap = { tags: [{ id: 'a', name: '冷调', type: 'manual' }, { id: 'b', name: '棚拍', type: 'manual' }] } as BootstrapPayload
    useAssetStore.setState({ bootstrap, query: { folderId: 'wardrobe', tagIds: ['a', 'b'] } })
    act(() => root.render(<ActiveFilterBar />))
    expect(chip('# 冷调')).not.toBeNull()
    expect(chip('# 棚拍')).not.toBeNull()
    act(() => chip('# 冷调').click())
    expect(setQuery).toHaveBeenLastCalledWith({ tagIds: ['b'] })
    expect(chip('# 冷调')).toBeNull()
    expect(chip('# 棚拍')).not.toBeNull()
    act(() => clear().click())
    expect(useAssetStore.getState().query).toEqual({ folderId: 'wardrobe' })
  })

  it('preserves the primary sidebar tag when clearing overlaid tags and format', () => {
    const bootstrap = { tags: [{ id: 'a', name: '冷调', type: 'manual' }, { id: 'b', name: '棚拍', type: 'manual' }] } as BootstrapPayload
    useAssetStore.setState({ bootstrap, query: { tagIds: ['a', 'b'], formats: ['png'] }, primaryTagId: 'a' })
    act(() => root.render(<ActiveFilterBar />))
    expect(chip('# 冷调')).not.toBeNull()
    expect(chip('# 棚拍')).not.toBeNull()
    act(() => clear().click())
    expect(useAssetStore.getState().query.tagIds).toEqual(['a'])
    expect(useAssetStore.getState().query.formats).toBeUndefined()
    expect(container.querySelector('.active-filter-bar')).toBeNull()
  })

  it('renders each color, rating and format and removes only the requested value', () => {
    useAssetStore.setState({ query: { folderId: 'wardrobe', colorBuckets: ['red', 'blue'], minRating: 3, formats: ['png', 'webp'] } })
    act(() => root.render(<ActiveFilterBar />))
    expect([...container.querySelectorAll('.active-filter-chip')].map((element) => element.textContent)).toEqual(['红色', '蓝色', '3★+', 'PNG', 'WEBP'])
    const swatch = container.querySelector<HTMLElement>('.active-filter-swatch')!
    const reference = document.createElement('span')
    reference.style.backgroundColor = COLOR_BUCKETS.red.hex
    expect(swatch.style.backgroundColor).toBe(reference.style.backgroundColor)
    act(() => chip('红色').click())
    expect(setQuery).toHaveBeenLastCalledWith({ colorBuckets: ['blue'] })
    act(() => chip('蓝色').click())
    expect(setQuery).toHaveBeenLastCalledWith({ colorBuckets: undefined })
    act(() => chip('PNG').click())
    expect(setQuery).toHaveBeenLastCalledWith({ formats: ['webp'] })
    act(() => chip('WEBP').click())
    expect(setQuery).toHaveBeenLastCalledWith({ formats: undefined })
    act(() => chip('3★+').click())
    expect(setQuery).toHaveBeenLastCalledWith({ minRating: undefined })
    expect(container.querySelector('.active-filter-bar')).toBeNull()
  })

  it('clears toolbar filters while keeping the folder, search and sort', () => {
    useAssetStore.setState({ query: { folderId: 'wardrobe', search: 'denim', sort: 'name-asc', favorite: true, formats: ['png'], minRating: 5, colorBuckets: ['red'], orientation: 'square', minLongEdge: 3840, similarColorHex: '#D93829' } })
    act(() => root.render(<ActiveFilterBar />))
    expect(chip('仅收藏')).not.toBeNull()
    expect(chip('5★')).not.toBeNull()
    act(() => clear().click())
    expect(setQuery).toHaveBeenCalledExactlyOnceWith({ favorite: undefined, formats: undefined, minRating: undefined, colorBuckets: undefined, orientation: undefined, minLongEdge: undefined, similarColorHex: undefined })
    expect(useAssetStore.getState().query).toEqual({ folderId: 'wardrobe', search: 'denim', sort: 'name-asc' })
  })

  it('shows the exact color and removes only the similar-color filter', () => {
    useAssetStore.setState({ query: { formats: ['png'], similarColorHex: '#D93829' } })
    act(() => root.render(<ActiveFilterBar />))
    const color = chip('同色系 #D93829')
    const swatch = color.parentElement?.querySelector<HTMLElement>('.active-filter-swatch')
    const sample = document.createElement('span')
    sample.style.backgroundColor = '#D93829'
    expect(swatch?.style.backgroundColor).toBe(sample.style.backgroundColor)
    act(() => color.click())
    expect(setQuery).toHaveBeenCalledExactlyOnceWith({ similarColorHex: undefined })
    expect(chip('同色系 #D93829')).toBeNull()
    expect(chip('PNG')).not.toBeNull()
  })

  it('removes dimension chips individually and labels custom thresholds', () => {
    useAssetStore.setState({ query: { orientation: 'landscape', minLongEdge: 2000 } })
    act(() => root.render(<ActiveFilterBar />))
    act(() => chip('横图').click())
    expect(setQuery).toHaveBeenLastCalledWith({ orientation: undefined })
    expect(chip('2K+')).not.toBeNull()
    act(() => chip('2K+').click())
    expect(setQuery).toHaveBeenLastCalledWith({ minLongEdge: undefined })
    act(() => useAssetStore.setState({ query: { minLongEdge: 1536 } }))
    expect(chip('≥ 1536px')).not.toBeNull()
  })

  it('omits the sidebar Favorites chip and retains the view when clearing another filter', () => {
    useAssetStore.setState({ query: { favorite: true } })
    act(() => root.render(<ActiveFilterBar />))
    expect(container.querySelector('.active-filter-bar')).toBeNull()

    act(() => useAssetStore.setState({ query: { favorite: true, formats: ['png'] }, favoriteSource: 'sidebar' }))
    expect(chip('仅收藏')).toBeNull()
    expect(chip('PNG')).not.toBeNull()
    act(() => clear().click())
    expect(useAssetStore.getState().query.favorite).toBe(true)
    expect(container.querySelector('.active-filter-bar')).toBeNull()
  })

  it('can remove a lone Favorites filter applied from the toolbar', () => {
    useAssetStore.setState({ query: { favorite: true }, favoriteSource: 'toolbar' })
    act(() => root.render(<ActiveFilterBar />))
    act(() => chip('仅收藏').click())
    expect(setQuery).toHaveBeenCalledExactlyOnceWith({ favorite: undefined })
    expect(container.querySelector('.active-filter-bar')).toBeNull()
  })
})
