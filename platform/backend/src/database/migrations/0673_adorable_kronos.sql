ALTER TABLE "openappa_yells" ADD COLUMN "agent_id" uuid;--> statement-breakpoint
ALTER TABLE "openappa_yells" ADD CONSTRAINT "openappa_yells_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE set null ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "openappa_yells" VALIDATE CONSTRAINT "openappa_yells_agent_id_agents_id_fk";--> statement-breakpoint
CREATE INDEX "openappa_yells_agent_id_idx" ON "openappa_yells" USING btree ("agent_id");
