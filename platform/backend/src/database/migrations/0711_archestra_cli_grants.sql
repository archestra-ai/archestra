-- drizzle-migration-linter: allow-breaking
-- drizzle-migration-linter: reason=archestra_cli_grants is created empty here, so its keys and its index check no rows before the backfill below fills it from the grants' own setups. The cascades are intended: a grant's row ends with its person or organization.
CREATE TABLE "archestra_cli_grants" (
	"grant_id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"organization_id" text NOT NULL,
	"device_name" text,
	"platform" text,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "archestra_cli_grants" ADD CONSTRAINT "archestra_cli_grants_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "archestra_cli_grants" ADD CONSTRAINT "archestra_cli_grants_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "archestra_cli_grants_user_org_idx" ON "archestra_cli_grants" USING btree ("user_id","organization_id");
--> statement-breakpoint
-- Every CLI grant issued so far has its person, organization and computer
-- on its setups: the first setup of each grant names them.
INSERT INTO "archestra_cli_grants" ("grant_id", "user_id", "organization_id", "device_name", "platform", "created_at")
SELECT DISTINCT ON ("oauth_grant_id") "oauth_grant_id", "user_id", "organization_id", "device_name", "platform", "created_at"
FROM "connection_setups"
WHERE "oauth_grant_id" IS NOT NULL
ORDER BY "oauth_grant_id", "created_at"
ON CONFLICT ("grant_id") DO NOTHING;
