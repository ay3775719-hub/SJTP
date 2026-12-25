import { z } from 'zod'
import type { HuntPlan } from '@shared/types/domain'
import { isolation, readResults, type HuntTurn } from './HuntIntentPlanner'

export const coverResultSchema = z.strictObject({
  groupId: z.string(),
  decision: z.enum(['accept', 'review', 'reject']),
  score: z.number().min(0).max(1),
  reason: z.string().max(500)
})

export class HuntCoverClassifier {
  async classify(images: { assetId: string; path: string }[], plan: HuntPlan, turn: HuntTurn) {
    const response = await turn.engine.runBatchTurn({
      ...turn,
      images,
      imageDetail: 'auto',
      purpose: 'hunt-cover',
      baseInstructions:
        isolation +
        ' 若 plan.styleBrief 非空，必须以其中描述的参考样图视觉调性为核心审美标尺评分和筛选。' +
        ' 按主题筛选帖子封面。每个 assetId 原样作为 groupId，疑似或看不清时 review，明确不相关才 reject。分数 0–1，理由用中文。',
      prompt: JSON.stringify({ plan }),
      outputSchema: z.toJSONSchema(z.strictObject({ results: z.array(coverResultSchema) }), { target: 'draft-7' })
    })
    turn.signal.throwIfAborted()
    const results = readResults(response.text).flatMap((row) => {
      const parsed = coverResultSchema.safeParse(row)
      return parsed.success ? [parsed.data] : []
    })
    return images.map(({ assetId }) => {
      const found = results.filter((r) => r.groupId === assetId)
      return found.length === 1
        ? found[0]!
        : { groupId: assetId, decision: 'review' as const, score: 0, reason: '封面结果缺失或重复' }
    })
  }
}
