-- drizzle-migration-linter: allow-breaking
-- drizzle-migration-linter: reason=Both foreign keys are on guardrails_environment_policy_revisions, which this migration creates empty and leaves empty, so they validate no existing rows and no older writer writes to it. The cascade removes an organization's own policy revisions with the organization, as guardrails_policy_revisions does.
CREATE TABLE "guardrails_environment_policy_revisions" (
	"organization_id" text NOT NULL,
	"environment_ref" text NOT NULL,
	"revision" integer NOT NULL,
	"content" text NOT NULL,
	"content_hash" text NOT NULL,
	"updated_by" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "guardrails_environment_policy_revisions_pk" PRIMARY KEY("organization_id","environment_ref","revision")
);
--> statement-breakpoint
ALTER TABLE "guardrails_environment_policy_revisions" ADD CONSTRAINT "guardrails_environment_policy_revisions_organization_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "guardrails_environment_policy_revisions" ADD CONSTRAINT "guardrails_environment_policy_revisions_updated_by_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;