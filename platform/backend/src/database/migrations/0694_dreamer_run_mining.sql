ALTER TABLE "dreamer_runs" ADD COLUMN "sessions_mined" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
-- Uploads no longer queue the Miner: a dreamer run reviews its sessions itself.
DELETE FROM "tasks" WHERE "task_type" = 'coding_session_mine';
