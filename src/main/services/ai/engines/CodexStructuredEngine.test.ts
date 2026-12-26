import { DatabaseSync } from 'node:sqlite'
import { afterEach, expect, it, vi } from 'vitest'
import { CodexStructuredEngine, type HuntCodex } from './CodexStructuredEngine'
import { StructuredEngineRegistry } from './StructuredEngineRegistry'

const efforts = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'persistent']
const models = [
  { id: 'gpt-6.3-astra', isDefault: true, supportedReasoningEfforts: efforts, defaultReasoningEffort: 'high' },
  { id: 'gpt-6.2-astra', supportedReasoningEfforts: ['low', 'medium', 'high'], defaultReasoningEffort: 'medium' },
  { id: 'broken-default', supportedReasoningEfforts: ['', 'invalid!', 'xhigh', 'high'], defaultReasoningEffort: 'max' },
  { id: 'no-effort', supportedReasoningEfforts: [], defaultReasoningEffort: 'low' }
]
const engineId = 'codex-chatgpt'
let db: DatabaseSync
afterEach(() => db?.close())

function fixture() {
  let version: string | null = null
  let changed!: () => void
  const listModels = vi.fn(async () => models)
  const codex: HuntCodex = {
    listModels, runBatchTurn: vi.fn(), runStructuredTextTurn: vi.fn(),
    getRuntimeVersion: () => version,
    onChanged(listener) { changed = listener; return () => {} }
  }
  db = new DatabaseSync(':memory:')
  db.exec('CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT, updated_at TEXT)')
  const registry = new StructuredEngineRegistry(db, codex)
  return {
    registry, listModels, engine: new CodexStructuredEngine(codex),
    update(value: string) { version = value; changed() }
  }
}

it('honors all seven advertised efforts and corrects illegal or absent defaults', async () => {
  const { registry, engine } = fixture()
  const catalog = await engine.models()
  expect(catalog[0]).toMatchObject({ efforts, defaultEffort: 'high' })
  expect(catalog[2]).toMatchObject({ efforts: ['xhigh', 'high'], defaultEffort: 'xhigh' })
  expect(catalog[3]).toMatchObject({ efforts: [], defaultEffort: '' })
  for (const effort of efforts) {
    await expect(registry.resolve({ engineId, modelId: 'auto', effort })).resolves.toEqual({
      engineId, modelId: 'gpt-6.3-astra', effort
    })
  }
})

it('normalizes saved model pairs on cold startup, omits unsupported efforts and preserves custom models', async () => {
  const { registry, listModels } = fixture()
  registry.set({ engineId, modelId: 'gpt-6.2-astra', effort: 'persistent' })
  await expect(registry.resolve(registry.current)).resolves.toMatchObject({ effort: 'medium' })
  await expect(registry.resolve({ engineId, modelId: 'no-effort', effort: 'persistent' })).resolves.toMatchObject({ effort: '' })
  await expect(registry.resolve({ engineId, modelId: 'custom', effort: 'high' })).resolves.toMatchObject({ effort: 'high' })
  expect(listModels).toHaveBeenCalledTimes(1)
})

it('does not overwrite the new catalog if a previous runtime returns a late list', async () => {
  const { registry, listModels, update } = fixture()
  update('0.166.0')
  let finish!: (value: typeof models) => void
  listModels.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  const old = registry.list(engineId)
  update('0.180.0')
  const fresh = await registry.list(engineId)
  finish([models[1]!])
  expect(await old).toEqual(fresh)
  expect((await registry.list(engineId)).models).toHaveLength(models.length)
  expect(listModels).toHaveBeenCalledTimes(2)
})

it('invalidates the six-minute model cache on first discovery and version changes only', async () => {
  const { registry, listModels, engine, update } = fixture()
  expect(engine.status().version).toBeUndefined()
  await registry.list(engineId)
  await registry.list(engineId)
  expect(listModels).toHaveBeenCalledTimes(1)
  update('0.166.0-alpha.5.1')
  expect(registry.config.statuses[engineId]).toMatchObject({ version: '0.166.0-alpha.5.1', modelsCount: 0 })
  await registry.list(engineId)
  update('0.166.0-alpha.5.1')
  await registry.list(engineId)
  expect(listModels).toHaveBeenCalledTimes(2)
  update('0.180.0-alpha.5.1')
  expect((await registry.list(engineId)).status.version).toBe('0.180.0-alpha.5.1')
  expect(listModels).toHaveBeenCalledTimes(3)
})
