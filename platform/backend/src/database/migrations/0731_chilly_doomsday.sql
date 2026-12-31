-- drizzle-migration-linter: allow-breaking
-- drizzle-migration-linter: reason=Expand-only. chatops_commands is created empty here, so its foreign keys check no existing row and its indexes build on no data; ON DELETE CASCADE is intended, since a command means nothing once its agent, its channel or its skill is gone. participation_mode is added with a constant default, which rewrites no row.
CREATE TABLE "chatops_commands" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"agent_id" uuid NOT NULL,
	"channel_binding_id" uuid,
	"name" varchar(32) NOT NULL,
	"skill_id" uuid NOT NULL,
	"description" text,
	"argument_hint" varchar(128),
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "chatops_commands_agent_channel_name_uq" UNIQUE NULLS NOT DISTINCT("agent_id","channel_binding_id","name")
);
--> statement-breakpoint
ALTER TABLE "chatops_channel_binding" ADD COLUMN "participation_mode" varchar(32) DEFAULT 'thread' NOT NULL;--> statement-breakpoint
ALTER TABLE "chatops_commands" ADD CONSTRAINT "chatops_commands_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chatops_commands" ADD CONSTRAINT "chatops_commands_channel_binding_id_chatops_channel_binding_id_fk" FOREIGN KEY ("channel_binding_id") REFERENCES "public"."chatops_channel_binding"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chatops_commands" ADD CONSTRAINT "chatops_commands_skill_id_skills_id_fk" FOREIGN KEY ("skill_id") REFERENCES "public"."skills"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "chatops_commands_organization_id_idx" ON "chatops_commands" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "chatops_commands_channel_binding_id_idx" ON "chatops_commands" USING btree ("channel_binding_id");--> statement-breakpoint
CREATE INDEX "chatops_commands_skill_id_idx" ON "chatops_commands" USING btree ("skill_id");