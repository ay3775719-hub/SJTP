import { z } from 'zod'
import { huntPostSchema, huntUrl } from '@shared/schemas/hunt'
import type { CollectorStatus, HuntPlan, HuntPlatform, HuntSubmission } from '@shared/types/domain'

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
// When provided, staged entries correspond to items in submission order, before any sorting.
export type FetchedPost = HuntSubmission & { staged?: StagedMedia[] }
export type HuntSearch = HuntContext & { provider: HuntPlatform; keyword: string; limit: number } & Partial<
    Pick<HuntPlan, 'publishTime' | 'sort' | 'mediaFilter' | 'minLikes'>
  >
export type HuntDetailRequest = HuntContext & {
  provider: HuntPlatform
  pageUrl: string
  limit: number
  mediaFilter?: HuntPlan['mediaFilter']
}

export class MediaFiltered extends Error {
  constructor(readonly filter: 'image' | 'video') {
    super(filter === 'image' ? '该作品仅含视频，已按仅图片过滤' : '该作品仅含图片，已按仅视频过滤')
  }
}

export interface HuntProvider {
  checkHealth?(forceRefresh?: boolean): Promise<CollectorStatus>
  readonly capabilities: { available: boolean }
  discoverByKeyword(input: HuntSearch): Promise<HuntDiscovery[] | Challenge>
  fetchGroupByUrl(input: HuntDetailRequest): Promise<FetchedPost | Challenge>
  checkAuthStatus(input: HuntContext): Promise<{ paused: false } | Challenge>
  dispose(taskId: string): Promise<void>
}

// Discovery IDs and canonical page IDs can differ between collectors.
export function postKeysFor(post: Pick<HuntDiscovery, 'provider' | 'postKey' | 'pageUrl'>) {
  const keys = new Set([post.provider + ':' + post.postKey])
  if (URL.canParse(post.pageUrl)) keys.add(platformForUrl(post.pageUrl) + ':' + postKeyForUrl(post.pageUrl))
  return keys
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
