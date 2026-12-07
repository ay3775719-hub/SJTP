let draggingAssets: readonly string[] = []

export function setDraggingAssets(assetIds: string[]): void {
  draggingAssets = assetIds
}

export function getDraggingAssets(): readonly string[] {
  return draggingAssets
}

export function clearDraggingAssets(): void {
  draggingAssets = []
}
