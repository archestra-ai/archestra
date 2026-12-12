CREATE TABLE "openappa_view_checkpoints" (
	"root" text PRIMARY KEY NOT NULL,
	"basis_seq" bigint NOT NULL,
	"engine_version" text NOT NULL,
	"policy_revision" bigint,
	"payload" "bytea" NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "openappa_view_checkpoints_basis_positive" CHECK ("openappa_view_checkpoints"."basis_seq" > 0)
);
