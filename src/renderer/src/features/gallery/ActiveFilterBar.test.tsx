// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { COLOR_BUCKETS } from '@shared/constants/colorBuckets'
import type { AssetQuery } from '@shared/types/domain'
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
    useAssetStore.setState({ query: { folderId: 'wardrobe', search: 'denim', sort: 'name-asc', favorite: true, formats: ['png'], minRating: 5, colorBuckets: ['red'] } })
    act(() => root.render(<ActiveFilterBar />))
    expect(chip('仅收藏')).not.toBeNull()
    expect(chip('5★')).not.toBeNull()
    act(() => clear().click())
    expect(setQuery).toHaveBeenCalledExactlyOnceWith({ favorite: undefined, formats: undefined, minRating: undefined, colorBuckets: undefined })
    expect(useAssetStore.getState().query).toEqual({ folderId: 'wardrobe', search: 'denim', sort: 'name-asc' })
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
