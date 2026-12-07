import { create } from 'zustand'

interface ExportDialogState {
  assetIds: string[] | null
  open(assetIds: string[]): void
  close(): void
}

export const useExportDialogStore = create<ExportDialogState>((set) => ({
  assetIds: null,
  open: (assetIds) => { if (assetIds.length) set({ assetIds: [...new Set(assetIds)] }) },
  close: () => set({ assetIds: null })
}))
