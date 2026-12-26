export const libraryBackupsMigration = {
  version: 18,
  name: '018_library_backups',
  sql: `
    CREATE TABLE backup_targets (
      id TEXT PRIMARY KEY,
      source_library_id TEXT NOT NULL,
      chain_id TEXT NOT NULL,
      target_key TEXT NOT NULL UNIQUE,
      display_name TEXT NOT NULL,
      last_known_path TEXT NOT NULL,
      last_backup_id TEXT,
      last_backup_mode TEXT CHECK (last_backup_mode IN ('full','incremental','reference')),
      last_backup_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE backup_runs (
      id TEXT PRIMARY KEY,
      target_id TEXT NOT NULL REFERENCES backup_targets(id) ON DELETE CASCADE,
      parent_backup_id TEXT,
      chain_id TEXT NOT NULL,
      mode TEXT NOT NULL CHECK (mode IN ('full','incremental','reference')),
      package_path TEXT NOT NULL,
      asset_count INTEGER NOT NULL DEFAULT 0,
      missing_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      completed_at TEXT NOT NULL
    );
    CREATE TABLE backup_items (
      backup_id TEXT NOT NULL REFERENCES backup_runs(id) ON DELETE CASCADE,
      asset_id TEXT NOT NULL,
      hash TEXT NOT NULL,
      PRIMARY KEY (backup_id, asset_id)
    );
    CREATE INDEX idx_backup_runs_target ON backup_runs(target_id, completed_at DESC);
    CREATE INDEX idx_backup_items_hash ON backup_items(hash);
    CREATE INDEX idx_backup_items_backup_hash ON backup_items(backup_id, hash);
  `
} as const
