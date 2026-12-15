ALTER TABLE "mcp_server" ADD COLUMN "tools_discovered_at" timestamp;--> statement-breakpoint
ALTER TABLE "mcp_server" ADD COLUMN "tools_refresh_request_id" uuid;--> statement-breakpoint
ALTER TABLE "mcp_server" ADD COLUMN "tool_discovery_failures" integer DEFAULT 0 NOT NULL;