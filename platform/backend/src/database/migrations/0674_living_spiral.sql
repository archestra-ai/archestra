-- Usage reports can group LLM requests by the reasoning effort they asked for,
-- so interactions record it and the usage rollups key by it. Each is a
-- nullable column with no default: a catalog change, no rewrite, no index.
--
-- Null means not recorded. Requests from before this migration never recorded
-- an effort, so hours rolled before it hold the right value already and
-- nothing needs to be marked or refreshed.
ALTER TABLE "interactions" ADD COLUMN "reasoning_effort" varchar;--> statement-breakpoint
ALTER TABLE "llm_usage_daily" ADD COLUMN "reasoning_effort" varchar;--> statement-breakpoint
ALTER TABLE "llm_usage_hourly" ADD COLUMN "reasoning_effort" varchar;