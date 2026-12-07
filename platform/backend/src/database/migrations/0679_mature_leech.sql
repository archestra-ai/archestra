-- drizzle-migration-linter: allow-breaking
-- drizzle-migration-linter: reason=Both foreign keys are on agent_mcp_skills, which this migration creates empty: the add-validating-constraint rule scans no existing rows, and attaching them only briefly locks agents and mcp_server. ON DELETE CASCADE is intended: a publication goes with its gateway or its MCP installation. The index is on the new empty table.
CREATE TABLE "agent_mcp_skills" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"agent_id" uuid NOT NULL,
	"mcp_server_id" uuid NOT NULL,
	"uri" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "agent_mcp_skills_agent_id_mcp_server_id_uri_unique" UNIQUE("agent_id","mcp_server_id","uri")
);
--> statement-breakpoint
ALTER TABLE "agent_mcp_skills" ADD CONSTRAINT "agent_mcp_skills_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_mcp_skills" ADD CONSTRAINT "agent_mcp_skills_mcp_server_id_mcp_server_id_fk" FOREIGN KEY ("mcp_server_id") REFERENCES "public"."mcp_server"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_mcp_skills_mcp_server_id_idx" ON "agent_mcp_skills" USING btree ("mcp_server_id");