import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useAssetStore } from '../../stores/useAssetStore'
import { useDuplicateStore } from '../../stores/useDuplicateStore'
import { createAgentContextSync } from './agentContextSync'

vi.mock('../../api/client', () => ({ museApi: {} }))

const updateContext = vi.fn().mockResolvedValue(undefined)
let unsubscribe: () => void

beforeEach(() => {
  useAssetStore.setState(useAssetStore.getInitialState())
  useDuplicateStore.setState(useDuplicateStore.getInitialState())
  updateContext.mockClear()
  unsubscribe = createAgentContextSync(updateContext)()
})

afterEach(() => unsubscribe())

describe('Agent context synchronization', () => {
  it('sends the initial snapshot once and ignores gallery and loading updates', () => {
    const store = useAssetStore.getState()
    store.setGalleryScrollTop(450)
    store.setGalleryColumnCount(6)
    store.setGalleryScrollTop(920)
    useAssetStore.setState({ zoom: 0.7, loading: false })
    useDuplicateStore.setState({ loading: true })

    expect(updateContext).toHaveBeenCalledExactlyOnceWith({
      currentViewType: 'library', currentViewId: null,
      selectionCount: 0, selectedAssetIds: [], focusedAssetId: null
    })
  })

  it('sends once for each change to view, selection or focus and ignores equivalent snapshots', () => {
    useAssetStore.setState({ query: { folderId: 'first' } })
    useAssetStore.setState({ query: { folderId: 'first', sort: 'name-asc' } })
    useAssetStore.setState({ query: { folderId: 'second' } })
    useAssetStore.setState({ selectedIds: new Set(['a', 'b']), focusedId: 'a' })
    useAssetStore.setState({ selectedIds: new Set(['a', 'b']) })
    useAssetStore.setState({ selectedIds: new Set(['a', 'c']) })
    useAssetStore.setState({ focusedId: 'c' })
    useDuplicateStore.setState({ open: true })
    useDuplicateStore.setState({ loading: true })

    expect(updateContext.mock.calls.slice(1).map(([snapshot]) => snapshot)).toEqual([
      { currentViewType: 'folder', currentViewId: 'first', selectionCount: 0, selectedAssetIds: [], focusedAssetId: null },
      { currentViewType: 'folder', currentViewId: 'second', selectionCount: 0, selectedAssetIds: [], focusedAssetId: null },
      { currentViewType: 'folder', currentViewId: 'second', selectionCount: 2, selectedAssetIds: ['a', 'b'], focusedAssetId: 'a' },
      { currentViewType: 'folder', currentViewId: 'second', selectionCount: 2, selectedAssetIds: ['a', 'c'], focusedAssetId: 'a' },
      { currentViewType: 'folder', currentViewId: 'second', selectionCount: 2, selectedAssetIds: ['a', 'c'], focusedAssetId: 'c' },
      { currentViewType: 'duplicates', currentViewId: null, selectionCount: 2, selectedAssetIds: ['a', 'c'], focusedAssetId: 'c' }
    ])
  })
})
