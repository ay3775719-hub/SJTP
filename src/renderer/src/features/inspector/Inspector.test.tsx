// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Asset, BootstrapPayload } from '@shared/types/domain'
import { useAIStore } from '../../stores/useAIStore'
import { useAssetStore } from '../../stores/useAssetStore'
import { useNoticeStore } from '../../stores/useNoticeStore'
import { useExportDialogStore } from '../export/useExportDialogStore'
import { Inspector } from './Inspector'
import { usePromptStudioStore } from '../studio/usePromptStudioStore'
import { useHuntStore } from '../hunt/useHuntStore'

const api = vi.hoisted(() => ({
  app: { onLibraryChanged: vi.fn() },
  window: { toggleMaximize: vi.fn() },
  desktop: { copyAssets: vi.fn(), startAssetDrag: vi.fn(), showItemInFolder: vi.fn(), openExternal: vi.fn() },
  assets: { sources: vi.fn(), setRating: vi.fn(), rename: vi.fn(), setNotes: vi.fn() },
  folders: { attachAssets: vi.fn(), detachAssets: vi.fn() },
  tags: { attach: vi.fn(), detach: vi.fn(), create: vi.fn() }
}))
vi.mock('../../api/client', () => ({ museApi: api }))

const attachedTag = { id: 'edited', name: '已修图', type: 'manual' } as const
const availableTag = { id: 'studio', name: 'Studio', type: 'manual' } as const
const asset: Asset = {
  id: 'photo', filename: 'sample.png', originalFilename: 'sample.png', mimeType: 'image/png', extension: 'png',
  width: 800, height: 600, size: 12400, favorite: false, rating: 0,
  createdAt: '2026-01-01T00:00:00.000Z', importedAt: '2026-01-02T00:00:00.000Z', lastOpenedAt: null,
  sourceUrl: null, sourceDomain: null, sourceTitle: null, sourceAuthor: null, sourceSavedAt: null, importSource: 'local',
  thumbnailUrl: 'muse://local/thumb.png', previewUrl: 'muse://local/sample.png',
  colors: [{ hex: '#ab12cd' }, { hex: '#1969dc' }], colorAnalysis: null, tags: [attachedTag], folderIds: ['inbox'], ai: null
}
const bootstrap: BootstrapPayload = {
  appVersion: 'test', platform: 'darwin', libraryName: 'test', libraryPath: '',
  stats: { total: 2, unclassified: 1, videos: 0, recentlyOpened: 0, recentlyAdded: 0, favorites: 0, trash: 0 },
  preferences: { galleryZoom: 0.48, galleryView: 'grid', sidebarWidth: 240, inspectorWidth: 400 },
  folders: [
    { id: 'inbox', name: '收件箱', parentId: null, assetCount: 1, createdAt: asset.createdAt },
    { id: 'picks', name: '精选', parentId: null, assetCount: 0, createdAt: asset.createdAt }
  ],
  tags: [attachedTag, availableTag], smartCollections: []
}
const setQuery = vi.fn().mockResolvedValue(undefined)
const writeText = vi.fn().mockResolvedValue(undefined)
const clipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
let container: HTMLDivElement
let root: Root

beforeEach(async () => {
  vi.clearAllMocks()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
  api.assets.sources.mockResolvedValue([])
  api.assets.setRating.mockResolvedValue(1)
  api.assets.rename.mockImplementation(async (id: string, filename: string) => ({ ...asset, id, filename }))
  api.assets.setNotes.mockImplementation(async (id: string, notes: string) => ({ ...asset, id, notes }))
  api.app.onLibraryChanged.mockReturnValue(() => {})
  api.tags.create.mockImplementation(async (name: string) => ({ id: 'new-tag', name, type: 'manual' }))
  useAIStore.setState(useAIStore.getInitialState())
  useNoticeStore.setState(useNoticeStore.getInitialState())
  useAssetStore.setState({
    ...useAssetStore.getInitialState(), bootstrap, assets: [asset, { ...asset, id: 'other', filename: 'other.png' }],
    total: 2, focusedId: asset.id, selectedIds: new Set([asset.id]), setQuery
  })
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () => root.render(<Inspector />))
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  useExportDialogStore.getState().close()
  if (clipboardDescriptor) Object.defineProperty(navigator, 'clipboard', clipboardDescriptor)
  else Reflect.deleteProperty(navigator, 'clipboard')
  vi.unstubAllGlobals()
})

const labeledButton = (label: string): HTMLButtonElement => container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!
const namedButton = (name: string, within: ParentNode = container): HTMLButtonElement =>
  [...within.querySelectorAll<HTMLButtonElement>('button')].find((element) => element.textContent === name)!
const nameInput = (): HTMLInputElement => container.querySelector<HTMLInputElement>('input[aria-label="文件名"]')!
const noteInput = (): HTMLTextAreaElement => container.querySelector<HTMLTextAreaElement>('textarea[aria-label="备注"]')!

function type(input: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const prototype = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

function press(target: EventTarget, key: string): void {
  target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
}

describe('Inspector shortcuts', () => {
  it('starts a reference search from the focused asset outside Trash', () => {
    const open = vi.spyOn(useHuntStore.getState(), 'openCreateWithReferences').mockResolvedValue()
    try {
      act(() => labeledButton('按此图找图').click())
      const { id, filename, thumbnailUrl, folderIds } = asset
      expect(open).toHaveBeenCalledExactlyOnceWith([{ id, filename, thumbnailUrl, folderIds }], 'inbox')
      act(() => useAssetStore.setState({ assets: [{ ...asset, mediaType: 'video' }] }))
      act(() => labeledButton('按此图找图').click())
      expect(open).toHaveBeenLastCalledWith([{ id, filename, thumbnailUrl, folderIds, mediaType: 'video' }], 'inbox')
      act(() => useAssetStore.setState({ query: { deleted: true } }))
      expect(labeledButton('按此图找图')).toBeNull()
    } finally {
      open.mockRestore()
    }
  })
  it('exports the focused asset and prepares its native drag tray', () => {
    act(() => labeledButton('导出').click())
    expect(useExportDialogStore.getState().assetIds).toEqual([asset.id])
    act(() => useExportDialogStore.getState().close())
    act(() => labeledButton('拖到聊天').click())
    expect(api.desktop.startAssetDrag).toHaveBeenCalledExactlyOnceWith([asset.id])
    expect(useNoticeStore.getState().notice).toMatchObject({ tone: 'success', message: '原生文件拖放已准备' })
  })

  it('copies only the displayed asset even during a multi-selection', async () => {
    api.desktop.copyAssets.mockResolvedValue({ count: 1 })
    act(() => useAssetStore.setState({ selectedIds: new Set(['other', asset.id]) }))
    await act(async () => labeledButton('复制图片').click())
    expect(api.desktop.copyAssets).toHaveBeenCalledExactlyOnceWith([asset.id])
  })

  it('offers direct restore in the trash for a single selection', () => {
    const restoreSelected = vi.fn()
    act(() => useAssetStore.setState({ query: { deleted: true }, restoreSelected }))
    act(() => namedButton('恢复').click())
    expect(restoreSelected).toHaveBeenCalledTimes(1)
    act(() => useAssetStore.setState({ selectedIds: new Set(['other', asset.id]) }))
    expect(namedButton('恢复')).toBeUndefined()
  })
})

describe('Inspector editing', () => {
  it('opens the studio only after a pending hand-written note is committed', async () => {
    const photo = { ...asset, mediaType: 'image' } as const
    act(() => useAssetStore.setState({ assets: [photo] }))
    const trigger = () => namedButton('AI 反推')
    let finish!: (value: Asset) => void
    api.assets.setNotes.mockImplementationOnce(() => new Promise<Asset>(resolve => { finish = resolve }))
    act(() => { noteInput().focus(); type(noteInput(), '手写备注') })
    await act(async () => { noteInput().blur(); trigger().click() })
    expect(usePromptStudioStore.getState().assetIds).toBeNull()
    await act(async () => finish({ ...photo, notes: '手写备注' }))
    expect(api.assets.setNotes).toHaveBeenCalledTimes(1)
    expect(usePromptStudioStore.getState().assetIds).toEqual([asset.id])
    usePromptStudioStore.getState().close()
    act(() => useAssetStore.setState({ assets: [{ ...photo, mediaType: 'video' }] }))
    expect(trigger()).toBeUndefined()
    act(() => useAssetStore.setState({ assets: [photo], selectedIds: new Set([asset.id, 'other']) }))
    expect(trigger()).toBeUndefined()
    act(() => useAssetStore.setState({ selectedIds: new Set([asset.id]), query: { deleted: true } }))
    expect(trigger()).toBeUndefined()
  })
  it('sets a rating and clears it when the same star is selected again', async () => {
    const thirdStar = labeledButton('评分 3 星')
    await act(async () => thirdStar.click())
    expect(api.assets.setRating).toHaveBeenLastCalledWith([asset.id], 3)
    expect(thirdStar.getAttribute('aria-pressed')).toBe('true')
    expect(container.querySelectorAll('.inspector-rating button.active')).toHaveLength(3)

    await act(async () => thirdStar.click())
    expect(api.assets.setRating).toHaveBeenLastCalledWith([asset.id], 0)
    expect(container.querySelectorAll('.inspector-rating button.active')).toHaveLength(0)
  })

  it('selects the filename stem, commits on Enter and cancels on Escape', async () => {
    act(() => labeledButton('重命名').click())
    expect(document.activeElement).toBe(nameInput())
    expect(nameInput().selectionStart).toBe(0)
    expect(nameInput().selectionEnd).toBe('sample'.length)
    act(() => type(nameInput(), 'updated.png'))
    await act(async () => press(nameInput(), 'Enter'))
    expect(api.assets.rename).toHaveBeenCalledExactlyOnceWith(asset.id, 'updated.png')
    expect(container.querySelector('.file-title-row h2')?.textContent).toBe('updated.png')

    act(() => { container.querySelector('.file-title-row h2')!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })) })
    act(() => type(nameInput(), 'cancelled.png'))
    act(() => press(nameInput(), 'Escape'))
    expect(nameInput()).toBeNull()
    expect(api.assets.rename).toHaveBeenCalledTimes(1)
  })

  it('rejects invalid filenames, saves valid edits on blur and drops edits on asset change', async () => {
    act(() => labeledButton('重命名').click())
    act(() => type(nameInput(), 'folder/invalid.png'))
    act(() => press(nameInput(), 'Enter'))
    expect(useNoticeStore.getState().notice?.tone).toBe('error')
    expect(nameInput()).toBe(document.activeElement)
    expect(api.assets.rename).not.toHaveBeenCalled()
    act(() => type(nameInput(), '  '))
    act(() => nameInput().blur())
    expect(useNoticeStore.getState().notice?.detail).toBe('请输入文件名')
    expect(nameInput()).toBeNull()

    act(() => labeledButton('重命名').click())
    act(() => type(nameInput(), '  blurred.png  '))
    await act(async () => nameInput().blur())
    expect(api.assets.rename).toHaveBeenCalledExactlyOnceWith(asset.id, 'blurred.png')

    act(() => labeledButton('重命名').click())
    await act(async () => useAssetStore.setState({ focusedId: 'other' }))
    expect(nameInput()).toBeNull()
    expect(container.querySelector('.file-title-row h2')?.textContent).toBe('other.png')
  })

  it('copies an uppercase HEX code from a separate palette without AI configuration', async () => {
    expect(container.querySelector('.palette-section h3')?.textContent).toBe('主色调')
    expect(container.querySelector('.ai-section .palette')).toBeNull()
    await act(async () => labeledButton('复制颜色 #AB12CD').click())
    expect(writeText).toHaveBeenCalledExactlyOnceWith('#AB12CD')
    expect(useNoticeStore.getState().notice).toMatchObject({ message: '已复制颜色 #AB12CD', tone: 'success' })
  })

  it('saves notes on blur and Ctrl+Enter and patches the gallery, comparison and preview', async () => {
    act(() => useAssetStore.setState({ comparedAssets: [asset], previewContext: { assets: [asset], focusedId: asset.id } }))
    const textarea = noteInput()
    act(() => { textarea.focus(); type(textarea, '法式冷感棚拍提示词') })
    await act(async () => textarea.blur())
    expect(api.assets.setNotes).toHaveBeenCalledExactlyOnceWith(asset.id, '法式冷感棚拍提示词')
    expect(container.querySelector('.asset-notes [role="status"]')?.textContent).toBe('已保存')
    const updated = useAssetStore.getState()
    expect(updated.assets[0]?.notes).toBe('法式冷感棚拍提示词')
    expect(updated.comparedAssets[0]?.notes).toBe('法式冷感棚拍提示词')
    expect(updated.previewContext?.assets[0]?.notes).toBe('法式冷感棚拍提示词')

    act(() => { textarea.focus(); type(textarea, '低机位') })
    const shortcut = new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true })
    await act(async () => { textarea.dispatchEvent(shortcut) })
    expect(shortcut.defaultPrevented).toBe(true)
    expect(api.assets.setNotes).toHaveBeenLastCalledWith(asset.id, '低机位')
    await act(async () => textarea.blur())
    expect(api.assets.setNotes).toHaveBeenCalledTimes(2)
  })

  it('cancels the unsaved draft on Escape, resets it on asset change and disables editing in trash', async () => {
    act(() => useAssetStore.setState(({ assets }) => ({ assets: [{ ...assets[0]!, notes: '已存备注' }, assets[1]!] })))
    const textarea = noteInput()
    act(() => { textarea.focus(); type(textarea, '放弃这次修改') })
    await act(async () => press(textarea, 'Escape'))
    expect(textarea.value).toBe('已存备注')
    expect(document.activeElement).not.toBe(textarea)
    expect(api.assets.setNotes).not.toHaveBeenCalled()
    act(() => { textarea.focus(); type(textarea, '临时草稿') })
    await act(async () => useAssetStore.setState({ focusedId: 'other', query: { deleted: true } }))
    expect(noteInput().value).toBe('')
    expect(noteInput().disabled).toBe(true)
  })

  it('filters by the primary swatch button and by the right-clicked swatch', async () => {
    await act(async () => labeledButton('按主色调找同色系').click())
    expect(setQuery).toHaveBeenLastCalledWith({ similarColorHex: '#AB12CD' })
    const context = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 })
    await act(async () => { labeledButton('复制颜色 #1969DC').dispatchEvent(context) })
    expect(context.defaultPrevented).toBe(true)
    expect(setQuery).toHaveBeenLastCalledWith({ similarColorHex: '#1969DC' })
    expect(writeText).not.toHaveBeenCalled()
  })

  it('navigates by folder, detaches with undo, and lists only available folders when adding', async () => {
    act(() => namedButton('收件箱').click())
    expect(setQuery).toHaveBeenCalledWith(expect.objectContaining({ folderId: 'inbox', unclassified: undefined, searchResultSetId: undefined }))
    await act(async () => labeledButton('移除 收件箱').click())
    expect(api.folders.detachAssets).toHaveBeenCalledExactlyOnceWith([asset.id], 'inbox')
    expect(useNoticeStore.getState().notice?.actionLabel).toBe('撤销')
    await act(async () => { await useNoticeStore.getState().notice?.action?.() })
    expect(api.folders.attachAssets).toHaveBeenCalledWith([asset.id], 'inbox')

    act(() => labeledButton('添加到文件夹').click())
    const picker = container.querySelector('[aria-label="选择文件夹"]')!
    expect(namedButton('收件箱', picker)).toBeUndefined()
    await act(async () => namedButton('精选', picker).click())
    expect(api.folders.attachAssets).toHaveBeenLastCalledWith([asset.id], 'picks')
  })

  it('adds existing tags, attaches case-insensitive matches, and creates new tags', async () => {
    const openTagPicker = (): void => act(() => labeledButton('添加标签').click())
    const submitTag = async (name: string): Promise<void> => {
      const input = container.querySelector<HTMLInputElement>('input[aria-label="输入或新建标签"]')!
      act(() => type(input, name))
      await act(async () => { input.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) })
    }

    openTagPicker()
    const picker = container.querySelector('[aria-label="选择标签"]')!
    expect(namedButton(attachedTag.name, picker)).toBeUndefined()
    await act(async () => namedButton(availableTag.name, picker).click())
    expect(api.tags.attach).toHaveBeenLastCalledWith([asset.id], availableTag.id)

    openTagPicker()
    await submitTag('studio')
    expect(api.tags.create).not.toHaveBeenCalled()
    expect(api.tags.attach).toHaveBeenLastCalledWith([asset.id], availableTag.id)

    openTagPicker()
    await submitTag('  新标签  ')
    expect(api.tags.create).toHaveBeenCalledExactlyOnceWith('新标签')
    expect(api.tags.attach).toHaveBeenLastCalledWith([asset.id], 'new-tag')
  })

  it('detaches a tag without navigating, supports undo, and keeps tag navigation on the name', async () => {
    await act(async () => labeledButton(`移除 ${attachedTag.name}`).click())
    expect(api.tags.detach).toHaveBeenCalledExactlyOnceWith([asset.id], attachedTag.id)
    expect(setQuery).not.toHaveBeenCalled()
    expect(useNoticeStore.getState().notice?.actionLabel).toBe('撤销')
    await act(async () => { await useNoticeStore.getState().notice?.action?.() })
    expect(api.tags.attach).toHaveBeenCalledExactlyOnceWith([asset.id], attachedTag.id)

    act(() => namedButton(attachedTag.name).click())
    expect(setQuery).toHaveBeenCalledWith(expect.objectContaining({ tagIds: [attachedTag.id], unclassified: undefined, searchResultSetId: undefined }))
  })

  it('dismisses pickers on outside pointer events or Escape', () => {
    act(() => labeledButton('添加到文件夹').click())
    expect(container.querySelector('[aria-label="选择文件夹"]')).not.toBeNull()
    act(() => { document.body.dispatchEvent(new Event('pointerdown', { bubbles: true })) })
    expect(container.querySelector('[aria-label="选择文件夹"]')).toBeNull()
    act(() => labeledButton('添加标签').click())
    const picker = container.querySelector('[aria-label="选择标签"]')!
    act(() => press(picker, 'Escape'))
    expect(picker.isConnected).toBe(false)
  })
})
