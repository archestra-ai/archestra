-- drizzle-migration-linter: allow-breaking
-- drizzle-migration-linter: reason=All four foreign keys are on log_archive and log_archive_locations, which this migration creates empty and leaves empty, so they validate no existing rows and no older writer writes to them.
CREATE TABLE "log_archive_locations" (
	"blob_provider_id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"interactions" bigint DEFAULT 0 NOT NULL,
	"mcp_tool_calls" bigint DEFAULT 0 NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "log_archive" (
	"organization_id" text PRIMARY KEY NOT NULL,
	"blob_provider_id" uuid,
	"interactions_cursor_created_at" text,
	"interactions_cursor_id" uuid,
	"mcp_tool_calls_cursor_created_at" text,
	"mcp_tool_calls_cursor_id" uuid,
	"last_run_at" timestamp,
	"last_run_status" varchar,
	"last_run_error" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "log_archive_locations" ADD CONSTRAINT "log_archive_locations_blob_provider_id_blob_providers_id_fk" FOREIGN KEY ("blob_provider_id") REFERENCES "public"."blob_providers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "log_archive_locations" ADD CONSTRAINT "log_archive_locations_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "log_archive" ADD CONSTRAINT "log_archive_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "log_archive" ADD CONSTRAINT "log_archive_blob_provider_id_blob_providers_id_fk" FOREIGN KEY ("blob_provider_id") REFERENCES "public"."blob_providers"("id") ON DELETE no action ON UPDATE no action;