-- drizzle-migration-linter: allow-breaking
-- drizzle-migration-linter: reason=Creates three new, empty tables (and their indexes), replaces the rollup's mark function, and adds triggers on mcp_tool_calls and interactions. CREATE TRIGGER takes SHARE ROW EXCLUSIVE on each table: it waits for in-flight writes and blocks new ones until this transaction commits. It is O(1) catalog work issued last, and lock_timeout bounds the wait, so a long-running transaction fails this migration (retried on the next deploy) instead of stalling the LLM proxy or the MCP gateway. History is filled in by the periodic llm_usage_rollup task, never in this transaction.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
CREATE TABLE "agent_usage_rollup_dirty" (
	"hour" timestamp PRIMARY KEY NOT NULL,
	"version" bigint DEFAULT 1 NOT NULL,
	"settle_after" bigint
);
--> statement-breakpoint
CREATE TABLE "llm_session_hourly" (
	"hour" timestamp NOT NULL,
	"session_id" varchar NOT NULL,
	"profile_id" uuid,
	"interaction_id" uuid NOT NULL,
	"started_at" timestamp NOT NULL,
	"source" varchar,
	"external_agent_id" varchar,
	"user_id" text,
	"passthrough_virtual_key_id" uuid
);
--> statement-breakpoint
CREATE TABLE "mcp_tool_call_hourly" (
	"hour" timestamp NOT NULL,
	"agent_id" uuid,
	"app_id" uuid,
	"owner_type" varchar NOT NULL,
	"user_id" text,
	"oauth_client_id" text,
	"source" varchar,
	"auth_method" varchar,
	"run" boolean NOT NULL,
	"calls" integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE "llm_usage_rollup_state" ADD COLUMN "agent_usage_from" timestamp;--> statement-breakpoint
ALTER TABLE "llm_usage_rollup_state" ADD COLUMN "agent_usage_through" timestamp;--> statement-breakpoint
CREATE INDEX "llm_session_hourly_hour_idx" ON "llm_session_hourly" USING btree ("hour");--> statement-breakpoint
CREATE INDEX "mcp_tool_call_hourly_hour_idx" ON "mcp_tool_call_hourly" USING btree ("hour");
--> statement-breakpoint
-- Agent usage (sessions, tool calls) reads two more rollups, which the
-- llm_usage_rollup task computes with llm_usage_hourly. Hours rolled before
-- this migration have no rows in them, so [agent_usage_from,
-- agent_usage_through) starts empty at rolled_through. Agent usage reads the
-- hours outside it from raw rows while the task fills them in: hours an older
-- version rolls during the rollout first, then history, newest first.
UPDATE "llm_usage_rollup_state"
SET "agent_usage_from" = "rolled_through", "agent_usage_through" = "rolled_through"
WHERE "id" = 1;
--> statement-breakpoint
-- Every mark also goes to agent_usage_rollup_dirty, which only a version that
-- computes the agent usage rollups clears: an older version still running
-- during the rollout clears llm_usage_rollup_dirty marks without recomputing
-- them. Otherwise as in 0623. Replacing the function takes no table lock.
CREATE OR REPLACE FUNCTION llm_usage_rollup_mark_hour(marked timestamp) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  remembered text := COALESCE(current_setting('archestra.llm_usage_rollup_marked', true), '');
  key text := ' ' || extract(epoch FROM marked)::bigint || ' ';
BEGIN
  IF marked IS NULL OR strpos(remembered, key) > 0 THEN
    RETURN;
  END IF;
  INSERT INTO llm_usage_rollup_dirty AS dirty (hour) VALUES (marked)
  ON CONFLICT (hour) DO UPDATE SET version = dirty.version + 1, settle_after = NULL
  WHERE dirty.xmin <> pg_current_xact_id()::xid;
  INSERT INTO agent_usage_rollup_dirty AS dirty (hour) VALUES (marked)
  ON CONFLICT (hour) DO UPDATE SET version = dirty.version + 1, settle_after = NULL
  WHERE dirty.xmin <> pg_current_xact_id()::xid;
  -- At most a few hundred hours, so each lookup stays cheap.
  IF length(remembered) > 4096 THEN
    remembered := '';
  END IF;
  PERFORM set_config('archestra.llm_usage_rollup_marked', remembered || key, true);
END;
$$;
--> statement-breakpoint
-- Tool calls mark hours as interactions do (0623): the trigger functions only
-- read created_at, so the interaction ones serve this table too. A call
-- stamped well before it is written is marked; an ordinary one is covered by
-- the settle pass.
CREATE TRIGGER llm_usage_rollup_tool_call_inserted AFTER INSERT ON mcp_tool_calls FOR EACH ROW
  WHEN (NEW.created_at < clock_timestamp() - interval '5 minutes')
  EXECUTE FUNCTION llm_usage_rollup_on_interaction_insert();
--> statement-breakpoint
-- Column-specific: the columns mcp_tool_call_hourly is computed from, so
-- rewrites of a call's content never fire it. Foreign-key SET NULL actions are
-- updates of these columns.
CREATE TRIGGER llm_usage_rollup_tool_call_updated AFTER UPDATE OF created_at, method, owner_type, agent_id, app_id, user_id, oauth_client_id, source, auth_method, run_id ON mcp_tool_calls FOR EACH ROW
  WHEN ((OLD.created_at, OLD.method, OLD.owner_type, OLD.agent_id, OLD.app_id, OLD.user_id, OLD.oauth_client_id, OLD.source, OLD.auth_method, OLD.run_id) IS DISTINCT FROM (NEW.created_at, NEW.method, NEW.owner_type, NEW.agent_id, NEW.app_id, NEW.user_id, NEW.oauth_client_id, NEW.source, NEW.auth_method, NEW.run_id))
  EXECUTE FUNCTION llm_usage_rollup_on_interaction_update();
--> statement-breakpoint
CREATE TRIGGER llm_usage_rollup_tool_call_deleted AFTER DELETE ON mcp_tool_calls REFERENCING OLD TABLE AS removed FOR EACH STATEMENT
  EXECUTE FUNCTION llm_usage_rollup_on_interaction_delete();
--> statement-breakpoint
-- llm_session_hourly also reads interactions.session_id, which the update
-- trigger of 0623 does not watch. It is only set when an interaction is
-- written; this trigger keeps a later change from going unmarked. A trigger of
-- its own, since replacing that one would take an ACCESS EXCLUSIVE lock.
CREATE TRIGGER llm_usage_rollup_interaction_session_updated AFTER UPDATE OF session_id ON interactions FOR EACH ROW
  WHEN (OLD.session_id IS DISTINCT FROM NEW.session_id)
  EXECUTE FUNCTION llm_usage_rollup_on_interaction_update();
