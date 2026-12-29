ALTER TABLE "agents" ADD COLUMN "runtime_namespace" text;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "runtime_placement" text;--> statement-breakpoint
ALTER TABLE "organization" ADD COLUMN "agent_runtime_namespace" text;--> statement-breakpoint
ALTER TABLE "organization" ADD COLUMN "agent_runtime_placement" text;--> statement-breakpoint
ALTER TABLE "organization" ADD COLUMN "agent_runtime_privileged_placement" text;--> statement-breakpoint
ALTER TABLE "organization" ADD COLUMN "mcp_server_placement" text;