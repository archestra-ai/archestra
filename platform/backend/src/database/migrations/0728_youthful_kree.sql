-- drizzle-migration-linter: allow-breaking
-- drizzle-migration-linter: reason=Expand-only. external_mcp_skill_session_pins is created empty here, so its foreign key and unique index check no existing row; ON DELETE CASCADE is intended, since a pin means nothing once its MCP server is gone. The two a2a_task foreign keys are on columns this migration adds, so every existing row holds NULL: they are added NOT VALID and validated in a second statement that does not block writes. The unique index on a2a_task.follow_up_of_task_id is partial over non-NULL values, of which there are none yet, and older writers never set the column. The plain indexes are on a column that is NULL in every existing a2a_task row and on external_mcp_skill_usage_events, a small append-only table.
CREATE TABLE "external_mcp_skill_session_pins" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"agent_id" uuid NOT NULL,
	"principal" text NOT NULL,
	"session_key" text NOT NULL,
	"mcp_server_id" uuid NOT NULL,
	"uri" text NOT NULL,
	"manifest_digest" text NOT NULL,
	"resources" jsonb NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "a2a_task" ADD COLUMN "parent_task_id" uuid;--> statement-breakpoint
ALTER TABLE "a2a_task" ADD COLUMN "follow_up_of_task_id" uuid;--> statement-breakpoint
ALTER TABLE "a2a_task" ADD COLUMN "runtime_option" text;--> statement-breakpoint
ALTER TABLE "a2a_task" ADD COLUMN "delivers_delegated_results" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "runtime_option" text;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "runtime_options" jsonb;--> statement-breakpoint
ALTER TABLE "external_mcp_skill_usage_events" ADD COLUMN "agent_id" uuid;--> statement-breakpoint
ALTER TABLE "external_mcp_skill_usage_events" ADD COLUMN "manifest_digest" text;--> statement-breakpoint
ALTER TABLE "external_mcp_skill_session_pins" ADD CONSTRAINT "external_mcp_skill_session_pins_mcp_server_id_mcp_server_id_fk" FOREIGN KEY ("mcp_server_id") REFERENCES "public"."mcp_server"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "external_skill_session_pins_key_uidx" ON "external_mcp_skill_session_pins" USING btree ("organization_id","agent_id","principal","session_key","mcp_server_id","uri");--> statement-breakpoint
ALTER TABLE "a2a_task" ADD CONSTRAINT "a2a_task_parent_task_id_a2a_task_id_fk" FOREIGN KEY ("parent_task_id") REFERENCES "public"."a2a_task"("id") ON DELETE set null ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "a2a_task" VALIDATE CONSTRAINT "a2a_task_parent_task_id_a2a_task_id_fk";--> statement-breakpoint
ALTER TABLE "a2a_task" ADD CONSTRAINT "a2a_task_follow_up_of_task_id_a2a_task_id_fk" FOREIGN KEY ("follow_up_of_task_id") REFERENCES "public"."a2a_task"("id") ON DELETE set null ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "a2a_task" VALIDATE CONSTRAINT "a2a_task_follow_up_of_task_id_a2a_task_id_fk";--> statement-breakpoint
CREATE INDEX "a2a_task_parent_task_id_idx" ON "a2a_task" USING btree ("parent_task_id") WHERE "a2a_task"."parent_task_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "a2a_task_follow_up_of_task_id_uidx" ON "a2a_task" USING btree ("follow_up_of_task_id") WHERE "a2a_task"."follow_up_of_task_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "external_skill_usage_session_idx" ON "external_mcp_skill_usage_events" USING btree ("session_id");