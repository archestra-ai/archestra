-- drizzle-migration-linter: allow-breaking
-- drizzle-migration-linter: reason=Resets the dreamer's derived data, which no stable release carries: every run, insight, proposal, label, apply, record and dreamer task goes, and the next run mines every uploaded session again. Tombstones, dreamer settings (each allowlisted repo rewritten to canonicalRepoSql's current form) and the Miner's privacy skips stay; tombstones are reconciled first, so no withdrawal is lost with the records. The lesson tables and dreamer_setups are dropped with all their rows; dreamer_proposal_insights is created empty. dreamer_labels.scope, which nothing reads or writes any more, stays nullable. dreamer_insights.kind, dreamer_proposals.citations, dreamer_labels.pieces, and dreamer_records' friction, entry_id_floor and prompt_hashes are set NOT NULL on tables this migration has just emptied, so no row is checked.
-- Reconcile the tombstones first, as reconcileDreamerEvidence
-- (models/dreamer-evidence.ts) does: the records go below, and with them what
-- tells a piece its owner deleted. 1: a piece the miner state has a record
-- for but dreamer_records has not was deleted by its owner.
INSERT INTO "dreamer_tombstones" ("organization_id", "user_id", "piece_key", "reason", "direct")
SELECT DISTINCT cs."organization_id", cs."user_id", piece.key, 'deleted', true
FROM "coding_sessions" cs
CROSS JOIN LATERAL jsonb_each(
  CASE WHEN jsonb_typeof(cs."miner_state" -> 'pieces') = 'object'
    THEN cs."miner_state" -> 'pieces' ELSE '{}'::jsonb END
) AS piece
WHERE jsonb_typeof(piece.value -> 'record') = 'object'
  AND NOT EXISTS (
    SELECT 1 FROM "dreamer_records" r
    WHERE r."organization_id" = cs."organization_id"
      AND r."user_id" = cs."user_id"
      AND r."session_id" = piece.key
  )
ON CONFLICT DO NOTHING;--> statement-breakpoint
-- 2: a piece the Miner skipped as private.
INSERT INTO "dreamer_tombstones" ("organization_id", "user_id", "piece_key", "reason", "direct")
SELECT DISTINCT cs."organization_id", cs."user_id", piece.key, 'skipped', true
FROM "coding_sessions" cs
CROSS JOIN LATERAL jsonb_each(
  CASE WHEN jsonb_typeof(cs."miner_state" -> 'pieces') = 'object'
    THEN cs."miner_state" -> 'pieces' ELSE '{}'::jsonb END
) AS piece
WHERE jsonb_typeof(piece.value -> 'skipped') = 'string'
ON CONFLICT DO NOTHING;--> statement-breakpoint
DELETE FROM "tasks" WHERE "task_type" IN ('dreamer_run', 'dreamer_run_v2');--> statement-breakpoint
-- TRUNCATE fires no row trigger: the records leave no tombstone.
TRUNCATE TABLE "dreamer_insight_entries", "dreamer_insights", "dreamer_lesson_entries", "dreamer_lesson_insights", "dreamer_proposal_lessons", "dreamer_lessons", "dreamer_applies", "dreamer_proposals", "dreamer_labels", "dreamer_records" RESTRICT;--> statement-breakpoint
-- Deleted rather than truncated: the Miner batches of the runs stay, with
-- no run, so the first run's sweep (deleteOrphanMinerBatches) deletes them
-- at OpenRouter.
DELETE FROM "dreamer_runs";--> statement-breakpoint
-- Every piece is mined again from scratch; a piece the Miner skipped as
-- private stays skipped.
UPDATE "coding_sessions" SET "miner_state" = jsonb_set("miner_state", '{pieces}', (
  SELECT coalesce(jsonb_object_agg(piece.key, CASE
    WHEN jsonb_typeof(piece.value) = 'object'
      THEN piece.value || '{"record": null, "checkpoint": null}'::jsonb
    ELSE piece.value
  END), '{}'::jsonb)
  FROM jsonb_each("miner_state" -> 'pieces') AS piece
))
WHERE jsonb_typeof("miner_state" -> 'pieces') = 'object';--> statement-breakpoint
-- An allowlisted repo is canonical as canonicalRepoSql
-- (models/dreamer-canonical-repo.ts) wrote it before it dropped a trailing
-- `.git` of any case and refused non-ASCII: rewrite each in today's form
-- (none left for one that names no repo now), first spelling's place kept.
-- An allowlist left with none stays restrictive: empty, never NULL, which
-- allows every repo. Folded in the C collation, as ASCII alone.
UPDATE "dreamer_settings" s SET "repo_allowlist" = coalesce((
  SELECT array_agg(d.repo ORDER BY d.first)
  FROM (
    SELECT c.repo, min(e.n) AS first
    FROM unnest(s."repo_allowlist") WITH ORDINALITY AS e(v, n)
    CROSS JOIN LATERAL (
      SELECT lower(regexp_replace(
        btrim(e.v COLLATE "C", ' ' || chr(9) || chr(10) || chr(11) || chr(12) || chr(13)),
        '(/|[.]git)+$', '', 'i')) AS repo
    ) c
    WHERE octet_length(e.v) = char_length(e.v)
      AND c.repo ~ '^[^/]+(/[^/]+){2,}$'
    GROUP BY c.repo
  ) d
), ARRAY[]::text[])
WHERE s."repo_allowlist" IS NOT NULL;--> statement-breakpoint
CREATE TABLE "dreamer_proposal_insights" (
	"proposal_id" uuid NOT NULL,
	"insight_id" uuid NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "dreamer_proposal_insights_proposal_id_insight_id_pk" PRIMARY KEY("proposal_id","insight_id")
);
--> statement-breakpoint
ALTER TABLE "dreamer_lesson_entries" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "dreamer_lesson_insights" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "dreamer_lessons" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "dreamer_proposal_lessons" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "dreamer_setups" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP TABLE "dreamer_lesson_entries" CASCADE;--> statement-breakpoint
DROP TABLE "dreamer_lesson_insights" CASCADE;--> statement-breakpoint
DROP TABLE "dreamer_lessons" CASCADE;--> statement-breakpoint
DROP TABLE "dreamer_proposal_lessons" CASCADE;--> statement-breakpoint
DROP TABLE "dreamer_setups" CASCADE;--> statement-breakpoint
ALTER TABLE "dreamer_insights" ALTER COLUMN "kind" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "dreamer_labels" ALTER COLUMN "pieces" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "dreamer_proposals" ALTER COLUMN "citations" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "dreamer_records" ALTER COLUMN "friction" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "dreamer_records" ALTER COLUMN "entry_id_floor" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "dreamer_records" ALTER COLUMN "prompt_hashes" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "dreamer_insights" ADD COLUMN "no_change" jsonb;--> statement-breakpoint
ALTER TABLE "dreamer_proposal_insights" ADD CONSTRAINT "dreamer_proposal_insights_proposal_id_dreamer_proposals_id_fk" FOREIGN KEY ("proposal_id") REFERENCES "public"."dreamer_proposals"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dreamer_proposal_insights" ADD CONSTRAINT "dreamer_proposal_insights_insight_id_dreamer_insights_id_fk" FOREIGN KEY ("insight_id") REFERENCES "public"."dreamer_insights"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "dreamer_proposal_insights_insight_id_idx" ON "dreamer_proposal_insights" USING btree ("insight_id");--> statement-breakpoint
-- An insight's no-change was decided on the entries it had, and its reason
-- may quote them: an entry leaving it clears it, a delete cascading from its
-- record (which leaves only a tombstone) included.
CREATE FUNCTION "dreamer_insight_entries_clear_no_change"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE "dreamer_insights" i SET "no_change" = NULL
  WHERE i."no_change" IS NOT NULL
    AND i."id" IN (SELECT g."insight_id" FROM gone g);
  RETURN NULL;
END;
$$;--> statement-breakpoint
CREATE TRIGGER "dreamer_insight_entries_clear_no_change" AFTER DELETE ON "dreamer_insight_entries" REFERENCING OLD TABLE AS gone FOR EACH STATEMENT EXECUTE FUNCTION "dreamer_insight_entries_clear_no_change"();