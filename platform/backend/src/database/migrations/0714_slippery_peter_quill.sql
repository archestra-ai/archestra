ALTER TABLE "dreamer_user_settings" ADD COLUMN "first_transcript_at" timestamp;--> statement-breakpoint
-- Uploads already present at rollout must not trigger a paid run on the next sync.
INSERT INTO "dreamer_user_settings" ("organization_id", "user_id", "first_transcript_at")
SELECT s.organization_id, s.user_id, min(f.created_at)
FROM coding_sessions s
JOIN coding_session_files f ON f.coding_session_id = s.id AND f.path = s.session_id || '.jsonl'
GROUP BY s.organization_id, s.user_id
ON CONFLICT ("organization_id", "user_id") DO UPDATE
SET "first_transcript_at" = EXCLUDED."first_transcript_at";
