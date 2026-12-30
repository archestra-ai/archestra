ALTER TABLE "virtual_api_keys" ADD COLUMN "model_pool_id" uuid;--> statement-breakpoint
ALTER TABLE "virtual_api_keys" ADD COLUMN "model_pool_model" text;--> statement-breakpoint
ALTER TABLE "virtual_api_keys" ADD CONSTRAINT "virtual_api_keys_model_pool_id_model_pools_id_fk" FOREIGN KEY ("model_pool_id") REFERENCES "public"."model_pools"("id") ON DELETE set null ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "virtual_api_keys" VALIDATE CONSTRAINT "virtual_api_keys_model_pool_id_model_pools_id_fk";