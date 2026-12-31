CREATE TABLE "proxy_provider_batches" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"principal_kind" text NOT NULL,
	"principal_id" text NOT NULL,
	"provider" text NOT NULL,
	"api" text NOT NULL,
	"account_binding" text NOT NULL,
	"provider_api_key_id" text NOT NULL,
	"agent_id" text NOT NULL,
	"upstream_batch_id" text,
	"state" text NOT NULL,
	"failure_reason" text,
	"settlement_attempts" integer DEFAULT 0 NOT NULL,
	"next_poll_at" timestamp with time zone,
	"request_count" integer NOT NULL,
	"requests_by_model" jsonb NOT NULL,
	"attribution" jsonb NOT NULL,
	"metadata" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"settled_at" timestamp with time zone
);
--> statement-breakpoint
CREATE INDEX "proxy_provider_batches_scope_idx" ON "proxy_provider_batches" USING btree ("organization_id","principal_kind","principal_id","provider","account_binding");--> statement-breakpoint
CREATE INDEX "proxy_provider_batches_due_idx" ON "proxy_provider_batches" USING btree ("state","next_poll_at");--> statement-breakpoint
CREATE INDEX "proxy_provider_batches_upstream_idx" ON "proxy_provider_batches" USING btree ("provider","upstream_batch_id");