ALTER TABLE "service_account_delegations" ADD COLUMN "created_by_service_account_id" uuid;--> statement-breakpoint
ALTER TABLE "service_account_delegations" ADD CONSTRAINT "service_account_delegations_created_by_service_account_id_service_accounts_id_fk" FOREIGN KEY ("created_by_service_account_id") REFERENCES "public"."service_accounts"("id") ON DELETE set null ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "service_account_delegations" VALIDATE CONSTRAINT "service_account_delegations_created_by_service_account_id_service_accounts_id_fk";
