-- drizzle-migration-linter: allow-breaking
-- drizzle-migration-linter: reason=dreamer_applies is created empty here, so its keys and indexes check no rows. The new dreamer_settings column is null in every row, so its key to credential_definitions checks nothing; deleting a credential only clears the setting.
CREATE TABLE "dreamer_applies" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"proposal_id" uuid NOT NULL,
	"sink" text NOT NULL,
	"state" text NOT NULL,
	"url" text,
	"error" text,
	"ref" jsonb,
	"user_id" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "dreamer_settings" ADD COLUMN "pull_request_credential_id" uuid;--> statement-breakpoint
ALTER TABLE "dreamer_applies" ADD CONSTRAINT "dreamer_applies_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dreamer_applies" ADD CONSTRAINT "dreamer_applies_proposal_id_dreamer_proposals_id_fk" FOREIGN KEY ("proposal_id") REFERENCES "public"."dreamer_proposals"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dreamer_applies" ADD CONSTRAINT "dreamer_applies_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "dreamer_applies_proposal_uidx" ON "dreamer_applies" USING btree ("proposal_id");--> statement-breakpoint
CREATE INDEX "dreamer_applies_org_idx" ON "dreamer_applies" USING btree ("organization_id");--> statement-breakpoint
ALTER TABLE "dreamer_settings" ADD CONSTRAINT "dreamer_settings_pull_request_credential_id_credential_definitions_id_fk" FOREIGN KEY ("pull_request_credential_id") REFERENCES "public"."credential_definitions"("id") ON DELETE set null ON UPDATE no action;