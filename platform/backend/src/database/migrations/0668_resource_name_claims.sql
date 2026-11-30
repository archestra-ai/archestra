-- drizzle-migration-linter: allow-breaking
-- drizzle-migration-linter: reason=Adds nullable columns without defaults and partial unique indexes that cover a row only while its name_key_source equals its name. Both columns are new, so they start NULL in every existing row and on inserts by an earlier release. No existing row is in any index, so no build can fail on stored duplicates, and update triggers discard stale claims when an earlier release renames a row. No row is updated or deleted.
-- The eight tables are read on most requests, so no lock here may last until
-- the migration batch commits:
-- 1. COMMIT ends drizzle-kit's batch transaction (as in 0609 and 0646). Each
--    statement after it commits on its own, so each ALTER holds its table
--    lock for one catalog update.
-- 2. The ALTERs run under the migration Job's lock_timeout (5 s). Only the
--    concurrent builds wait without a lock timeout for older snapshots, so
--    the ALTERs must stay above the SET.
-- 3. A failed concurrent build leaves an invalid index, which IF NOT EXISTS
--    would keep. The DO block then fails the migration, and
--    scripts/migrate-with-lock.mjs drops such leftovers before the rerun.
-- 4. Every statement can be run again. The closing BEGIN gives the
--    migrations after this one their transaction back.
-- 5. Rollback (if constraints must be lifted without rewinding the ledger):
--    run `DROP INDEX CONCURRENTLY IF EXISTS "<idx>";` on each of the 8
--    `*_name_key_uidx` indexes; the app works without them. Before rebuilding
--    them later, clear claims written while unindexed (`UPDATE <table> SET
--    name_key = NULL, name_key_source = NULL WHERE name_key IS NOT NULL;` plus
--    `name_key_base_url_source = NULL` on `chat_api_keys`), then re-run the 8
--    `CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS` statements.
COMMIT;--> statement-breakpoint
ALTER TABLE "organization_role" ADD COLUMN IF NOT EXISTS "name_key" text, ADD COLUMN IF NOT EXISTS "name_key_source" text;--> statement-breakpoint
ALTER TABLE "team" ADD COLUMN IF NOT EXISTS "name_key" text, ADD COLUMN IF NOT EXISTS "name_key_source" text;--> statement-breakpoint
ALTER TABLE "service_accounts" ADD COLUMN IF NOT EXISTS "name_key" text, ADD COLUMN IF NOT EXISTS "name_key_source" text;--> statement-breakpoint
ALTER TABLE "oauth_client" ADD COLUMN IF NOT EXISTS "name_key" text, ADD COLUMN IF NOT EXISTS "name_key_source" text;--> statement-breakpoint
ALTER TABLE "environments" ADD COLUMN IF NOT EXISTS "name_key" text, ADD COLUMN IF NOT EXISTS "name_key_source" text;--> statement-breakpoint
ALTER TABLE "credential_definitions" ADD COLUMN IF NOT EXISTS "name_key" text, ADD COLUMN IF NOT EXISTS "name_key_source" text;--> statement-breakpoint
ALTER TABLE "blob_providers" ADD COLUMN IF NOT EXISTS "name_key" text, ADD COLUMN IF NOT EXISTS "name_key_source" text;--> statement-breakpoint
ALTER TABLE "chat_api_keys" ADD COLUMN IF NOT EXISTS "name_key" text, ADD COLUMN IF NOT EXISTS "name_key_source" text, ADD COLUMN IF NOT EXISTS "name_key_base_url_source" text;--> statement-breakpoint
-- Clear a claim at the first write that changes its source. Otherwise an old
-- writer that renames a row away and back could revive its previous claim.
CREATE OR REPLACE FUNCTION clear_stale_resource_name_claim() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.name_key_source IS DISTINCT FROM NEW.name THEN
    NEW.name_key := NULL;
    NEW.name_key_source := NULL;
  END IF;
  RETURN NEW;
END $$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION clear_stale_provider_key_name_claim() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.name_key_source IS DISTINCT FROM NEW.name OR NEW.name_key_base_url_source IS DISTINCT FROM NEW.base_url THEN
    NEW.name_key := NULL;
    NEW.name_key_source := NULL;
    NEW.name_key_base_url_source := NULL;
  END IF;
  RETURN NEW;
END $$;--> statement-breakpoint
CREATE OR REPLACE TRIGGER clear_stale_name_claim BEFORE UPDATE OF name ON "organization_role" FOR EACH ROW WHEN (NEW.name_key IS NOT NULL) EXECUTE FUNCTION clear_stale_resource_name_claim();--> statement-breakpoint
CREATE OR REPLACE TRIGGER clear_stale_name_claim BEFORE UPDATE OF name ON "team" FOR EACH ROW WHEN (NEW.name_key IS NOT NULL) EXECUTE FUNCTION clear_stale_resource_name_claim();--> statement-breakpoint
CREATE OR REPLACE TRIGGER clear_stale_name_claim BEFORE UPDATE OF name ON "service_accounts" FOR EACH ROW WHEN (NEW.name_key IS NOT NULL) EXECUTE FUNCTION clear_stale_resource_name_claim();--> statement-breakpoint
CREATE OR REPLACE TRIGGER clear_stale_name_claim BEFORE UPDATE OF name ON "oauth_client" FOR EACH ROW WHEN (NEW.name_key IS NOT NULL) EXECUTE FUNCTION clear_stale_resource_name_claim();--> statement-breakpoint
CREATE OR REPLACE TRIGGER clear_stale_name_claim BEFORE UPDATE OF name ON "environments" FOR EACH ROW WHEN (NEW.name_key IS NOT NULL) EXECUTE FUNCTION clear_stale_resource_name_claim();--> statement-breakpoint
CREATE OR REPLACE TRIGGER clear_stale_name_claim BEFORE UPDATE OF name ON "credential_definitions" FOR EACH ROW WHEN (NEW.name_key IS NOT NULL) EXECUTE FUNCTION clear_stale_resource_name_claim();--> statement-breakpoint
CREATE OR REPLACE TRIGGER clear_stale_name_claim BEFORE UPDATE OF name ON "blob_providers" FOR EACH ROW WHEN (NEW.name_key IS NOT NULL) EXECUTE FUNCTION clear_stale_resource_name_claim();--> statement-breakpoint
CREATE OR REPLACE TRIGGER clear_stale_name_claim BEFORE UPDATE OF name, base_url ON chat_api_keys FOR EACH ROW WHEN (NEW.name_key IS NOT NULL) EXECUTE FUNCTION clear_stale_provider_key_name_claim();--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "organization_role_name_key_uidx" ON "organization_role" USING btree ("organization_id","name_key") WHERE "organization_role"."name_key_source" = "organization_role"."name";--> statement-breakpoint
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "team_name_key_uidx" ON "team" USING btree ("organization_id","name_key") WHERE "team"."name_key_source" = "team"."name";--> statement-breakpoint
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "service_accounts_name_key_uidx" ON "service_accounts" USING btree ("organization_id","name_key") WHERE "service_accounts"."name_key_source" = "service_accounts"."name";--> statement-breakpoint
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "oauth_client_name_key_uidx" ON "oauth_client" USING btree ("name_key") WHERE "oauth_client"."name_key_source" = "oauth_client"."name";--> statement-breakpoint
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "environments_name_key_uidx" ON "environments" USING btree ("organization_id","name_key") WHERE "environments"."name_key_source" = "environments"."name";--> statement-breakpoint
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "credential_definitions_name_key_uidx" ON "credential_definitions" USING btree ("organization_id","name_key") WHERE "credential_definitions"."name_key_source" = "credential_definitions"."name";--> statement-breakpoint
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "blob_providers_name_key_uidx" ON "blob_providers" USING btree ("organization_id","name_key") WHERE "blob_providers"."name_key_source" = "blob_providers"."name";--> statement-breakpoint
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "chat_api_keys_name_key_uidx" ON "chat_api_keys" USING btree ("organization_id","provider",coalesce("user_id", ''),"name_key") WHERE "chat_api_keys"."name_key_source" = "chat_api_keys"."name" AND "chat_api_keys"."name_key_base_url_source" IS NOT DISTINCT FROM "chat_api_keys"."base_url";--> statement-breakpoint
DO $$
DECLARE
  unusable text;
BEGIN
  SELECT string_agg(wanted.name, ', ')
  INTO unusable
  FROM unnest(ARRAY[
    'organization_role_name_key_uidx',
    'team_name_key_uidx',
    'service_accounts_name_key_uidx',
    'oauth_client_name_key_uidx',
    'environments_name_key_uidx',
    'credential_definitions_name_key_uidx',
    'blob_providers_name_key_uidx',
    'chat_api_keys_name_key_uidx'
  ]) AS wanted(name)
  LEFT JOIN pg_class c
    ON c.relname = wanted.name AND c.relnamespace = 'public'::regnamespace
  LEFT JOIN pg_index i ON i.indexrelid = c.oid
  WHERE i.indexrelid IS NULL OR NOT i.indisvalid;
  IF unusable IS NOT NULL THEN
    RAISE EXCEPTION 'Index build did not finish: %. Rerun the migration.', unusable;
  END IF;
END $$;--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
BEGIN;