-- drizzle-migration-linter: allow-breaking
-- drizzle-migration-linter: reason=The tombstone foreign keys are on dreamer_tombstones, which this migration creates empty; the dreamer_settings foreign keys are on grouper_model_id and github_app_config_id, which it adds as nullable with no default, so every existing row holds null. The dreamer_miner_batches foreign keys are on that table, which this migration creates empty. The dreamer_insights kind CHECK is on a column it adds as nullable with no default, so every existing row holds null. No constraint has existing rows to validate. ON DELETE CASCADE is intended: deleting an organization or a person removes their tombstones, and deleting an organization or an LLM API key removes the Miner batches only it could delete. The data steps delete dreamer_records a tombstone withdraws (every cut of a session with a privacy-skipped or owner-deleted piece, whose prompts no v1 row knows), whose insight and lesson links cascade by design; every other column is additive and nullable or has a constant default.
CREATE TABLE "dreamer_miner_batches" (
	"id" uuid PRIMARY KEY NOT NULL,
	"batch_id" text,
	"organization_id" text NOT NULL,
	"run_id" uuid,
	"llm_api_key_id" uuid NOT NULL,
	"account" text NOT NULL,
	"models" jsonb NOT NULL,
	"custom_ids" jsonb NOT NULL,
	"sent_at" timestamp NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "dreamer_miner_batches_batch_id_unique" UNIQUE("batch_id")
);
--> statement-breakpoint
CREATE TABLE "dreamer_tombstones" (
	"organization_id" text NOT NULL,
	"user_id" text NOT NULL,
	"piece_key" text NOT NULL,
	"reason" text NOT NULL,
	"prompt_hashes" text[],
	"direct" boolean DEFAULT false NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "dreamer_tombstones_organization_id_user_id_piece_key_pk" PRIMARY KEY("organization_id","user_id","piece_key")
);
--> statement-breakpoint
ALTER TABLE "dreamer_labels" ADD COLUMN "scope" text;--> statement-breakpoint
ALTER TABLE "dreamer_labels" ADD COLUMN "canonical_repo" text;--> statement-breakpoint
ALTER TABLE "dreamer_labels" ADD COLUMN "pieces" jsonb;--> statement-breakpoint
ALTER TABLE "dreamer_proposals" ADD COLUMN "citations" jsonb;--> statement-breakpoint
ALTER TABLE "dreamer_proposals" ADD COLUMN "fingerprint" text;--> statement-breakpoint
ALTER TABLE "dreamer_proposals" ADD COLUMN "intent_key" text;--> statement-breakpoint
ALTER TABLE "dreamer_records" ADD COLUMN "friction" integer;--> statement-breakpoint
ALTER TABLE "dreamer_records" ADD COLUMN "entry_id_floor" jsonb;--> statement-breakpoint
ALTER TABLE "dreamer_records" ADD COLUMN "prompt_hashes" text[];--> statement-breakpoint
ALTER TABLE "dreamer_runs" ADD COLUMN "claim_token" text;--> statement-breakpoint
ALTER TABLE "dreamer_runs" ADD COLUMN "sessions_succeeded" integer;--> statement-breakpoint
ALTER TABLE "dreamer_runs" ADD COLUMN "sessions_skipped" integer;--> statement-breakpoint
ALTER TABLE "dreamer_runs" ADD COLUMN "sessions_failed" integer;--> statement-breakpoint
ALTER TABLE "dreamer_runs" ADD COLUMN "stage_tokens" jsonb;--> statement-breakpoint
ALTER TABLE "dreamer_settings" ADD COLUMN "grouper_model_id" uuid;--> statement-breakpoint
ALTER TABLE "dreamer_settings" ADD COLUMN "github_app_config_id" uuid;--> statement-breakpoint
ALTER TABLE "dreamer_settings" ADD COLUMN "repo_allowlist" text[];--> statement-breakpoint
ALTER TABLE "dreamer_settings" ADD COLUMN "miner_batch" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "dreamer_miner_batches" ADD CONSTRAINT "dreamer_miner_batches_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dreamer_miner_batches" ADD CONSTRAINT "dreamer_miner_batches_run_id_dreamer_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."dreamer_runs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dreamer_miner_batches" ADD CONSTRAINT "dreamer_miner_batches_llm_api_key_id_chat_api_keys_id_fk" FOREIGN KEY ("llm_api_key_id") REFERENCES "public"."chat_api_keys"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dreamer_tombstones" ADD CONSTRAINT "dreamer_tombstones_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dreamer_tombstones" ADD CONSTRAINT "dreamer_tombstones_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "dreamer_miner_batches_org_idx" ON "dreamer_miner_batches" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "dreamer_records_session_class_idx" ON "dreamer_records" USING btree ("organization_id","user_id",regexp_replace("session_id", '(-c[0-9]+)+$', ''));--> statement-breakpoint
CREATE INDEX "dreamer_tombstones_session_class_idx" ON "dreamer_tombstones" USING btree ("organization_id","user_id",regexp_replace("piece_key", '(-c[0-9]+)+$', ''));--> statement-breakpoint
ALTER TABLE "dreamer_settings" ADD CONSTRAINT "dreamer_settings_grouper_model_id_models_id_fk" FOREIGN KEY ("grouper_model_id") REFERENCES "public"."models"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dreamer_settings" ADD CONSTRAINT "dreamer_settings_github_app_config_id_credential_definitions_id_fk" FOREIGN KEY ("github_app_config_id") REFERENCES "public"."credential_definitions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
-- What a tombstone withdraws, the one rule every reader and remover of
-- evidence applies (dreamerWithdrawnSql, models/dreamer-evidence.ts): of the
-- same person, a piece of the same session (its key with every trailing
-- -c<digits> stripped) when the tombstone's prompts are unknown (NULL: it
-- withdraws every cut), the piece's own are (it may hold one), the two share
-- a prompt, or it is the tombstoned key itself and either the piece itself
-- was taken back (direct: its prompts may hash apart once the reader cuts the
-- session anew) or either side names no prompt. A piece whose prompts are
-- known is withdrawn by a sibling's withdrawal (not direct) only through a
-- shared prompt.
CREATE FUNCTION "dreamer_withdraws"("tombstone_key" text, "tombstone_hashes" text[], "tombstone_direct" boolean, "piece_key" text, "piece_hashes" text[]) RETURNS boolean LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT regexp_replace("tombstone_key", '(-c[0-9]+)+$', '') = regexp_replace("piece_key", '(-c[0-9]+)+$', '')
    AND ("tombstone_hashes" IS NULL
      OR "piece_hashes" IS NULL
      OR "tombstone_hashes" && "piece_hashes"
      OR ("tombstone_key" = "piece_key"
        AND ("tombstone_direct"
          OR NOT (cardinality("tombstone_hashes") > 0 AND cardinality("piece_hashes") > 0))))
$$;--> statement-breakpoint
-- What of a piece a tombstone that withdraws it takes (the tombstone the
-- piece's own record gets): all the piece holds (NULL when unknown) when the
-- tombstone's prompts are unknown or it names the piece's key and has no
-- comparable prompts; the tombstone's when the piece's are unknown (a
-- direct tombstone of known prompts is not widened to all by a record of
-- unknown ones); all the piece holds when it names the piece's key and is
-- direct; else the prompts they share.
CREATE FUNCTION "dreamer_withheld"("tombstone_key" text, "tombstone_hashes" text[], "tombstone_direct" boolean, "piece_key" text, "piece_hashes" text[]) RETURNS text[] LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT CASE
    WHEN "tombstone_hashes" IS NULL
      OR ("tombstone_key" = "piece_key"
        AND NOT (cardinality("tombstone_hashes") > 0 AND cardinality("piece_hashes") > 0))
      THEN "piece_hashes"
    WHEN "piece_hashes" IS NULL THEN "tombstone_hashes"
    WHEN "tombstone_key" = "piece_key" AND "tombstone_direct" THEN "piece_hashes"
    ELSE ARRAY(SELECT h FROM unnest("piece_hashes") h WHERE h = ANY("tombstone_hashes"))
  END
$$;--> statement-breakpoint
-- Evidence reconcile, the same steps as reconcileDreamerEvidence
-- (models/dreamer-evidence.ts). 1: a piece the miner state has a record for
-- but dreamer_records has not was deleted by its owner.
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
-- 3: no record a tombstone withdraws stays. First each gets a tombstone of
-- its own with what they take of it (a tombstone whose prompts are unknown
-- withdraws them all), merged into any it had (NULL stays NULL), then it is
-- deleted; its links cascade. The same two statements as enforceWithdrawals
-- (models/dreamer-evidence.ts). The delete trigger below is created after
-- these steps: what they delete is tombstoned already.
INSERT INTO "dreamer_tombstones" ("organization_id", "user_id", "piece_key", "reason", "prompt_hashes")
SELECT r."organization_id", r."user_id", r."session_id",
  CASE WHEN bool_or(t."reason" = 'skipped') THEN 'skipped' ELSE 'deleted' END,
  CASE WHEN bool_or("dreamer_withheld"(t."piece_key", t."prompt_hashes", t."direct", r."session_id", r."prompt_hashes") IS NULL) THEN NULL
    ELSE coalesce(array_agg(DISTINCT w.h ORDER BY w.h) FILTER (WHERE w.h IS NOT NULL), '{}')
  END
FROM "dreamer_records" r
JOIN "dreamer_tombstones" t
  ON t."organization_id" = r."organization_id" AND t."user_id" = r."user_id"
  AND "dreamer_withdraws"(t."piece_key", t."prompt_hashes", t."direct", r."session_id", r."prompt_hashes")
LEFT JOIN LATERAL unnest("dreamer_withheld"(t."piece_key", t."prompt_hashes", t."direct", r."session_id", r."prompt_hashes")) w(h) ON true
GROUP BY r."organization_id", r."user_id", r."session_id", r."prompt_hashes"
ON CONFLICT ("organization_id", "user_id", "piece_key") DO UPDATE SET "prompt_hashes" = CASE
  WHEN "dreamer_tombstones"."prompt_hashes" IS NULL OR excluded."prompt_hashes" IS NULL THEN NULL
  ELSE ARRAY(SELECT DISTINCT h FROM unnest("dreamer_tombstones"."prompt_hashes" || excluded."prompt_hashes") h ORDER BY h)
END;--> statement-breakpoint
DELETE FROM "dreamer_records" r
WHERE EXISTS (
  SELECT 1 FROM "dreamer_tombstones" t
  WHERE t."organization_id" = r."organization_id" AND t."user_id" = r."user_id"
    AND "dreamer_withdraws"(t."piece_key", t."prompt_hashes", t."direct", r."session_id", r."prompt_hashes")
);--> statement-breakpoint
-- 4: snapshot every proposal's citations from its lessons' entries and
-- insights; [] when no record is left. The repo expression is
-- canonicalRepoSql (services/dreamer-canonical-repo.ts) as of this migration.
UPDATE "dreamer_proposals" p
SET "citations" = coalesce((
  SELECT jsonb_agg(jsonb_build_object(
    'pieceKey', r."session_id",
    'userId', r."user_id",
    'canonicalRepo', (
      select case
        when s.host <> ''
          and cardinality(s.segs) >= 2
          and not ('.' = any(s.segs) or '..' = any(s.segs))
        then lower(s.host || '/' || array_to_string(s.segs, '/'))
      end
      from (
        select m.parts[1] as host,
          array_remove(string_to_array(regexp_replace(regexp_replace(
            coalesce(m.parts[2], ''), '/+$', ''), '[.]git$', ''), '/'), '') as segs
        from (
          select case
            when t.v ~ '[[:space:]]' then null
            when t.v ~ '^[A-Za-z][A-Za-z0-9+.-]*://' then case
              when t.v ~* '^file://' then null
              else regexp_match(t.v, '^[A-Za-z][A-Za-z0-9+.-]*://(?:[^/]*@)?([^/:@]*)(?::[0-9]*)?(?:/(.*))?$')
            end
            else regexp_match(t.v, '^(?:[^/:]*@)?([^/:@]{2,}):(.*)$')
          end as parts
          from (select btrim(r."repo", ' ' || chr(9) || chr(10) || chr(13)) as v) t
        ) m
      ) s
    ),
    'day', r."day"::text,
    'contentHash', null::text,
    'promptHashes', to_jsonb(r."prompt_hashes")
  ) ORDER BY r."user_id", r."session_id")
  FROM "dreamer_records" r
  WHERE r."id" IN (
    SELECT le."record_id" FROM "dreamer_proposal_lessons" pl
    JOIN "dreamer_lesson_entries" le ON le."lesson_id" = pl."lesson_id"
    WHERE pl."proposal_id" = p."id"
    UNION
    SELECT ie."record_id" FROM "dreamer_proposal_lessons" pl
    JOIN "dreamer_lesson_insights" li ON li."lesson_id" = pl."lesson_id"
    JOIN "dreamer_insight_entries" ie ON ie."insight_id" = li."insight_id"
    WHERE pl."proposal_id" = p."id"
  )
), '[]'::jsonb)
WHERE p."citations" IS NULL;--> statement-breakpoint
-- 5: an insight label keeps the pieces its insight cites, each with its
-- person and the hashes of its prompts (null: unknown):
-- {userId, pieceKey, promptHashes}, sorted.
UPDATE "dreamer_labels" l
SET "pieces" = coalesce((
  SELECT jsonb_agg(d.piece ORDER BY d.piece)
  FROM (
    SELECT DISTINCT jsonb_build_object('userId', r."user_id", 'pieceKey', r."session_id", 'promptHashes', to_jsonb(r."prompt_hashes")) AS piece
    FROM "dreamer_insight_entries" ie
    JOIN "dreamer_records" r ON r."id" = ie."record_id"
    WHERE ie."insight_id" = l."target_id"
  ) d
), '[]'::jsonb)
WHERE l."target_type" = 'insight' AND l."pieces" IS NULL;--> statement-breakpoint
-- A deleted record tombstones its piece, directly, with the hashes of its
-- prompts, merged into any tombstone it had (NULL stays NULL), so evidence
-- deleted outside the evidence boundary never comes back. The boundary
-- tombstones what it deletes itself (or, for a re-mine replacing the record,
-- nothing) and sets dreamer.accounted = 'on' around its deletes. A delete
-- cascading from the person or the organization leaves nothing to tombstone.
CREATE FUNCTION "dreamer_records_tombstone"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('dreamer.accounted', true) IS DISTINCT FROM 'on' THEN
    INSERT INTO "dreamer_tombstones" ("organization_id", "user_id", "piece_key", "reason", "prompt_hashes", "direct")
    SELECT OLD."organization_id", OLD."user_id", OLD."session_id", 'deleted', OLD."prompt_hashes", true
    WHERE EXISTS (SELECT 1 FROM "user" u WHERE u."id" = OLD."user_id")
      AND EXISTS (SELECT 1 FROM "organization" o WHERE o."id" = OLD."organization_id")
    ON CONFLICT ("organization_id", "user_id", "piece_key") DO UPDATE SET
      "prompt_hashes" = CASE
        WHEN "dreamer_tombstones"."prompt_hashes" IS NULL OR excluded."prompt_hashes" IS NULL THEN NULL
        ELSE ARRAY(SELECT DISTINCT h FROM unnest("dreamer_tombstones"."prompt_hashes" || excluded."prompt_hashes") h ORDER BY h)
      END,
      "direct" = true;
  END IF;
  RETURN NULL;
END;
$$;--> statement-breakpoint
CREATE TRIGGER "dreamer_records_tombstone" AFTER DELETE ON "dreamer_records" FOR EACH ROW EXECUTE FUNCTION "dreamer_records_tombstone"();--> statement-breakpoint
-- Only dreamer v2 writes evidence: records and the links of insights and
-- lessons to their entries. A v2 transaction says so with SET LOCAL
-- dreamer.v2 = 'on' (enableDreamerWrites, models/dreamer-write.ts); a write
-- a cascade makes (deleting a person, an organization, an insight or a
-- lesson) passes too. ROLLOUT: an older (v1) pod still running during the
-- rolling deploy fails every such write, in a transaction that keeps
-- nothing of it: its dreamer run mines no session (v1 skips a session whose
-- record it cannot store, before it saves the session's miner state) and is
-- marked failed when it stores its output, or ends with nothing new (a run
-- to start again after the rollout); its record upload and record deletion
-- answer with an error (to retry). Otherwise a v1 write would bypass the
-- tombstones and the run fences v2 keeps.
CREATE FUNCTION "dreamer_v2_writes_only"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF pg_trigger_depth() > 1 OR current_setting('dreamer.v2', true) = 'on' THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'dreamer evidence (%) is written only by dreamer v2: an older Archestra version is still running', TG_TABLE_NAME
    USING ERRCODE = 'object_not_in_prerequisite_state';
END;
$$;--> statement-breakpoint
CREATE TRIGGER "dreamer_v2_writes_only" BEFORE INSERT OR UPDATE OR DELETE ON "dreamer_records" FOR EACH ROW EXECUTE FUNCTION "dreamer_v2_writes_only"();--> statement-breakpoint
CREATE TRIGGER "dreamer_v2_writes_only" BEFORE INSERT OR UPDATE OR DELETE ON "dreamer_insight_entries" FOR EACH ROW EXECUTE FUNCTION "dreamer_v2_writes_only"();--> statement-breakpoint
CREATE TRIGGER "dreamer_v2_writes_only" BEFORE INSERT OR UPDATE OR DELETE ON "dreamer_lesson_entries" FOR EACH ROW EXECUTE FUNCTION "dreamer_v2_writes_only"();--> statement-breakpoint
ALTER TABLE "dreamer_lessons" ADD COLUMN "why_none_category" text;--> statement-breakpoint
ALTER TABLE "dreamer_insights" ADD COLUMN "kind" text;--> statement-breakpoint
ALTER TABLE "dreamer_insights" ADD COLUMN "description" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "dreamer_insights" ADD COLUMN "quotes" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "dreamer_insights" ADD CONSTRAINT "dreamer_insights_kind_check" CHECK ("dreamer_insights"."kind" in ('problem', 'chore'));