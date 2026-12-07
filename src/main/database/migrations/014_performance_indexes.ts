export const performanceIndexesMigration = {
  version: 14,
  name: '014_performance_indexes',
  sql: `
    CREATE INDEX IF NOT EXISTS idx_assets_active_rating
      ON assets(rating, imported_at DESC) WHERE deleted_at IS NULL;
    CREATE INDEX IF NOT EXISTS idx_asset_colors_hsl
      ON asset_colors(asset_id, hue, saturation, lightness, ratio);
  `
} as const
