CREATE TABLE "dreamer_user_settings" (
	"organization_id" text NOT NULL,
	"user_id" text NOT NULL,
	"instructions" text,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "dreamer_user_settings_organization_id_user_id_pk" PRIMARY KEY("organization_id","user_id")
);
--> statement-breakpoint
ALTER TABLE "agent_setup_items" ADD COLUMN "device_mtime" timestamp;--> statement-breakpoint
ALTER TABLE "dreamer_records" ADD COLUMN "triage" jsonb;--> statement-breakpoint
ALTER TABLE "dreamer_settings" ADD COLUMN "decision_llm_api_key_id" uuid;--> statement-breakpoint
ALTER TABLE "dreamer_settings" ADD COLUMN "decision_model_id" uuid;--> statement-breakpoint
ALTER TABLE "dreamer_settings" ADD COLUMN "instructions" text;--> statement-breakpoint
ALTER TABLE "dreamer_user_settings" ADD CONSTRAINT "dreamer_user_settings_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "dreamer_user_settings" VALIDATE CONSTRAINT "dreamer_user_settings_organization_id_organization_id_fk";--> statement-breakpoint
ALTER TABLE "dreamer_user_settings" ADD CONSTRAINT "dreamer_user_settings_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "dreamer_user_settings" VALIDATE CONSTRAINT "dreamer_user_settings_user_id_user_id_fk";--> statement-breakpoint
ALTER TABLE "dreamer_settings" ADD CONSTRAINT "dreamer_settings_decision_llm_api_key_id_chat_api_keys_id_fk" FOREIGN KEY ("decision_llm_api_key_id") REFERENCES "public"."chat_api_keys"("id") ON DELETE set null ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "dreamer_settings" VALIDATE CONSTRAINT "dreamer_settings_decision_llm_api_key_id_chat_api_keys_id_fk";--> statement-breakpoint
ALTER TABLE "dreamer_settings" ADD CONSTRAINT "dreamer_settings_decision_model_id_models_id_fk" FOREIGN KEY ("decision_model_id") REFERENCES "public"."models"("id") ON DELETE set null ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "dreamer_settings" VALIDATE CONSTRAINT "dreamer_settings_decision_model_id_models_id_fk";