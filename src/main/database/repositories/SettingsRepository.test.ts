import { DatabaseSync } from 'node:sqlite'
import { expect, it } from 'vitest'
import { SettingsRepository } from './SettingsRepository'

it('migrates only the untouched legacy default and preserves explicit local-only Ollama without a model', () => {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT)')
    const local = { runMode: 'local-only', providerId: 'ollama' } as const
    db.prepare('INSERT INTO settings(key,value) VALUES (?,?)').run('ai.settings', JSON.stringify(local))
    const settings = new SettingsRepository(db)
    expect(settings.getAISettings().providerId).toBe('codex-chatgpt')
    settings.updateAISettings({ ...local, providerConfigs: settings.getAISettings().providerConfigs })
    expect(new SettingsRepository(db).getAISettings()).toMatchObject({
      ...local, providerConfigs: { ollama: { modelId: '' } }, configured: false
    })
  } finally {
    db.close()
  }
})
