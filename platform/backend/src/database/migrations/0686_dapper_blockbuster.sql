-- drizzle-migration-linter: allow-breaking
-- drizzle-migration-linter: reason=The constraints and the unique index target dreamer_setups, created empty in this migration. There are no existing rows to validate or deduplicate. Deleting an organization or a user intentionally removes their dreamer setup.
CREATE TABLE "dreamer_setups" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"user_id" text NOT NULL,
	"setup" jsonb NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "dreamer_setups" ADD CONSTRAINT "dreamer_setups_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dreamer_setups" ADD CONSTRAINT "dreamer_setups_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "dreamer_setups_org_user_uidx" ON "dreamer_setups" USING btree ("organization_id","user_id");