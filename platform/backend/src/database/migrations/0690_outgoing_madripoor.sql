ALTER TABLE "connection_setups" ADD COLUMN "oauth_grant_id" text;--> statement-breakpoint
CREATE INDEX "connection_setups_oauth_grant_id_idx" ON "connection_setups" USING btree ("oauth_grant_id");