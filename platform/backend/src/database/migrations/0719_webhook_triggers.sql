-- drizzle-migration-linter: allow-breaking
-- drizzle-migration-linter: reason=Every foreign key, unique index and index is on webhook_triggers or webhook_trigger_deliveries, which this migration creates empty: the validating and unique rules scan no existing rows, and attaching the keys only briefly locks agents, user, service_accounts, secret and a2a_task. ON DELETE CASCADE is intended: a trigger goes with its agent or its actor, and its deliveries go with it.
CREATE TABLE "webhook_trigger_deliveries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"trigger_id" uuid NOT NULL,
	"organization_id" text NOT NULL,
	"delivery_id" text,
	"signed_digest" text NOT NULL,
	"reference_hash" text NOT NULL,
	"group_key" text NOT NULL,
	"status" text NOT NULL,
	"actor_id" text NOT NULL,
	"agent_id" uuid NOT NULL,
	"message" text NOT NULL,
	"reference" jsonb NOT NULL,
	"task_id" uuid,
	"error" text,
	"claimed_at" timestamp with time zone,
	"started_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "webhook_triggers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"name" text NOT NULL,
	"agent_id" uuid NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"actor_user_id" text,
	"actor_service_account_id" uuid,
	"actor_id" text GENERATED ALWAYS AS (coalesce(actor_user_id, 'service-account:' || actor_service_account_id::text)) STORED NOT NULL,
	"signature_scheme" text NOT NULL,
	"hmac" jsonb,
	"secret_id" uuid,
	"previous_secret_id" uuid,
	"previous_secret_expires_at" timestamp with time zone,
	"instructions" text NOT NULL,
	"fields" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"filters" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"dedup_window_seconds" integer,
	"group_fields" text[] DEFAULT '{}' NOT NULL,
	"cooldown_seconds" integer,
	"last_delivery_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "webhook_triggers_hmac_check" CHECK (("webhook_triggers"."signature_scheme" = 'hmac_sha256') = ("webhook_triggers"."hmac" is not null)),
	CONSTRAINT "webhook_triggers_one_actor_check" CHECK (num_nonnulls("webhook_triggers"."actor_user_id", "webhook_triggers"."actor_service_account_id") = 1)
);
--> statement-breakpoint
ALTER TABLE "webhook_trigger_deliveries" ADD CONSTRAINT "webhook_trigger_deliveries_trigger_id_webhook_triggers_id_fk" FOREIGN KEY ("trigger_id") REFERENCES "public"."webhook_triggers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "webhook_trigger_deliveries" ADD CONSTRAINT "webhook_trigger_deliveries_task_id_a2a_task_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."a2a_task"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "webhook_triggers" ADD CONSTRAINT "webhook_triggers_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "webhook_triggers" ADD CONSTRAINT "webhook_triggers_actor_user_id_user_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "webhook_triggers" ADD CONSTRAINT "webhook_triggers_actor_service_account_id_service_accounts_id_fk" FOREIGN KEY ("actor_service_account_id") REFERENCES "public"."service_accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "webhook_triggers" ADD CONSTRAINT "webhook_triggers_secret_id_secret_id_fk" FOREIGN KEY ("secret_id") REFERENCES "public"."secret"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "webhook_triggers" ADD CONSTRAINT "webhook_triggers_previous_secret_id_secret_id_fk" FOREIGN KEY ("previous_secret_id") REFERENCES "public"."secret"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "webhook_trigger_deliveries_delivery_id_idx" ON "webhook_trigger_deliveries" USING btree ("trigger_id","delivery_id") WHERE "webhook_trigger_deliveries"."delivery_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "webhook_trigger_deliveries_signed_digest_idx" ON "webhook_trigger_deliveries" USING btree ("trigger_id","signed_digest");--> statement-breakpoint
CREATE INDEX "webhook_trigger_deliveries_trigger_group_idx" ON "webhook_trigger_deliveries" USING btree ("trigger_id","group_key","created_at");--> statement-breakpoint
CREATE INDEX "webhook_trigger_deliveries_trigger_created_idx" ON "webhook_trigger_deliveries" USING btree ("trigger_id","created_at");--> statement-breakpoint
CREATE INDEX "webhook_trigger_deliveries_created_at_idx" ON "webhook_trigger_deliveries" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "webhook_triggers_organization_id_idx" ON "webhook_triggers" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "webhook_triggers_agent_id_idx" ON "webhook_triggers" USING btree ("agent_id");--> statement-breakpoint
CREATE INDEX "webhook_triggers_actor_service_account_id_idx" ON "webhook_triggers" USING btree ("actor_service_account_id");