import { mkdtemp, readFile, readdir, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { expect, it, vi, type TestContext } from 'vitest'
import { boardDataSchema, generateBriefSchema, promptBriefSchema } from '@shared/schemas/studio'
import { DatabaseService } from '../../database/DatabaseService'
import { SettingsRepository } from '../../database/repositories/SettingsRepository'
import { AssetRepository } from '../../database/repositories/AssetRepository'
import { FolderRepository } from '../../database/repositories/FolderRepository'
import { ensureLibrary } from '../filesystem/LibraryPaths'
import { AssetImporter } from '../assets/AssetImporter'
import { StructuredEngineRegistry } from '../ai/engines/StructuredEngineRegistry'
import { EngineError, type BatchTurn } from '../ai/engines/StructuredEngine'
import { mergePalette, PromptStudioService } from './PromptStudioService'
import { clipboard, dialog } from 'electron'

vi.mock('electron', () => ({
  dialog: { showSaveDialog: vi.fn() }, clipboard: { writeImage: vi.fn() },
  nativeImage: { createFromBuffer: () => ({ isEmpty: () => false }) }
}))

const brief = {
  title: '柔光街景', promptZh: '逆光街头人像', promptEn: 'Backlit street portrait', negativePrompt: '过曝',
  styleKeywords: ['逆光', '街拍', '暖色', '胶片'],
  breakdown: { subject: '行人', outfitMaterial: '皮革', compositionCamera: '中景', lightingColor: '夕照', moodStyle: '温暖' }
}
const png = (width = 20) => sharp({ create: { width, height: 16, channels: 3, background: 'orange' } }).png().toBuffer()
async function fixture(t: TestContext, count = 1) {
  const root = await mkdtemp(join(tmpdir(), 'muse-studio-'))
  const library = ensureLibrary(join(root, 'library'))
  const database = new DatabaseService(library.database)
  t.onTestFinished(async () => { database.close(); await rm(root, { recursive: true, force: true, maxRetries: 4 }) })
  const db = database.db
  const settings = new SettingsRepository(db)
  settings.updateAISettings({ cloudPrivacyAccepted: true })
  const assets = new AssetRepository(db, path => path)
  const folders = new FolderRepository(db)
  const folder = folders.create('暖调街拍')
  const onImported = vi.fn()
  const importer = new AssetImporter(library, assets, onImported)
  const paths = await Promise.all(Array.from({ length: count }, async (_, i) => {
    const path = join(root, 'street' + i + '.jpg')
    await sharp({ create: { width: 1500, height: 150, channels: 3, background: ['red','blue','green','white'][i]! } })
      .jpeg().withMetadata({ orientation: 6 }).toFile(path)
    return path
  }))
  const assetIds = (await importer.import(paths, 'local', folder.id)).imported.map(a => a.id)
  expect(assetIds).toHaveLength(count)
  onImported.mockClear()
  const engines = new StructuredEngineRegistry(db, { listModels: vi.fn(), runBatchTurn: vi.fn(), runStructuredTextTurn: vi.fn() }, true)
  const service = new PromptStudioService({ assets, folders, settings, importer, engines, library })
  return { db, root, library, assets, settings, engines, service, importer, folder, assetIds, id: assetIds[0]!, onImported }
}

it('deduplicates ordered IDs, rejects oversized groups, focus, unknown fields and malformed briefs', () => {
  expect(boardDataSchema.parse({ assetIds: ['a','a','b','c','d'] }).assetIds).toEqual(['a','b','c','d'])
  for (const data of [{ assetIds: [] }, { assetIds: ['1','2','3','4','5'] }, { assetIds: ['a'], path: 'x' },
    { assetIds: ['a'], focus: 'x'.repeat(301) }]) expect(generateBriefSchema.safeParse(data).success).toBe(false)
  for (const data of [{ ...brief, title: 'a' }, { ...brief, styleKeywords: ['a'] }, { ...brief, breakdown: { ...brief.breakdown, extra: true } }])
    expect(promptBriefSchema.safeParse(data).success).toBe(false)
})

it.for([
  ['codex-chatgpt', 1], ['doubao-cli', 2], ['workbuddy-cli', 3], ['codex-chatgpt', 4]
] as const)('uses one %s turn for %i references without changing defaults', async ([engineId, count], t) => {
  const { service, engines, assetIds } = await fixture(t, count)
  const runBatchTurn = vi.fn(async (input: BatchTurn) => {
    input.beforeTurn!()
    return { modelId: input.modelId, text: JSON.stringify(brief) }
  })
  engines.register({ id: engineId, models: async () => [{ id: 'mock', name: 'Mock', efforts: ['low'], defaultEffort: 'low', visionSupport: 'direct' }], runBatchTurn, runStructuredTextTurn: vi.fn() })
  const current = engines.current
  expect(await service.generatePromptBrief({ assetIds, focus: '逆光', brain: count === 1 ? undefined : { engineId, effort: 'low', modelId: 'auto' } })).toEqual(brief)
  expect(engines.current).toEqual(current)
  expect(runBatchTurn).toHaveBeenCalledTimes(1)
  const turn = runBatchTurn.mock.calls[0]![0]
  expect(turn).toMatchObject({ purpose: 'prompt-brief', modelId: 'mock' })
  expect(turn.images).toHaveLength(count)
  expect(turn.prompt).toContain('逆光')
  expect(turn.prompt).toContain(count === 1 ? '还原' : '共同')
  expect(turn.prompt).not.toContain('street')
})

it('checks consent before resolving, while queued and at dispatch, without sending any images', async t => {
  const { settings, service, engines, assetIds } = await fixture(t)
  const sent = vi.fn()
  const brain = { engineId: 'doubao-cli', modelId: 'mock', effort: 'low' } as const
  engines.register({ id: brain.engineId, models: vi.fn(), runStructuredTextTurn: vi.fn(),
    runBatchTurn: async input => { input.beforeTurn!(); return sent() } })
  const resolve = vi.spyOn(engines, 'resolve')
  for (const [patch, code] of [[{ runMode: 'local-only' }, 'LOCAL_ONLY_MODE'], [{ cloudPrivacyAccepted: false }, 'CLOUD_PRIVACY_REQUIRED']] as const) {
    settings.updateAISettings(patch)
    resolve.mockClear()
    await expect(service.generatePromptBrief({ assetIds, brain })).rejects.toMatchObject({ code })
    expect(resolve).not.toHaveBeenCalled()
    settings.updateAISettings({ runMode: 'cloud-only', cloudPrivacyAccepted: true })
    let release!: () => void
    const hold = new Promise<void>(resolve => { release = resolve })
    const busy = engines.scheduler.schedule('hunt', () => hold, { engineId: brain.engineId })
    const queued = service.generatePromptBrief({ assetIds, brain })
    await vi.waitFor(() => expect(engines.scheduler.status().queued).toBe(1))
    settings.updateAISettings(patch)
    release()
    await busy
    await expect(queued).rejects.toMatchObject({ code })
    settings.updateAISettings({ runMode: 'cloud-only', cloudPrivacyAccepted: true })
  }
  expect(sent).not.toHaveBeenCalled()
})

it('keeps the consent diagnostic when a CLI normalizes a dispatch refusal', async t => {
  const { settings, service, engines, assetIds } = await fixture(t)
  const sent = vi.fn()
  engines.register({
    id: 'doubao-cli', models: vi.fn(), runStructuredTextTurn: vi.fn(),
    runBatchTurn: async input => {
      settings.updateAISettings({ cloudPrivacyAccepted: false })
      try { input.beforeTurn!() } catch { throw new EngineError('engine_invalid') }
      return sent()
    }
  })
  await expect(service.generatePromptBrief({
    assetIds, brain: { engineId: 'doubao-cli', modelId: 'mock', effort: 'low' }
  })).rejects.toMatchObject({ code: 'CLOUD_PRIVACY_REQUIRED' })
  expect(sent).not.toHaveBeenCalled()
})

it('sanitizes provider errors and rejects bad output without retrying', async t => {
  const { service, engines, assetIds } = await fixture(t)
  const run = vi.fn()
  engines.register({ id: 'codex-chatgpt', models: vi.fn(), runStructuredTextTurn: vi.fn(), runBatchTurn: run })
  const generate = () => service.generatePromptBrief({ assetIds, brain: { engineId: 'codex-chatgpt', modelId: 'mock', effort: '' } })
  for (const [code, message] of [['engine_login','登录'], ['engine_quota','额度'], ['engine_rate_limit','限流'], ['engine_vision','视觉'], ['engine_missing','CLI']] as const) {
    run.mockRejectedValueOnce(new EngineError(code))
    await expect(generate()).rejects.toMatchObject({ name: 'MuseError', message: expect.stringContaining(message) })
  }
  run.mockRejectedValueOnce(Error('SECRET'))
  await expect(generate()).rejects.toMatchObject({ name: 'MuseError', message: expect.not.stringContaining('SECRET') })
  run.mockResolvedValueOnce({ modelId: 'mock', text: '{"secret":"SECRET"}' })
  await expect(generate()).rejects.toThrow(/结构化/)
  expect(run).toHaveBeenCalledTimes(7)
})

it('normalizes each picture equally before Lab merging, keeping the strongest distinct colors', () => {
  const colors = mergePalette([
    [{ hex: '#FF0000', ratio: .04 }, { hex: '#0000FF', ratio: .06 }],
    ['#FE0101','#00FF00','#FFFFFF','#000000','#FFFF00','#00FFFF','#FF00FF'].map(hex => ({ hex, ratio: 1 }))
  ])
  expect(colors).toHaveLength(6)
  expect(colors[0]!.hex).toBe('#0000FF')
  expect(colors[1]!.hex).toBe('#FF0000')
  expect(colors[1]!.ratio / colors[0]!.ratio).toBeCloseTo((.2 + .5/7) / .3)
  expect(colors.map(c => c.hex)).not.toContain('#FE0101')
})

it('uses real fallback colors, rotates, downsizes and strips metadata in local-only mode', async t => {
  const { db, service, settings, folder, id, assetIds } = await fixture(t, 2)
  settings.updateAISettings({ runMode: 'local-only' })
  db.prepare('DELETE FROM asset_colors WHERE asset_id=?').run(id)
  const board = await service.getBoardData({ assetIds })
  expect(board).toMatchObject({ defaultTitle: folder.name, defaultFolderId: folder.id })
  expect(board.palette).toHaveLength(2)
  expect(board.palette[0]!.ratio).toBeCloseTo(.5)
  const meta = await sharp(board.items[0]!.pngBytes).metadata()
  expect(meta).toMatchObject({ format: 'png', width: 140, height: 1400 })
  expect(meta.exif).toBeUndefined()
  expect((await service.getBoardData({ assetIds: [id] })).defaultTitle).toBe('street0')
})

it('refuses missing, trashed, video and escaped references', async t => {
  const { service, assets, db, root, id, assetIds } = await fixture(t)
  await expect(service.getBoardData({ assetIds: ['missing'] })).rejects.toThrow(/不存在|找不到/)
  db.prepare('UPDATE assets SET path=? WHERE id=?').run(join(root,'street0.jpg'), id)
  await expect(service.getBoardData({ assetIds })).rejects.toThrow(/路径/)
  db.prepare("UPDATE assets SET mime_type='video/mp4' WHERE id=?").run(id)
  await expect(service.getBoardData({ assetIds })).rejects.toThrow(/图片/)
  assets.softDelete([id])
  await expect(service.getBoardData({ assetIds })).rejects.toThrow(/回收站/)
})

it('preserves whitespace atomically and rejects overflow, missing and trashed assets', async t => {
  const { assets, id } = await fixture(t)
  const original = '  手写\n原稿\n '
  assets.setNotes(id, original)
  expect(assets.appendNotes(id, '新内容').notes).toBe(original + '\n\n新内容')
  expect(() => assets.appendNotes(id, 'x'.repeat(4000))).toThrow(/4000/)
  expect(assets.get(id)?.notes).toBe(original + '\n\n新内容')
  assets.softDelete([id])
  expect(() => assets.appendNotes(id, 'x')).toThrow(/回收站/)
  expect(() => assets.appendNotes('missing', 'x')).toThrow()
})

it('validates the complete PNG before any output and blocks library paths including junctions', async t => {
  const { service, library, root, assetIds } = await fixture(t)
  const pngBytes = new Uint8Array(await png())
  for (const invalid of [Buffer.from('fake'), pngBytes.subarray(0,40), await png(4097), Buffer.alloc(24*1024*1024+1)]) {
    const pngBytes = new Uint8Array(invalid)
    await expect(service.copyBoardImage({ pngBytes })).rejects.toThrow(/PNG/)
    await expect(service.exportBoardPng({ pngBytes, defaultFilename: 'x' })).rejects.toThrow(/PNG/)
    await expect(service.saveBoardToLibrary({ pngBytes, sourceAssetIds: assetIds, title: 'x' })).rejects.toThrow(/PNG/)
  }
  expect(dialog.showSaveDialog).not.toHaveBeenCalled()
  expect(clipboard.writeImage).not.toHaveBeenCalled()
  await service.copyBoardImage({ pngBytes })
  expect(clipboard.writeImage).toHaveBeenCalledTimes(1)
  const alias = join(root,'alias')
  await symlink(library.originals, alias, 'junction')
  const save = () => service.exportBoardPng({ pngBytes, defaultFilename: 'x:?/y.png' })
  for (const dir of [library.root, library.originals, alias]) {
    vi.mocked(dialog.showSaveDialog).mockResolvedValueOnce({ canceled: false, filePath: join(dir, 'x.png') })
    await expect(save()).rejects.toThrow(/保存到 Muse/)
  }
  const filePath = join(root,'out.png')
  vi.mocked(dialog.showSaveDialog).mockResolvedValueOnce({ canceled: false, filePath })
  expect(await save()).toEqual({ canceled: false, filePath })
  expect(await readFile(filePath)).toEqual(Buffer.from(pngBytes))
})

it('cleans staging, skips auto analysis, reuses active boards and never restores trash', async t => {
  const { service, folder, importer, onImported, library, assetIds, assets } = await fixture(t)
  const spy = vi.spyOn(importer,'import')
  const data = { title: '街景', notes: '提示词', folderId: folder.id, pngBytes: new Uint8Array(await png()), sourceAssetIds: assetIds }
  const created = await service.saveBoardToLibrary(data)
  expect(created).toMatchObject({ filename: '街景.png', notes: '提示词', folderIds: [folder.id] })
  expect(spy.mock.calls[0]![3]).toMatchObject({ skipAutoAiAnalyze: true, reuseExisting: true, beforeCommit: expect.any(Function) })
  expect(onImported).toHaveBeenCalledWith([created.id], { skipAutoAiAnalyze: true })
  expect((await service.saveBoardToLibrary(data)).id).toBe(created.id)
  assets.softDelete([created.id])
  await expect(service.saveBoardToLibrary(data)).rejects.toThrow(/回收站/)
  expect(assets.isTrashed(created.id)).toBe(true)
  assets.softDelete(assetIds)
  await expect(service.saveBoardToLibrary(data)).rejects.toThrow(/回收站/)
  expect(onImported).toHaveBeenCalledTimes(1)
  expect((await readdir(library.cache)).filter(x => x.startsWith('moodboard-'))).toEqual([])
})
