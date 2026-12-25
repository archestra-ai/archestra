-- drizzle-migration-linter: allow-breaking
-- drizzle-migration-linter: reason=Nothing here can fail on existing rows or break a writer of the release before. owner_id and actor_id are generated columns, computed for every row from user_id / actor_user_id, which older writers keep setting. The two indexes are rebuilt in this transaction over those generated columns, which equal the old columns for every existing row, so uniqueness of a project name per owner is never absent and cannot newly fail. Both foreign keys are on columns added here, all NULL. Both checks hold for every existing row (the user column was NOT NULL) and for older writers.
DROP INDEX "projects_user_name_uidx";--> statement-breakpoint
DROP INDEX "schedule_triggers_actor_user_id_idx";--> statement-breakpoint
ALTER TABLE "projects" ALTER COLUMN "user_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "schedule_triggers" ALTER COLUMN "actor_user_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "owner_service_account_id" uuid;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "owner_id" text GENERATED ALWAYS AS (coalesce(user_id, 'service-account:' || owner_service_account_id::text)) STORED NOT NULL;--> statement-breakpoint
ALTER TABLE "schedule_triggers" ADD COLUMN "actor_service_account_id" uuid;--> statement-breakpoint
ALTER TABLE "schedule_triggers" ADD COLUMN "actor_id" text GENERATED ALWAYS AS (coalesce(actor_user_id, 'service-account:' || actor_service_account_id::text)) STORED NOT NULL;--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_owner_service_account_id_service_accounts_id_fk" FOREIGN KEY ("owner_service_account_id") REFERENCES "public"."service_accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "schedule_triggers" ADD CONSTRAINT "schedule_triggers_actor_service_account_id_service_accounts_id_fk" FOREIGN KEY ("actor_service_account_id") REFERENCES "public"."service_accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "projects_user_name_uidx" ON "projects" USING btree ("owner_id","name") WHERE "projects"."deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX "schedule_triggers_actor_user_id_idx" ON "schedule_triggers" USING btree ("actor_id");--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_one_owner_check" CHECK (num_nonnulls("projects"."user_id", "projects"."owner_service_account_id") = 1);--> statement-breakpoint
ALTER TABLE "schedule_triggers" ADD CONSTRAINT "schedule_triggers_one_actor_check" CHECK (num_nonnulls("schedule_triggers"."actor_user_id", "schedule_triggers"."actor_service_account_id") = 1);