import { type ArchestraToolShortName, RouteId } from "@archestra/shared";

/**
 * The REST routes each built-in tool mirrors.
 *
 * A tool and its routes are one feature with two transports. The entry is
 * what lets a test hold them together: the tool's `TOOL_PERMISSIONS` gate has
 * to agree with the routes' `requiredEndpointPermissionsMap` entries, and the
 * tool and the routes are expected to call the same service function for
 * everything past that gate.
 *
 * Every tool is in exactly one of the three lists below. A new tool goes in
 * this one, or in {@link TOOL_ONLY} with the reason it has no route.
 */
export const TOOL_ROUTE_TWINS: Partial<
  Record<ArchestraToolShortName, readonly RouteId[]>
> = {
  get_resource_permissions: [RouteId.GetResourcePermissions],
  delete_agent: [RouteId.DeleteAgent],
  delete_skill: [RouteId.DeleteSkill],
  uninstall_mcp_server: [RouteId.DeleteMcpServer],
  delete_mcp_registry_entry: [RouteId.DeleteInternalMcpCatalogItem],
  update_resource_permissions: [RouteId.UpdateResourcePermissions],
  transfer_ownership: [
    RouteId.TransferAgentOwnership,
    RouteId.TransferSkillOwnership,
    RouteId.TransferPluginOwnership,
    RouteId.TransferProjectOwnership,
    RouteId.TransferAppOwnership,
    RouteId.TransferMcpCatalogOwnership,
    RouteId.TransferRemoteAgentOwnership,
  ],
  list_oauth_clients: [RouteId.GetOauthClients],
  get_oauth_client: [RouteId.GetOauthClient],
  update_oauth_client: [RouteId.UpdateOauthClient],
  delete_oauth_client: [RouteId.DeleteOauthClient],
  list_members: [RouteId.GetMembers],
  get_member: [RouteId.GetOrganizationMember],
  get_member_owned_resources: [RouteId.GetMembersOwnedResources],
  remove_members: [RouteId.BulkDeleteMembers],
  list_roles: [RouteId.GetRoles],
  get_role: [RouteId.GetRole],
  create_role: [RouteId.CreateRole],
  update_role: [RouteId.UpdateRole],
  delete_role: [RouteId.DeleteRole],
  list_service_accounts: [RouteId.GetServiceAccounts],
  get_service_account: [RouteId.GetServiceAccount],
  create_service_account: [RouteId.CreateServiceAccount],
  update_service_account: [RouteId.UpdateServiceAccount],
  delete_service_account: [RouteId.DeleteServiceAccount],
  list_environments: [RouteId.ListEnvironments],
  get_environment: [RouteId.GetEnvironment],
  create_environment: [RouteId.CreateEnvironment],
  update_environment: [RouteId.UpdateEnvironment],
  delete_environment: [RouteId.DeleteEnvironment],
  update_llm_model: [RouteId.UpdateModel],
  delete_llm_model: [RouteId.DeleteModel],
  list_llm_provider_keys: [RouteId.GetLlmProviderApiKeys],
  get_llm_provider_key: [RouteId.GetLlmProviderApiKey],
  update_llm_provider_key: [RouteId.UpdateLlmProviderApiKey],
  delete_llm_provider_key: [RouteId.DeleteLlmProviderApiKey],
  list_virtual_keys: [RouteId.GetAllVirtualApiKeys],
  get_virtual_key: [RouteId.GetVirtualApiKey],
  create_virtual_key: [RouteId.CreateVirtualApiKey],
  update_virtual_key: [RouteId.UpdateVirtualApiKey],
  delete_virtual_key: [RouteId.DeleteVirtualApiKey],
  list_model_pools: [RouteId.GetModelPools],
  create_model_pool: [RouteId.CreateModelPool],
  update_model_pool: [RouteId.UpdateModelPool],
  delete_model_pool: [RouteId.DeleteModelPool],
  list_audit_logs: [RouteId.GetAuditLogs],
  get_audit_log: [RouteId.GetAuditLog],
  list_hooks: [RouteId.GetHooks],
  create_hook: [RouteId.CreateHook],
  update_hook: [RouteId.UpdateHook],
  delete_hook: [RouteId.DeleteHook],
};

/**
 * Tools that serve routes with different permission entries and check the
 * entry of the route each call stands for, through `requireRoutePermissions`.
 * Their `TOOL_PERMISSIONS` gate is null, and the parity test leaves them out.
 */
export const CHECKS_ROUTE_PERMISSION_PER_CALL: ReadonlySet<ArchestraToolShortName> =
  new Set<ArchestraToolShortName>(["transfer_ownership"]);

/**
 * Tools with no REST route, and why.
 */
export const TOOL_ONLY: Partial<Record<ArchestraToolShortName, string>> = {
  whoami: "Names the agent behind the call, which only a tool call has.",
  search_tools: "Tool discovery for the calling agent.",
  run_tool: "Dispatches to another tool of the calling agent.",
  todo_write: "Writes the calling conversation's task list.",
  ask_user: "Asks the person in the calling conversation.",
  execute_remedy_plan: "Acts on a guardrails ruling of the calling session.",
  get_remedy_plans: "Reads a guardrails ruling of the calling session.",
  yell: "Feedback from the calling session.",
  list_peer_messages: "Messages held for the calling session.",
  read_peer_message: "Messages held for the calling session.",
  list_skills: "Reads the calling agent's skill catalog.",
  load_skill: "Loads a skill into the calling agent's context and sandbox.",
  query_knowledge_sources: "Retrieval for the calling agent.",
  run_command: "Runs in the calling conversation's sandbox.",
  download_file: "Acts on the calling conversation's sandbox.",
  upload_file: "Acts on the calling conversation's sandbox.",
  search_files: "Acts on the calling conversation's file store.",
  read_file: "Acts on the calling conversation's file store.",
  read_file_raw: "Acts on the calling conversation's file store.",
  save_file: "Acts on the calling conversation's file store.",
  edit_file: "Acts on the calling conversation's file store.",
  delete_file: "Acts on the calling conversation's file store.",
  copy_file: "Acts on the calling conversation's file store.",
  app_data_get: "Called by an app's own runtime on its data store.",
  app_data_set: "Called by an app's own runtime on its data store.",
  app_data_list: "Called by an app's own runtime on its data store.",
  app_data_delete: "Called by an app's own runtime on its data store.",
  llm_complete: "Called by an app's own runtime.",
  get_agent_token_usage: "An aggregate no REST route returns.",
  get_llm_proxy_token_usage: "An aggregate no REST route returns.",
  get_mcp_server_logs: "REST serves the logs over a websocket only.",
  request_runtime_credential_setup:
    "Hands the person a link to the credential dialog.",
  request_battery_credentials:
    "Hands the person a link to the credential dialog.",
  transfer_credential: "Moves a credential between a run and the store.",
};

/**
 * Tools not sorted into the two lists above yet. It only shrinks: a module
 * leaves it when its tools and routes move onto shared services.
 */
export const NOT_YET_MAPPED: ReadonlySet<ArchestraToolShortName> =
  new Set<ArchestraToolShortName>([
    "get_openappa_yell",
    "resolve_openappa_yell",
    "list_openappa_yells",
    "list_openappa_consults",
    "get_guardrails_policy",
    "get_openappa_policy_tests",
    "run_openappa_policy_tests",
    "preview_guardrails_validation_change",
    "update_guardrails_validation",
    "list_guardrails_battery_fits",
    "inspect_guardrails_server",
    "validate_guardrails_policy",
    "preview_guardrails_policy_change",
    "update_guardrails_policy",
    "bind_guardrails_credential",
    "get_guardrails_policy_change_status",
    "create_guardrails_repository",
    "connect_guardrails_repository",
    "sync_guardrails_repository",
    "get_guardrails_server_rules",
    "preview_guardrails_server_rules_change",
    "propose_guardrails_server_rules_change",
    "get_guardrails_server_rules_change_status",
    "list_runtime_credentials",
    "get_runtime_credential",
    "create_runtime_credential",
    "update_runtime_credential",
    "delete_runtime_credential",
    "create_agent",
    "get_agent",
    "list_agents",
    "list_llm_models",
    "edit_agent",
    "get_agent_skill_policy",
    "patch_agent_skill_policy",
    "create_mcp_gateway",
    "get_mcp_gateway",
    "edit_mcp_gateway",
    "search_private_mcp_registry",
    "get_mcp_servers",
    "get_mcp_server_tools",
    "edit_mcp_description",
    "edit_mcp_config",
    "create_mcp_server",
    "deploy_mcp_server",
    "list_mcp_server_deployments",
    "reload_mcp_server_tools",
    "create_team",
    "get_team",
    "list_teams",
    "edit_team",
    "delete_team",
    "list_team_members",
    "add_team_member",
    "update_team_member_role",
    "remove_team_member",
    "list_team_external_groups",
    "add_team_external_group",
    "remove_team_external_group",
    "create_limit",
    "get_limits",
    "update_limit",
    "delete_limit",
    "list_llm_interactions",
    "get_llm_interaction",
    "list_llm_sessions",
    "get_llm_session_logs",
    "bulk_assign_tools_to_agents",
    "bulk_remove_tools_from_agents",
    "bulk_assign_tools_to_mcp_gateways",
    "create_knowledge_base",
    "get_knowledge_bases",
    "get_knowledge_base",
    "update_knowledge_base",
    "delete_knowledge_base",
    "create_knowledge_connector",
    "get_knowledge_connectors",
    "get_knowledge_connector",
    "update_knowledge_connector",
    "delete_knowledge_connector",
    "assign_knowledge_connector_to_knowledge_base",
    "unassign_knowledge_connector_from_knowledge_base",
    "assign_knowledge_base_to_agent",
    "unassign_knowledge_base_from_agent",
    "assign_knowledge_connector_to_agent",
    "unassign_knowledge_connector_from_agent",
    "create_project_from_conversation",
    "list_projects",
    "get_project",
    "link_app_to_project",
    "unlink_app_from_project",
    "create_schedule_trigger",
    "update_schedule_trigger",
    "delete_schedule_trigger",
    "list_schedule_triggers",
    "get_schedule_trigger",
    "list_schedule_trigger_runs",
    "get_schedule_trigger_run",
    "get_schedule_trigger_run_transcript",
    "enable_schedule_trigger",
    "disable_schedule_trigger",
    "run_schedule_trigger_now",
    "create_skill",
    "update_skill",
    "edit_skill",
    "list_plugins",
    "get_plugin",
    "create_plugin",
    "update_plugin",
    "edit_plugin",
    "delete_plugin",
    "start_agent_run",
    "get_agent_run",
    "list_agent_runs",
    "steer_agent_run",
    "cancel_agent_run",
    "post_agent_run_file",
    "post_agent_run_message",
    "read_workspace_file",
    "write_workspace_file",
    "transfer_workspace_file",
    "delete_workspace",
    "scaffold_app",
    "refine_app",
    "list_apps",
    "list_app_versions",
    "render_app",
    "read_app",
    "restore_app_version",
    "edit_app",
    "set_app_tools",
    "set_app_labels",
    "set_app_lock",
    "validate_app",
    "publish_app",
    "delete_app",
    "preview_app_tool",
    "get_app_diagnostics",
  ]);

/**
 * Mutating tools that write no audit row, and why. The MCP surface bypasses
 * the HTTP audit hook, so every other mutating tool needs a
 * `TOOL_AUDIT_SPECS` entry.
 */
export const UNAUDITED_MUTATING_TOOLS: Partial<
  Record<ArchestraToolShortName, string>
> = {
  run_openappa_policy_tests: "Runs the policy's tests; it changes nothing.",
  run_tool: "Dispatches to another tool, which writes its own row.",
  run_command: "Sandbox activity is not in the audit log on either surface.",
  upload_file: "Sandbox activity is not in the audit log on either surface.",
  save_file: "File store writes are not in the audit log on either surface.",
  edit_file: "File store writes are not in the audit log on either surface.",
  delete_file: "File store writes are not in the audit log on either surface.",
  copy_file: "File store writes are not in the audit log on either surface.",
};

/**
 * Mutating tools with no audit row whose routes may write one: a known gap,
 * not a decision. It only shrinks: each tool leaves when it gets a spec, or a
 * reason above.
 */
export const AUDIT_NOT_YET_REVIEWED: ReadonlySet<ArchestraToolShortName> =
  new Set<ArchestraToolShortName>([
    "start_agent_run",
    "cancel_agent_run",
    "post_agent_run_file",
    "post_agent_run_message",
    "transfer_workspace_file",
    "transfer_credential",
    "set_app_labels",
    "update_guardrails_validation",
    "propose_guardrails_server_rules_change",
  ]);
