import { create } from 'zustand'
import type { VisualIndexStatus } from '@shared/types/domain'
import { museApi } from '../api/client'
import { useAssetStore } from './useAssetStore'

interface VisualSimilarityState {
  status: VisualIndexStatus | null
  setupOpen: boolean
  pendingAssetId: string | null
  pendingAssetIds: string[]
  loading: boolean
  error: string | null
  initialize(): Promise<void>
  findSimilar(assetId: string): Promise<void>
  findSimilarGroup(assetIds: string[]): Promise<void>
  prepare(): Promise<void>
  openSetup(): void
  closeSetup(): void
  pause(): Promise<void>
  resume(): Promise<void>
  rebuild(): Promise<void>
  updateAutoIndex(value: boolean): Promise<void>
}

let statusSubscription: (() => void) | null = null
const messageFor = (error: unknown): string => error instanceof Error ? error.message.replace(/^[A-Z_]+:\s*/, '') : String(error)

export const useVisualSimilarityStore = create<VisualSimilarityState>((set, get) => {
  let searchRequestId = 0
  const search = async (assetIds: string[]): Promise<void> => {
    if (get().setupOpen || get().status?.modelState !== 'ready') {
      set({ setupOpen: true, pendingAssetId: assetIds.length === 1 ? assetIds[0] : null, pendingAssetIds: assetIds, error: null })
      return
    }
    const requestId = ++searchRequestId
    const { navigationRequestId } = useAssetStore.getState()
    set({ loading: true, error: null })
    try {
      const result = assetIds.length === 1
        ? await museApi.visualSimilarity.findSimilar(assetIds[0]!)
        : await museApi.visualSimilarity.findSimilarGroup(assetIds)
      if (requestId === searchRequestId && navigationRequestId === useAssetStore.getState().navigationRequestId) {
        useAssetStore.getState().enterSimilarity(result)
      }
    } catch (error) {
      if (requestId === searchRequestId) set({ error: messageFor(error) })
    } finally {
      if (requestId === searchRequestId) set({ loading: false })
    }
  }

  return {
    status: null, setupOpen: false, pendingAssetId: null, pendingAssetIds: [], loading: false, error: null,
    initialize: async () => {
      try {
        set({ status: await museApi.visualSimilarity.getStatus() })
        statusSubscription ??= museApi.visualSimilarity.onStatusChanged((status) => set({ status }))
      } catch (error) { set({ error: messageFor(error) }) }
    },
    findSimilar: (assetId) => search([assetId]),
    findSimilarGroup: async (assetIds) => {
      const ids = [...new Set(assetIds)]
      if (ids.length < 2 || ids.length > 4) {
        set({ error: '请选择 2–4 张不同的参考图' })
        return
      }
      await search(ids)
    },
    prepare: async () => {
      set({ loading: true, error: null })
      let assetIds: string[]
      try {
        set({ status: await museApi.visualSimilarity.prepare() })
        assetIds = get().pendingAssetIds
        set({ setupOpen: false, pendingAssetId: null, pendingAssetIds: [], loading: false })
      } catch (error) {
        set({ error: messageFor(error), loading: false })
        return
      }
      if (assetIds.length) await search(assetIds)
    },
    openSetup: () => set({ setupOpen: true, pendingAssetId: null, pendingAssetIds: [], error: null }),
    closeSetup: () => set({ setupOpen: false, pendingAssetId: null, pendingAssetIds: [], error: null }),
    pause: async () => set({ status: await museApi.visualSimilarity.pause() }),
    resume: async () => set({ status: await museApi.visualSimilarity.resume() }),
    rebuild: async () => { set({ loading: true, error: null }); try { set({ status: await museApi.visualSimilarity.rebuild() }) } catch (error) { set({ error: messageFor(error) }) } finally { set({ loading: false }) } },
    updateAutoIndex: async (value) => set({ status: await museApi.visualSimilarity.updatePreferences(value) })
  }
})
