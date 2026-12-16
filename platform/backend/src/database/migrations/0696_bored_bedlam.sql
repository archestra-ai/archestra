-- drizzle-migration-linter: reason=Creates three new, empty tables and adds triggers on interactions and interaction_billing. CREATE TRIGGER takes SHARE ROW EXCLUSIVE on each table: it waits for in-flight writes and blocks new ones until this transaction commits. It is O(1) catalog work issued last, and lock_timeout bounds the wait, so a long-running transaction fails this migration (retried on the next deploy) instead of stalling the LLM proxy. Nothing is backfilled: readers take the hours before the totals started from raw rows.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
CREATE TABLE "default_user_limit_interaction_usage" (
	"user_id" text NOT NULL,
	"hour" timestamp NOT NULL,
	"profile_id" uuid,
	"environment_id" uuid,
	"model" varchar,
	"cost" numeric DEFAULT '0' NOT NULL,
	"input_tokens" bigint DEFAULT 0 NOT NULL,
	"output_tokens" bigint DEFAULT 0 NOT NULL,
	"unpriced_input_tokens" bigint DEFAULT 0 NOT NULL,
	"unpriced_output_tokens" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "default_user_limit_interaction_usage_key" UNIQUE NULLS NOT DISTINCT("user_id","hour","profile_id","environment_id","model")
);
--> statement-breakpoint
CREATE TABLE "default_user_limit_receipt_usage" (
	"organization_id" text NOT NULL,
	"user_id" text NOT NULL,
	"hour" timestamp NOT NULL,
	"environment_id" uuid,
	"model" text,
	"model_aliases" jsonb,
	"issues" jsonb,
	"cost" numeric DEFAULT '0' NOT NULL,
	"input_tokens" bigint DEFAULT 0 NOT NULL,
	"output_tokens" bigint DEFAULT 0 NOT NULL,
	"receipts" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "default_user_limit_receipt_usage_key" UNIQUE NULLS NOT DISTINCT("organization_id","user_id","hour","environment_id","model","model_aliases","issues")
);
--> statement-breakpoint
CREATE TABLE "default_user_limit_usage_state" (
	"id" integer PRIMARY KEY NOT NULL,
	"counted_from" timestamp NOT NULL
);
--> statement-breakpoint
CREATE INDEX "default_user_limit_interaction_usage_hour_idx" ON "default_user_limit_interaction_usage" USING btree ("hour");--> statement-breakpoint
CREATE INDEX "default_user_limit_receipt_usage_hour_idx" ON "default_user_limit_receipt_usage" USING btree ("hour");
--> statement-breakpoint
-- One call's amount toward default user limits, added (sign 1) or taken back
-- (sign -1). The caller has checked that the call has no enforced billing
-- receipt; such a call counts through its receipt. Calls older than any limit
-- window (the longest is a month) are left out, and their hours pruned.
CREATE FUNCTION default_user_limit_usage_add_interaction(item interactions, sign integer) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF item.user_id IS NULL OR item.billing_mode IS DISTINCT FROM 'metered' OR item.billing_team_id IS NOT NULL THEN
    RETURN;
  END IF;
  IF item.created_at < now()::timestamp - interval '40 days' THEN
    RETURN;
  END IF;
  -- Media whose cost is unavailable is not counted at all.
  IF (item.response->'__mediaUsage'->>'costAvailable') = 'false' THEN
    RETURN;
  END IF;
  INSERT INTO default_user_limit_interaction_usage AS usage
    (user_id, hour, profile_id, environment_id, model, cost, input_tokens, output_tokens, unpriced_input_tokens, unpriced_output_tokens)
  VALUES (
    item.user_id, date_trunc('hour', item.created_at), item.profile_id, item.environment_id, item.model,
    sign * COALESCE(item.cost, 0),
    sign * COALESCE(item.input_tokens, 0),
    sign * COALESCE(item.output_tokens, 0),
    CASE WHEN item.cost IS NULL THEN sign * COALESCE(item.input_tokens, 0) ELSE 0 END,
    CASE WHEN item.cost IS NULL THEN sign * COALESCE(item.output_tokens, 0) ELSE 0 END
  )
  ON CONFLICT ON CONSTRAINT default_user_limit_interaction_usage_key DO UPDATE SET
    cost = usage.cost + EXCLUDED.cost,
    input_tokens = usage.input_tokens + EXCLUDED.input_tokens,
    output_tokens = usage.output_tokens + EXCLUDED.output_tokens,
    unpriced_input_tokens = usage.unpriced_input_tokens + EXCLUDED.unpriced_input_tokens,
    unpriced_output_tokens = usage.unpriced_output_tokens + EXCLUDED.unpriced_output_tokens;
END;
$$;
--> statement-breakpoint
-- One receipt's amount, split by the models it charged, added or taken back.
-- Components go in model order, so concurrent writers lock rows in one order.
CREATE FUNCTION default_user_limit_usage_add_receipt(receipt interaction_billing, sign integer) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  component jsonb;
BEGIN
  IF receipt.organization_id IS NULL OR receipt.user_id IS NULL OR receipt.billing_mode IS DISTINCT FROM 'metered' OR receipt.billing_team_id IS NOT NULL THEN
    RETURN;
  END IF;
  IF (receipt.usage->>'mode') IS DISTINCT FROM 'enforce' OR receipt.created_at < now()::timestamp - interval '40 days' THEN
    RETURN;
  END IF;
  FOR component IN
    SELECT value FROM jsonb_array_elements(
      CASE WHEN jsonb_typeof(receipt.usage->'components') = 'array' THEN receipt.usage->'components' ELSE '[]'::jsonb END
    ) ORDER BY value->>'model', value->'modelAliases'
  LOOP
    INSERT INTO default_user_limit_receipt_usage AS usage
      (organization_id, user_id, hour, environment_id, model, model_aliases, issues, cost, input_tokens, output_tokens)
    VALUES (
      receipt.organization_id, receipt.user_id, date_trunc('hour', receipt.created_at), receipt.environment_id,
      component->>'model', component->'modelAliases', NULL,
      sign * COALESCE((component->>'cost')::numeric, 0),
      sign * COALESCE((component->>'inputTokens')::bigint, 0),
      sign * COALESCE((component->>'outputTokens')::bigint, 0)
    )
    ON CONFLICT ON CONSTRAINT default_user_limit_receipt_usage_key DO UPDATE SET
      cost = usage.cost + EXCLUDED.cost,
      input_tokens = usage.input_tokens + EXCLUDED.input_tokens,
      output_tokens = usage.output_tokens + EXCLUDED.output_tokens;
  END LOOP;
  -- Readers tell from these whether the spend includes estimated prices.
  IF jsonb_typeof(receipt.usage->'issues') = 'array' AND jsonb_array_length(receipt.usage->'issues') > 0 THEN
    INSERT INTO default_user_limit_receipt_usage AS usage
      (organization_id, user_id, hour, environment_id, model, model_aliases, issues, receipts)
    VALUES (
      receipt.organization_id, receipt.user_id, date_trunc('hour', receipt.created_at), receipt.environment_id,
      NULL, NULL, receipt.usage->'issues', sign
    )
    ON CONFLICT ON CONSTRAINT default_user_limit_receipt_usage_key DO UPDATE SET
      receipts = usage.receipts + EXCLUDED.receipts;
  END IF;
END;
$$;
--> statement-breakpoint
CREATE FUNCTION default_user_limit_usage_on_interaction_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN
    IF NOT EXISTS (SELECT 1 FROM interaction_billing WHERE interaction_id = OLD.id AND usage->>'mode' = 'enforce') THEN
      PERFORM default_user_limit_usage_add_interaction(OLD, -1);
    END IF;
  END IF;
  IF TG_OP <> 'DELETE' THEN
    IF NOT EXISTS (SELECT 1 FROM interaction_billing WHERE interaction_id = NEW.id AND usage->>'mode' = 'enforce') THEN
      PERFORM default_user_limit_usage_add_interaction(NEW, 1);
    END IF;
  END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
-- A receipt is normally written before its call, in the same transaction, so
-- the call is not counted when it is inserted. A receipt that becomes enforced
-- (or stops being so) after its call was written moves the call out of (or
-- back into) the totals.
CREATE FUNCTION default_user_limit_usage_on_receipt_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  was_enforced boolean := false;
  is_enforced boolean := false;
  item interactions;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    PERFORM default_user_limit_usage_add_receipt(OLD, -1);
    was_enforced := COALESCE(OLD.usage->>'mode' = 'enforce', false);
  END IF;
  IF TG_OP <> 'DELETE' THEN
    PERFORM default_user_limit_usage_add_receipt(NEW, 1);
    is_enforced := COALESCE(NEW.usage->>'mode' = 'enforce', false);
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.interaction_id = NEW.interaction_id AND was_enforced = is_enforced THEN
    RETURN NULL;
  END IF;
  IF was_enforced THEN
    SELECT * INTO item FROM interactions WHERE id = OLD.interaction_id;
    IF FOUND THEN
      PERFORM default_user_limit_usage_add_interaction(item, 1);
    END IF;
  END IF;
  IF is_enforced THEN
    SELECT * INTO item FROM interactions WHERE id = NEW.interaction_id;
    IF FOUND THEN
      PERFORM default_user_limit_usage_add_interaction(item, -1);
    END IF;
  END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
-- On a database that already holds calls, the totals start with the next
-- hour: every call of that hour is written after the triggers below exist.
-- Readers take earlier hours from raw rows, so nothing is backfilled here.
INSERT INTO default_user_limit_usage_state (id, counted_from)
SELECT 1, date_trunc('hour', now()::timestamp) + interval '1 hour'
WHERE EXISTS (SELECT 1 FROM interactions) OR EXISTS (SELECT 1 FROM interaction_billing);
--> statement-breakpoint
CREATE TRIGGER default_user_limit_usage_interaction_inserted AFTER INSERT ON interactions FOR EACH ROW
  WHEN (NEW.user_id IS NOT NULL)
  EXECUTE FUNCTION default_user_limit_usage_on_interaction_change();
--> statement-breakpoint
-- Column-specific, so updates of request content or session previews never
-- fire it. Foreign-key SET NULL actions are updates of these columns.
CREATE TRIGGER default_user_limit_usage_interaction_updated AFTER UPDATE OF id, user_id, created_at, profile_id, environment_id, model, billing_mode, billing_team_id, cost, input_tokens, output_tokens, response ON interactions FOR EACH ROW
  WHEN ((OLD.user_id IS NOT NULL OR NEW.user_id IS NOT NULL) AND (OLD.id, OLD.user_id, OLD.created_at, OLD.profile_id, OLD.environment_id, OLD.model, OLD.billing_mode, OLD.billing_team_id, OLD.cost, OLD.input_tokens, OLD.output_tokens, OLD.response->'__mediaUsage'->>'costAvailable') IS DISTINCT FROM (NEW.id, NEW.user_id, NEW.created_at, NEW.profile_id, NEW.environment_id, NEW.model, NEW.billing_mode, NEW.billing_team_id, NEW.cost, NEW.input_tokens, NEW.output_tokens, NEW.response->'__mediaUsage'->>'costAvailable'))
  EXECUTE FUNCTION default_user_limit_usage_on_interaction_change();
--> statement-breakpoint
-- Retention deletes calls far older than any limit window; those are skipped.
CREATE TRIGGER default_user_limit_usage_interaction_deleted AFTER DELETE ON interactions FOR EACH ROW
  WHEN (OLD.user_id IS NOT NULL AND OLD.created_at >= now()::timestamp - interval '40 days')
  EXECUTE FUNCTION default_user_limit_usage_on_interaction_change();
--> statement-breakpoint
CREATE TRIGGER default_user_limit_usage_receipt_inserted AFTER INSERT ON interaction_billing FOR EACH ROW
  EXECUTE FUNCTION default_user_limit_usage_on_receipt_change();
--> statement-breakpoint
CREATE TRIGGER default_user_limit_usage_receipt_updated AFTER UPDATE OF interaction_id, organization_id, user_id, environment_id, billing_mode, billing_team_id, usage, created_at ON interaction_billing FOR EACH ROW
  WHEN ((OLD.interaction_id, OLD.organization_id, OLD.user_id, OLD.environment_id, OLD.billing_mode, OLD.billing_team_id, OLD.usage, OLD.created_at) IS DISTINCT FROM (NEW.interaction_id, NEW.organization_id, NEW.user_id, NEW.environment_id, NEW.billing_mode, NEW.billing_team_id, NEW.usage, NEW.created_at))
  EXECUTE FUNCTION default_user_limit_usage_on_receipt_change();
--> statement-breakpoint
CREATE TRIGGER default_user_limit_usage_receipt_deleted AFTER DELETE ON interaction_billing FOR EACH ROW
  EXECUTE FUNCTION default_user_limit_usage_on_receipt_change();
