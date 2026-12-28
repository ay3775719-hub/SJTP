import type { HuntTask } from './types/domain'

// Use the hydrated task: SQLite also stores single_best as stage_all.
export function manualReviewOnly(task: HuntTask): boolean {
  return task.savePolicy === 'stage_all' && task.config.skipEvaluation === true
}
