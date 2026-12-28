import type { HuntTask, HuntItem, HuntGroup } from '@shared/types/domain'
import { manualReviewOnly } from '@shared/huntPolicy'

export function isSilentExtensionTask(task: HuntTask): boolean {
  return task.mode === 'current_page' && task.config.skipEvaluation === true &&
    !manualReviewOnly(task) && task.requestKey.startsWith('extension-')
}

type State = HuntTask['state']
const allowed: Record<State, State[]> = {
  draft: ['planning', 'running', 'stopped', 'archived'],
  planning: ['draft', 'running', 'paused', 'stopped', 'failed'],
  running: ['paused', 'completed', 'stopped', 'failed'],
  paused: ['planning', 'running', 'stopped', 'archived'],
  completed: ['running', 'archived'],
  stopped: ['archived'],
  failed: ['running', 'planning', 'archived', 'stopped'],
  archived: []
}
export function assertTransition(from: State, to: State) {
  if (!allowed[from].includes(to)) throw Error('当前任务状态不支持此操作')
}

export function groupState(items: HuntItem[]): HuntGroup['state'] {
  if (items.some((i) => i.state === 'evaluating')) return 'evaluating'
  if (items.some((i) => ['downloading', 'pending', 'staged'].includes(i.state))) return 'staged'
  if (items.some((i) => i.state === 'review')) return 'review'
  if (items.some((i) => ['cache_missing', 'failed'].includes(i.state))) return 'failed'
  return items.some((i) => i.state === 'imported') ? 'imported' : 'rejected'
}

export class HuntPause extends Error {
  constructor(readonly reason: string) {
    super(reason)
  }
}
