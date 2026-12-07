import type { Folder } from '@shared/types/domain'

export interface FolderTreeRow {
  folder: Folder
  depth: number
  hasChildren: boolean
  descendantCount: number
  pathLabel: string
}

export function flattenFolderTree(folders: readonly Folder[], collapsedIds?: ReadonlySet<string>): FolderTreeRow[] {
  const byId = new Map(folders.map((folder) => [folder.id, folder]))
  const parents = new Map<string, string>()
  for (const folder of byId.values()) {
    if (folder.parentId !== null && byId.has(folder.parentId)) parents.set(folder.id, folder.parentId)
  }

  const checked = new Set<string>()
  for (const id of byId.keys()) {
    const chain = new Set<string>()
    let cursor: string | undefined = id
    while (cursor !== undefined && !checked.has(cursor)) {
      if (chain.has(cursor)) { parents.delete(cursor); break }
      chain.add(cursor)
      cursor = parents.get(cursor)
    }
    for (const member of chain) checked.add(member)
  }

  const children = new Map<string | undefined, Folder[]>()
  for (const folder of byId.values()) {
    const parent = parents.get(folder.id)
    const siblings = children.get(parent) ?? []
    siblings.push(folder)
    children.set(parent, siblings)
  }

  const entries: Array<{ row: FolderTreeRow; hidden: boolean; parent?: FolderTreeRow }> = []
  const stack = (children.get(undefined) ?? []).slice().reverse().map((folder) => ({ folder, hidden: false, parent: undefined as FolderTreeRow | undefined }))
  while (stack.length) {
    const { folder, hidden, parent } = stack.pop()!
    const nested = children.get(folder.id) ?? []
    const row: FolderTreeRow = {
      folder, depth: parent ? parent.depth + 1 : 0, hasChildren: nested.length > 0, descendantCount: 0,
      pathLabel: parent ? `${parent.pathLabel} / ${folder.name}` : folder.name
    }
    entries.push({ row, hidden, parent })
    for (let index = nested.length - 1; index >= 0; index--) {
      stack.push({ folder: nested[index]!, hidden: hidden || collapsedIds?.has(folder.id) === true, parent: row })
    }
  }
  for (let index = entries.length - 1; index >= 0; index--) {
    const { row, parent } = entries[index]!
    if (parent) parent.descendantCount += row.descendantCount + 1
  }
  return entries.filter(({ hidden }) => !hidden).map(({ row }) => row)
}

export function getDescendantFolderIds(folders: readonly Folder[], folderId: string): Set<string> {
  const children = new Map<string, string[]>()
  for (const { id, parentId } of folders) {
    if (parentId === null) continue
    const siblings = children.get(parentId) ?? []
    siblings.push(id)
    children.set(parentId, siblings)
  }
  const ids = new Set([folderId])
  for (const id of ids) for (const child of children.get(id) ?? []) ids.add(child)
  return ids
}

export function buildFolderPathMap(folders: readonly Folder[]): Map<string, string> {
  return new Map(flattenFolderTree(folders).map(({ folder, pathLabel }) => [folder.id, pathLabel]))
}
