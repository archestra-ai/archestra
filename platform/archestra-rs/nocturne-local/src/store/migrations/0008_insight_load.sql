-- SQLite cannot change a CHECK, and dropping the table would take its links along.
ALTER TABLE nocturne_insights ADD COLUMN kind_now TEXT NOT NULL DEFAULT 'problem'
  CHECK (kind_now IN ('problem', 'chore', 'load'));
UPDATE nocturne_insights SET kind_now = kind;
ALTER TABLE nocturne_insights DROP COLUMN kind;
ALTER TABLE nocturne_insights RENAME COLUMN kind_now TO kind;
