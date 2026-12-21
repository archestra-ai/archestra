-- drizzle-migration-linter: allow-breaking
-- drizzle-migration-linter: reason=Moves the issuer of every federated credential into an organization-level workload identity provider. The backfill creates one provider per issuer an organization's credentials name, reading keys from the issuer's metadata as federated credentials always have, and points each credential at it, so existing credentials keep signing in. issuer itself stays, nullable and no longer read or written. The two federated credential tables hold a few rows per service account or OAuth client, so SET NOT NULL's scan and the brief ACCESS EXCLUSIVE locks are negligible. workload_identity_providers and oauth_client_workload_agents are new and empty. The provider foreign keys restrict deletes: a provider still named by a credential cannot be deleted. Deleting a credential forgets the agents it admitted (cascade). oauth_access_token and internal_mcp_catalog gain nullable columns with no default, constraint or index, which rewrites and validates nothing. An access token issued to an agent stops working when the agent is gone, checked where the token is used, so no cascade or index reaches oauth_access_token. Its two ALTERs take ACCESS EXCLUSIVE for O(1) catalog work and are issued last; lock_timeout bounds every wait, so a long-running transaction fails this migration (retried on the next deploy) instead of stalling token lookups.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
CREATE TABLE "workload_identity_providers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"name" text NOT NULL,
	"issuer" text NOT NULL,
	"key_source" text NOT NULL,
	"jwks_url" text,
	"jwks" jsonb,
	"created_by" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "workload_identity_providers" ADD CONSTRAINT "workload_identity_providers_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workload_identity_providers" ADD CONSTRAINT "workload_identity_providers_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "workload_identity_providers_org_issuer_unique_idx" ON "workload_identity_providers" USING btree ("organization_id","issuer");--> statement-breakpoint
CREATE UNIQUE INDEX "workload_identity_providers_org_name_unique_idx" ON "workload_identity_providers" USING btree ("organization_id","name");--> statement-breakpoint
ALTER TABLE "service_account_federated_credentials" ADD COLUMN "provider_id" uuid;--> statement-breakpoint
ALTER TABLE "oauth_client_federated_credentials" ADD COLUMN "provider_id" uuid;--> statement-breakpoint
ALTER TABLE "oauth_client_federated_credentials" ADD COLUMN "admits" text DEFAULT 'subject' NOT NULL;--> statement-breakpoint
-- One provider per issuer an organization's credentials name: a well-known
-- issuer by its usual name (WELL_KNOWN_WORKLOAD_ISSUERS in shared), any other
-- by the issuer without its scheme. Keys come from the issuer's metadata, as
-- they always have for federated credentials.
INSERT INTO "workload_identity_providers" ("organization_id", "name", "issuer", "key_source")
SELECT DISTINCT "organization_id",
	CASE "issuer"
		WHEN 'https://token.actions.githubusercontent.com' THEN 'GitHub Actions'
		WHEN 'https://gitlab.com' THEN 'GitLab.com'
		WHEN 'https://accounts.google.com' THEN 'Google Cloud'
		ELSE regexp_replace("issuer", '^https://', '')
	END,
	"issuer", 'issuer_metadata'
FROM (
	SELECT "organization_id", "issuer" FROM "service_account_federated_credentials"
	UNION
	SELECT "organization_id", "issuer" FROM "oauth_client_federated_credentials"
) AS "issuers";--> statement-breakpoint
UPDATE "service_account_federated_credentials" AS "credential"
SET "provider_id" = "provider"."id"
FROM "workload_identity_providers" AS "provider"
WHERE "provider"."organization_id" = "credential"."organization_id"
	AND "provider"."issuer" = "credential"."issuer";--> statement-breakpoint
UPDATE "oauth_client_federated_credentials" AS "credential"
SET "provider_id" = "provider"."id"
FROM "workload_identity_providers" AS "provider"
WHERE "provider"."organization_id" = "credential"."organization_id"
	AND "provider"."issuer" = "credential"."issuer";--> statement-breakpoint
ALTER TABLE "service_account_federated_credentials" ALTER COLUMN "provider_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "oauth_client_federated_credentials" ALTER COLUMN "provider_id" SET NOT NULL;--> statement-breakpoint
DROP INDEX "service_account_federated_credentials_sa_issuer_idx";--> statement-breakpoint
DROP INDEX "oauth_client_federated_credentials_client_issuer_idx";--> statement-breakpoint
ALTER TABLE "service_account_federated_credentials" ALTER COLUMN "issuer" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "oauth_client_federated_credentials" ALTER COLUMN "issuer" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "oauth_client_federated_credentials" ALTER COLUMN "audience" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "oauth_client_federated_credentials" ALTER COLUMN "subject" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "service_account_federated_credentials" ADD CONSTRAINT "service_account_federated_credentials_provider_id_workload_identity_providers_id_fk" FOREIGN KEY ("provider_id") REFERENCES "public"."workload_identity_providers"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oauth_client_federated_credentials" ADD CONSTRAINT "oauth_client_federated_credentials_provider_id_workload_identity_providers_id_fk" FOREIGN KEY ("provider_id") REFERENCES "public"."workload_identity_providers"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "service_account_federated_credentials_provider_idx" ON "service_account_federated_credentials" USING btree ("provider_id");--> statement-breakpoint
CREATE INDEX "oauth_client_federated_credentials_provider_idx" ON "oauth_client_federated_credentials" USING btree ("provider_id");--> statement-breakpoint
ALTER TABLE "oauth_client_federated_credentials" ADD CONSTRAINT "oauth_client_federated_credentials_admits_check" CHECK (("oauth_client_federated_credentials"."admits" = 'subject' and "oauth_client_federated_credentials"."audience" is not null and "oauth_client_federated_credentials"."subject" is not null) or ("oauth_client_federated_credentials"."admits" = 'any_agent' and "oauth_client_federated_credentials"."audience" is null and "oauth_client_federated_credentials"."subject" is null));--> statement-breakpoint
CREATE TABLE "oauth_client_workload_agents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"credential_id" uuid NOT NULL,
	"subject" text NOT NULL,
	"nickname" text,
	"first_seen_at" timestamp DEFAULT now() NOT NULL,
	"last_seen_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "oauth_client_workload_agents" ADD CONSTRAINT "oauth_client_workload_agents_credential_id_oauth_client_federated_credentials_id_fk" FOREIGN KEY ("credential_id") REFERENCES "public"."oauth_client_federated_credentials"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "oauth_client_workload_agents_credential_subject_unique_idx" ON "oauth_client_workload_agents" USING btree ("credential_id","subject");--> statement-breakpoint
ALTER TABLE "internal_mcp_catalog" ADD COLUMN "workload_grant_config" jsonb;--> statement-breakpoint
ALTER TABLE "oauth_access_token" ADD COLUMN "workload_agent_id" uuid;--> statement-breakpoint
ALTER TABLE "oauth_access_token" ADD COLUMN "bound_gateway_id" uuid;