-- drizzle-migration-linter: allow-breaking
-- drizzle-migration-linter: reason=All constraints and indexes target rooms, room_members, room_messages and room_files, created empty in this migration. There are no existing rows to validate or deduplicate. Deleting an organization intentionally removes its rooms.
CREATE TABLE "room_files" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"room_id" uuid NOT NULL,
	"message_id" uuid,
	"uploaded_by" text NOT NULL,
	"client_request_id" text NOT NULL,
	"name" text NOT NULL,
	"size_bytes" integer NOT NULL,
	"storage_provider" text DEFAULT 'db' NOT NULL,
	"data" "bytea",
	"object_key" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "room_files_storage_payload_chk" CHECK ((
        ("room_files"."storage_provider" =  'db' AND "room_files"."data" IS NOT NULL AND "room_files"."object_key" IS NULL)
        OR ("room_files"."storage_provider" <> 'db' AND "room_files"."object_key" IS NOT NULL AND "room_files"."data" IS NULL)
      ))
);
--> statement-breakpoint
CREATE TABLE "room_members" (
	"room_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "room_members_room_id_user_id_pk" PRIMARY KEY("room_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "room_messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"room_id" uuid NOT NULL,
	"seq" integer NOT NULL,
	"user_id" text NOT NULL,
	"sender_label" text NOT NULL,
	"body" text NOT NULL,
	"reply_to_seq" integer,
	"client_request_id" text NOT NULL,
	"ask_user_id" text,
	"ask_closed_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "rooms" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"name" text NOT NULL,
	"next_message_seq" integer DEFAULT 1 NOT NULL,
	"topic" text DEFAULT '' NOT NULL,
	"intro" text DEFAULT '' NOT NULL,
	"remind_every" integer DEFAULT 5 NOT NULL,
	"invite_code" text NOT NULL,
	"created_by" text,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "room_files" ADD CONSTRAINT "room_files_room_id_rooms_id_fk" FOREIGN KEY ("room_id") REFERENCES "public"."rooms"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "room_files" ADD CONSTRAINT "room_files_message_id_room_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."room_messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "room_files" ADD CONSTRAINT "room_files_uploaded_by_user_id_fk" FOREIGN KEY ("uploaded_by") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "room_members" ADD CONSTRAINT "room_members_room_id_rooms_id_fk" FOREIGN KEY ("room_id") REFERENCES "public"."rooms"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "room_members" ADD CONSTRAINT "room_members_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "room_messages" ADD CONSTRAINT "room_messages_room_id_rooms_id_fk" FOREIGN KEY ("room_id") REFERENCES "public"."rooms"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "room_messages" ADD CONSTRAINT "room_messages_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "room_messages" ADD CONSTRAINT "room_messages_ask_user_id_user_id_fk" FOREIGN KEY ("ask_user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rooms" ADD CONSTRAINT "rooms_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rooms" ADD CONSTRAINT "rooms_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "room_files_room_uploader_request_uidx" ON "room_files" USING btree ("room_id","uploaded_by","client_request_id");--> statement-breakpoint
CREATE INDEX "room_files_message_id_idx" ON "room_files" USING btree ("message_id");--> statement-breakpoint
CREATE INDEX "room_members_user_id_idx" ON "room_members" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "room_messages_room_id_seq_uidx" ON "room_messages" USING btree ("room_id","seq");--> statement-breakpoint
CREATE UNIQUE INDEX "room_messages_room_user_request_uidx" ON "room_messages" USING btree ("room_id","user_id","client_request_id");--> statement-breakpoint
CREATE INDEX "room_messages_open_ask_user_id_idx" ON "room_messages" USING btree ("ask_user_id") WHERE "room_messages"."ask_closed_at" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "rooms_organization_id_name_uidx" ON "rooms" USING btree ("organization_id","name");--> statement-breakpoint
CREATE UNIQUE INDEX "rooms_invite_code_uidx" ON "rooms" USING btree ("invite_code");