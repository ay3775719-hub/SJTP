import { z } from 'zod'
import { idSchema } from './ipc'

export const collectorIdSchema = z.enum(['ego-browser', 'opencli'])
export type CollectorId = z.infer<typeof collectorIdSchema>
export const collectorNames = { 'ego-browser': 'ego-browser', opencli: 'OpenCLI' } as const
export const defaultCollector: CollectorId = 'ego-browser'
export const engineNames = { 'codex-chatgpt': 'Codex', 'doubao-cli': '豆包', 'workbuddy-cli': 'WorkBuddy' } as const
export const engineIdSchema = z.enum(['codex-chatgpt', 'doubao-cli', 'workbuddy-cli'])
export const modelIdSchema = z
  .string()
  .trim()
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._:/+-]{0,127}$/)
export const effortSchema = z.string().regex(/^(?:[a-z][a-z0-9_-]{0,23})?$/)
export const engineSelectionSchema = z.strictObject({
  engineId: engineIdSchema,
  modelId: modelIdSchema,
  effort: effortSchema
})
export const engineListSchema = z.strictObject({ engineId: engineIdSchema, forceRefresh: z.boolean().optional() })
export type EngineId = z.infer<typeof engineIdSchema>
export type EngineSelection = z.infer<typeof engineSelectionSchema>
export const defaultBrain: EngineSelection = { engineId: 'codex-chatgpt', modelId: 'auto', effort: 'low' }
export function defaultEngineSelection(engineId: EngineId): EngineSelection {
  if (engineId === defaultBrain.engineId) return defaultBrain
  return { engineId, modelId: 'auto', effort: engineId === 'workbuddy-cli' ? '' : 'medium' }
}

export const huntUrl = z
  .string()
  .max(8192)
  .url()
  .refine((value) => {
    try {
      const url = new URL(value)
      return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password
    } catch {
      return false
    }
  }, '仅支持不含凭据的 HTTP(S) 地址')
export const platformSchema = z.enum(['xiaohongshu', 'douyin', 'instagram', 'web'])
const platforms = z.array(platformSchema).min(1).max(4)
const mediaFilter = z.enum(['all', 'image', 'video'])
const savePolicy = z.enum(['keep_group', 'single_best', 'smart_pick', 'stage_all'])
const limit = (max: number) => z.number().int().min(1).max(max)
const criteria = z.array(z.string().trim().min(1).max(300)).max(40)
const referenceAssetIds = z.array(idSchema).max(4)
const styleBrief = z.string().trim().max(500)
export const huntReferenceAssetSchema = z.strictObject({
  id: idSchema,
  filename: z.string(),
  mediaType: z.enum(['image', 'video']).optional(),
  thumbnailUrl: z.string(),
  folderIds: z.array(idSchema)
})
export const huntPickReferenceAssetsSchema = z.strictObject({
  folderId: idSchema.optional(),
  assetIds: referenceAssetIds.optional(),
  limit: limit(4).default(4)
}).refine((v) => Boolean(v.folderId || v.assetIds?.length), '请选择参考文件夹或参考图')
export type HuntReferenceAsset = z.infer<typeof huntReferenceAssetSchema>
export type HuntPickReferenceAssetsInput = z.input<typeof huntPickReferenceAssetsSchema>
const filters = {
  minLongEdge: z.number().int().min(0).max(100000),
  orientation: z.enum(['any', 'portrait', 'landscape', 'square']),
  rejectWatermark: z.boolean(),
  rejectCollage: z.boolean(),
  rejectAd: z.boolean(),
  rejectTextPoster: z.boolean()
}
const searchFilters = {
  publishTime: z.enum(['anytime', 'day', 'week', 'half-year']),
  sort: z.enum(['comprehensive', 'latest', 'most-liked', 'most-collected']),
  minLikes: z.number().int().min(0).max(100_000_000)
}
export const huntPlanSchema = z.strictObject({
  styleBrief: styleBrief.default(''),
  publishTime: searchFilters.publishTime.default('anytime'),
  sort: searchFilters.sort.default('comprehensive'),
  minLikes: searchFilters.minLikes.default(0),
  searchKeywords: z.array(z.string().trim().min(1).max(120)).max(10),
  platforms,
  mediaFilter,
  targetGroups: limit(30),
  perGroupLimit: limit(30),
  ...filters,
  positiveCriteria: criteria,
  negativeCriteria: criteria,
  suggestedFolderName: z.string().max(120),
  suggestedTags: z.array(z.string().trim().min(1).max(60)).max(20)
})
export type HuntPlan = z.infer<typeof huntPlanSchema>
export function defaultPlan(prompt: string): HuntPlan {
  return {
    styleBrief: '',
    publishTime: 'anytime',
    sort: 'comprehensive',
    minLikes: 0,
    searchKeywords: prompt ? [prompt.slice(0, 120)] : [],
    platforms: ['xiaohongshu', 'douyin', 'instagram'],
    mediaFilter: 'all',
    targetGroups: 10,
    perGroupLimit: 12,
    minLongEdge: 0,
    orientation: 'any',
    rejectWatermark: false,
    rejectCollage: true,
    rejectAd: true,
    rejectTextPoster: false,
    positiveCriteria: [],
    negativeCriteria: [],
    suggestedFolderName: '',
    suggestedTags: []
  }
}
export const huntConfigPatch = z
  .strictObject({
    styleBrief,
    referenceAssetIds,
    referenceFolderId: idSchema.nullable(),
    ...searchFilters,
    brain: engineSelectionSchema,
    skipEvaluation: z.boolean(),
    writeAiTags: z.boolean(),
    dedupeAcrossTasks: z.boolean(),
    localPrefilter: z.boolean(),
    batchSize: limit(8),
    concurrency: limit(3),
    targetGroups: limit(30),
    perGroupLimit: limit(30),
    maxTotalItems: limit(300),
    turnCap: limit(100),
    autoRun: z.boolean(),
    mediaFilter,
    savePolicy,
    ...filters,
    presetTags: z.array(z.string().trim().min(1).max(60)).max(20),
    searchKeywords: huntPlanSchema.shape.searchKeywords.min(1),
    positiveCriteria: criteria,
    negativeCriteria: criteria,
    folderId: idSchema.nullable(),
    createGroupSubfolders: z.boolean()
  })
  .partial()
const defaults = defaultPlan('')
export const huntInputSchema = huntConfigPatch
  .extend({
    referenceAssetIds: referenceAssetIds.default([]),
    referenceFolderId: idSchema.nullable().default(null),
    skipEvaluation: z.boolean().default(false),
    writeAiTags: z.boolean().default(false),
    dedupeAcrossTasks: z.boolean().default(true),
    localPrefilter: z.boolean().default(true),
    collector: collectorIdSchema.optional(),
    requestKey: idSchema.optional(),
    title: z.string().trim().max(500).optional(),
    prompt: z.string().trim().max(5000).default(''),
    mode: z.enum(['keyword', 'links', 'current_page']).optional(),
    links: z.array(huntUrl).max(30).default([]),
    platforms: platforms.optional(),
    batchSize: limit(8).default(8),
    concurrency: limit(3).default(2),
    targetGroups: limit(30).default(10),
    perGroupLimit: limit(30).default(12),
    maxTotalItems: limit(300).default(120),
    turnCap: limit(100).default(40),
    autoRun: z.boolean().default(true),
    mediaFilter: mediaFilter.default('all'),
    savePolicy: savePolicy.default('keep_group'),
    createGroupSubfolders: z.boolean().default(false)
  })
  .refine(
    (v) => v.mode === 'current_page' || (v.mode === 'links' ? v.links.length > 0 :
      Boolean(v.prompt || v.links.length || v.referenceAssetIds.length || v.referenceFolderId)),
    '请输入找图要求、参考图或作品链接'
  )
// IPC must preserve an omitted platform list until the task's collector is known.
export const huntCreateSchema = huntInputSchema.safeExtend({ platforms: platforms.default(defaults.platforms) })
export const huntStartSchema = z.union([huntInputSchema, z.strictObject({ taskId: idSchema })])
export const huntDeleteGroupSchema = z.strictObject({ groupId: idSchema, trashAssets: z.boolean().default(false) })
export type HuntDeleteGroupInput = z.input<typeof huntDeleteGroupSchema>
export const huntGroupFolderSchema = z.strictObject({
  groupId: idSchema,
  mode: z.enum(['inherit', 'none', 'folder']),
  folderId: idSchema.optional()
}).refine((input) => input.mode !== 'folder' || !!input.folderId, {
  path: ['folderId'], message: '请选择目标文件夹'
})
export type HuntGroupFolderInput = Omit<z.infer<typeof huntGroupFolderSchema>, 'groupId'>
export const huntUpdateSchema = z.strictObject({ taskId: idSchema, patch: huntConfigPatch })
export const huntItemIds = z.array(idSchema).min(1).max(300)
export const huntMediaSchema = z.strictObject({
  position: z.number().int().min(0).max(10000),
  mediaUrl: huntUrl,
  mediaType: z.enum(['image', 'video']),
  posterUrl: huntUrl.optional(),
  width: limit(200000).optional(),
  height: limit(200000).optional()
})
export const huntPostSchema = z.object({
  provider: platformSchema,
  postKey: z.string().trim().min(1).max(8192),
  pageUrl: huntUrl,
  title: z.string().max(500),
  author: z.string().max(200).optional(),
  note: z.string().max(5000).optional(),
  expectedCount: limit(10000).optional(),
  coverage: z.enum(['complete', 'partial', 'unknown'])
})
export const huntGroupSchema = huntPostSchema
  .extend({
    taskId: idSchema.optional(),
    items: z.array(huntMediaSchema).min(1).max(30)
  })
  .strict()
  .refine((g) => new Set(g.items.map((i) => i.position)).size === g.items.length, '组内媒体位置重复')
export type HuntConfig = z.output<typeof huntCreateSchema>
export type HuntInput = z.input<typeof huntCreateSchema>
export type HuntPatch = z.infer<typeof huntConfigPatch>
export type HuntSubmission = z.infer<typeof huntGroupSchema>
export type HuntMedia = z.infer<typeof huntMediaSchema>
