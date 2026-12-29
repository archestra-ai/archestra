ALTER TABLE "dreamer_curator_trajectories" ADD COLUMN "outcome" jsonb;--> statement-breakpoint
ALTER TABLE "dreamer_curator_turns" ADD COLUMN "host_results" jsonb DEFAULT '[]'::jsonb NOT NULL;