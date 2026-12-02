-- drizzle-migration-linter: allow-breaking
-- drizzle-migration-linter: reason=The unique index is on resource_name_claims, which this migration creates empty and leaves empty, so it validates no existing rows and no older writer writes to it.
CREATE TABLE "resource_name_claims" (
	"resource_kind" text NOT NULL,
	"resource_id" text NOT NULL,
	"organization_id" text NOT NULL,
	"name_key" text NOT NULL,
	CONSTRAINT "resource_name_claims_resource_kind_resource_id_pk" PRIMARY KEY("resource_kind","resource_id")
);
--> statement-breakpoint
CREATE UNIQUE INDEX "resource_name_claims_name_key_uidx" ON "resource_name_claims" USING btree ("organization_id","resource_kind","name_key");