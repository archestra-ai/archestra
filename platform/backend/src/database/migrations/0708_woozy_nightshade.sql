CREATE TABLE "internal_mcp_catalog_shared_environment" (
	"catalog_id" uuid NOT NULL,
	"environment_id" uuid NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "internal_mcp_catalog_shared_environment_catalog_id_environment_id_pk" PRIMARY KEY("catalog_id","environment_id")
);
--> statement-breakpoint
ALTER TABLE "mcp_server" ADD COLUMN "replica_of_id" uuid;--> statement-breakpoint
ALTER TABLE "internal_mcp_catalog_shared_environment" ADD CONSTRAINT "internal_mcp_catalog_shared_environment_catalog_id_internal_mcp_catalog_id_fk" FOREIGN KEY ("catalog_id") REFERENCES "public"."internal_mcp_catalog"("id") ON DELETE cascade ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "internal_mcp_catalog_shared_environment" VALIDATE CONSTRAINT "internal_mcp_catalog_shared_environment_catalog_id_internal_mcp_catalog_id_fk";--> statement-breakpoint
ALTER TABLE "internal_mcp_catalog_shared_environment" ADD CONSTRAINT "internal_mcp_catalog_shared_environment_environment_id_environments_id_fk" FOREIGN KEY ("environment_id") REFERENCES "public"."environments"("id") ON DELETE cascade ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "internal_mcp_catalog_shared_environment" VALIDATE CONSTRAINT "internal_mcp_catalog_shared_environment_environment_id_environments_id_fk";--> statement-breakpoint
CREATE INDEX "internal_mcp_catalog_shared_environment_environment_id_idx" ON "internal_mcp_catalog_shared_environment" USING btree ("environment_id");--> statement-breakpoint
ALTER TABLE "mcp_server" ADD CONSTRAINT "mcp_server_replica_of_id_mcp_server_id_fk" FOREIGN KEY ("replica_of_id") REFERENCES "public"."mcp_server"("id") ON DELETE cascade ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "mcp_server" VALIDATE CONSTRAINT "mcp_server_replica_of_id_mcp_server_id_fk";--> statement-breakpoint
CREATE INDEX "mcp_server_replica_of_id_idx" ON "mcp_server" USING btree ("replica_of_id");--> statement-breakpoint
-- The environments a server is shared with decide which tools an agent or MCP
-- gateway may list and call, which each backend pod reads through its
-- configuration cache. A change here drops every pod's copy, as a change to the
-- catalog row does.
CREATE TRIGGER archestra_notify_proxy_config
AFTER INSERT OR UPDATE OR DELETE ON "internal_mcp_catalog_shared_environment"
FOR EACH ROW EXECUTE FUNCTION archestra_notify_proxy_config();
