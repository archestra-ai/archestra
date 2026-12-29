ALTER TABLE "guardrails_deployment" ADD COLUMN "annotator_model_pool_id" uuid;--> statement-breakpoint
ALTER TABLE "guardrails_deployment" ADD COLUMN "review_summary_model_pool_id" uuid;--> statement-breakpoint
ALTER TABLE "organization" ADD COLUMN "default_model_pool_id" uuid;--> statement-breakpoint
ALTER TABLE "guardrails_deployment" ADD CONSTRAINT "guardrails_deployment_annotator_model_pool_id_model_pools_id_fk" FOREIGN KEY ("annotator_model_pool_id") REFERENCES "public"."model_pools"("id") ON DELETE set null ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "guardrails_deployment" VALIDATE CONSTRAINT "guardrails_deployment_annotator_model_pool_id_model_pools_id_fk";--> statement-breakpoint
ALTER TABLE "guardrails_deployment" ADD CONSTRAINT "guardrails_deployment_review_summary_model_pool_id_model_pools_id_fk" FOREIGN KEY ("review_summary_model_pool_id") REFERENCES "public"."model_pools"("id") ON DELETE set null ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "guardrails_deployment" VALIDATE CONSTRAINT "guardrails_deployment_review_summary_model_pool_id_model_pools_id_fk";--> statement-breakpoint
ALTER TABLE "organization" ADD CONSTRAINT "organization_default_model_pool_id_model_pools_id_fk" FOREIGN KEY ("default_model_pool_id") REFERENCES "public"."model_pools"("id") ON DELETE set null ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "organization" VALIDATE CONSTRAINT "organization_default_model_pool_id_model_pools_id_fk";