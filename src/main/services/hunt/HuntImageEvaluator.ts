import { z } from 'zod'
import { aiAnalysisResultSchema } from '@shared/schemas/ai'
import type { HuntPlan } from '@shared/types/domain'
import { MUSE_ANALYSIS_JSON_SCHEMA } from '../ai/MuseAnalysisContract'
import { isolation, readResults, type HuntTurn } from './HuntIntentPlanner'

export const huntEvaluationSchema = z.strictObject({
  itemId: z.string(),
  decision: z.enum(['accept', 'review', 'reject']),
  matchScore: z.number().min(0).max(1),
  reasons: z.array(z.string().max(300)).max(10),
  flags: z.strictObject({
    watermark: z.boolean(),
    collage: z.boolean(),
    advertisement: z.boolean(),
    textPoster: z.boolean()
  }),
  analysis: aiAnalysisResultSchema
})

export class HuntImageEvaluator {
  async evaluate(images: { assetId: string; path: string }[], plan: HuntPlan, turn: HuntTurn) {
    const count = images.length
    if (!count || count > 8) throw Error('每批支持 1–8 项')
    const schema = z.toJSONSchema(huntEvaluationSchema, { target: 'draft-7' })
    const response = await turn.engine.runBatchTurn({
      ...turn,
      images,
      imageDetail: 'auto',
      purpose: 'hunt-evaluate',
      baseInstructions:
        isolation +
        ' 若 plan.styleBrief 非空，必须以其中描述的参考样图视觉调性为核心审美标尺评分和筛选。' +
        ' 每张图或视频封面按主题精筛，原样复制 assetId 至 itemId。分数 0–1，小红书、抖音、Instagram 等平台自带的边角水印或作者 ID 水印一律不算水印，不要标记 watermark；仅覆盖主体的满屏斜纹水印或大面积遮挡水印才标记 watermark。明显商业促销广告、多图拼接和纯文字海报分别标记 advertisement、collage、textPoster。不确定用 review。同步生成 Muse 索引，主对象、场景、风格各一个，中文短描述。视频只判断可见封面。',
      prompt: JSON.stringify({ plan }),
      outputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['results'],
        properties: {
          results: {
            type: 'array',
            minItems: count,
            maxItems: count,
            items: { ...schema, properties: { ...schema.properties, analysis: MUSE_ANALYSIS_JSON_SCHEMA } }
          }
        }
      }
    })
    turn.signal.throwIfAborted()
    const results = readResults(response.text).flatMap((row) => {
      const parsed = huntEvaluationSchema.safeParse(row)
      return parsed.success ? [parsed.data] : []
    })
    const decisions = images.map(({ assetId }) => {
      const found = results.filter((r) => r.itemId === assetId)
      return found.length === 1
        ? found[0]!
        : {
            itemId: assetId,
            decision: 'review' as const,
            matchScore: 0,
            reasons: ['精筛结果缺失或重复，请人工确认'],
            flags: null,
            analysis: null
          }
    })
    return { results: decisions, modelId: response.modelId }
  }
}
