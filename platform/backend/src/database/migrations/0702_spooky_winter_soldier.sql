-- drizzle-migration-linter: allow-breaking
-- drizzle-migration-linter: reason=Every constraint and index is on dreamer_curator_trajectories or dreamer_curator_turns, which this migration creates empty: no existing row can fail a foreign key or the unique index, and no older writer knows the tables. ON DELETE CASCADE is intended: a trajectory goes with its run and organization, and its turns with it.
CREATE TABLE "dreamer_curator_trajectories" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"run_id" uuid NOT NULL,
	"organization_id" text NOT NULL,
	"scope_key" text NOT NULL,
	"sources" jsonb NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "dreamer_curator_turns" (
	"id" uuid PRIMARY KEY NOT NULL,
	"trajectory_id" uuid NOT NULL,
	"ordinal" integer NOT NULL,
	"purpose" text NOT NULL,
	"input" jsonb,
	"output" jsonb NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "dreamer_curator_trajectories" ADD CONSTRAINT "dreamer_curator_trajectories_run_id_dreamer_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."dreamer_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dreamer_curator_trajectories" ADD CONSTRAINT "dreamer_curator_trajectories_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dreamer_curator_turns" ADD CONSTRAINT "dreamer_curator_turns_trajectory_id_dreamer_curator_trajectories_id_fk" FOREIGN KEY ("trajectory_id") REFERENCES "public"."dreamer_curator_trajectories"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "dreamer_curator_trajectories_run_scope_uidx" ON "dreamer_curator_trajectories" USING btree ("run_id","scope_key");--> statement-breakpoint
CREATE INDEX "dreamer_curator_trajectories_org_idx" ON "dreamer_curator_trajectories" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "dreamer_curator_trajectories_created_at_idx" ON "dreamer_curator_trajectories" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "dreamer_curator_turns_trajectory_idx" ON "dreamer_curator_turns" USING btree ("trajectory_id","ordinal");