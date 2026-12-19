-- The database of the first local app (archestra 0.6, schema version 1), after one run
-- with the scripted model over the synthetic home: an applied personal proposal and a
-- labeled repository one. Frozen: a later program must open and read it.
PRAGMA user_version = 1;
PRAGMA foreign_keys=OFF;
BEGIN TRANSACTION;
CREATE TABLE dreamer_runs (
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
INSERT INTO dreamer_runs VALUES('a490ca8c-5aba-47c1-ad6a-c4f7e7d2c333',1,'me','dreamer-local/0.1.0','done',NULL,10,2,2,'curator',9,2,0,0,'{"miner":{"input":200,"output":20},"grouper":{"input":100,"output":10},"curator":{"input":600,"output":60}}',0.0090000000000000011,'2026-12-19T01:12:56.931Z','2026-12-19T01:12:57.085Z','2026-12-19T01:12:56.931Z','2026-12-19T01:12:57.085Z');
CREATE TABLE dreamer_records (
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
INSERT INTO dreamer_records VALUES('052df379-5341-448e-9676-8673fa7b0ff1','me','nocturne-demo-b','github.com/acme/nocturne-demo','nocturne-demo','2026-12-17','',2,'8b8d5794a4f2','[]','[{"id":"p0","what":"ran the suite without strict mode","quote":"use strict mode","skill":null,"needed":"set DEMO_STRICT_MODE=1"},{"id":"p1","what":"reran by hand after flaky mocks","quote":"the mocks are flaky","skill":null,"needed":"DEMO_STRICT_MODE in the shell"}]',0,'2026-12-19T01:12:57.023Z','2026-12-19T01:12:57.023Z');
INSERT INTO dreamer_records VALUES('2623dcab-f460-4f8c-ac57-5635e35b848b','me','nocturne-demo-a','github.com/acme/nocturne-demo','nocturne-demo','2026-12-18','',2,'8b8d5794a4f2','[]','[{"id":"p0","what":"ran the suite without strict mode","quote":"use strict mode","skill":null,"needed":"set DEMO_STRICT_MODE=1"},{"id":"p1","what":"reran by hand after flaky mocks","quote":"the mocks are flaky","skill":null,"needed":"DEMO_STRICT_MODE in the shell"}]',0,'2026-12-19T01:12:57.023Z','2026-12-19T01:12:57.023Z');
CREATE TABLE dreamer_tombstones (
  user_id TEXT NOT NULL,
  piece_key TEXT NOT NULL,
  reason TEXT NOT NULL,
  prompt_hashes TEXT,
  direct INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  PRIMARY KEY (user_id, piece_key)
);
CREATE TABLE dreamer_insights (
  id TEXT NOT NULL PRIMARY KEY,
  what TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('problem', 'chore')),
  description TEXT NOT NULL DEFAULT '',
  quotes TEXT NOT NULL DEFAULT '[]',
  no_change TEXT,
  created_run_id TEXT REFERENCES dreamer_runs (id) ON DELETE SET NULL,
  updated_run_id TEXT REFERENCES dreamer_runs (id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
INSERT INTO dreamer_insights VALUES('ed407483-3624-49e2-8c0e-e3ccf2dd90c8','tests need strict mode','problem','The suite passes without strict mode; strict mode finds the flaky mocks.','[{"recordId":"052df379-5341-448e-9676-8673fa7b0ff1","entryId":"p0","text":"use strict mode"}]',NULL,'a490ca8c-5aba-47c1-ad6a-c4f7e7d2c333','a490ca8c-5aba-47c1-ad6a-c4f7e7d2c333','2026-12-19T01:12:57.026Z','2026-12-19T01:12:57.026Z');
INSERT INTO dreamer_insights VALUES('2b7ac39b-0370-4f57-b9ac-cef4c88559a6','strict mode is set by hand','problem','Each rerun sets the strict flag by hand.','[{"recordId":"052df379-5341-448e-9676-8673fa7b0ff1","entryId":"p1","text":"the mocks are flaky"}]',NULL,'a490ca8c-5aba-47c1-ad6a-c4f7e7d2c333','a490ca8c-5aba-47c1-ad6a-c4f7e7d2c333','2026-12-19T01:12:57.026Z','2026-12-19T01:12:57.026Z');
CREATE TABLE dreamer_insight_entries (
  insight_id TEXT NOT NULL REFERENCES dreamer_insights (id) ON DELETE CASCADE,
  record_id TEXT NOT NULL REFERENCES dreamer_records (id) ON DELETE CASCADE,
  entry_id TEXT NOT NULL,
  added_run_id TEXT REFERENCES dreamer_runs (id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (insight_id, record_id, entry_id)
);
INSERT INTO dreamer_insight_entries VALUES('ed407483-3624-49e2-8c0e-e3ccf2dd90c8','052df379-5341-448e-9676-8673fa7b0ff1','p0','a490ca8c-5aba-47c1-ad6a-c4f7e7d2c333','2026-12-19T01:12:57.026Z');
INSERT INTO dreamer_insight_entries VALUES('ed407483-3624-49e2-8c0e-e3ccf2dd90c8','2623dcab-f460-4f8c-ac57-5635e35b848b','p0','a490ca8c-5aba-47c1-ad6a-c4f7e7d2c333','2026-12-19T01:12:57.026Z');
INSERT INTO dreamer_insight_entries VALUES('2b7ac39b-0370-4f57-b9ac-cef4c88559a6','052df379-5341-448e-9676-8673fa7b0ff1','p1','a490ca8c-5aba-47c1-ad6a-c4f7e7d2c333','2026-12-19T01:12:57.026Z');
INSERT INTO dreamer_insight_entries VALUES('2b7ac39b-0370-4f57-b9ac-cef4c88559a6','2623dcab-f460-4f8c-ac57-5635e35b848b','p1','a490ca8c-5aba-47c1-ad6a-c4f7e7d2c333','2026-12-19T01:12:57.026Z');
CREATE TABLE dreamer_proposals (
  id TEXT NOT NULL PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES dreamer_runs (id) ON DELETE CASCADE,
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
INSERT INTO dreamer_proposals VALUES('7248963d-fd7b-42b6-9fe5-a117a3f2db6f','a490ca8c-5aba-47c1-ad6a-c4f7e7d2c333','rule','team','github.com/acme/nocturne-demo','AGENTS.md','{"rationale":"Both sessions reran the suite in strict mode by hand.","to":{"scope":"team","path":"AGENTS.md","destination":"repo:github.com/acme/nocturne-demo:AGENTS.md"},"edits":[{"old":"","new":"- Run the suite with `DEMO_STRICT_MODE=1`: it fails fast on flaky mocks.\n"}],"additional_files":[],"grounding":[{"kind":"env","value":"DEMO_STRICT_MODE"}],"weight":0.5697159968434247,"budget":52,"fit":{"changed_lines":1,"positive_net":1,"net_lines":1,"allowed_growth":50,"base_lines":3,"context_cap":150},"handoff":null,"new_skill":null}',2,2,'[{"pieceKey":"nocturne-demo-a","userId":"me","canonicalRepo":"github.com/acme/nocturne-demo","day":"2026-12-18","recordId":"2623dcab-f460-4f8c-ac57-5635e35b848b"},{"pieceKey":"nocturne-demo-b","userId":"me","canonicalRepo":"github.com/acme/nocturne-demo","day":"2026-12-17","recordId":"052df379-5341-448e-9676-8673fa7b0ff1"}]','4c18d4d6ad95f965bda938da3818ffac877ee8be0d1b6912893e2d2086a3d920','18d075ee5adb301aa4615581508438cbe15f316535f4d15cd54a43574dd3c135','2026-12-19T01:12:57.068Z','2026-12-19T01:12:57.068Z');
INSERT INTO dreamer_proposals VALUES('8d276978-a3fb-403f-adec-59afd59b7c17','a490ca8c-5aba-47c1-ad6a-c4f7e7d2c333','rule','personal','github.com/acme/nocturne-demo','~/.claude/CLAUDE.md','{"rationale":"Both sessions reran the suite in strict mode by hand.","to":{"scope":"personal","path":"~/.claude/CLAUDE.md","destination":"personal:me:~/.claude/CLAUDE.md"},"edits":[{"old":"","new":"- Before a rerun, set `DEMO_STRICT_MODE=1` in your shell.\n"}],"additional_files":[],"grounding":[{"kind":"env","value":"DEMO_STRICT_MODE"}],"weight":0.5697159968434247,"budget":52,"fit":{"changed_lines":1,"positive_net":1,"net_lines":1,"allowed_growth":51,"base_lines":1,"context_cap":150},"handoff":null,"new_skill":null}',2,2,'[{"pieceKey":"nocturne-demo-a","userId":"me","canonicalRepo":"github.com/acme/nocturne-demo","day":"2026-12-18","recordId":"2623dcab-f460-4f8c-ac57-5635e35b848b"},{"pieceKey":"nocturne-demo-b","userId":"me","canonicalRepo":"github.com/acme/nocturne-demo","day":"2026-12-17","recordId":"052df379-5341-448e-9676-8673fa7b0ff1"}]','a41b22ed88058baa457fc4951dad5817700a997fa930c798020149944d8f00e5','97e10356b4c0e452bf506186ad0a396bd1f90cf1421d29a61ab7d34546f90163','2026-12-19T01:12:57.081Z','2026-12-19T01:12:57.081Z');
CREATE TABLE dreamer_proposal_insights (
  proposal_id TEXT NOT NULL REFERENCES dreamer_proposals (id) ON DELETE CASCADE,
  insight_id TEXT NOT NULL REFERENCES dreamer_insights (id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  PRIMARY KEY (proposal_id, insight_id)
);
INSERT INTO dreamer_proposal_insights VALUES('7248963d-fd7b-42b6-9fe5-a117a3f2db6f','ed407483-3624-49e2-8c0e-e3ccf2dd90c8','2026-12-19T01:12:57.068Z');
INSERT INTO dreamer_proposal_insights VALUES('8d276978-a3fb-403f-adec-59afd59b7c17','2b7ac39b-0370-4f57-b9ac-cef4c88559a6','2026-12-19T01:12:57.081Z');
CREATE TABLE dreamer_applies (
  id TEXT NOT NULL PRIMARY KEY,
  proposal_id TEXT NOT NULL UNIQUE REFERENCES dreamer_proposals (id) ON DELETE CASCADE,
  sink TEXT NOT NULL,
  state TEXT NOT NULL,
  url TEXT,
  error TEXT,
  ref TEXT,
  user_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
INSERT INTO dreamer_applies VALUES('8affe77c-0c32-4169-92bb-69ca6211adfb','8d276978-a3fb-403f-adec-59afd59b7c17','archestra_cli','done',NULL,NULL,NULL,'me','2026-12-19T01:13:00.167Z','2026-12-19T01:13:00.167Z');
CREATE TABLE dreamer_labels (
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
INSERT INTO dreamer_labels VALUES('1b508730-edfa-4782-afb9-10ed1cc26080','proposal','7248963d-fd7b-42b6-9fe5-a117a3f2db6f','bad','Too broad.','me','github.com/acme/nocturne-demo','[{"userId":"me","pieceKey":"nocturne-demo-a"},{"userId":"me","pieceKey":"nocturne-demo-b"}]','2026-12-19T01:13:00.176Z','2026-12-19T01:13:00.176Z');
CREATE TABLE dreamer_curator_trajectories (
  id TEXT NOT NULL PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES dreamer_runs (id) ON DELETE CASCADE,
  scope_key TEXT NOT NULL,
  outcome TEXT,
  created_at TEXT NOT NULL
);
INSERT INTO dreamer_curator_trajectories VALUES('80b4fced-0ba4-4f6f-993c-97b3e92e4c39','a490ca8c-5aba-47c1-ad6a-c4f7e7d2c333','repo:github.com/acme/nocturne-demo','{"kind":"done","skipped":[{"insight_id":"2b7ac39b-0370-4f57-b9ac-cef4c88559a6","category":"no_matching_sink","detail":"no repository file carries a habit of one shell"}]}','2026-12-19T01:12:57.026Z');
INSERT INTO dreamer_curator_trajectories VALUES('d34dc0f8-85ad-4e73-b689-d3fe969ea0b4','a490ca8c-5aba-47c1-ad6a-c4f7e7d2c333','personal:me','{"kind":"done","skipped":[]}','2026-12-19T01:12:57.068Z');
CREATE TABLE dreamer_curator_turns (
  id TEXT NOT NULL PRIMARY KEY,
  trajectory_id TEXT NOT NULL REFERENCES dreamer_curator_trajectories (id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL,
  purpose TEXT NOT NULL,
  input TEXT,
  output TEXT NOT NULL,
  host_results TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL
);
INSERT INTO dreamer_curator_turns VALUES('a920b658-8fa1-47ad-adb9-ecc57e636c27','80b4fced-0ba4-4f6f-993c-97b3e92e4c39',1,'agent','[{"role":"user","content":"Curation input:\n```json\n{\n  \"canonical_repo\": \"github.com/acme/nocturne-demo\",\n  \"commit_sha\": \"ee35c45fd970f28dd59ca32cea84f5aaf112cdfe\",\n  \"repo_checkout\": true,\n  \"evidence_root\": \"/evidence\",\n  \"corpus_stats\": {\n    \"eligible_pieces\": 2,\n    \"uploaders\": 1\n  },\n  \"insights\": [\n    {\n      \"insight_id\": \"I001\",\n      \"evidence_lines\": 18,\n      \"kind\": \"problem\",\n      \"what\": \"tests need strict mode\",\n      \"description\": \"The suite passes without strict mode; strict mode finds the flaky mocks.\",\n      \"sessions\": 2,\n      \"pieces\": 2,\n      \"days\": 2,\n      \"evidence_file\": \"/evidence/I001.md\",\n      \"weight\": 0.5697159968434247,\n      \"budget_lines\": 52\n    },\n    {\n      \"insight_id\": \"I002\",\n      \"evidence_lines\": 18,\n      \"kind\": \"problem\",\n      \"what\": \"strict mode is set by hand\",\n      \"description\": \"Each rerun sets the strict flag by hand.\",\n      \"sessions\": 2,\n      \"pieces\": 2,\n      \"days\": 2,\n      \"evidence_file\": \"/evidence/I002.md\",\n      \"weight\": 0.5697159968434247,\n      \"budget_lines\": 52\n    }\n  ],\n  \"budgets\": {\n    \"batch_lines\": 52,\n    \"max_lines\": 120,\n    \"context_cap\": 150\n  },\n  \"rejected_feedback\": [],\n  \"dismissed_insight_keys\": []\n}\n```"}]','{"kind":"answered","content":"","toolCalls":[{"id":"r1","name":"resolve_target","arguments":{"target":{"kind":"repo_file","rel_path":"AGENTS.md"},"citations":["nocturne-demo-a","nocturne-demo-b"]}}],"usage":{"inputTokens":100,"outputTokens":10}}','[{"callId":"r1","tool":"resolve_target","result":{"status":"resolved","destination":"repo:github.com/acme/nocturne-demo:AGENTS.md","base_text":"# Demo\n\n- Use pnpm.\n","base_hash":"0ee3aa37130423c3b747dd8dd7bed311707474d537d6fc28d4bc3e7ca0e67d7a","base_lines":3,"context_cap":150,"remaining_budget_lines":52,"allowed_growth_lines":50}}]','2026-12-19T01:12:57.031Z');
INSERT INTO dreamer_curator_turns VALUES('0895e31b-5169-4025-aa3d-3f3eaf76b0ae','80b4fced-0ba4-4f6f-993c-97b3e92e4c39',2,'agent','[{"role":"tool","toolCallId":"r1","name":"resolve_target","content":"{\n  \"status\": \"resolved\",\n  \"destination\": \"repo:github.com/acme/nocturne-demo:AGENTS.md\",\n  \"base_text\": \"# Demo\\n\\n- Use pnpm.\\n\",\n  \"base_hash\": \"0ee3aa37130423c3b747dd8dd7bed311707474d537d6fc28d4bc3e7ca0e67d7a\",\n  \"base_lines\": 3,\n  \"context_cap\": 150,\n  \"remaining_budget_lines\": 52,\n  \"allowed_growth_lines\": 50\n}","isError":false}]','{"kind":"answered","content":"","toolCalls":[{"id":"r2","name":"submit_proposal","arguments":{"insight_ids":["I001"],"change":"rule","target":{"kind":"repo_file","rel_path":"AGENTS.md"},"edits":[{"old":"","new":"- Run the suite with `DEMO_STRICT_MODE=1`: it fails fast on flaky mocks.\n"}],"citations":["nocturne-demo-a","nocturne-demo-b"],"grounding":[{"kind":"env","value":"DEMO_STRICT_MODE"}],"rationale":"Both sessions reran the suite in strict mode by hand."}}],"usage":{"inputTokens":100,"outputTokens":10}}','[{"callId":"r2","tool":"submit_proposal","result":{"status":"accepted","proposal_ref":"4c18d4d6ad95"}}]','2026-12-19T01:12:57.036Z');
INSERT INTO dreamer_curator_turns VALUES('fc1d7a46-d8e3-4402-8692-7ea51c8786b5','80b4fced-0ba4-4f6f-993c-97b3e92e4c39',3,'agent','[{"role":"tool","toolCallId":"r2","name":"submit_proposal","content":"{\n  \"status\": \"accepted\",\n  \"proposal_ref\": \"4c18d4d6ad95\"\n}","isError":false}]','{"kind":"answered","content":"","toolCalls":[{"id":"r3","name":"finish_curation","arguments":{"skipped":[{"insight_id":"I002","category":"no_matching_sink","detail":"no repository file carries a habit of one shell"}]}}],"usage":{"inputTokens":100,"outputTokens":10}}','[]','2026-12-19T01:12:57.067Z');
INSERT INTO dreamer_curator_turns VALUES('49a5bae2-10a9-4a14-8ee7-3c2a29bc5f35','d34dc0f8-85ad-4e73-b689-d3fe969ea0b4',1,'agent','[{"role":"user","content":"Curation input:\n```json\n{\n  \"canonical_repo\": null,\n  \"commit_sha\": null,\n  \"repo_checkout\": false,\n  \"evidence_root\": \"/evidence\",\n  \"corpus_stats\": {\n    \"eligible_pieces\": 2,\n    \"uploaders\": 1\n  },\n  \"insights\": [\n    {\n      \"insight_id\": \"I002\",\n      \"evidence_lines\": 18,\n      \"kind\": \"problem\",\n      \"what\": \"strict mode is set by hand\",\n      \"description\": \"Each rerun sets the strict flag by hand.\",\n      \"sessions\": 2,\n      \"pieces\": 2,\n      \"days\": 2,\n      \"evidence_file\": \"/evidence/I002.md\",\n      \"weight\": 0.5697159968434247,\n      \"budget_lines\": 52\n    }\n  ],\n  \"budgets\": {\n    \"batch_lines\": 52,\n    \"max_lines\": 120,\n    \"context_cap\": 150\n  },\n  \"rejected_feedback\": [],\n  \"dismissed_insight_keys\": []\n}\n```"}]','{"kind":"answered","content":"","toolCalls":[{"id":"p1","name":"resolve_target","arguments":{"target":{"kind":"personal_rule"},"citations":["nocturne-demo-a","nocturne-demo-b"]}}],"usage":{"inputTokens":100,"outputTokens":10}}','[{"callId":"p1","tool":"resolve_target","result":{"status":"resolved","destination":"personal:me:~/.claude/CLAUDE.md","base_text":"# Notes\n","base_hash":"365d0b84ae63c2afc293dedd2b00bdf0dc8d6ef70c9297d90f9e5682ab0d72ee","base_lines":1,"context_cap":150,"remaining_budget_lines":52,"allowed_growth_lines":51}}]','2026-12-19T01:12:57.072Z');
INSERT INTO dreamer_curator_turns VALUES('89dcc918-e439-4a2e-a421-e2cd81bf9260','d34dc0f8-85ad-4e73-b689-d3fe969ea0b4',2,'agent','[{"role":"tool","toolCallId":"p1","name":"resolve_target","content":"{\n  \"status\": \"resolved\",\n  \"destination\": \"personal:me:~/.claude/CLAUDE.md\",\n  \"base_text\": \"# Notes\\n\",\n  \"base_hash\": \"365d0b84ae63c2afc293dedd2b00bdf0dc8d6ef70c9297d90f9e5682ab0d72ee\",\n  \"base_lines\": 1,\n  \"context_cap\": 150,\n  \"remaining_budget_lines\": 52,\n  \"allowed_growth_lines\": 51\n}","isError":false}]','{"kind":"answered","content":"","toolCalls":[{"id":"p2","name":"submit_proposal","arguments":{"insight_ids":["I002"],"change":"rule","target":{"kind":"personal_rule"},"edits":[{"old":"","new":"- Before a rerun, set `DEMO_STRICT_MODE=1` in your shell.\n"}],"citations":["nocturne-demo-a","nocturne-demo-b"],"grounding":[{"kind":"env","value":"DEMO_STRICT_MODE"}],"rationale":"Both sessions reran the suite in strict mode by hand."}}],"usage":{"inputTokens":100,"outputTokens":10}}','[{"callId":"p2","tool":"submit_proposal","result":{"status":"accepted","proposal_ref":"a41b22ed8805"}}]','2026-12-19T01:12:57.076Z');
INSERT INTO dreamer_curator_turns VALUES('4859d672-51c3-4350-96ed-05ba83e7598c','d34dc0f8-85ad-4e73-b689-d3fe969ea0b4',3,'agent','[{"role":"tool","toolCallId":"p2","name":"submit_proposal","content":"{\n  \"status\": \"accepted\",\n  \"proposal_ref\": \"a41b22ed8805\"\n}","isError":false}]','{"kind":"answered","content":"","toolCalls":[{"id":"p3","name":"finish_curation","arguments":{"skipped":[]}}],"usage":{"inputTokens":100,"outputTokens":10}}','[]','2026-12-19T01:12:57.080Z');
CREATE TABLE dreamer_settings (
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
INSERT INTO dreamer_settings VALUES(1,'example/miner-model','example/grouper-model','example/curator-model','["/home/someone/code/nocturne-demo"]',30,NULL,'{"minPrompts":1,"minMinutes":1,"insightSessions":2,"teamPeople":2}','2026-12-19T01:12:56.922Z');
CREATE INDEX dreamer_runs_started_at_idx ON dreamer_runs (started_at);
CREATE UNIQUE INDEX dreamer_records_user_session_uidx ON dreamer_records (user_id, session_id);
CREATE INDEX dreamer_records_day_idx ON dreamer_records (day);
CREATE INDEX dreamer_insights_updated_run_idx ON dreamer_insights (updated_run_id);
CREATE INDEX dreamer_insight_entries_record_id_idx ON dreamer_insight_entries (record_id);
CREATE INDEX dreamer_proposals_run_id_idx ON dreamer_proposals (run_id);
CREATE INDEX dreamer_proposal_insights_insight_id_idx ON dreamer_proposal_insights (insight_id);
CREATE UNIQUE INDEX dreamer_labels_target_uidx ON dreamer_labels (target_type, target_id);
CREATE UNIQUE INDEX dreamer_curator_trajectories_run_scope_uidx ON dreamer_curator_trajectories (run_id, scope_key);
CREATE INDEX dreamer_curator_turns_trajectory_idx ON dreamer_curator_turns (trajectory_id, ordinal);
COMMIT;
