import { z } from 'zod'
import { huntPostSchema, huntUrl } from '@shared/schemas/hunt'
import type { CollectorStatus, HuntPlatform, HuntSubmission } from '@shared/types/domain'

export const discoverySchema = huntPostSchema.extend({
  collections: z.number().int().nonnegative().optional(),
  likes: z.number().int().nonnegative().optional(),
  publishedAt: z.string().max(80).optional(),
  coverUrl: huntUrl.optional(),
  mediaKind: z.enum(['image', 'video', 'mixed']).optional()
})
export type HuntDiscovery = z.infer<typeof discoverySchema>
export type Challenge = { paused: true; reason: 'auth_or_captcha'; spaceName: string; pageUrl: string }
export interface HuntContext {
  taskId: string
  spaceName?: string
  signal: AbortSignal
}
// Local batches are decoded into the normal cache before publication. No paths cross IPC.
export type StagedMedia = Awaited<ReturnType<import('../HuntStagingService').HuntStagingService['stageLocalFile']>>
export type FetchedPost = HuntSubmission & { staged?: StagedMedia[] }
export type HuntSearch = HuntContext & { provider: HuntPlatform; keyword: string; limit: number } & Partial<
    Pick<import('@shared/types/domain').HuntPlan, 'publishTime' | 'sort' | 'mediaFilter' | 'minLikes'>
  >
export interface HuntProvider {
  checkHealth?(forceRefresh?: boolean): Promise<CollectorStatus>
  readonly capabilities: { available: boolean }
  discoverByKeyword(input: HuntSearch): Promise<HuntDiscovery[] | Challenge>
  fetchGroupByUrl(
    input: HuntContext & { provider: HuntPlatform; pageUrl: string; limit: number }
  ): Promise<FetchedPost | Challenge>
  checkAuthStatus(input: HuntContext): Promise<{ paused: false } | Challenge>
  dispose(taskId: string): Promise<void>
}

export function platformForUrl(value: string): HuntPlatform {
  const host = new URL(value).hostname
  if (/(^|\.)(xiaohongshu\.com|xhslink\.com)$/.test(host)) return 'xiaohongshu'
  if (/(^|\.)douyin\.com$/.test(host)) return 'douyin'
  if (/(^|\.)instagram\.com$/.test(host)) return 'instagram'
  return 'web'
}
export function postKeyForUrl(value: string) {
  const url = new URL(value)
  if (platformForUrl(value) === 'web') {
    url.hash = ''
    return url.href
  }
  return (
    url.pathname.match(/\/(?:explore|search_result|discovery\/item|video|note|p|reels?)\/([\w-]+)/)?.[1] ??
    url.searchParams.get('modal_id') ??
    url.href
  )
}
