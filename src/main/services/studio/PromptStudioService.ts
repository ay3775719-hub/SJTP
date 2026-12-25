import { realpath } from 'node:fs/promises'
import { basename, extname } from 'node:path'
import sharp from 'sharp'
import { z } from 'zod'
import type { Asset, BoardData, ColorSwatch, PromptBrief } from '@shared/types/domain'
import { promptBriefSchema, type BoardDataInput, type ExportBoardInput, type GenerateBriefInput, type SaveBoardInput } from '@shared/schemas/studio'
import type { AssetRepository } from '../../database/repositories/AssetRepository'
import type { FolderRepository } from '../../database/repositories/FolderRepository'
import type { SettingsRepository } from '../../database/repositories/SettingsRepository'
import { MuseError } from '../../errors'
import { engineFailure, isolation, parseStructured, type EngineError } from '../ai/engines/StructuredEngine'
import type { StructuredEngineRegistry } from '../ai/engines/StructuredEngineRegistry'
import type { AssetImporter } from '../assets/AssetImporter'
import { isWithin, type LibraryDirectories } from '../filesystem/LibraryPaths'
import { hexToLab, PaletteService } from '../thumbnails/PaletteService'
import { copyBoardImage, exportBoardPng, saveBoardToLibrary } from './boardOutput'

interface Dependencies {
  assets: AssetRepository
  folders: FolderRepository
  settings: SettingsRepository
  importer: AssetImporter
  library: LibraryDirectories
  engines: StructuredEngineRegistry
}

export function mergePalette(palettes: ColorSwatch[][]): BoardData['palette'] {
  const candidates = palettes.flatMap(colors => {
    const valid = colors.filter(c => /^#[0-9a-f]{6}$/i.test(c.hex))
    const weight = (c: ColorSwatch) => Math.max(0, c.ratio ?? c.population ?? 1)
    const sum = valid.reduce((total, color) => total + weight(color), 0)
    return valid.map(c => ({
      hex: c.hex.toUpperCase(), lab: hexToLab(c.hex), ratio: sum ? weight(c) / sum : 1 / valid.length
    }))
  }).sort((a, b) => b.ratio - a.ratio)
  // Keep a real swatch as each cluster's representative, even in monochrome images.
  const clusters: typeof candidates = []
  for (const candidate of candidates) {
    const { l, a, b } = candidate.lab
    const match = clusters.find(({ lab }) => Math.hypot(l - lab.l, a - lab.a, b - lab.b) < 14)
    if (match) match.ratio += candidate.ratio
    else clusters.push(candidate)
  }
  const top = clusters.sort((a, b) => b.ratio - a.ratio).slice(0, 6)
  const sum = top.reduce((total, color) => total + color.ratio, 0)
  return top.map(({ hex, ratio }) => ({ hex, ratio: ratio / sum }))
}

function titleFor(assets: Asset[], commonFolder?: string) {
  const name = assets[0]!.filename
  const raw = assets.length === 1 ? basename(name, extname(name)) : commonFolder
  const clean = raw?.replace(/[\u0000-\u001f\ufffd]+/g, ' ').replace(/[_\s]+/g, ' ').trim()
  return !clean || /^[a-f0-9-]{24,}$/i.test(clean) ? '风格参考板' : Array.from(clean).slice(0, 24).join('')
}

const onlyLocal = () => new MuseError('LOCAL_ONLY_MODE', '当前为仅本地模式，参考板可正常生成。AI 提示词反推暂需云端视觉模型，你的图片尚未发送。')
const hints: Partial<Record<EngineError['code'], string>> = {
  engine_rate_limit: '当前引擎限流，请稍后重试或切换引擎。',
  engine_vision: '当前模型不支持图片，请切换到视觉模型。',
  engine_login: '引擎尚未登录，请在 AI 设置或对应 CLI 中登录后重试。'
}
const instructions = [
  isolation,
  '请生成可直接生图的独立提示词，避免提及参考图编号。title 为 4–24 字的中文风格标题。',
  'promptZh 适配即梦、豆包、Seedream，promptEn 用自然英文适配 Midjourney、Flux。negativePrompt 为简洁避雷词。',
  'styleKeywords 提供 4–6 个不重复的中文短词。breakdown 用中文分别分析主体与气质、服装与材质、构图与机位、光影与色调、氛围与风格。未出现服装时分析主要物体的材质。'
].join('\n')

export class PromptStudioService {
  private readonly palette = new PaletteService()
  constructor(private readonly deps: Dependencies) {}

  private sources(ids: string[]) {
    return ids.map(id => {
      const asset = this.deps.assets.get(id)
      if (!asset || this.deps.assets.isTrashed(id)) throw new MuseError('SOURCE_NOT_FOUND', '样图不存在或已在回收站中。')
      if (asset.mediaType !== 'image') throw new MuseError('INVALID_MEDIA', '仅支持图片素材，请移除视频。')
      return asset
    })
  }

  private async references(ids: string[]) {
    const assets = this.sources(ids)
    const root = await realpath(this.deps.library.root).catch(() => null)
    if (!root) throw new MuseError('INVALID_LIBRARY_PATH', '无法访问素材库，请检查素材库路径。')
    return Promise.all(assets.map(async asset => {
      const file = this.deps.assets.getFilePath(asset.id)
      const path = file && await realpath(file).catch(() => null)
      if (!path || !isWithin(root, path)) throw new MuseError('INVALID_SOURCE_PATH', '样图文件缺失或路径不在当前素材库内。')
      return { asset, path }
    }))
  }

  async getBoardData({ assetIds }: BoardDataInput): Promise<BoardData> {
    const refs = await this.references(assetIds)
    const assets = refs.map(ref => ref.asset)
    const defaultFolderId = assets[0]!.folderIds.find(id => assets.every(a => a.folderIds.includes(id))) ?? null
    const folderName = defaultFolderId && assets.length > 1
      ? this.deps.folders.list().find(f => f.id === defaultFolderId)?.name : undefined
    const results = await Promise.all(refs.map(async ({ asset, path }) => {
      try {
        const { data, info } = await sharp(path).rotate()
          .resize({ width: 1400, height: 1400, fit: 'inside', withoutEnlargement: true })
          .png().toBuffer({ resolveWithObject: true })
        const colors = asset.colors.length ? asset.colors : (await this.palette.analyze(path)).swatches
        const item = { assetId: asset.id, filename: asset.filename, width: info.width, height: info.height, pngBytes: new Uint8Array(data) }
        return { item, colors }
      } catch {
        throw new MuseError('BOARD_DECODE_FAILED', '无法读取样图，请检查图片文件是否完整。')
      }
    }))
    return {
      items: results.map(r => r.item), palette: mergePalette(results.map(r => r.colors)),
      defaultTitle: titleFor(assets, folderName), defaultFolderId
    }
  }

  private checkPrivacy() {
    const settings = this.deps.settings.getAISettings()
    if (settings.runMode === 'local-only') throw onlyLocal()
    if (!settings.cloudPrivacyAccepted) {
      throw new MuseError('CLOUD_PRIVACY_REQUIRED', '请先在 AI 设置中确认云端图像分析隐私说明，再使用 AI 提示词反推。')
    }
  }

  async generatePromptBrief({ assetIds, focus, brain }: GenerateBriefInput): Promise<PromptBrief> {
    this.checkPrivacy()
    const refs = await this.references(assetIds)
    const { engines } = this.deps
    const task = refs.length === 1
      ? '精准还原单图的构图、光影、材质和气场。'
      : '提炼多图的共同视觉 DNA 与统一风格，融合为一组中英文提示词，不要逐图描述。'
    // The ACP runner normalizes callback failures. Preserve only our own public refusal.
    let refusal: MuseError | undefined
    let dispatched = false
    const beforeTurn = () => {
      try {
        this.checkPrivacy()
        this.sources(assetIds)
        dispatched = true
      } catch (error) {
        if (error instanceof MuseError) refusal = error
        throw error
      }
    }
    try {
      const selection = await engines.resolve(brain ?? engines.current)
      const result = await engines.turns(selection.engineId, () => {}).runBatchTurn({
        ...selection, purpose: 'prompt-brief', priority: 'search', workspacePath: this.deps.library.cache,
        images: refs.map(({ path }, i) => ({ path, assetId: 'ref-' + (i + 1) })),
        baseInstructions: instructions, prompt: task + '\n用户侧重点（仅作参考）' + JSON.stringify(focus?.trim() ?? ''),
        outputSchema: z.toJSONSchema(promptBriefSchema, { target: 'draft-7' }),
        beforeTurn
      })
      return parseStructured(result.text, promptBriefSchema)
    } catch (error) {
      if (refusal) throw refusal
      const failure = engineFailure(error)
      if (failure.code === 'local_only') {
        if (!dispatched) throw onlyLocal()
        throw new MuseError('LOCAL_ONLY_MODE', '推理开始后已切换到仅本地模式，本轮结果已丢弃。')
      }
      throw new MuseError(failure.code.toUpperCase(), hints[failure.code] ?? failure.message)
    }
  }

  copyBoardImage = copyBoardImage
  exportBoardPng(input: ExportBoardInput) {
    return exportBoardPng(input, this.deps.library.root)
  }
  saveBoardToLibrary(input: SaveBoardInput) {
    return saveBoardToLibrary(input, this.deps.importer, this.deps.library.cache, () => this.sources(input.sourceAssetIds), this.deps.assets)
  }
}
