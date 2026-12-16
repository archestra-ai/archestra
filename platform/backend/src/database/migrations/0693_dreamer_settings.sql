-- drizzle-migration-linter: allow-breaking
-- drizzle-migration-linter: reason=All constraints target dreamer_settings, created empty in this migration. There are no existing rows to check. Deleting an organization removes its settings; deleting a model or an LLM API key only clears the setting that names it.
CREATE TABLE "dreamer_settings" (
	"organization_id" text PRIMARY KEY NOT NULL,
	"miner_llm_api_key_id" uuid,
	"miner_model_id" uuid,
	"run_llm_api_key_id" uuid,
	"run_model_id" uuid,
	"thresholds" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "dreamer_runs" ADD COLUMN "sessions_limit" integer;--> statement-breakpoint
ALTER TABLE "dreamer_runs" ADD COLUMN "sessions" integer;--> statement-breakpoint
ALTER TABLE "dreamer_runs" ADD COLUMN "stage" text;--> statement-breakpoint
ALTER TABLE "dreamer_runs" ADD COLUMN "calls_done" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "dreamer_settings" ADD CONSTRAINT "dreamer_settings_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dreamer_settings" ADD CONSTRAINT "dreamer_settings_miner_llm_api_key_id_chat_api_keys_id_fk" FOREIGN KEY ("miner_llm_api_key_id") REFERENCES "public"."chat_api_keys"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dreamer_settings" ADD CONSTRAINT "dreamer_settings_miner_model_id_models_id_fk" FOREIGN KEY ("miner_model_id") REFERENCES "public"."models"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dreamer_settings" ADD CONSTRAINT "dreamer_settings_run_llm_api_key_id_chat_api_keys_id_fk" FOREIGN KEY ("run_llm_api_key_id") REFERENCES "public"."chat_api_keys"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dreamer_settings" ADD CONSTRAINT "dreamer_settings_run_model_id_models_id_fk" FOREIGN KEY ("run_model_id") REFERENCES "public"."models"("id") ON DELETE set null ON UPDATE no action;