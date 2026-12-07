import { describe, expect, it } from 'vitest'
import type { Folder } from '@shared/types/domain'
import { buildFolderPathMap, flattenFolderTree, getDescendantFolderIds } from './folderTree'

const folder = (id: string, name: string, parentId: string | null = null): Folder => ({ id, name, parentId, assetCount: 0, createdAt: '' })
const folders = [folder('child', '坐姿', 'poses'), folder('poses', '姿势'), folder('other', '场景'),
  folder('grandchild', '正面', 'child'), folder('other-child', '坐姿', 'other')]

describe('folder tree', () => {
  it('walks in sibling order and computes depth, paths and descendant counts', () => {
    const rows = flattenFolderTree(folders)
    expect(rows.map(({ folder, depth, hasChildren, descendantCount, pathLabel }) => [folder.id, depth, hasChildren, descendantCount, pathLabel])).toEqual([
      ['poses', 0, true, 2, '姿势'], ['child', 1, true, 1, '姿势 / 坐姿'], ['grandchild', 2, false, 0, '姿势 / 坐姿 / 正面'],
      ['other', 0, true, 1, '场景'], ['other-child', 1, false, 0, '场景 / 坐姿']
    ])
    expect(buildFolderPathMap(folders).get('other-child')).toBe('场景 / 坐姿')
    expect(getDescendantFolderIds(folders, 'poses')).toEqual(new Set(['poses', 'child', 'grandchild']))
  })

  it('hides collapsed descendants but keeps their counts', () => {
    const rows = flattenFolderTree(folders, new Set(['poses']))
    expect(rows.map(({ folder }) => folder.id)).toEqual(['poses', 'other', 'other-child'])
    expect(rows[0]).toMatchObject({ hasChildren: true, descendantCount: 2 })
  })

  it('renders corrupt branches once and bounds cyclic descendant lookup', () => {
    const corrupt = [folder('orphan', '孤立', 'missing'), folder('first', '环一', 'second'), folder('second', '环二', 'first'), folder('self', '自身', 'self')]
    expect(flattenFolderTree(corrupt).map(({ folder, depth }) => [folder.id, depth])).toEqual([['orphan', 0], ['first', 0], ['second', 1], ['self', 0]])
    expect(buildFolderPathMap(corrupt).get('second')).toBe('环一 / 环二')
    expect(getDescendantFolderIds(corrupt, 'second')).toEqual(new Set(['second', 'first']))
    expect(getDescendantFolderIds(corrupt, 'self')).toEqual(new Set(['self']))
  })
})
