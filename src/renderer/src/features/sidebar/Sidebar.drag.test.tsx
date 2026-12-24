// @vitest-environment jsdom
import { act, Profiler } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BootstrapPayload } from '@shared/types/domain'
import { useAssetStore } from '../../stores/useAssetStore'
import { useNoticeStore } from '../../stores/useNoticeStore'
import { clearDraggingAssets, getDraggingAssets, setDraggingAssets } from '../gallery/assetDragState'
import { Sidebar } from './Sidebar'

const folders = vi.hoisted(() => ({ attachAssets: vi.fn(), moveAssets: vi.fn(), detachAssets: vi.fn() }))
vi.mock('../../api/client', () => ({ museApi: { folders } }))

const bootstrap: BootstrapPayload = {
  appVersion: 'test', libraryName: 'Library', libraryPath: 'library', platform: 'win32',
  stats: { total: 2, unclassified: 2, recentlyAdded: 0, videos: 0, recentlyOpened: 0, favorites: 0, trash: 0 },
  folders: [{ id: 'target', name: 'Target folder', parentId: null, assetCount: 0, createdAt: '' }],
  tags: [], smartCollections: [],
  preferences: { sidebarWidth: 243, inspectorWidth: 402, galleryZoom: 0.48, galleryView: 'masonry' }
}

let container: HTMLDivElement
let root: Root
let row: HTMLElement
const onRender = vi.fn()
const assetType = 'application/x-muse-asset-id'
const transfer = { types: [assetType], dropEffect: '', getData: vi.fn((type: string) => type === assetType ? 'a' : '') }

function drag(target: Element, type: string, relatedTarget: EventTarget | null = null): void {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, relatedTarget })
  Object.defineProperty(event, 'dataTransfer', { value: transfer })
  target.dispatchEvent(event)
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  useAssetStore.setState({ ...useAssetStore.getInitialState(), bootstrap, loading: false })
  useNoticeStore.setState(useNoticeStore.getInitialState())
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  act(() => root.render(<Profiler id="sidebar" onRender={onRender}><Sidebar /></Profiler>))
  row = container.querySelector<HTMLElement>('.folder-sidebar-row')!
  setDraggingAssets(['a', 'b'])
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  clearDraggingAssets()
  vi.unstubAllGlobals()
})

describe('Folder drag targets', () => {
  it('keeps the highlight when moving between descendants and clears it on exit', () => {
    const label = row.querySelector('.sidebar-item-label')!
    const icon = row.querySelector('.sidebar-icon')!
    act(() => drag(label, 'dragover'))
    expect(row.classList.contains('folder-drop-target')).toBe(true)
    const cue = row.querySelector('.folder-drop-cue')
    act(() => drag(label, 'dragleave', icon))
    expect(row.classList.contains('folder-drop-target')).toBe(true)
    expect(row.querySelector('.folder-drop-cue')).toBe(cue)
    act(() => drag(icon, 'dragleave', container))
    expect(row.classList.contains('folder-drop-target')).toBe(false)
    expect(row.querySelector('.folder-drop-cue')).toBeNull()
  })

  it.each([undefined, 'source'])('avoids redundant hover commits and drops from source %s', async (sourceFolderId) => {
    act(() => useAssetStore.setState({ query: { folderId: sourceFolderId } }))
    act(() => drag(row, 'dragover'))
    expect(transfer.dropEffect).toBe(sourceFolderId ? 'move' : 'copy')
    expect(row.querySelector('.folder-drop-cue')?.textContent).toContain('2')
    const commits = onRender.mock.calls.length
    for (let frame = 0; frame < 5; frame += 1) act(() => drag(row, 'dragover'))
    expect(onRender).toHaveBeenCalledTimes(commits)
    expect(transfer.getData).not.toHaveBeenCalled()

    await act(async () => drag(row, 'drop'))
    expect(row.classList.contains('folder-drop-target')).toBe(false)
    expect(getDraggingAssets()).toEqual([])
    if (sourceFolderId) {
      expect(folders.moveAssets).toHaveBeenCalledExactlyOnceWith(['a', 'b'], sourceFolderId, 'target')
      expect(folders.attachAssets).not.toHaveBeenCalled()
    } else {
      expect(folders.attachAssets).toHaveBeenCalledExactlyOnceWith(['a', 'b'], 'target')
      expect(folders.moveAssets).not.toHaveBeenCalled()
    }
  })
})
