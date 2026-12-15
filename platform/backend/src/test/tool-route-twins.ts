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
  get_organization_settings: [RouteId.GetOrganization],
  update_skills_settings: [RouteId.UpdateSkillsSettings],
  update_connection_settings: [RouteId.UpdateConnectionSettings],
  update_knowledge_settings: [RouteId.UpdateKnowledgeSettings],
  update_security_settings: [RouteId.UpdateSecuritySettings],
  update_auth_settings: [RouteId.UpdateAuthSettings],
  update_mcp_settings: [RouteId.UpdateMcpSettings],
  update_agent_settings: [RouteId.UpdateAgentSettings],
  update_integration_settings: [RouteId.UpdateIntegrationSettings],
  update_default_environment: [RouteId.UpdateDefaultEnvironment],
  list_identity_providers: [RouteId.GetIdentityProviders],
  get_identity_provider: [RouteId.GetIdentityProvider],
  list_oauth_clients: [RouteId.GetOauthClients],
  get_oauth_client: [RouteId.GetOauthClient],
  update_oauth_client: [RouteId.UpdateOauthClient],
  delete_oauth_client: [RouteId.DeleteOauthClient],
  list_members: [RouteId.GetMembers],
  get_member: [RouteId.GetOrganizationMember],
  get_member_owned_resources: [RouteId.GetMemberOwnedResources],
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
  list_llm_interactions: [RouteId.GetLlmProxyLogSummaries],
  get_llm_interaction: [RouteId.GetLlmProxyLog],
  list_llm_sessions: [RouteId.GetLlmProxyLogSessions],
  get_team_statistics: [RouteId.GetTeamStatistics],
  get_llm_usage: [RouteId.GetLlmUsage],
  get_llm_session_logs: [RouteId.GetLlmProxyLogs],
  list_plugins: [RouteId.GetPlugins],
  get_plugin: [RouteId.GetPlugin],
  create_plugin: [RouteId.CreatePlugin],
  update_plugin: [RouteId.UpdatePlugin],
  edit_plugin: [RouteId.UpdatePlugin],
  delete_plugin: [RouteId.DeletePlugin],
  list_runtime_credentials: [RouteId.ListRuntimeCredentials],
  get_runtime_credential: [RouteId.GetRuntimeCredentialUsage],
  create_runtime_credential: [RouteId.CreateRuntimeCredential],
  update_runtime_credential: [RouteId.UpdateRuntimeCredential],
  delete_runtime_credential: [RouteId.DeleteRuntimeCredential],
  create_team: [RouteId.CreateTeam],
  get_team: [RouteId.GetTeam],
  list_teams: [RouteId.GetTeams],
  edit_team: [RouteId.UpdateTeam],
  delete_team: [RouteId.DeleteTeam],
  list_team_members: [RouteId.GetTeamMembers],
  add_team_member: [RouteId.AddTeamMember],
  update_team_member_role: [RouteId.UpdateTeamMember],
  remove_team_member: [RouteId.RemoveTeamMember],
  list_team_external_groups: [RouteId.GetTeamExternalGroups],
  add_team_external_group: [RouteId.AddTeamExternalGroup],
  remove_team_external_group: [RouteId.RemoveTeamExternalGroup],
  create_skill: [RouteId.CreateSkill],
  update_skill: [RouteId.UpdateSkill],
  edit_skill: [RouteId.UpdateSkill],
  bulk_assign_tools_to_agents: [RouteId.BulkAssignTools],
  bulk_remove_tools_from_agents: [RouteId.UnassignToolFromAgent],
  bulk_assign_tools_to_mcp_gateways: [RouteId.BulkAssignTools],
  create_knowledge_base: [RouteId.CreateKnowledgeBase],
  get_knowledge_bases: [RouteId.GetKnowledgeBases],
  get_knowledge_base: [RouteId.GetKnowledgeBase],
  update_knowledge_base: [RouteId.UpdateKnowledgeBase],
  delete_knowledge_base: [RouteId.DeleteKnowledgeBase],
  create_knowledge_connector: [RouteId.CreateConnector],
  get_knowledge_connectors: [RouteId.GetConnectors],
  get_knowledge_connector: [RouteId.GetConnector],
  update_knowledge_connector: [RouteId.UpdateConnector],
  delete_knowledge_connector: [RouteId.DeleteConnector],
  assign_knowledge_connector_to_knowledge_base: [
    RouteId.AssignConnectorToKnowledgeBases,
  ],
  unassign_knowledge_connector_from_knowledge_base: [
    RouteId.UnassignConnectorFromKnowledgeBase,
  ],
  assign_knowledge_base_to_agent: [RouteId.UpdateAgent],
  unassign_knowledge_base_from_agent: [RouteId.UpdateAgent],
  assign_knowledge_connector_to_agent: [RouteId.UpdateAgent],
  unassign_knowledge_connector_from_agent: [RouteId.UpdateAgent],
  create_agent: [RouteId.CreateAgent],
  get_agent: [RouteId.GetAgent],
  list_agents: [RouteId.GetAgents],
  list_llm_models: [RouteId.GetLlmModels],
  edit_agent: [RouteId.UpdateAgent],
  get_agent_skill_policy: [RouteId.GetAgentActivationSkillPolicy],
  patch_agent_skill_policy: [RouteId.PatchAgentActivationSkillPolicy],
  create_mcp_gateway: [RouteId.CreateAgent],
  get_mcp_gateway: [RouteId.GetAgent],
  edit_mcp_gateway: [RouteId.UpdateAgent],
  search_private_mcp_registry: [RouteId.SearchMcpRegistry],
  get_mcp_servers: [RouteId.GetInternalMcpCatalog],
  get_mcp_server_tools: [RouteId.GetInternalMcpCatalogTools],
  edit_mcp_description: [RouteId.UpdateInternalMcpCatalogItem],
  edit_mcp_config: [RouteId.UpdateInternalMcpCatalogItem],
  create_mcp_server: [RouteId.CreateInternalMcpCatalogItem],
  deploy_mcp_server: [RouteId.InstallMcpServer],
  list_mcp_server_deployments: [RouteId.GetMcpServers],
  reload_mcp_server_tools: [RouteId.ReloadMcpServerTools],
  create_project_from_conversation: [RouteId.CreateProjectFromConversation],
  list_projects: [RouteId.GetProjects],
  get_project: [RouteId.GetProject],
  link_app_to_project: [RouteId.LinkProjectApp],
  unlink_app_from_project: [RouteId.UnlinkProjectApp],
  create_schedule_trigger: [RouteId.CreateScheduleTrigger],
  update_schedule_trigger: [RouteId.UpdateScheduleTrigger],
  delete_schedule_trigger: [RouteId.DeleteScheduleTrigger],
  list_schedule_triggers: [RouteId.GetScheduleTriggers],
  get_schedule_trigger: [RouteId.GetScheduleTrigger],
  list_schedule_trigger_runs: [RouteId.GetScheduleTriggerRuns],
  get_schedule_trigger_run: [RouteId.GetScheduleTriggerRun],
  enable_schedule_trigger: [RouteId.EnableScheduleTrigger],
  disable_schedule_trigger: [RouteId.DisableScheduleTrigger],
  run_schedule_trigger_now: [RouteId.RunScheduleTriggerNow],
  start_agent_run: [RouteId.StartAgentRun],
  get_agent_run: [RouteId.GetMyAgentRun],
  list_agent_runs: [RouteId.GetAgentRuns, RouteId.GetMyAgentRuns],
  steer_agent_run: [RouteId.ContinueAgentRun],
  cancel_agent_run: [RouteId.CancelAgentRun],
  read_workspace_file: [RouteId.ReadAgentWorkspaceFile],
  write_workspace_file: [RouteId.WriteAgentWorkspaceFile],
  transfer_workspace_file: [RouteId.StartAgentWorkspaceTransfer],
  delete_workspace: [RouteId.DeleteAgentWorkspace],
  scaffold_app: [RouteId.CreateApp],
  list_apps: [RouteId.GetApps],
  list_app_versions: [RouteId.GetAppVersionSummaries],
  read_app: [RouteId.GetApp, RouteId.GetAppVersion],
  restore_app_version: [RouteId.RestoreAppVersion],
  edit_app: [RouteId.UpdateApp],
  set_app_tools: [RouteId.AssignToolToApp, RouteId.UnassignToolFromApp],
  set_app_labels: [RouteId.UpdateApp],
  set_app_lock: [RouteId.LockApp, RouteId.UnlockApp],
  publish_app: [RouteId.UpdateResourcePermissions],
  delete_app: [RouteId.DeleteApp],
  get_openappa_yell: [RouteId.GetOpenAppaYell],
  resolve_openappa_yell: [RouteId.UpdateOpenAppaYell],
  list_openappa_yells: [RouteId.GetOpenAppaYells],
  list_openappa_consults: [RouteId.GetOpenappaExternalConsults],
  get_guardrails_policy: [
    RouteId.GetGuardrailsPolicy,
    RouteId.GetGuardrailsPolicyEnvironments,
    RouteId.GetGuardrailsEnvironmentPolicy,
    RouteId.GetGuardrailsEnvironmentEffectivePolicy,
  ],
  get_openappa_policy_tests: [RouteId.GetOpenAppaPolicyTests],
  run_openappa_policy_tests: [RouteId.RunOpenAppaPolicyTests],
  preview_guardrails_validation_change: [RouteId.InspectOpenAppaPolicyTests],
  update_guardrails_validation: [RouteId.UpdateOpenAppaPolicyTests],
  list_guardrails_battery_fits: [RouteId.GetOpenappaBatteryMatches],
  inspect_guardrails_server: [RouteId.GetOpenappaCoverageTools],
  validate_guardrails_policy: [
    RouteId.ValidateGuardrailsPolicy,
    RouteId.ValidateGuardrailsEnvironmentPolicy,
  ],
  preview_guardrails_policy_change: [
    RouteId.ValidateGuardrailsPolicy,
    RouteId.ValidateGuardrailsEnvironmentPolicy,
  ],
  update_guardrails_policy: [
    RouteId.UpdateGuardrailsPolicy,
    RouteId.UpdateGuardrailsEnvironmentPolicy,
  ],
  bind_guardrails_credential: [RouteId.SetOpenappaCredentialBinding],
  create_guardrails_repository: [RouteId.CreateAppaGithubRepository],
  connect_guardrails_repository: [RouteId.ConfigureAppaGithubSync],
  sync_guardrails_repository: [RouteId.UpdateAppaGithubSync],
  get_guardrails_server_rules: [
    RouteId.GetOpenappaServerRulesSource,
    RouteId.GetOpenappaServerRulesFiles,
  ],
  create_limit: [RouteId.CreateLimit],
  get_limits: [RouteId.GetLimits],
  update_limit: [RouteId.UpdateLimit],
  delete_limit: [RouteId.DeleteLimit],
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
  post_agent_run_message: "Posts into the run's chat thread; no route does.",
  post_agent_run_file: "Posts into the run's chat thread; no route does.",
  post_channel_message:
    "Posts in the agent's own messaging channels; no route does.",
  read_channel_messages:
    "Reads the agent's own messaging channels; no route does.",
  refine_app:
    "Rewrites an app from a spec the model drafts; no route takes one.",
  render_app: "Shows the app inside the chat turn.",
  validate_app: "Static checks the model runs before publishing.",
  preview_app_tool: "Runs an assigned tool for the model to see its output.",
  get_app_diagnostics: "Reads the diagnostics the rendered app reported.",
  get_guardrails_policy_change_status:
    "Follows the pull request a policy change opened; no route does.",
  preview_guardrails_server_rules_change:
    "Checks a server rules draft; no route takes one.",
  propose_guardrails_server_rules_change:
    "Opens a pull request for a server's rules; no route does.",
  get_guardrails_server_rules_change_status:
    "Follows the pull request a rules change opened; no route does.",
  get_schedule_trigger_run_transcript:
    "REST opens a run as a new conversation instead of reading it.",
};

/**
 * Mutating tools that write no audit row, and why. The MCP surface bypasses
 * the HTTP audit hook, so every other mutating tool needs a
 * `TOOL_AUDIT_SPECS` entry.
 */
export const UNAUDITED_MUTATING_TOOLS: Partial<
  Record<ArchestraToolShortName, string>
> = {
  run_openappa_policy_tests: "Runs the policy's tests; it changes nothing.",
  post_channel_message:
    "Sends a channel message and changes no deployment setting; the tool-call log records it.",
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
    "update_guardrails_validation",
    "propose_guardrails_server_rules_change",
  ]);
