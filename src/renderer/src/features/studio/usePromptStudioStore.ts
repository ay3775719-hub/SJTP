import { create } from 'zustand'

interface StudioState {
  assetIds: string[] | null
  open(ids: string[]): void
  close(): void
}

export const usePromptStudioStore = create<StudioState>(set => ({
  assetIds: null,
  open: ids => set({ assetIds: [...ids] }),
  close: () => set({ assetIds: null })
}))
