import type { LibraryChangeKind } from './types/domain'

export function affectsDuplicateScan(kind: LibraryChangeKind): boolean {
  return kind === 'asset:created' || kind === 'asset:deleted' || kind === 'asset:restored'
}

export function affectsCollectionSuggestions(kind: LibraryChangeKind): boolean {
  return affectsDuplicateScan(kind) || kind === 'ai:updated' ||
    kind === 'smart-collection:created' || kind === 'smart-collection:updated' || kind === 'smart-collection:deleted'
}
