ALTER TABLE "rooms" ADD COLUMN "auto_join" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "rooms" ADD COLUMN "is_private" boolean DEFAULT false NOT NULL;