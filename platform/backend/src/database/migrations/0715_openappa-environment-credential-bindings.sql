-- drizzle-migration-linter: allow-breaking
-- drizzle-migration-linter: reason=Both foreign keys are on openappa_environment_credential_bindings, which this migration creates empty and leaves empty, so they validate no existing rows and no older writer writes to it. The cascade removes an organization's own environment bindings with the organization, as openappa_credential_bindings does.
CREATE TABLE "openappa_environment_credential_bindings" (
	"organization_id" text NOT NULL,
	"environment_ref" text NOT NULL,
	"variable" text NOT NULL,
	"credential_key" text NOT NULL,
	"updated_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "openappa_environment_credential_bindings_pk" PRIMARY KEY("organization_id","environment_ref","variable")
);
--> statement-breakpoint
ALTER TABLE "openappa_environment_credential_bindings" ADD CONSTRAINT "openappa_environment_credential_bindings_organization_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "openappa_environment_credential_bindings" ADD CONSTRAINT "openappa_environment_credential_bindings_updated_by_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;