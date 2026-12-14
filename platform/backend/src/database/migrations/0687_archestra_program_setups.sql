-- drizzle-migration-linter: allow-breaking
-- drizzle-migration-linter: reason=The unique index is on revoke_token_hash, a column this migration adds as nullable with no default: every existing row holds null, which a unique index does not compare, so it validates nothing and cannot fail. No older writer sets the column. The two boolean columns have constant defaults and connect_result is nullable with no default, so adding them rewrites no rows.
ALTER TABLE "connection_setups" ADD COLUMN "skills_default" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "connection_setups" ADD COLUMN "plugins_default" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "connection_setups" ADD COLUMN "revoke_token_hash" text;--> statement-breakpoint
ALTER TABLE "connection_setups" ADD COLUMN "connect_result" jsonb;--> statement-breakpoint
CREATE UNIQUE INDEX "connection_setups_revoke_token_hash_idx" ON "connection_setups" USING btree ("revoke_token_hash");