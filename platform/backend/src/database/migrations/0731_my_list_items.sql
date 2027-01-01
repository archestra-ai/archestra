CREATE TABLE "my_list_items" (
	"user_id" text NOT NULL,
	"organization_id" text NOT NULL,
	"resource" text NOT NULL,
	"resource_id" text NOT NULL,
	"state" text NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "my_list_items_user_id_organization_id_resource_resource_id_pk" PRIMARY KEY("user_id","organization_id","resource","resource_id")
);
--> statement-breakpoint
ALTER TABLE "my_list_items" ADD CONSTRAINT "my_list_items_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "my_list_items" VALIDATE CONSTRAINT "my_list_items_user_id_user_id_fk";--> statement-breakpoint
ALTER TABLE "my_list_items" ADD CONSTRAINT "my_list_items_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "my_list_items" VALIDATE CONSTRAINT "my_list_items_organization_id_organization_id_fk";--> statement-breakpoint
CREATE INDEX "my_list_items_organization_id_idx" ON "my_list_items" USING btree ("organization_id");