export const assetNotesMigration = {
  version: 15,
  name: '015_asset_notes',
  sql: "ALTER TABLE assets ADD COLUMN notes TEXT NOT NULL DEFAULT '';"
} as const
