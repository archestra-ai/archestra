-- drizzle-migration-linter: allow-breaking
-- drizzle-migration-linter: reason=The check only widens: 'load' joins 'problem' and 'chore', so every existing row and every row an older pod writes satisfies it. dreamer_insights is a small table that only Nocturne runs write.
ALTER TABLE "dreamer_insights" DROP CONSTRAINT "dreamer_insights_kind_check";--> statement-breakpoint
ALTER TABLE "dreamer_insights" ADD CONSTRAINT "dreamer_insights_kind_check" CHECK ("dreamer_insights"."kind" in ('problem', 'chore', 'load')) NOT VALID;--> statement-breakpoint
ALTER TABLE "dreamer_insights" VALIDATE CONSTRAINT "dreamer_insights_kind_check";
