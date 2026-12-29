-- Adds nullable columns whose existing rows are all NULL. Each constraint is
-- added NOT VALID and validated in a separate statement, which does not block
-- writes. The indexes are partial on blob_provider_id IS NOT NULL, so they are
-- built empty: no existing row has a value yet.
ALTER TABLE "files" ADD COLUMN "blob_provider_id" uuid;--> statement-breakpoint
ALTER TABLE "kb_files" ADD COLUMN "blob_provider_id" uuid;--> statement-breakpoint
ALTER TABLE "room_files" ADD COLUMN "blob_provider_id" uuid;--> statement-breakpoint
ALTER TABLE "organization" ADD COLUMN "file_storage_blob_provider_id" uuid;--> statement-breakpoint
ALTER TABLE "files" ADD CONSTRAINT "files_blob_provider_id_blob_providers_id_fk" FOREIGN KEY ("blob_provider_id") REFERENCES "public"."blob_providers"("id") ON DELETE no action ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "files" VALIDATE CONSTRAINT "files_blob_provider_id_blob_providers_id_fk";--> statement-breakpoint
ALTER TABLE "kb_files" ADD CONSTRAINT "kb_files_blob_provider_id_blob_providers_id_fk" FOREIGN KEY ("blob_provider_id") REFERENCES "public"."blob_providers"("id") ON DELETE no action ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "kb_files" VALIDATE CONSTRAINT "kb_files_blob_provider_id_blob_providers_id_fk";--> statement-breakpoint
ALTER TABLE "room_files" ADD CONSTRAINT "room_files_blob_provider_id_blob_providers_id_fk" FOREIGN KEY ("blob_provider_id") REFERENCES "public"."blob_providers"("id") ON DELETE no action ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "room_files" VALIDATE CONSTRAINT "room_files_blob_provider_id_blob_providers_id_fk";--> statement-breakpoint
CREATE INDEX "files_blob_provider_id_idx" ON "files" USING btree ("blob_provider_id") WHERE "files"."blob_provider_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "kb_files_blob_provider_id_idx" ON "kb_files" USING btree ("blob_provider_id") WHERE "kb_files"."blob_provider_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "room_files_blob_provider_id_idx" ON "room_files" USING btree ("blob_provider_id") WHERE "room_files"."blob_provider_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "files" ADD CONSTRAINT "files_blob_provider_chk" CHECK ((
        ("files"."storage_provider" = 'db' AND "files"."blob_provider_id" IS NULL)
        OR ("files"."storage_provider" = 'blob_provider' AND "files"."blob_provider_id" IS NOT NULL)
        OR "files"."storage_provider" IN ('filesystem', 's3')
      )) NOT VALID;--> statement-breakpoint
ALTER TABLE "files" VALIDATE CONSTRAINT "files_blob_provider_chk";--> statement-breakpoint
ALTER TABLE "kb_files" ADD CONSTRAINT "kb_files_blob_provider_chk" CHECK ((
        ("kb_files"."storage_provider" = 'db' AND "kb_files"."blob_provider_id" IS NULL)
        OR ("kb_files"."storage_provider" = 'blob_provider' AND "kb_files"."blob_provider_id" IS NOT NULL)
        OR "kb_files"."storage_provider" IN ('filesystem', 's3')
      )) NOT VALID;--> statement-breakpoint
ALTER TABLE "kb_files" VALIDATE CONSTRAINT "kb_files_blob_provider_chk";--> statement-breakpoint
ALTER TABLE "room_files" ADD CONSTRAINT "room_files_blob_provider_chk" CHECK ((
        ("room_files"."storage_provider" = 'db' AND "room_files"."blob_provider_id" IS NULL)
        OR ("room_files"."storage_provider" = 'blob_provider' AND "room_files"."blob_provider_id" IS NOT NULL)
        OR "room_files"."storage_provider" IN ('filesystem', 's3')
      )) NOT VALID;--> statement-breakpoint
ALTER TABLE "room_files" VALIDATE CONSTRAINT "room_files_blob_provider_chk";--> statement-breakpoint
-- The organization's file storage setting references a blob provider. The FK
-- lives here only: declaring it in the Drizzle schema would be circular
-- (blob_providers references organization).
ALTER TABLE "organization" ADD CONSTRAINT "organization_file_storage_blob_provider_id_blob_providers_id_fk" FOREIGN KEY ("file_storage_blob_provider_id") REFERENCES "public"."blob_providers"("id") ON DELETE no action ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "organization" VALIDATE CONSTRAINT "organization_file_storage_blob_provider_id_blob_providers_id_fk";
