CREATE INDEX "agents_runtime_secret_id_idx" ON "agents" USING btree ("runtime_secret_id");--> statement-breakpoint
CREATE INDEX "chatops_ms_teams_user_connections_secret_id_idx" ON "chatops_ms_teams_user_connections" USING btree ("secret_id");--> statement-breakpoint
CREATE INDEX "internal_mcp_catalog_client_secret_id_idx" ON "internal_mcp_catalog" USING btree ("client_secret_id");--> statement-breakpoint
CREATE INDEX "internal_mcp_catalog_local_config_secret_id_idx" ON "internal_mcp_catalog" USING btree ("local_config_secret_id");--> statement-breakpoint
CREATE INDEX "internal_mcp_catalog_preset_secret_id_idx" ON "internal_mcp_catalog" USING btree ("preset_secret_id");--> statement-breakpoint
CREATE INDEX "knowledge_base_connectors_secret_id_idx" ON "knowledge_base_connectors" USING btree ("secret_id");--> statement-breakpoint
CREATE INDEX "chat_api_keys_secret_id_idx" ON "chat_api_keys" USING btree ("secret_id");--> statement-breakpoint
CREATE INDEX "mcp_server_secret_id_idx" ON "mcp_server" USING btree ("secret_id");--> statement-breakpoint
CREATE INDEX "credential_connections_secret_id_idx" ON "credential_connections" USING btree ("secret_id");--> statement-breakpoint
CREATE INDEX "team_token_secret_id_idx" ON "team_token" USING btree ("secret_id");--> statement-breakpoint
CREATE INDEX "user_credentials_secret_id_idx" ON "user_credentials" USING btree ("secret_id");--> statement-breakpoint
CREATE INDEX "user_token_secret_id_idx" ON "user_token" USING btree ("secret_id");--> statement-breakpoint
CREATE INDEX "virtual_api_keys_secret_id_idx" ON "virtual_api_keys" USING btree ("secret_id");