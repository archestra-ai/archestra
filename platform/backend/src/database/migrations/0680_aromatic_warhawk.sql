-- audit_logs holds administrative events, not request traffic, so building this
-- index without CONCURRENTLY blocks its writes only briefly. Every existing row
-- gets export_pending = false from the constant default (no table rewrite), so
-- the partial index starts empty.
ALTER TABLE "audit_logs" ADD COLUMN "export_pending" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX "audit_logs_export_pending_seq_idx" ON "audit_logs" USING btree ("event_sequence") WHERE "audit_logs"."export_pending";