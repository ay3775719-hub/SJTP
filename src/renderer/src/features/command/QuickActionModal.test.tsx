// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Asset, BootstrapPayload, Folder } from '@shared/types/domain'
import { NoticeToast } from '../../components/NoticeToast'
import { useAssetStore } from '../../stores/useAssetStore'
import { useNoticeStore } from '../../stores/useNoticeStore'
import QuickActionModal from './QuickActionModal'

const api = vi.hoisted(() => ({
  folders: { attachAssets: vi.fn(), moveAssets: vi.fn(), detachAssets: vi.fn() },
  tags: { create: vi.fn(), attach: vi.fn(), detach: vi.fn() }
}))
vi.mock('../../api/client', () => ({ museApi: api }))

const folder = (id: string, name: string, parentId: string | null): Folder => ({ id, name, parentId, assetCount: 0, createdAt: '' })
const bootstrap: BootstrapPayload = {
  appVersion: 'test', libraryName: 'Library', libraryPath: 'library', platform: 'win32',
  stats: { total: 0, unclassified: 0, recentlyAdded: 0, videos: 0, recentlyOpened: 0, favorites: 0, trash: 0 },
  preferences: { sidebarWidth: 243, inspectorWidth: 402, galleryZoom: 0.48, galleryView: 'masonry' },
  folders: [
    folder('poses', '姿势', null), folder('side', '侧面', 'poses'),
    folder('front', '正面', 'poses'), folder('scene', '场景', null)
  ],
  tags: [{ id: 'tag', name: '光影', type: 'manual' }], smartCollections: []
}
const asset = (id: string, folderIds: string[] = [], tags: Asset['tags'] = []): Asset => ({ id, folderIds, tags, favorite: false } as Asset)
const setQuery = vi.fn().mockResolvedValue(undefined)
const onClose = vi.fn()
let root: Root
let container: HTMLDivElement
const search = (): HTMLInputElement => container.querySelector('input[role="combobox"]')!
const option = (): string | null | undefined => container.querySelector('[role="option"][aria-selected="true"]')?.textContent
const render = (): void => act(() => root.render(<><QuickActionModal onClose={onClose} /><NoticeToast /></>))

function filter(value: string): void {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(search(), value)
    search().dispatchEvent(new Event('input', { bubbles: true }))
  })
}

async function key(value: string): Promise<void> {
  await act(async () => { search().dispatchEvent(new KeyboardEvent('keydown', { key: value, bubbles: true, cancelable: true })) })
}

async function undo(): Promise<void> {
  await act(async () => container.querySelector<HTMLButtonElement>('.notice-action')!.click())
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  useAssetStore.setState({ ...useAssetStore.getInitialState(), bootstrap, setQuery })
  useNoticeStore.setState(useNoticeStore.getInitialState())
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
})

describe('QuickActionModal', () => {
  it('filters by path, moves the highlighted selection on Enter and undoes only changed links', async () => {
    const assets = [asset('move', ['poses']), asset('both', ['poses', 'front']), asset('descendant', ['side'])]
    useAssetStore.setState({ assets, selectedIds: new Set(assets.map(({ id }) => id)), query: { folderId: 'poses' } })
    render()
    expect(document.activeElement).toBe(search())
    expect(option()).toBe('姿势 / 侧面')
    filter('姿势 /')
    expect(container.querySelector('[aria-label="归类到文件夹"]')?.textContent).not.toContain('场景')
    await key('ArrowDown')
    expect(option()).toBe('姿势 / 正面')
    await key('Enter')
    expect(onClose).toHaveBeenCalledOnce()
    expect(api.folders.moveAssets).toHaveBeenCalledExactlyOnceWith(['move', 'both', 'descendant'], 'poses', 'front')
    expect(container.querySelector('.notice-action')?.textContent).toBe('撤销')
    await undo()
    expect(api.folders.moveAssets).toHaveBeenLastCalledWith(['move'], 'front', 'poses')
    expect(api.folders.attachAssets).toHaveBeenCalledExactlyOnceWith(['both'], 'poses')
    expect(api.folders.detachAssets).toHaveBeenCalledExactlyOnceWith(['descendant'], 'front')
  })

  it('creates a nonmatching tag and removes only the new assignment on undo', async () => {
    api.tags.create.mockResolvedValueOnce({ id: 'new-tag', name: '自然光' })
    useAssetStore.setState({ assets: [asset('add'), asset('existing', [], [{ id: 'new-tag', name: '自然光', type: 'manual' }])], selectedIds: new Set(['add', 'existing']) })
    render()
    filter('光影')
    expect(container.textContent).not.toContain('新建并添加标签')
    filter('自然光')
    await key('Enter')
    expect(api.tags.create).toHaveBeenCalledExactlyOnceWith('自然光')
    expect(api.tags.attach).toHaveBeenCalledExactlyOnceWith(['add'], 'new-tag')
    await undo()
    expect(api.tags.detach).toHaveBeenCalledExactlyOnceWith(['add'], 'new-tag')
  })

  it('puts jump actions first with no selection and jumps to the searched view', async () => {
    render()
    expect(option()).toBe('全部素材')
    filter('最近使用')
    await key('Enter')
    expect(setQuery).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ recent: 'opened', folderId: undefined }), undefined)
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('jumps to videos', async () => {
    render()
    filter('视频')
    await key('Enter')
    expect(setQuery).toHaveBeenCalledWith(expect.objectContaining({ mediaType: 'video', deleted: false }), undefined)
  })

  it('clears the video filter when jumping back to the entire library', async () => {
    useAssetStore.setState({ query: { mediaType: 'video' } })
    render()
    filter('全部素材')
    await key('Enter')
    expect(setQuery).toHaveBeenLastCalledWith(expect.objectContaining({ mediaType: undefined }), undefined)
  })

  it('closes on Escape without running the highlighted action', async () => {
    render()
    await key('Escape')
    expect(onClose).toHaveBeenCalledOnce()
    expect(setQuery).not.toHaveBeenCalled()
  })
})
