import { create } from 'zustand'
import type { HuntReferenceAsset } from '@shared/types/domain'
import type { HuntSummary, HuntDetail, HuntTask, HuntInput, HuntPatch, HuntDeleteGroupResult, HuntGroupFolderInput, HuntCapabilities } from '@shared/types/domain'
import { museApi } from '../../api/client'
import { useDuplicateStore } from '../../stores/useDuplicateStore'

export type HuntTab = 'ongoing' | 'review' | 'completed' | 'archived'
export function taskTab(task: HuntSummary): HuntTab {
  if (task.state === 'archived') return 'archived'
  if (['draft', 'planning', 'running', 'paused'].includes(task.state)) return 'ongoing'
  return task.stats.review ? 'review' : 'completed'
}
export const needsAttention = (task: HuntSummary) =>
  task.state !== 'archived' && (['planning', 'running', 'paused'].includes(task.state) || task.stats.review > 0)
type StartInput = HuntInput | { taskId: string }
interface HuntState {
  open: boolean
  tasks: HuntSummary[]
  activeTaskId: string | null
  activeDetail: HuntDetail | null
  tab: HuntTab
  capabilities: HuntCapabilities | null
  loading: boolean
  error: string | null
  createDialogOpen: boolean
  createPreset: { referenceAssets?: HuntReferenceAsset[]; referenceFolderId?: string | null; folderId?: string | null } | null
  draftId: string | null
  reviewItemId: string | null
  queueIds: string[]
  openWorkbench(id?: string): Promise<void>
  openCreateWithReferences(assets: HuntReferenceAsset[], defaultFolderId?: string | null): Promise<void>
  closeWorkbench(): void
  refreshTasks(changed?: Set<string>): Promise<void>
  refreshCapabilities(): Promise<void>
  selectTask(id: string | null): Promise<void>
  setTab(tab: HuntTab): void
  setCreateDialog(open: boolean, draftId?: string): void
  review(id: string | null, queueIds?: string[]): void
  continueMoreGroups(id: string): Promise<HuntTask | null>
  deleteGroup(groupId: string, trashAssets?: boolean): Promise<HuntDeleteGroupResult | null>
  assignGroupFolder(groupId: string, input: HuntGroupFolderInput): Promise<string[] | null>
  assignTaskFolder(id: string, folderId: string): Promise<number | null>
  trashTaskAssets(id: string, assetIds: string[]): Promise<number | null>
  planPrompt(input: HuntInput): Promise<HuntTask | null>
  createAndStart(input: StartInput): Promise<HuntTask | null>
  pauseTask(id: string): Promise<boolean>
  resumeTask(id: string): Promise<boolean>
  stopTask(id: string): Promise<boolean>
  archiveTask(id: string): Promise<boolean>
  deleteTask(id: string): Promise<boolean>
  updateTaskConfig(id: string, patch: HuntPatch): Promise<boolean>
  approveGroup(id: string): Promise<boolean>
  rescueItems(ids: string[]): Promise<boolean>
  rejectItems(ids: string[]): Promise<boolean>
  cleanupExpiredCache(): Promise<number | null>
  openPost(url: string): Promise<void>
}

let listVersion = 0,
  detailVersion = 0,
  capabilityVersion = 0
const message = (e: unknown) => (e instanceof Error ? e.message : '找图操作失败，请重试')
export const useHuntStore = create<HuntState>((set, get) => {
  const api = () => museApi.hunt
  async function command<T>(fn: () => Promise<T>, select?: (result: T) => string): Promise<T | null> {
    if (get().loading) return null
    set({ loading: true, error: null })
    try {
      const result = await fn()
      if (select && get().open) {
        ++detailVersion
        set({ activeTaskId: select(result), activeDetail: null, reviewItemId: null })
      }
      await get().refreshTasks()
      return result
    } catch (error) {
      set({ error: message(error) })
      return null
    } finally {
      set({ loading: false })
    }
  }
  const mutate = async (fn: () => Promise<unknown>) =>
    (await command(async () => {
      await fn()
      return true
    })) === true
  return {
    open: false,
    tasks: [],
    activeTaskId: null,
    activeDetail: null,
    tab: 'ongoing',
    capabilities: null,
    loading: false,
    error: null,
    createDialogOpen: false,
    createPreset: null,
    draftId: null,
    reviewItemId: null,
    queueIds: [],
    openCreateWithReferences(assets, defaultFolderId) {
      set({
        createPreset: { referenceAssets: assets.slice(0, 4), folderId: defaultFolderId ?? null },
        draftId: null,
        createDialogOpen: true
      })
      return get().openWorkbench()
    },
    async openWorkbench(id) {
      useDuplicateStore.getState().closePage()
      const first = !get().open
      set({
        open: true,
        error: null,
        ...(id ? { activeTaskId: id, activeDetail: null, reviewItemId: null, createDialogOpen: false, draftId: null, createPreset: null } : {})
      })
      void get().refreshCapabilities()
      await get().refreshTasks()
      if (first && get().open && !get().activeTaskId && get().tasks.length) {
        const tasks = get().tasks
        const task = tasks.find((t) => taskTab(t) === 'ongoing') ?? tasks.find((t) => taskTab(t) === 'review') ?? tasks[0]
        if (task) await get().selectTask(task.id)
      }
    },
    closeWorkbench() {
      if (!get().open) return
      ++detailVersion
      set({ open: false, createDialogOpen: false, createPreset: null, draftId: null, reviewItemId: null, error: null })
    },
    async refreshCapabilities() {
      const version = ++capabilityVersion
      try {
        const capabilities = await api().getCapabilities()
        if (version === capabilityVersion) set({ capabilities })
      } catch (error) {
        if (version === capabilityVersion) set({ error: message(error) })
      }
    },
    async refreshTasks(changed) {
      const version = ++listVersion
      try {
        const tasks = await api().listTasks()
        if (version !== listVersion) return
        const { activeTaskId, open, tab, activeDetail } = get()
        const current = tasks.find((t) => t.id === activeTaskId)
        set({ tasks })
        if (!open) return
        if (current) {
          set({ tab: taskTab(current) })
          if (!changed || changed.has(current.id) || !activeDetail) await get().selectTask(current.id)
        } else {
          const next = tasks.find((t) => taskTab(t) === tab) ?? (changed && tasks.find((t) => changed.has(t.id)))
          if (next || activeTaskId) await get().selectTask(next?.id ?? null)
        }
      } catch (error) {
        if (version === listVersion) set({ error: message(error) })
      }
    },
    async selectTask(id) {
      const version = ++detailVersion
      if (!id || get().activeTaskId !== id) set({ activeTaskId: id, activeDetail: null, reviewItemId: null })
      if (!id) return
      try {
        const activeDetail = await api().getTaskDetail(id)
        if (version !== detailVersion || get().activeTaskId !== id) return
        // A group can disappear in another window while its review sheet is open.
        const { reviewItemId, queueIds } = get()
        const present = new Set(activeDetail.items.map((item) => item.id))
        const reviewing = reviewItemId && present.has(reviewItemId) ? reviewItemId : null
        set({
          activeDetail, tab: taskTab(activeDetail), reviewItemId: reviewing,
          queueIds: reviewing ? queueIds.filter((itemId) => present.has(itemId)) : []
        })
      } catch (error) {
        if (version === detailVersion) set({ error: message(error), activeDetail: null })
      }
    },
    setTab(tab) {
      set({ tab })
      void get().selectTask(get().tasks.find((t) => taskTab(t) === tab)?.id ?? null)
    },
    setCreateDialog(createDialogOpen, draftId) {
      set({ createDialogOpen, draftId: draftId ?? null, createPreset: null, error: null })
    },
    review(reviewItemId, queueIds = []) {
      set({ reviewItemId, queueIds, error: null })
    },
    planPrompt: (input) =>
      command(
        () => api().planPrompt(input),
        (task) => task.id
      ),
    createAndStart: (input) =>
      command(
        () => api().createAndStart(input),
        (task) => task.id
      ),
    pauseTask: (id) => mutate(() => api().pauseTask(id)),
    resumeTask: (id) => mutate(() => api().resumeTask(id)),
    stopTask: (id) => mutate(() => api().stopTask(id)),
    archiveTask: (id) => mutate(() => api().archiveTask(id)),
    deleteTask: (id) => mutate(() => api().deleteTask(id)),
    updateTaskConfig: (id, patch) => mutate(() => api().updateTaskConfig(id, patch)),
    continueMoreGroups: (id) =>
      command(
        () => api().continueMoreGroups(id),
        (task) => task.id
      ),
    deleteGroup: (groupId, trashAssets = false) => command(() => api().deleteGroup(groupId, trashAssets)),
    assignGroupFolder: (groupId, input) => command(() => api().assignGroupFolder(groupId, input)),
    assignTaskFolder: (id, folderId) => command(() => api().assignTaskFolder(id, folderId)),
    trashTaskAssets: (id, assetIds) => command(() => api().trashTaskAssets(id, assetIds)),
    approveGroup: (id) => mutate(() => api().approveGroup(id)),
    rescueItems: (ids) => mutate(() => api().rescueItems(ids)),
    rejectItems: (ids) => mutate(() => api().rejectItems(ids)),
    cleanupExpiredCache: () => command(() => api().cleanupExpiredCache()),
    async openPost(url) {
      try {
        await museApi.desktop.openExternal(url)
      } catch (error) {
        set({ error: message(error) })
      }
    }
  }
})

// One subscription per window, even when only the sidebar count is visible.
export function subscribeHunt() {
  const pending = new Set<string>()
  let timer: number | undefined
  const off = museApi.hunt.onEvent((event) => {
    if (event.type === 'deleted') {
      ++listVersion
      const state = useHuntStore.getState()
      if (state.activeTaskId === event.taskId) {
        ++detailVersion
        useHuntStore.setState({ activeTaskId: null, activeDetail: null, reviewItemId: null })
      }
      if (state.draftId === event.taskId) state.setCreateDialog(false)
      useHuntStore.setState({ tasks: state.tasks.filter((t) => t.id !== event.taskId) })
    }
    pending.add(event.taskId)
    if (timer !== undefined) return
    timer = window.setTimeout(() => {
      timer = undefined
      const ids = new Set(pending)
      pending.clear()
      void useHuntStore.getState().refreshTasks(ids)
    }, 120)
  })
  return () => {
    off()
    window.clearTimeout(timer)
  }
}
