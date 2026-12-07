export const assetMediaDurationMigration = {
  version: 16,
  name: '016_asset_media_duration',
  sql: 'ALTER TABLE assets ADD COLUMN duration_ms INTEGER;'
} as const
