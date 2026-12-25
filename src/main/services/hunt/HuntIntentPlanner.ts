import { z } from 'zod'
import { huntPlanSchema } from '@shared/schemas/hunt'
import type { HuntTask, HuntPlan } from '@shared/types/domain'
import { isolation, parseStructured, type StructuredTurns } from '../ai/engines/StructuredEngine'

export interface HuntTurn {
  modelId: string
  workspacePath: string
  signal: AbortSignal
  beforeTurn: () => void
  effort: string
  engine: StructuredTurns
  priority: 'hunt'
}

export { isolation } from '../ai/engines/StructuredEngine'
export function readResults(text: string): unknown[] {
  try {
    return parseStructured(text, z.strictObject({ results: z.array(z.unknown()) })).results
  } catch {
    return []
  }
}

export class HuntIntentPlanner {
  async plan(task: HuntTask, turn: HuntTurn): Promise<HuntPlan> {
    const outputSchema = z.toJSONSchema(huntPlanSchema, { target: 'draft-7' })
    // Strict structured outputs require all fields. Defaults are for reading older plans only.
    for (const property of Object.values(outputSchema.properties ?? {}))
      if (typeof property === 'object' && property) delete property.default
    const response = await turn.engine.runStructuredTextTurn({
      ...turn,
      purpose: 'Plan a visual media search from the supplied data.',
      baseInstructions:
        isolation +
        ' 将需求拆为图片或视频搜索计划。默认 10 组每组 12 项，默认不排除小红书/抖音/Instagram 等平台边角水印（rejectWatermark 默认为 false，仅在用户明确要求无水印时设为 true），默认排除明显商业广告和拼图。默认不限尺寸、方向、类型。输入 mediaFilter 为 image 或 video 时必须保持不变。否则明确要求图文、图片、照片或写真图且未要求视频时设为 image，明确要求视频或短片时设为 video，两类都需要时设为 all。关键词简短具体，positiveCriteria 和 negativeCriteria 各控制在 8 条以内且简明扼要。suggestedTags 只输出 2–4 个简洁的画面风格或主体词（严禁把“点赞800+”“近半年”“高赞图文”“千赞精选”等筛选条件词写进 suggestedTags）。网页 web 仅支持直接链接。提取发布时间 publishTime（半年内 half-year，一周内 week，最近一天 day，默认 anytime），排序 sort（最火、高赞 most-liked，最新 latest，最多收藏 most-collected，默认 comprehensive），最低点赞数 minLikes（点赞高于 800 取 800，默认 0）。',
      prompt: JSON.stringify({
        request: task.prompt,
        platforms: task.platforms,
        mediaFilter: task.mediaFilter,
        targetGroups: task.config.targetGroups,
        perGroupLimit: task.config.perGroupLimit
      }),
      outputSchema
    })
    turn.signal.throwIfAborted()
    return parseStructured(response.text, huntPlanSchema)
  }
}
