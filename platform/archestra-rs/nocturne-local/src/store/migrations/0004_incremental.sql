-- Records written before this migration keep their evidence. The first
-- review reconstructs their id floor and gives them a checkpoint.
ALTER TABLE nocturne_records ADD COLUMN miner_state TEXT;
ALTER TABLE nocturne_records ADD COLUMN entry_id_floor TEXT NOT NULL DEFAULT '{"task":0,"problem":0}';
ALTER TABLE nocturne_runs ADD COLUMN state TEXT;

-- An active insight may be shown in several runs. Updating it must not
-- remove it from an earlier run's discovery list.
CREATE TABLE nocturne_run_insights (
  run_id TEXT NOT NULL REFERENCES nocturne_runs (id) ON DELETE CASCADE,
  insight_id TEXT NOT NULL REFERENCES nocturne_insights (id) ON DELETE CASCADE,
  PRIMARY KEY (run_id, insight_id)
);

INSERT INTO nocturne_run_insights (run_id, insight_id)
SELECT updated_run_id, id FROM nocturne_insights WHERE updated_run_id IS NOT NULL;
