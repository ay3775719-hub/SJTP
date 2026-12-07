import type { AssetOrientation } from '@shared/types/domain'

export const ORIENTATION_LABELS: Record<AssetOrientation, string> = {
  portrait: '竖图', landscape: '横图', square: '方图'
}

export const LONG_EDGE_LABELS: ReadonlyArray<readonly [number, string]> = [
  [1080, '1080p+'], [2000, '2K+'], [3840, '4K+']
]
