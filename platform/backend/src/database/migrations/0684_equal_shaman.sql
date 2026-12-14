-- drizzle-migration-linter: allow-breaking
-- drizzle-migration-linter: reason=model_labels is a small table that only catalog admins write, rarely. During the rollout an older pod's model label edit fails the new NOT NULL and succeeds once the rollout ends; the unique index that replaces the primary key and the foreign key validate rows this migration has just backfilled from existing organizations.
ALTER TABLE "organization" ADD COLUMN "iac_managed_label" jsonb;--> statement-breakpoint
-- Model labels become per organization. The models catalog stays shared by the
-- deployment, but one organization's labels (the IaC lock's among them) must
-- never reach another.
ALTER TABLE "model_labels" ADD COLUMN "organization_id" text;--> statement-breakpoint
-- The copies below share (model_id, key_id) with the rows they come from.
ALTER TABLE "model_labels" DROP CONSTRAINT "model_labels_model_id_key_id_pk";--> statement-breakpoint
-- Until now every organization saw the same labels, so each keeps a copy of
-- them. With one organization (all deployments today) this is an assignment.
INSERT INTO "model_labels" ("model_id", "organization_id", "key_id", "value_id", "created_at")
SELECT ml."model_id", o."id", ml."key_id", ml."value_id", ml."created_at"
FROM "model_labels" ml
CROSS JOIN "organization" o
WHERE ml."organization_id" IS NULL;--> statement-breakpoint
DELETE FROM "model_labels" WHERE "organization_id" IS NULL;--> statement-breakpoint
ALTER TABLE "model_labels" ALTER COLUMN "organization_id" SET NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "model_labels_model_organization_key_idx" ON "model_labels" USING btree ("model_id","organization_id","key_id");--> statement-breakpoint
ALTER TABLE "model_labels" ADD CONSTRAINT "model_labels_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "model_labels_organization_id_idx" ON "model_labels" USING btree ("organization_id");
