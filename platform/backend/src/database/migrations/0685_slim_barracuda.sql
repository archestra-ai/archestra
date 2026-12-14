-- drizzle-migration-linter: allow-breaking
-- drizzle-migration-linter: reason=All constraints and indexes target the dreamer_* tables, created empty in this migration. There are no existing rows to validate or deduplicate. Deleting an organization, a user or a run intentionally removes the dreamer rows that belong to it.
CREATE TABLE "dreamer_deleted_sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"user_id" text NOT NULL,
	"session_id" text NOT NULL,
	"deleted_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "dreamer_insight_entries" (
	"insight_id" uuid NOT NULL,
	"record_id" uuid NOT NULL,
	"entry_id" text NOT NULL,
	"added_run_id" uuid,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "dreamer_insight_entries_insight_id_record_id_entry_id_pk" PRIMARY KEY("insight_id","record_id","entry_id")
);
--> statement-breakpoint
CREATE TABLE "dreamer_insights" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"what" text NOT NULL,
	"created_run_id" uuid,
	"updated_run_id" uuid,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "dreamer_labels" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"target_type" text NOT NULL,
	"target_id" uuid NOT NULL,
	"label" text NOT NULL,
	"feedback" text DEFAULT '' NOT NULL,
	"user_id" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "dreamer_lesson_entries" (
	"lesson_id" uuid NOT NULL,
	"record_id" uuid NOT NULL,
	"entry_id" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "dreamer_lesson_entries_lesson_id_record_id_entry_id_pk" PRIMARY KEY("lesson_id","record_id","entry_id")
);
--> statement-breakpoint
CREATE TABLE "dreamer_lesson_insights" (
	"lesson_id" uuid NOT NULL,
	"insight_id" uuid NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "dreamer_lesson_insights_lesson_id_insight_id_pk" PRIMARY KEY("lesson_id","insight_id")
);
--> statement-breakpoint
CREATE TABLE "dreamer_lessons" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"run_id" uuid NOT NULL,
	"text" text NOT NULL,
	"change_kind" text NOT NULL,
	"skill" text,
	"scope" text NOT NULL,
	"why_none" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "dreamer_proposal_lessons" (
	"proposal_id" uuid NOT NULL,
	"lesson_id" uuid NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "dreamer_proposal_lessons_proposal_id_lesson_id_pk" PRIMARY KEY("proposal_id","lesson_id")
);
--> statement-breakpoint
CREATE TABLE "dreamer_proposals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"run_id" uuid NOT NULL,
	"change_kind" text NOT NULL,
	"scope" text NOT NULL,
	"repo" text,
	"target" text NOT NULL,
	"body" jsonb NOT NULL,
	"sessions_n" integer NOT NULL,
	"sessions_m" integer NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "dreamer_records" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"user_id" text NOT NULL,
	"session_id" text NOT NULL,
	"repo" text NOT NULL,
	"project" text NOT NULL,
	"day" date NOT NULL,
	"title" text NOT NULL,
	"prompts_reviewed" integer NOT NULL,
	"miner_version" text NOT NULL,
	"tasks" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"problems" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "dreamer_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"seq" integer NOT NULL,
	"started_by_user_id" text,
	"pipeline_version" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"error" text,
	"state" jsonb,
	"started_at" timestamp DEFAULT now() NOT NULL,
	"finished_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "dreamer_deleted_sessions" ADD CONSTRAINT "dreamer_deleted_sessions_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dreamer_deleted_sessions" ADD CONSTRAINT "dreamer_deleted_sessions_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dreamer_insight_entries" ADD CONSTRAINT "dreamer_insight_entries_insight_id_dreamer_insights_id_fk" FOREIGN KEY ("insight_id") REFERENCES "public"."dreamer_insights"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dreamer_insight_entries" ADD CONSTRAINT "dreamer_insight_entries_record_id_dreamer_records_id_fk" FOREIGN KEY ("record_id") REFERENCES "public"."dreamer_records"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dreamer_insight_entries" ADD CONSTRAINT "dreamer_insight_entries_added_run_id_dreamer_runs_id_fk" FOREIGN KEY ("added_run_id") REFERENCES "public"."dreamer_runs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dreamer_insights" ADD CONSTRAINT "dreamer_insights_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dreamer_insights" ADD CONSTRAINT "dreamer_insights_created_run_id_dreamer_runs_id_fk" FOREIGN KEY ("created_run_id") REFERENCES "public"."dreamer_runs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dreamer_insights" ADD CONSTRAINT "dreamer_insights_updated_run_id_dreamer_runs_id_fk" FOREIGN KEY ("updated_run_id") REFERENCES "public"."dreamer_runs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dreamer_labels" ADD CONSTRAINT "dreamer_labels_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dreamer_labels" ADD CONSTRAINT "dreamer_labels_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dreamer_lesson_entries" ADD CONSTRAINT "dreamer_lesson_entries_lesson_id_dreamer_lessons_id_fk" FOREIGN KEY ("lesson_id") REFERENCES "public"."dreamer_lessons"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dreamer_lesson_entries" ADD CONSTRAINT "dreamer_lesson_entries_record_id_dreamer_records_id_fk" FOREIGN KEY ("record_id") REFERENCES "public"."dreamer_records"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dreamer_lesson_insights" ADD CONSTRAINT "dreamer_lesson_insights_lesson_id_dreamer_lessons_id_fk" FOREIGN KEY ("lesson_id") REFERENCES "public"."dreamer_lessons"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dreamer_lesson_insights" ADD CONSTRAINT "dreamer_lesson_insights_insight_id_dreamer_insights_id_fk" FOREIGN KEY ("insight_id") REFERENCES "public"."dreamer_insights"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dreamer_lessons" ADD CONSTRAINT "dreamer_lessons_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dreamer_lessons" ADD CONSTRAINT "dreamer_lessons_run_id_dreamer_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."dreamer_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dreamer_proposal_lessons" ADD CONSTRAINT "dreamer_proposal_lessons_proposal_id_dreamer_proposals_id_fk" FOREIGN KEY ("proposal_id") REFERENCES "public"."dreamer_proposals"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dreamer_proposal_lessons" ADD CONSTRAINT "dreamer_proposal_lessons_lesson_id_dreamer_lessons_id_fk" FOREIGN KEY ("lesson_id") REFERENCES "public"."dreamer_lessons"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dreamer_proposals" ADD CONSTRAINT "dreamer_proposals_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dreamer_proposals" ADD CONSTRAINT "dreamer_proposals_run_id_dreamer_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."dreamer_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dreamer_records" ADD CONSTRAINT "dreamer_records_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dreamer_records" ADD CONSTRAINT "dreamer_records_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dreamer_runs" ADD CONSTRAINT "dreamer_runs_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dreamer_runs" ADD CONSTRAINT "dreamer_runs_started_by_user_id_user_id_fk" FOREIGN KEY ("started_by_user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "dreamer_deleted_sessions_org_user_session_uidx" ON "dreamer_deleted_sessions" USING btree ("organization_id","user_id","session_id");--> statement-breakpoint
CREATE INDEX "dreamer_insight_entries_record_id_idx" ON "dreamer_insight_entries" USING btree ("record_id");--> statement-breakpoint
CREATE INDEX "dreamer_insights_org_idx" ON "dreamer_insights" USING btree ("organization_id");--> statement-breakpoint
CREATE UNIQUE INDEX "dreamer_labels_org_target_uidx" ON "dreamer_labels" USING btree ("organization_id","target_type","target_id");--> statement-breakpoint
CREATE INDEX "dreamer_lesson_entries_record_id_idx" ON "dreamer_lesson_entries" USING btree ("record_id");--> statement-breakpoint
CREATE INDEX "dreamer_lesson_insights_insight_id_idx" ON "dreamer_lesson_insights" USING btree ("insight_id");--> statement-breakpoint
CREATE INDEX "dreamer_lessons_org_run_idx" ON "dreamer_lessons" USING btree ("organization_id","run_id");--> statement-breakpoint
CREATE INDEX "dreamer_lessons_run_id_idx" ON "dreamer_lessons" USING btree ("run_id");--> statement-breakpoint
CREATE INDEX "dreamer_proposal_lessons_lesson_id_idx" ON "dreamer_proposal_lessons" USING btree ("lesson_id");--> statement-breakpoint
CREATE INDEX "dreamer_proposals_org_run_idx" ON "dreamer_proposals" USING btree ("organization_id","run_id");--> statement-breakpoint
CREATE INDEX "dreamer_proposals_run_id_idx" ON "dreamer_proposals" USING btree ("run_id");--> statement-breakpoint
CREATE UNIQUE INDEX "dreamer_records_org_user_session_uidx" ON "dreamer_records" USING btree ("organization_id","user_id","session_id");--> statement-breakpoint
CREATE UNIQUE INDEX "dreamer_runs_org_seq_uidx" ON "dreamer_runs" USING btree ("organization_id","seq");--> statement-breakpoint
CREATE INDEX "dreamer_runs_org_started_at_idx" ON "dreamer_runs" USING btree ("organization_id","started_at");