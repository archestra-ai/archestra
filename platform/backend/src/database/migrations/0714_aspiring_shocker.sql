CREATE TABLE "my_ai_inventories" (
	"organization_id" text NOT NULL,
	"user_id" text NOT NULL,
	"hostname" text NOT NULL,
	"platform" text NOT NULL,
	"harnesses" jsonb NOT NULL,
	"mcp_servers" jsonb NOT NULL,
	"skills" jsonb NOT NULL,
	"reported_at" timestamp NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "my_ai_inventories_organization_id_user_id_pk" PRIMARY KEY("organization_id","user_id")
);
--> statement-breakpoint
ALTER TABLE "my_ai_inventories" ADD CONSTRAINT "my_ai_inventories_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "my_ai_inventories" VALIDATE CONSTRAINT "my_ai_inventories_organization_id_organization_id_fk";--> statement-breakpoint
ALTER TABLE "my_ai_inventories" ADD CONSTRAINT "my_ai_inventories_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "my_ai_inventories" VALIDATE CONSTRAINT "my_ai_inventories_user_id_user_id_fk";