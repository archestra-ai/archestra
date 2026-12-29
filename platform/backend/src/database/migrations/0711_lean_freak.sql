ALTER TABLE "site_notification" ADD COLUMN "tone" text DEFAULT 'info' NOT NULL;--> statement-breakpoint
ALTER TABLE "site_notification" ADD COLUMN "link_text" text;--> statement-breakpoint
ALTER TABLE "site_notification" ADD COLUMN "link_url" text;