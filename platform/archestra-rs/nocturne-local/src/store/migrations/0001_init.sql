-- The local app's Nocturne tables. Names and meanings follow the cloud's
-- `nocturne_*` tables (backend/src/database/schemas/nocturne-*.ts); columns that
-- exist only for many people or organizations are left out, and
-- `tests/fixtures/sqlite-schema.allowlist.json` names every difference.
-- Ids are UUID text, times ISO 8601 UTC text, JSON columns hold JSON text.
-- Migrations only add: a newer database opened by an older program still reads.

CREATE TABLE nocturne_runs (
  id TEXT NOT NULL PRIMARY KEY,
  seq INTEGER NOT NULL UNIQUE,
  started_by_user_id TEXT,
  pipeline_version TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',
  error TEXT,
  sessions_limit INTEGER,
  sessions INTEGER,
  sessions_mined INTEGER NOT NULL DEFAULT 0,
  stage TEXT,
  calls_done INTEGER NOT NULL DEFAULT 0,
  sessions_succeeded INTEGER,
  sessions_skipped INTEGER,
  sessions_failed INTEGER,
  stage_tokens TEXT,
  -- What the run's model calls cost at list prices; null when no price was known.
  cost_usd REAL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX nocturne_runs_started_at_idx ON nocturne_runs (started_at);

CREATE TABLE nocturne_records (
  id TEXT NOT NULL PRIMARY KEY,
  user_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  repo TEXT NOT NULL,
  project TEXT NOT NULL,
  day TEXT NOT NULL,
  title TEXT NOT NULL,
  prompts_reviewed INTEGER NOT NULL,
  miner_version TEXT NOT NULL,
  tasks TEXT NOT NULL DEFAULT '[]',
  problems TEXT NOT NULL DEFAULT '[]',
  friction INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX nocturne_records_user_session_uidx ON nocturne_records (user_id, session_id);
CREATE INDEX nocturne_records_day_idx ON nocturne_records (day);

CREATE TABLE nocturne_tombstones (
  user_id TEXT NOT NULL,
  piece_key TEXT NOT NULL,
  reason TEXT NOT NULL,
  prompt_hashes TEXT,
  direct INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  PRIMARY KEY (user_id, piece_key)
);

CREATE TABLE nocturne_insights (
  id TEXT NOT NULL PRIMARY KEY,
  what TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('problem', 'chore')),
  description TEXT NOT NULL DEFAULT '',
  quotes TEXT NOT NULL DEFAULT '[]',
  no_change TEXT,
  created_run_id TEXT REFERENCES nocturne_runs (id) ON DELETE SET NULL,
  updated_run_id TEXT REFERENCES nocturne_runs (id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX nocturne_insights_updated_run_idx ON nocturne_insights (updated_run_id);

CREATE TABLE nocturne_insight_entries (
  insight_id TEXT NOT NULL REFERENCES nocturne_insights (id) ON DELETE CASCADE,
  record_id TEXT NOT NULL REFERENCES nocturne_records (id) ON DELETE CASCADE,
  entry_id TEXT NOT NULL,
  added_run_id TEXT REFERENCES nocturne_runs (id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (insight_id, record_id, entry_id)
);
CREATE INDEX nocturne_insight_entries_record_id_idx ON nocturne_insight_entries (record_id);

CREATE TABLE nocturne_proposals (
  id TEXT NOT NULL PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES nocturne_runs (id) ON DELETE CASCADE,
  change_kind TEXT NOT NULL,
  scope TEXT NOT NULL,
  repo TEXT,
  target TEXT NOT NULL,
  body TEXT NOT NULL,
  sessions_n INTEGER NOT NULL,
  sessions_m INTEGER NOT NULL,
  citations TEXT NOT NULL,
  fingerprint TEXT,
  intent_key TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX nocturne_proposals_run_id_idx ON nocturne_proposals (run_id);

CREATE TABLE nocturne_proposal_insights (
  proposal_id TEXT NOT NULL REFERENCES nocturne_proposals (id) ON DELETE CASCADE,
  insight_id TEXT NOT NULL REFERENCES nocturne_insights (id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  PRIMARY KEY (proposal_id, insight_id)
);
CREATE INDEX nocturne_proposal_insights_insight_id_idx ON nocturne_proposal_insights (insight_id);

CREATE TABLE nocturne_applies (
  id TEXT NOT NULL PRIMARY KEY,
  proposal_id TEXT NOT NULL UNIQUE REFERENCES nocturne_proposals (id) ON DELETE CASCADE,
  sink TEXT NOT NULL,
  state TEXT NOT NULL,
  url TEXT,
  error TEXT,
  ref TEXT,
  user_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE nocturne_labels (
  id TEXT NOT NULL PRIMARY KEY,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  label TEXT NOT NULL,
  feedback TEXT NOT NULL DEFAULT '',
  user_id TEXT,
  canonical_repo TEXT,
  pieces TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX nocturne_labels_target_uidx ON nocturne_labels (target_type, target_id);

CREATE TABLE nocturne_curator_trajectories (
  id TEXT NOT NULL PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES nocturne_runs (id) ON DELETE CASCADE,
  scope_key TEXT NOT NULL,
  outcome TEXT,
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX nocturne_curator_trajectories_run_scope_uidx ON nocturne_curator_trajectories (run_id, scope_key);

CREATE TABLE nocturne_curator_turns (
  id TEXT NOT NULL PRIMARY KEY,
  trajectory_id TEXT NOT NULL REFERENCES nocturne_curator_trajectories (id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL,
  purpose TEXT NOT NULL,
  input TEXT,
  output TEXT NOT NULL,
  host_results TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL
);
CREATE INDEX nocturne_curator_turns_trajectory_idx ON nocturne_curator_turns (trajectory_id, ordinal);

-- One row: the person's own settings. The OpenRouter key is never here.
CREATE TABLE nocturne_settings (
  id INTEGER NOT NULL PRIMARY KEY CHECK (id = 1),
  miner_model TEXT,
  grouper_model TEXT,
  curator_model TEXT,
  repos TEXT NOT NULL DEFAULT '[]',
  window_days INTEGER NOT NULL DEFAULT 90,
  sessions_dir TEXT,
  thresholds TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL
);
