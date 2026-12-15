-- drizzle-migration-linter: allow-breaking
-- drizzle-migration-linter: reason=All constraints and indexes target agent_setup_items, coding_sessions and coding_session_files, created empty in this migration. There are no existing rows to validate or deduplicate. Deleting an organization, a user or a session intentionally removes the rows that belong to it; deleting a connection setup only clears the session's link to it.
CREATE TABLE "agent_setup_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"user_id" text NOT NULL,
	"kind" text NOT NULL,
	"path" text NOT NULL,
	"label" text NOT NULL,
	"name" text NOT NULL,
	"scope" jsonb NOT NULL,
	"description" text NOT NULL,
	"sha256" text NOT NULL,
	"text" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "coding_session_files" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"coding_session_id" uuid NOT NULL,
	"path" text NOT NULL,
	"size" bigint NOT NULL,
	"sha256" text NOT NULL,
	"data" "bytea" NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "coding_sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"user_id" text NOT NULL,
	"connection_setup_id" uuid,
	"client_id" text NOT NULL,
	"session_id" text NOT NULL,
	"repo" text NOT NULL,
	"project" text NOT NULL,
	"title" text NOT NULL,
	"started_at" timestamp,
	"ended_at" timestamp,
	"checkout" text DEFAULT '' NOT NULL,
	"files" jsonb NOT NULL,
	"miner_state" jsonb,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "agent_setup_items" ADD CONSTRAINT "agent_setup_items_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_setup_items" ADD CONSTRAINT "agent_setup_items_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coding_session_files" ADD CONSTRAINT "coding_session_files_coding_session_id_coding_sessions_id_fk" FOREIGN KEY ("coding_session_id") REFERENCES "public"."coding_sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coding_sessions" ADD CONSTRAINT "coding_sessions_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coding_sessions" ADD CONSTRAINT "coding_sessions_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coding_sessions" ADD CONSTRAINT "coding_sessions_connection_setup_id_connection_setups_id_fk" FOREIGN KEY ("connection_setup_id") REFERENCES "public"."connection_setups"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "agent_setup_items_org_user_path_uidx" ON "agent_setup_items" USING btree ("organization_id","user_id","path");--> statement-breakpoint
CREATE UNIQUE INDEX "coding_session_files_session_path_uidx" ON "coding_session_files" USING btree ("coding_session_id","path");--> statement-breakpoint
CREATE UNIQUE INDEX "coding_sessions_org_user_client_session_uidx" ON "coding_sessions" USING btree ("organization_id","user_id","client_id","session_id");