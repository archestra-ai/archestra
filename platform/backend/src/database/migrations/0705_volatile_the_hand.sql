-- drizzle-migration-linter: allow-breaking
-- drizzle-migration-linter: reason=Creates one new, empty table, so its constraints and index validate nothing and lock nothing in use. The cascades are intended: deleting the service account, the organization or the person removes the delegation; deleting its proposer only clears created_by.
CREATE TABLE "service_account_delegations" (
	"service_account_id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"user_id" text NOT NULL,
	"agent_ids" uuid[] NOT NULL,
	"approved_scope" jsonb,
	"approved_at" timestamp,
	"created_by" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "service_account_delegations" ADD CONSTRAINT "service_account_delegations_service_account_id_service_accounts_id_fk" FOREIGN KEY ("service_account_id") REFERENCES "public"."service_accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "service_account_delegations" ADD CONSTRAINT "service_account_delegations_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "service_account_delegations" ADD CONSTRAINT "service_account_delegations_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "service_account_delegations" ADD CONSTRAINT "service_account_delegations_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "service_account_delegations_user_idx" ON "service_account_delegations" USING btree ("user_id");