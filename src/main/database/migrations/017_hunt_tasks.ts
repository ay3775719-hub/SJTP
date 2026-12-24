export const huntTasksMigration = {
  version: 17,
  name: '017_hunt_tasks',
  sql: `
    CREATE TABLE hunt_tasks (
      id TEXT PRIMARY KEY,
      request_key TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL,
      prompt TEXT NOT NULL,
      mode TEXT NOT NULL CHECK(mode IN ('keyword','links','current_page')),
      platforms_json TEXT NOT NULL CHECK(json_valid(platforms_json)),
      media_filter TEXT NOT NULL DEFAULT 'all' CHECK(media_filter IN ('all','image','video')),
      save_policy TEXT NOT NULL DEFAULT 'keep_group' CHECK(save_policy IN ('keep_group','smart_pick','stage_all')),
      state TEXT NOT NULL CHECK(state IN ('draft','planning','running','paused','completed','stopped','failed','archived')),
      pause_reason TEXT,
      error_message TEXT,
      plan_json TEXT CHECK(plan_json IS NULL OR json_valid(plan_json)),
      config_json TEXT NOT NULL CHECK(json_valid(config_json)),
      folder_id TEXT REFERENCES folders(id) ON DELETE SET NULL,
      create_group_subfolders INTEGER NOT NULL DEFAULT 0 CHECK(create_group_subfolders IN (0,1)),
      turn_cap INTEGER NOT NULL DEFAULT 40 CHECK(turn_cap >= 1),
      turns_used INTEGER NOT NULL DEFAULT 0 CHECK(turns_used >= 0),
      bytes_used INTEGER NOT NULL DEFAULT 0 CHECK(bytes_used >= 0),
      checkpoint_json TEXT CHECK(checkpoint_json IS NULL OR json_valid(checkpoint_json)),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE hunt_groups (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES hunt_tasks(id) ON DELETE CASCADE,
      provider TEXT NOT NULL,
      post_key TEXT NOT NULL,
      ordinal INTEGER NOT NULL,
      page_url TEXT NOT NULL,
      title TEXT NOT NULL DEFAULT '',
      author TEXT,
      note TEXT NOT NULL DEFAULT '',
      expected_count INTEGER,
      coverage TEXT NOT NULL DEFAULT 'unknown' CHECK(coverage IN ('complete','partial','unknown')),
      media_kind TEXT NOT NULL DEFAULT 'image' CHECK(media_kind IN ('image','video','mixed')),
      cover_decision TEXT CHECK(cover_decision IS NULL OR cover_decision IN ('accept','review','reject')),
      cover_reason TEXT,
      state TEXT NOT NULL CHECK(state IN ('discovered','fetching','staged','evaluating','imported','review','rejected','paused','failed')),
      error_message TEXT,
      folder_id TEXT REFERENCES folders(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(task_id,provider,post_key), UNIQUE(task_id,ordinal), UNIQUE(task_id,id)
    );
    CREATE TABLE hunt_items (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES hunt_tasks(id) ON DELETE CASCADE,
      group_id TEXT NOT NULL REFERENCES hunt_groups(id) ON DELETE CASCADE,
      role TEXT NOT NULL DEFAULT 'media' CHECK(role IN ('cover','media')),
      media_type TEXT NOT NULL DEFAULT 'image' CHECK(media_type IN ('image','video')),
      position INTEGER NOT NULL,
      media_url TEXT NOT NULL,
      poster_url TEXT,
      width INTEGER, height INTEGER, duration_ms INTEGER,
      bytes INTEGER NOT NULL DEFAULT 0,
      hash TEXT, cache_key TEXT, preview_cache_key TEXT, expires_at TEXT,
      state TEXT NOT NULL CHECK(state IN ('pending','downloading','staged','evaluating','imported','review','rejected','failed','cache_missing')),
      attempts INTEGER NOT NULL DEFAULT 0,
      decision TEXT CHECK(decision IS NULL OR decision IN ('accept','review','reject')),
      score REAL, reason TEXT,
      flags_json TEXT CHECK(flags_json IS NULL OR json_valid(flags_json)),
      analysis_json TEXT CHECK(analysis_json IS NULL OR json_valid(analysis_json)),
      asset_id TEXT REFERENCES assets(id) ON DELETE SET NULL,
      source_id TEXT REFERENCES asset_sources(id) ON DELETE SET NULL,
      error_message TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(group_id,role,position),
      FOREIGN KEY(task_id,group_id) REFERENCES hunt_groups(task_id,id) ON DELETE CASCADE
    );
    CREATE INDEX hunt_tasks_state ON hunt_tasks(state,updated_at DESC);
    -- The two ordered UNIQUE constraints already index groups and item positions.
    CREATE INDEX hunt_items_task_state ON hunt_items(task_id,state);
    CREATE INDEX hunt_items_expiry ON hunt_items(expires_at);
  `
} as const
