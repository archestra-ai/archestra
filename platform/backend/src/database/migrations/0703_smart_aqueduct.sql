-- drizzle-migration-linter: allow-breaking
-- drizzle-migration-linter: reason=Creates two new, empty tables, so their constraints and indexes validate nothing. oauth_access_token and internal_mcp_catalog gain nullable columns with no default, constraint or index, which rewrites and validates nothing: existing rows are all NULL. The cascades are intended: deleting an OAuth client removes the workload identity providers it trusts, and deleting a provider forgets its agents. An access token issued to an agent stops working when the agent is gone, checked where the token is used, so no cascade or index reaches oauth_access_token. Its two ALTERs take ACCESS EXCLUSIVE for O(1) catalog work and are issued last; lock_timeout bounds every wait, so a long-running transaction fails this migration (retried on the next deploy) instead of stalling token lookups.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
CREATE TABLE "oauth_client_workload_agents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"provider_id" uuid NOT NULL,
	"subject" text NOT NULL,
	"nickname" text,
	"first_seen_at" timestamp DEFAULT now() NOT NULL,
	"last_seen_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "oauth_client_workload_identity_providers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"oauth_client_id" text NOT NULL,
	"name" text NOT NULL,
	"issuer" text NOT NULL,
	"key_source" text NOT NULL,
	"jwks_url" text,
	"jwks" jsonb,
	"claim_name" text DEFAULT '' NOT NULL,
	"claim_value" text DEFAULT '' NOT NULL,
	"max_agents" integer DEFAULT 1000 NOT NULL,
	"last_used_at" timestamp,
	"created_by" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "internal_mcp_catalog" ADD COLUMN "workload_grant_config" jsonb;--> statement-breakpoint
ALTER TABLE "oauth_client_workload_agents" ADD CONSTRAINT "oauth_client_workload_agents_provider_id_oauth_client_workload_identity_providers_id_fk" FOREIGN KEY ("provider_id") REFERENCES "public"."oauth_client_workload_identity_providers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oauth_client_workload_identity_providers" ADD CONSTRAINT "oauth_client_workload_identity_providers_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oauth_client_workload_identity_providers" ADD CONSTRAINT "oauth_client_workload_identity_providers_oauth_client_id_oauth_client_id_fk" FOREIGN KEY ("oauth_client_id") REFERENCES "public"."oauth_client"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oauth_client_workload_identity_providers" ADD CONSTRAINT "oauth_client_workload_identity_providers_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "oauth_client_workload_agents_provider_subject_unique_idx" ON "oauth_client_workload_agents" USING btree ("provider_id","subject");--> statement-breakpoint
CREATE INDEX "oauth_client_workload_identity_providers_client_idx" ON "oauth_client_workload_identity_providers" USING btree ("oauth_client_id");--> statement-breakpoint
CREATE UNIQUE INDEX "oauth_client_workload_identity_providers_client_name_unique_idx" ON "oauth_client_workload_identity_providers" USING btree ("oauth_client_id","name");--> statement-breakpoint
CREATE UNIQUE INDEX "oauth_client_workload_identity_providers_org_issuer_claim_unique_idx" ON "oauth_client_workload_identity_providers" USING btree ("organization_id","issuer","claim_name","claim_value");--> statement-breakpoint
ALTER TABLE "oauth_access_token" ADD COLUMN "workload_agent_id" uuid;--> statement-breakpoint
ALTER TABLE "oauth_access_token" ADD COLUMN "bound_gateway_id" uuid;