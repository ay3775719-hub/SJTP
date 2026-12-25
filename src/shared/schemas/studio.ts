import { z } from 'zod'
import { engineSelectionSchema } from './hunt'
import { idSchema } from './ipc'

const assetIds = z.array(idSchema).transform(ids => [...new Set(ids)]).pipe(z.array(idSchema).min(1).max(4))
export const boardDataSchema = z.strictObject({ assetIds })
export const generateBriefSchema = boardDataSchema.extend({
  focus: z.string().max(300).optional(),
  brain: engineSelectionSchema.optional()
})

const dimension = z.string().trim().min(1).max(500)
export const promptBriefSchema = z.strictObject({
  title: z.string().trim().min(4).max(24),
  promptZh: z.string().trim().min(1).max(3000),
  promptEn: z.string().trim().min(1).max(3000),
  negativePrompt: z.string().trim().min(1).max(800),
  styleKeywords: z.array(z.string().trim().min(1).max(16)).min(4).max(6),
  breakdown: z.strictObject({
    subject: dimension, outfitMaterial: dimension, compositionCamera: dimension,
    lightingColor: dimension, moodStyle: dimension
  })
})

export const MAX_BOARD_BYTES = 24 * 1024 * 1024
const pngBytes = z.instanceof(Uint8Array).refine(bytes => bytes.byteLength > 0 && bytes.byteLength <= MAX_BOARD_BYTES)
export const copyBoardSchema = z.strictObject({ pngBytes })
export const exportBoardSchema = copyBoardSchema.extend({ defaultFilename: z.string().max(255) })
export const saveBoardSchema = copyBoardSchema.extend({
  title: z.string().trim().min(1).max(120),
  notes: z.string().max(4000).optional(),
  folderId: idSchema.nullable().optional(),
  sourceAssetIds: assetIds
})
export const appendNotesSchema = z.strictObject({
  id: idSchema, text: z.string().min(1).refine(value => !!value.trim())
})

export type BoardDataInput = z.infer<typeof boardDataSchema>
export type GenerateBriefInput = z.infer<typeof generateBriefSchema>
export type PromptBrief = z.infer<typeof promptBriefSchema>
export type CopyBoardInput = z.infer<typeof copyBoardSchema>
export type ExportBoardInput = z.infer<typeof exportBoardSchema>
export type SaveBoardInput = z.infer<typeof saveBoardSchema>
