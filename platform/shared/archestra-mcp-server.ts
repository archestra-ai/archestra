// This file contains Enterprise regions licensed under LICENSE_ENTERPRISE.
import {
  DEFAULT_APP_NAME,
  MCP_SERVER_TOOL_NAME_SEPARATOR,
  PERSONAL_MCP_GATEWAY_NAME,
} from "./consts";
import { parseFullToolName, slugify } from "./utils";

export const ARCHESTRA_MCP_SERVER_NAME = "archestra";

/**
 * Fixed UUID for the Archestra MCP catalog entry.
 * This ID is constant to ensure consistent catalog lookup across server restarts.
 * Must be a valid UUID format (version 4, variant 8/9/a/b) for Zod validation.
 */
export const ARCHESTRA_MCP_CATALOG_ID = "00000000-0000-4000-8000-000000000001";

/**
 * Prefix for all built-in Archestra MCP tools.
 * Format: archestra__<tool_name>
 */
export const ARCHESTRA_TOOL_PREFIX = `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}`;

export const TOOL_EXECUTE_REMEDY_PLAN_SHORT_NAME = "execute_remedy_plan";
export const TOOL_GET_REMEDY_PLANS_SHORT_NAME = "get_remedy_plans";
export const TOOL_LIST_PEER_MESSAGES_SHORT_NAME = "list_peer_messages";
export const TOOL_READ_PEER_MESSAGE_SHORT_NAME = "read_peer_message";
export const TOOL_WHOAMI_SHORT_NAME = "whoami";
export const TOOL_CREATE_AGENT_SHORT_NAME = "create_agent";
export const TOOL_GET_AGENT_SHORT_NAME = "get_agent";
export const TOOL_LIST_AGENTS_SHORT_NAME = "list_agents";
export const TOOL_LIST_LLM_MODELS_SHORT_NAME = "list_llm_models";
export const TOOL_EDIT_AGENT_SHORT_NAME = "edit_agent";
export const TOOL_DELETE_AGENT_SHORT_NAME = "delete_agent";
export const TOOL_GET_AGENT_SKILL_POLICY_SHORT_NAME = "get_agent_skill_policy";
export const TOOL_PATCH_AGENT_SKILL_POLICY_SHORT_NAME =
  "patch_agent_skill_policy";
export const TOOL_LIST_HOOKS_SHORT_NAME = "list_hooks";
export const TOOL_CREATE_HOOK_SHORT_NAME = "create_hook";
export const TOOL_UPDATE_HOOK_SHORT_NAME = "update_hook";
export const TOOL_DELETE_HOOK_SHORT_NAME = "delete_hook";
export const TOOL_CREATE_MCP_GATEWAY_SHORT_NAME = "create_mcp_gateway";
export const TOOL_GET_MCP_GATEWAY_SHORT_NAME = "get_mcp_gateway";
export const TOOL_EDIT_MCP_GATEWAY_SHORT_NAME = "edit_mcp_gateway";
export const TOOL_SEARCH_PRIVATE_MCP_REGISTRY_SHORT_NAME =
  "search_private_mcp_registry";
export const TOOL_GET_MCP_SERVERS_SHORT_NAME = "get_mcp_servers";
export const TOOL_GET_MCP_SERVER_TOOLS_SHORT_NAME = "get_mcp_server_tools";
export const TOOL_EDIT_MCP_DESCRIPTION_SHORT_NAME = "edit_mcp_description";
export const TOOL_EDIT_MCP_CONFIG_SHORT_NAME = "edit_mcp_config";
export const TOOL_CREATE_MCP_SERVER_SHORT_NAME = "create_mcp_server";
export const TOOL_DEPLOY_MCP_SERVER_SHORT_NAME = "deploy_mcp_server";
export const TOOL_UNINSTALL_MCP_SERVER_SHORT_NAME = "uninstall_mcp_server";
export const TOOL_DELETE_MCP_REGISTRY_ENTRY_SHORT_NAME =
  "delete_mcp_registry_entry";
export const TOOL_LIST_MCP_SERVER_DEPLOYMENTS_SHORT_NAME =
  "list_mcp_server_deployments";
export const TOOL_GET_MCP_SERVER_LOGS_SHORT_NAME = "get_mcp_server_logs";
export const TOOL_RELOAD_MCP_SERVER_TOOLS_SHORT_NAME =
  "reload_mcp_server_tools";
export const TOOL_CREATE_TEAM_SHORT_NAME = "create_team";
export const TOOL_GET_TEAM_SHORT_NAME = "get_team";
export const TOOL_LIST_TEAMS_SHORT_NAME = "list_teams";
export const TOOL_EDIT_TEAM_SHORT_NAME = "edit_team";
export const TOOL_DELETE_TEAM_SHORT_NAME = "delete_team";
export const TOOL_LIST_TEAM_MEMBERS_SHORT_NAME = "list_team_members";
export const TOOL_ADD_TEAM_MEMBER_SHORT_NAME = "add_team_member";
export const TOOL_REMOVE_TEAM_MEMBER_SHORT_NAME = "remove_team_member";
export const TOOL_LIST_TEAM_EXTERNAL_GROUPS_SHORT_NAME =
  "list_team_external_groups";
export const TOOL_ADD_TEAM_EXTERNAL_GROUP_SHORT_NAME =
  "add_team_external_group";
export const TOOL_REMOVE_TEAM_EXTERNAL_GROUP_SHORT_NAME =
  "remove_team_external_group";
export const TOOL_GET_RESOURCE_PERMISSIONS_SHORT_NAME =
  "get_resource_permissions";
export const TOOL_UPDATE_RESOURCE_PERMISSIONS_SHORT_NAME =
  "update_resource_permissions";
export const TOOL_TRANSFER_OWNERSHIP_SHORT_NAME = "transfer_ownership";
export const TOOL_GET_ORGANIZATION_SETTINGS_SHORT_NAME =
  "get_organization_settings";
export const TOOL_UPDATE_SKILLS_SETTINGS_SHORT_NAME = "update_skills_settings";
export const TOOL_UPDATE_CONNECTION_SETTINGS_SHORT_NAME =
  "update_connection_settings";
export const TOOL_UPDATE_KNOWLEDGE_SETTINGS_SHORT_NAME =
  "update_knowledge_settings";
export const TOOL_UPDATE_MCP_SETTINGS_SHORT_NAME = "update_mcp_settings";
export const TOOL_UPDATE_AGENT_SETTINGS_SHORT_NAME = "update_agent_settings";
export const TOOL_UPDATE_INTEGRATION_SETTINGS_SHORT_NAME =
  "update_integration_settings";
export const TOOL_UPDATE_DEFAULT_ENVIRONMENT_SHORT_NAME =
  "update_default_environment";
export const TOOL_UPDATE_KUBERNETES_DEFAULTS_SHORT_NAME =
  "update_kubernetes_defaults";
export const TOOL_UPDATE_SECURITY_SETTINGS_SHORT_NAME =
  "update_security_settings";
export const TOOL_UPDATE_AUTH_SETTINGS_SHORT_NAME = "update_auth_settings";
export const TOOL_LIST_IDENTITY_PROVIDERS_SHORT_NAME =
  "list_identity_providers";
export const TOOL_GET_IDENTITY_PROVIDER_SHORT_NAME = "get_identity_provider";
export const TOOL_LIST_OAUTH_CLIENTS_SHORT_NAME = "list_oauth_clients";
export const TOOL_GET_OAUTH_CLIENT_SHORT_NAME = "get_oauth_client";
export const TOOL_UPDATE_OAUTH_CLIENT_SHORT_NAME = "update_oauth_client";
export const TOOL_DELETE_OAUTH_CLIENT_SHORT_NAME = "delete_oauth_client";
export const TOOL_LIST_WORKLOAD_IDENTITY_PROVIDERS_SHORT_NAME =
  "list_workload_identity_providers";
export const TOOL_CREATE_WORKLOAD_IDENTITY_PROVIDER_SHORT_NAME =
  "create_workload_identity_provider";
export const TOOL_UPDATE_WORKLOAD_IDENTITY_PROVIDER_SHORT_NAME =
  "update_workload_identity_provider";
export const TOOL_DELETE_WORKLOAD_IDENTITY_PROVIDER_SHORT_NAME =
  "delete_workload_identity_provider";
export const TOOL_LIST_FEDERATED_CREDENTIALS_SHORT_NAME =
  "list_federated_credentials";
export const TOOL_CREATE_FEDERATED_CREDENTIAL_SHORT_NAME =
  "create_federated_credential";
export const TOOL_UPDATE_FEDERATED_CREDENTIAL_SHORT_NAME =
  "update_federated_credential";
export const TOOL_DELETE_FEDERATED_CREDENTIAL_SHORT_NAME =
  "delete_federated_credential";
export const TOOL_LIST_WORKLOAD_AGENTS_SHORT_NAME = "list_workload_agents";
export const TOOL_REMOVE_WORKLOAD_AGENT_SHORT_NAME = "remove_workload_agent";
export const TOOL_LIST_MEMBERS_SHORT_NAME = "list_members";
export const TOOL_GET_MEMBER_SHORT_NAME = "get_member";
export const TOOL_GET_MEMBER_OWNED_RESOURCES_SHORT_NAME =
  "get_member_owned_resources";
export const TOOL_REMOVE_MEMBERS_SHORT_NAME = "remove_members";
export const TOOL_LIST_ROLES_SHORT_NAME = "list_roles";
export const TOOL_GET_ROLE_SHORT_NAME = "get_role";
export const TOOL_CREATE_ROLE_SHORT_NAME = "create_role";
export const TOOL_UPDATE_ROLE_SHORT_NAME = "update_role";
export const TOOL_DELETE_ROLE_SHORT_NAME = "delete_role";
export const TOOL_LIST_SERVICE_ACCOUNTS_SHORT_NAME = "list_service_accounts";
export const TOOL_GET_SERVICE_ACCOUNT_SHORT_NAME = "get_service_account";
export const TOOL_GET_SERVICE_ACCOUNT_OWNED_RESOURCES_SHORT_NAME =
  "get_service_account_owned_resources";
export const TOOL_CREATE_SERVICE_ACCOUNT_SHORT_NAME = "create_service_account";
export const TOOL_UPDATE_SERVICE_ACCOUNT_SHORT_NAME = "update_service_account";
export const TOOL_DELETE_SERVICE_ACCOUNT_SHORT_NAME = "delete_service_account";
export const TOOL_CREATE_LIMIT_SHORT_NAME = "create_limit";
export const TOOL_GET_LIMITS_SHORT_NAME = "get_limits";
export const TOOL_UPDATE_LIMIT_SHORT_NAME = "update_limit";
export const TOOL_DELETE_LIMIT_SHORT_NAME = "delete_limit";
export const TOOL_GET_AGENT_TOKEN_USAGE_SHORT_NAME = "get_agent_token_usage";
export const TOOL_GET_LLM_PROXY_TOKEN_USAGE_SHORT_NAME =
  "get_llm_proxy_token_usage";
export const TOOL_UPDATE_LLM_MODEL_SHORT_NAME = "update_llm_model";
export const TOOL_DELETE_LLM_MODEL_SHORT_NAME = "delete_llm_model";
export const TOOL_LIST_LLM_PROVIDER_KEYS_SHORT_NAME = "list_llm_provider_keys";
export const TOOL_GET_LLM_PROVIDER_KEY_SHORT_NAME = "get_llm_provider_key";
export const TOOL_UPDATE_LLM_PROVIDER_KEY_SHORT_NAME =
  "update_llm_provider_key";
export const TOOL_DELETE_LLM_PROVIDER_KEY_SHORT_NAME =
  "delete_llm_provider_key";
export const TOOL_LIST_VIRTUAL_KEYS_SHORT_NAME = "list_virtual_keys";
export const TOOL_GET_VIRTUAL_KEY_SHORT_NAME = "get_virtual_key";
export const TOOL_CREATE_VIRTUAL_KEY_SHORT_NAME = "create_virtual_key";
export const TOOL_UPDATE_VIRTUAL_KEY_SHORT_NAME = "update_virtual_key";
export const TOOL_DELETE_VIRTUAL_KEY_SHORT_NAME = "delete_virtual_key";
export const TOOL_LIST_MODEL_POOLS_SHORT_NAME = "list_model_pools";
export const TOOL_CREATE_MODEL_POOL_SHORT_NAME = "create_model_pool";
export const TOOL_UPDATE_MODEL_POOL_SHORT_NAME = "update_model_pool";
export const TOOL_DELETE_MODEL_POOL_SHORT_NAME = "delete_model_pool";
export const TOOL_LIST_ENVIRONMENTS_SHORT_NAME = "list_environments";
export const TOOL_GET_ENVIRONMENT_SHORT_NAME = "get_environment";
export const TOOL_CREATE_ENVIRONMENT_SHORT_NAME = "create_environment";
export const TOOL_UPDATE_ENVIRONMENT_SHORT_NAME = "update_environment";
export const TOOL_DELETE_ENVIRONMENT_SHORT_NAME = "delete_environment";
export const TOOL_LIST_AUDIT_LOGS_SHORT_NAME = "list_audit_logs";
export const TOOL_GET_AUDIT_LOG_SHORT_NAME = "get_audit_log";
export const TOOL_LIST_LLM_INTERACTIONS_SHORT_NAME = "list_llm_interactions";
export const TOOL_GET_LLM_INTERACTION_SHORT_NAME = "get_llm_interaction";
export const TOOL_LIST_LLM_SESSIONS_SHORT_NAME = "list_llm_sessions";
export const TOOL_GET_TEAM_STATISTICS_SHORT_NAME = "get_team_statistics";
export const TOOL_GET_LLM_USAGE_SHORT_NAME = "get_llm_usage";
export const TOOL_GET_LLM_PROXY_STATISTICS_SHORT_NAME =
  "get_llm_proxy_statistics";
export const TOOL_GET_AGENT_STATISTICS_SHORT_NAME = "get_agent_statistics";
export const TOOL_GET_MODEL_STATISTICS_SHORT_NAME = "get_model_statistics";
export const TOOL_GET_USER_STATISTICS_SHORT_NAME = "get_user_statistics";
export const TOOL_GET_MY_STATISTICS_SHORT_NAME = "get_my_statistics";
export const TOOL_GET_MY_USAGE_BREAKDOWN_SHORT_NAME = "get_my_usage_breakdown";
export const TOOL_GET_APP_STATISTICS_SHORT_NAME = "get_app_statistics";
export const TOOL_GET_SKILL_STATISTICS_SHORT_NAME = "get_skill_statistics";
export const TOOL_GET_OVERVIEW_STATISTICS_SHORT_NAME =
  "get_overview_statistics";
export const TOOL_GET_COST_STATISTICS_SHORT_NAME = "get_cost_statistics";
export const TOOL_GET_COST_SAVINGS_STATISTICS_SHORT_NAME =
  "get_cost_savings_statistics";
export const TOOL_GET_MCP_TOOL_CALL_USAGE_SHORT_NAME =
  "get_mcp_tool_call_usage";
export const TOOL_GET_AGENT_USAGE_SHORT_NAME = "get_agent_usage";
export const TOOL_GET_APP_USAGE_SHORT_NAME = "get_app_usage";
export const TOOL_GET_SKILL_USAGE_SHORT_NAME = "get_skill_usage";
export const TOOL_GET_MODEL_USAGE_SHORT_NAME = "get_model_usage";
export const TOOL_GET_MY_MODEL_USAGE_SHORT_NAME = "get_my_model_usage";
export const TOOL_GET_LLM_SESSION_LOGS_SHORT_NAME = "get_llm_session_logs";
export const TOOL_BULK_ASSIGN_TOOLS_TO_AGENTS_SHORT_NAME =
  "bulk_assign_tools_to_agents";
export const TOOL_BULK_REMOVE_TOOLS_FROM_AGENTS_SHORT_NAME =
  "bulk_remove_tools_from_agents";
export const TOOL_BULK_ASSIGN_TOOLS_TO_MCP_GATEWAYS_SHORT_NAME =
  "bulk_assign_tools_to_mcp_gateways";
export const TOOL_QUERY_KNOWLEDGE_SOURCES_SHORT_NAME =
  "query_knowledge_sources";
export const TOOL_CREATE_KNOWLEDGE_BASE_SHORT_NAME = "create_knowledge_base";
export const TOOL_GET_KNOWLEDGE_BASES_SHORT_NAME = "get_knowledge_bases";
export const TOOL_GET_KNOWLEDGE_BASE_SHORT_NAME = "get_knowledge_base";
export const TOOL_UPDATE_KNOWLEDGE_BASE_SHORT_NAME = "update_knowledge_base";
export const TOOL_DELETE_KNOWLEDGE_BASE_SHORT_NAME = "delete_knowledge_base";
export const TOOL_CREATE_KNOWLEDGE_CONNECTOR_SHORT_NAME =
  "create_knowledge_connector";
export const TOOL_GET_KNOWLEDGE_CONNECTORS_SHORT_NAME =
  "get_knowledge_connectors";
export const TOOL_GET_KNOWLEDGE_CONNECTOR_SHORT_NAME =
  "get_knowledge_connector";
export const TOOL_UPDATE_KNOWLEDGE_CONNECTOR_SHORT_NAME =
  "update_knowledge_connector";
export const TOOL_DELETE_KNOWLEDGE_CONNECTOR_SHORT_NAME =
  "delete_knowledge_connector";
export const TOOL_ASSIGN_KNOWLEDGE_CONNECTOR_TO_KNOWLEDGE_BASE_SHORT_NAME =
  "assign_knowledge_connector_to_knowledge_base";
export const TOOL_UNASSIGN_KNOWLEDGE_CONNECTOR_FROM_KNOWLEDGE_BASE_SHORT_NAME =
  "unassign_knowledge_connector_from_knowledge_base";
export const TOOL_ASSIGN_KNOWLEDGE_BASE_TO_AGENT_SHORT_NAME =
  "assign_knowledge_base_to_agent";
export const TOOL_UNASSIGN_KNOWLEDGE_BASE_FROM_AGENT_SHORT_NAME =
  "unassign_knowledge_base_from_agent";
export const TOOL_ASSIGN_KNOWLEDGE_CONNECTOR_TO_AGENT_SHORT_NAME =
  "assign_knowledge_connector_to_agent";
export const TOOL_UNASSIGN_KNOWLEDGE_CONNECTOR_FROM_AGENT_SHORT_NAME =
  "unassign_knowledge_connector_from_agent";
export const TOOL_TODO_WRITE_SHORT_NAME = "todo_write";
export const TOOL_ASK_USER_SHORT_NAME = "ask_user";
/**
 * Asks the person in chat for a secret through a masked dialog. The value goes
 * straight from the dialog to their own credential and never reaches the model.
 */
export const TOOL_REQUEST_SECRET_SHORT_NAME = "request_secret";
/**
 * The property `ask_user` adds to its requested schema for a typed answer.
 * Chat renders only this property as an "Other" alternative to the options.
 */
export const ASK_USER_OTHER_ANSWER_FIELD = "archestra_other_answer";
export const TOOL_REQUEST_BATTERY_CREDENTIALS_SHORT_NAME =
  "request_battery_credentials";
// Turn the current chat into a project (moves the chat + its files into a new project).
export const TOOL_CREATE_PROJECT_FROM_CONVERSATION_SHORT_NAME =
  "create_project_from_conversation";
// Discover the projects the caller can reach, and read one project's context
// (its instructions plus the files it owns). Both work headlessly — unlike the
// tool above they never consult the current chat — so an external MCP
// client on a gateway can pull a project's context into its own session.
export const TOOL_LIST_PROJECTS_SHORT_NAME = "list_projects";
export const TOOL_GET_PROJECT_SHORT_NAME = "get_project";
// Link an existing app into a project, or remove that link. Headless like the
// reads above; the app keeps its own permissions.
export const TOOL_LINK_APP_TO_PROJECT_SHORT_NAME = "link_app_to_project";
export const TOOL_UNLINK_APP_FROM_PROJECT_SHORT_NAME =
  "unlink_app_from_project";
// Scheduled tasks — the cron-driven agent triggers that live inside a project.
// Tools manage project schedules and inspect their execution history.
export const TOOL_CREATE_SCHEDULE_TRIGGER_SHORT_NAME =
  "create_schedule_trigger";
export const TOOL_UPDATE_SCHEDULE_TRIGGER_SHORT_NAME =
  "update_schedule_trigger";
export const TOOL_DELETE_SCHEDULE_TRIGGER_SHORT_NAME =
  "delete_schedule_trigger";
export const TOOL_LIST_SCHEDULE_TRIGGERS_SHORT_NAME = "list_schedule_triggers";
export const TOOL_GET_SCHEDULE_TRIGGER_SHORT_NAME = "get_schedule_trigger";
export const TOOL_LIST_SCHEDULE_TRIGGER_RUNS_SHORT_NAME =
  "list_schedule_trigger_runs";
export const TOOL_GET_SCHEDULE_TRIGGER_RUN_SHORT_NAME =
  "get_schedule_trigger_run";
export const TOOL_GET_SCHEDULE_TRIGGER_RUN_TRANSCRIPT_SHORT_NAME =
  "get_schedule_trigger_run_transcript";
export const TOOL_ENABLE_SCHEDULE_TRIGGER_SHORT_NAME =
  "enable_schedule_trigger";
export const TOOL_DISABLE_SCHEDULE_TRIGGER_SHORT_NAME =
  "disable_schedule_trigger";
export const TOOL_RUN_SCHEDULE_TRIGGER_NOW_SHORT_NAME =
  "run_schedule_trigger_now";
// Webhook triggers — signed URLs that start an agent run per verified event.
export const TOOL_LIST_WEBHOOK_TRIGGERS_SHORT_NAME = "list_webhook_triggers";
export const TOOL_GET_WEBHOOK_TRIGGER_SHORT_NAME = "get_webhook_trigger";
export const TOOL_CREATE_WEBHOOK_TRIGGER_SHORT_NAME = "create_webhook_trigger";
export const TOOL_UPDATE_WEBHOOK_TRIGGER_SHORT_NAME = "update_webhook_trigger";
export const TOOL_DELETE_WEBHOOK_TRIGGER_SHORT_NAME = "delete_webhook_trigger";
export const TOOL_ENABLE_WEBHOOK_TRIGGER_SHORT_NAME = "enable_webhook_trigger";
export const TOOL_DISABLE_WEBHOOK_TRIGGER_SHORT_NAME =
  "disable_webhook_trigger";
export const TOOL_LIST_WEBHOOK_TRIGGER_DELIVERIES_SHORT_NAME =
  "list_webhook_trigger_deliveries";
export const TOOL_SEARCH_TOOLS_SHORT_NAME = "search_tools";
export const TOOL_RUN_TOOL_SHORT_NAME = "run_tool";
export const TOOL_LIST_SKILLS_SHORT_NAME = "list_skills";
export const TOOL_LOAD_SKILL_SHORT_NAME = "load_skill";
export const TOOL_CREATE_SKILL_SHORT_NAME = "create_skill";
export const TOOL_UPDATE_SKILL_SHORT_NAME = "update_skill";
export const TOOL_DELETE_SKILL_SHORT_NAME = "delete_skill";
export const TOOL_EDIT_SKILL_SHORT_NAME = "edit_skill";
// Plugins — client-native hook/skill bundles delivered to developer machines.
// Access to one plugin is a grant on it; creating one takes plugin:create.
export const TOOL_LIST_PLUGINS_SHORT_NAME = "list_plugins";
export const TOOL_GET_PLUGIN_SHORT_NAME = "get_plugin";
export const TOOL_CREATE_PLUGIN_SHORT_NAME = "create_plugin";
export const TOOL_UPDATE_PLUGIN_SHORT_NAME = "update_plugin";
export const TOOL_EDIT_PLUGIN_SHORT_NAME = "edit_plugin";
export const TOOL_DELETE_PLUGIN_SHORT_NAME = "delete_plugin";
// code execution sandbox — implicit per-conversation sandbox; the create step
// is hidden (lazy default).
export const TOOL_RUN_COMMAND_SHORT_NAME = "run_command";
// Durable Agent runs: delegated work uses Agent Runtime when the target Agent
// configured it; direct chat remains foreground. The MCP face of the same A2A
// machinery the A2A v2 protocol exposes, so either kind of client can drive
// the identical lifecycle. Each turn is an A2A task; the model-facing `run_id`
// is the run's stable session id.
export const TOOL_START_AGENT_RUN_SHORT_NAME = "start_agent_run";
export const TOOL_GET_AGENT_RUN_SHORT_NAME = "get_agent_run";
export const TOOL_LIST_AGENT_RUNS_SHORT_NAME = "list_agent_runs";
export const TOOL_STEER_AGENT_RUN_SHORT_NAME = "steer_agent_run";
export const TOOL_CANCEL_AGENT_RUN_SHORT_NAME = "cancel_agent_run";
export const TOOL_POST_AGENT_RUN_FILE_SHORT_NAME = "post_agent_run_file";
export const TOOL_POST_AGENT_RUN_MESSAGE_SHORT_NAME = "post_agent_run_message";
export const TOOL_POST_CHANNEL_MESSAGE_SHORT_NAME = "post_channel_message";
export const TOOL_READ_CHANNEL_MESSAGES_SHORT_NAME = "read_channel_messages";
export const TOOL_READ_WORKSPACE_FILE_SHORT_NAME = "read_workspace_file";
export const TOOL_WRITE_WORKSPACE_FILE_SHORT_NAME = "write_workspace_file";
export const TOOL_DELETE_WORKSPACE_SHORT_NAME = "delete_workspace";
export const TOOL_TRANSFER_WORKSPACE_FILE_SHORT_NAME =
  "transfer_workspace_file";
// Attach a credential the calling client already holds to a runtime Agent, so a
// handoff can carry the CLI auth the local session was using. Personal scope
// only, and only for Agents that opted in to accepting client-supplied values.
export const TOOL_TRANSFER_CREDENTIAL_SHORT_NAME = "transfer_credential";
export const TOOL_DOWNLOAD_FILE_SHORT_NAME = "download_file";
export const TOOL_UPLOAD_FILE_SHORT_NAME = "upload_file";
// persistent files: produced by agents, scoped to a conversation (or a project)
export const TOOL_SEARCH_FILES_SHORT_NAME = "search_files";
export const TOOL_READ_FILE_SHORT_NAME = "read_file";
export const TOOL_SAVE_FILE_SHORT_NAME = "save_file";
export const TOOL_EDIT_FILE_SHORT_NAME = "edit_file";
export const TOOL_DELETE_FILE_SHORT_NAME = "delete_file";
// Agent-side exchange between file namespaces (conversation/project/attachment
// ↔ the chat's open app). Deliberately NOT app-callable: an app stays inside
// its own namespace; the agent — acting as the user, with the user's RBAC — is
// the only broker that can move bytes across scopes.
export const TOOL_COPY_FILE_SHORT_NAME = "copy_file";
// App-runtime-only raw read: exact bytes (any type, base64), for program
// consumers. Never seeded or exposed to agents — read_file's paged, numbered
// window is the agent-shaped rendering of the same store.
export const TOOL_READ_FILE_RAW_SHORT_NAME = "read_file_raw";
// MCP Apps — authoring/management (chat) + per-app data store (app runtime).
export const TOOL_SCAFFOLD_APP_SHORT_NAME = "scaffold_app";
export const TOOL_REFINE_APP_SHORT_NAME = "refine_app";
export const TOOL_LIST_APPS_SHORT_NAME = "list_apps";
export const TOOL_LIST_APP_VERSIONS_SHORT_NAME = "list_app_versions";
export const TOOL_RENDER_APP_SHORT_NAME = "render_app";
export const TOOL_READ_APP_SHORT_NAME = "read_app";
export const TOOL_RESTORE_APP_VERSION_SHORT_NAME = "restore_app_version";
export const TOOL_EDIT_APP_SHORT_NAME = "edit_app";
export const TOOL_SET_APP_TOOLS_SHORT_NAME = "set_app_tools";
export const TOOL_SET_APP_LABELS_SHORT_NAME = "set_app_labels";
export const TOOL_SET_APP_LOCK_SHORT_NAME = "set_app_lock";
export const TOOL_VALIDATE_APP_SHORT_NAME = "validate_app";
export const TOOL_PUBLISH_APP_SHORT_NAME = "publish_app";
export const TOOL_YELL_SHORT_NAME = "yell";
export const TOOL_DELETE_APP_SHORT_NAME = "delete_app";
export const TOOL_PREVIEW_APP_TOOL_SHORT_NAME = "preview_app_tool";
export const TOOL_GET_APP_DIAGNOSTICS_SHORT_NAME = "get_app_diagnostics";
export const TOOL_APP_DATA_GET_SHORT_NAME = "app_data_get";
export const TOOL_APP_DATA_SET_SHORT_NAME = "app_data_set";
export const TOOL_APP_DATA_LIST_SHORT_NAME = "app_data_list";
export const TOOL_APP_DATA_DELETE_SHORT_NAME = "app_data_delete";
export const TOOL_APP_LLM_COMPLETE_SHORT_NAME = "llm_complete";

export const ARCHESTRA_TOOL_SHORT_NAMES = [
  TOOL_WHOAMI_SHORT_NAME,
  TOOL_EXECUTE_REMEDY_PLAN_SHORT_NAME,
  "yell",
  TOOL_GET_REMEDY_PLANS_SHORT_NAME,
  TOOL_LIST_PEER_MESSAGES_SHORT_NAME,
  TOOL_READ_PEER_MESSAGE_SHORT_NAME,
  "get_guardrails_policy",
  "get_openappa_policy_tests",
  "run_openappa_policy_tests",
  "preview_guardrails_validation_change",
  "update_guardrails_validation",
  "get_openappa_yell",
  "resolve_openappa_yell",
  "list_openappa_yells",
  "list_openappa_consults",
  "list_guardrails_battery_fits",
  "inspect_guardrails_server",
  "validate_guardrails_policy",
  "preview_guardrails_policy_change",
  "update_guardrails_policy",
  "bind_guardrails_credential",
  "get_guardrails_policy_change_status",
  "list_runtime_credentials",
  "get_runtime_credential",
  "create_runtime_credential",
  "update_runtime_credential",
  "delete_runtime_credential",
  "request_runtime_credential_setup",
  TOOL_REQUEST_BATTERY_CREDENTIALS_SHORT_NAME,
  "create_guardrails_repository",
  "connect_guardrails_repository",
  "sync_guardrails_repository",
  "get_guardrails_server_rules",
  "preview_guardrails_server_rules_change",
  "propose_guardrails_server_rules_change",
  "get_guardrails_server_rules_change_status",
  TOOL_CREATE_AGENT_SHORT_NAME,
  TOOL_GET_AGENT_SHORT_NAME,
  TOOL_LIST_AGENTS_SHORT_NAME,
  TOOL_LIST_LLM_MODELS_SHORT_NAME,
  TOOL_EDIT_AGENT_SHORT_NAME,
  TOOL_DELETE_AGENT_SHORT_NAME,
  TOOL_GET_AGENT_SKILL_POLICY_SHORT_NAME,
  TOOL_PATCH_AGENT_SKILL_POLICY_SHORT_NAME,
  TOOL_LIST_HOOKS_SHORT_NAME,
  TOOL_CREATE_HOOK_SHORT_NAME,
  TOOL_UPDATE_HOOK_SHORT_NAME,
  TOOL_DELETE_HOOK_SHORT_NAME,
  TOOL_CREATE_MCP_GATEWAY_SHORT_NAME,
  TOOL_GET_MCP_GATEWAY_SHORT_NAME,
  TOOL_EDIT_MCP_GATEWAY_SHORT_NAME,
  TOOL_SEARCH_PRIVATE_MCP_REGISTRY_SHORT_NAME,
  TOOL_GET_MCP_SERVERS_SHORT_NAME,
  TOOL_GET_MCP_SERVER_TOOLS_SHORT_NAME,
  TOOL_EDIT_MCP_DESCRIPTION_SHORT_NAME,
  TOOL_EDIT_MCP_CONFIG_SHORT_NAME,
  TOOL_CREATE_MCP_SERVER_SHORT_NAME,
  TOOL_UNINSTALL_MCP_SERVER_SHORT_NAME,
  TOOL_DELETE_MCP_REGISTRY_ENTRY_SHORT_NAME,
  TOOL_DEPLOY_MCP_SERVER_SHORT_NAME,
  TOOL_LIST_MCP_SERVER_DEPLOYMENTS_SHORT_NAME,
  TOOL_GET_MCP_SERVER_LOGS_SHORT_NAME,
  TOOL_RELOAD_MCP_SERVER_TOOLS_SHORT_NAME,
  TOOL_CREATE_TEAM_SHORT_NAME,
  TOOL_GET_TEAM_SHORT_NAME,
  TOOL_LIST_TEAMS_SHORT_NAME,
  TOOL_EDIT_TEAM_SHORT_NAME,
  TOOL_DELETE_TEAM_SHORT_NAME,
  TOOL_LIST_TEAM_MEMBERS_SHORT_NAME,
  TOOL_ADD_TEAM_MEMBER_SHORT_NAME,
  TOOL_REMOVE_TEAM_MEMBER_SHORT_NAME,
  TOOL_LIST_TEAM_EXTERNAL_GROUPS_SHORT_NAME,
  TOOL_ADD_TEAM_EXTERNAL_GROUP_SHORT_NAME,
  TOOL_REMOVE_TEAM_EXTERNAL_GROUP_SHORT_NAME,
  TOOL_GET_RESOURCE_PERMISSIONS_SHORT_NAME,
  TOOL_UPDATE_RESOURCE_PERMISSIONS_SHORT_NAME,
  TOOL_TRANSFER_OWNERSHIP_SHORT_NAME,
  TOOL_GET_ORGANIZATION_SETTINGS_SHORT_NAME,
  TOOL_UPDATE_SKILLS_SETTINGS_SHORT_NAME,
  TOOL_UPDATE_CONNECTION_SETTINGS_SHORT_NAME,
  TOOL_UPDATE_KNOWLEDGE_SETTINGS_SHORT_NAME,
  TOOL_UPDATE_MCP_SETTINGS_SHORT_NAME,
  TOOL_UPDATE_AGENT_SETTINGS_SHORT_NAME,
  TOOL_UPDATE_INTEGRATION_SETTINGS_SHORT_NAME,
  TOOL_UPDATE_DEFAULT_ENVIRONMENT_SHORT_NAME,
  TOOL_UPDATE_KUBERNETES_DEFAULTS_SHORT_NAME,
  TOOL_UPDATE_SECURITY_SETTINGS_SHORT_NAME,
  TOOL_UPDATE_AUTH_SETTINGS_SHORT_NAME,
  TOOL_LIST_IDENTITY_PROVIDERS_SHORT_NAME,
  TOOL_GET_IDENTITY_PROVIDER_SHORT_NAME,
  TOOL_LIST_OAUTH_CLIENTS_SHORT_NAME,
  TOOL_GET_OAUTH_CLIENT_SHORT_NAME,
  TOOL_UPDATE_OAUTH_CLIENT_SHORT_NAME,
  TOOL_DELETE_OAUTH_CLIENT_SHORT_NAME,
  TOOL_LIST_WORKLOAD_IDENTITY_PROVIDERS_SHORT_NAME,
  TOOL_CREATE_WORKLOAD_IDENTITY_PROVIDER_SHORT_NAME,
  TOOL_UPDATE_WORKLOAD_IDENTITY_PROVIDER_SHORT_NAME,
  TOOL_DELETE_WORKLOAD_IDENTITY_PROVIDER_SHORT_NAME,
  TOOL_LIST_FEDERATED_CREDENTIALS_SHORT_NAME,
  TOOL_CREATE_FEDERATED_CREDENTIAL_SHORT_NAME,
  TOOL_UPDATE_FEDERATED_CREDENTIAL_SHORT_NAME,
  TOOL_DELETE_FEDERATED_CREDENTIAL_SHORT_NAME,
  TOOL_LIST_WORKLOAD_AGENTS_SHORT_NAME,
  TOOL_REMOVE_WORKLOAD_AGENT_SHORT_NAME,
  TOOL_LIST_MEMBERS_SHORT_NAME,
  TOOL_GET_MEMBER_SHORT_NAME,
  TOOL_GET_MEMBER_OWNED_RESOURCES_SHORT_NAME,
  TOOL_REMOVE_MEMBERS_SHORT_NAME,
  TOOL_LIST_ROLES_SHORT_NAME,
  TOOL_GET_ROLE_SHORT_NAME,
  TOOL_CREATE_ROLE_SHORT_NAME,
  TOOL_UPDATE_ROLE_SHORT_NAME,
  TOOL_DELETE_ROLE_SHORT_NAME,
  TOOL_LIST_SERVICE_ACCOUNTS_SHORT_NAME,
  TOOL_GET_SERVICE_ACCOUNT_SHORT_NAME,
  TOOL_GET_SERVICE_ACCOUNT_OWNED_RESOURCES_SHORT_NAME,
  TOOL_CREATE_SERVICE_ACCOUNT_SHORT_NAME,
  TOOL_UPDATE_SERVICE_ACCOUNT_SHORT_NAME,
  TOOL_DELETE_SERVICE_ACCOUNT_SHORT_NAME,
  TOOL_CREATE_LIMIT_SHORT_NAME,
  TOOL_GET_LIMITS_SHORT_NAME,
  TOOL_UPDATE_LIMIT_SHORT_NAME,
  TOOL_DELETE_LIMIT_SHORT_NAME,
  TOOL_GET_AGENT_TOKEN_USAGE_SHORT_NAME,
  TOOL_GET_LLM_PROXY_TOKEN_USAGE_SHORT_NAME,
  TOOL_UPDATE_LLM_MODEL_SHORT_NAME,
  TOOL_DELETE_LLM_MODEL_SHORT_NAME,
  TOOL_LIST_LLM_PROVIDER_KEYS_SHORT_NAME,
  TOOL_GET_LLM_PROVIDER_KEY_SHORT_NAME,
  TOOL_UPDATE_LLM_PROVIDER_KEY_SHORT_NAME,
  TOOL_DELETE_LLM_PROVIDER_KEY_SHORT_NAME,
  TOOL_LIST_VIRTUAL_KEYS_SHORT_NAME,
  TOOL_GET_VIRTUAL_KEY_SHORT_NAME,
  TOOL_CREATE_VIRTUAL_KEY_SHORT_NAME,
  TOOL_UPDATE_VIRTUAL_KEY_SHORT_NAME,
  TOOL_DELETE_VIRTUAL_KEY_SHORT_NAME,
  TOOL_LIST_MODEL_POOLS_SHORT_NAME,
  TOOL_CREATE_MODEL_POOL_SHORT_NAME,
  TOOL_UPDATE_MODEL_POOL_SHORT_NAME,
  TOOL_DELETE_MODEL_POOL_SHORT_NAME,
  TOOL_LIST_ENVIRONMENTS_SHORT_NAME,
  TOOL_GET_ENVIRONMENT_SHORT_NAME,
  TOOL_CREATE_ENVIRONMENT_SHORT_NAME,
  TOOL_UPDATE_ENVIRONMENT_SHORT_NAME,
  TOOL_DELETE_ENVIRONMENT_SHORT_NAME,
  TOOL_LIST_AUDIT_LOGS_SHORT_NAME,
  TOOL_GET_AUDIT_LOG_SHORT_NAME,
  TOOL_LIST_LLM_INTERACTIONS_SHORT_NAME,
  TOOL_GET_LLM_INTERACTION_SHORT_NAME,
  TOOL_LIST_LLM_SESSIONS_SHORT_NAME,
  TOOL_GET_TEAM_STATISTICS_SHORT_NAME,
  TOOL_GET_LLM_USAGE_SHORT_NAME,
  TOOL_GET_LLM_PROXY_STATISTICS_SHORT_NAME,
  TOOL_GET_AGENT_STATISTICS_SHORT_NAME,
  TOOL_GET_MODEL_STATISTICS_SHORT_NAME,
  TOOL_GET_USER_STATISTICS_SHORT_NAME,
  TOOL_GET_MY_STATISTICS_SHORT_NAME,
  TOOL_GET_MY_USAGE_BREAKDOWN_SHORT_NAME,
  TOOL_GET_APP_STATISTICS_SHORT_NAME,
  TOOL_GET_SKILL_STATISTICS_SHORT_NAME,
  TOOL_GET_OVERVIEW_STATISTICS_SHORT_NAME,
  TOOL_GET_COST_STATISTICS_SHORT_NAME,
  TOOL_GET_COST_SAVINGS_STATISTICS_SHORT_NAME,
  TOOL_GET_MCP_TOOL_CALL_USAGE_SHORT_NAME,
  TOOL_GET_AGENT_USAGE_SHORT_NAME,
  TOOL_GET_APP_USAGE_SHORT_NAME,
  TOOL_GET_SKILL_USAGE_SHORT_NAME,
  TOOL_GET_MODEL_USAGE_SHORT_NAME,
  TOOL_GET_MY_MODEL_USAGE_SHORT_NAME,
  TOOL_GET_LLM_SESSION_LOGS_SHORT_NAME,
  TOOL_BULK_ASSIGN_TOOLS_TO_AGENTS_SHORT_NAME,
  TOOL_BULK_REMOVE_TOOLS_FROM_AGENTS_SHORT_NAME,
  TOOL_BULK_ASSIGN_TOOLS_TO_MCP_GATEWAYS_SHORT_NAME,
  TOOL_QUERY_KNOWLEDGE_SOURCES_SHORT_NAME,
  TOOL_CREATE_KNOWLEDGE_BASE_SHORT_NAME,
  TOOL_GET_KNOWLEDGE_BASES_SHORT_NAME,
  TOOL_GET_KNOWLEDGE_BASE_SHORT_NAME,
  TOOL_UPDATE_KNOWLEDGE_BASE_SHORT_NAME,
  TOOL_DELETE_KNOWLEDGE_BASE_SHORT_NAME,
  TOOL_CREATE_KNOWLEDGE_CONNECTOR_SHORT_NAME,
  TOOL_GET_KNOWLEDGE_CONNECTORS_SHORT_NAME,
  TOOL_GET_KNOWLEDGE_CONNECTOR_SHORT_NAME,
  TOOL_UPDATE_KNOWLEDGE_CONNECTOR_SHORT_NAME,
  TOOL_DELETE_KNOWLEDGE_CONNECTOR_SHORT_NAME,
  TOOL_ASSIGN_KNOWLEDGE_CONNECTOR_TO_KNOWLEDGE_BASE_SHORT_NAME,
  TOOL_UNASSIGN_KNOWLEDGE_CONNECTOR_FROM_KNOWLEDGE_BASE_SHORT_NAME,
  TOOL_ASSIGN_KNOWLEDGE_BASE_TO_AGENT_SHORT_NAME,
  TOOL_UNASSIGN_KNOWLEDGE_BASE_FROM_AGENT_SHORT_NAME,
  TOOL_ASSIGN_KNOWLEDGE_CONNECTOR_TO_AGENT_SHORT_NAME,
  TOOL_UNASSIGN_KNOWLEDGE_CONNECTOR_FROM_AGENT_SHORT_NAME,
  TOOL_TODO_WRITE_SHORT_NAME,
  TOOL_ASK_USER_SHORT_NAME,
  TOOL_REQUEST_SECRET_SHORT_NAME,
  TOOL_CREATE_PROJECT_FROM_CONVERSATION_SHORT_NAME,
  TOOL_LIST_PROJECTS_SHORT_NAME,
  TOOL_GET_PROJECT_SHORT_NAME,
  TOOL_LINK_APP_TO_PROJECT_SHORT_NAME,
  TOOL_UNLINK_APP_FROM_PROJECT_SHORT_NAME,
  TOOL_CREATE_SCHEDULE_TRIGGER_SHORT_NAME,
  TOOL_UPDATE_SCHEDULE_TRIGGER_SHORT_NAME,
  TOOL_DELETE_SCHEDULE_TRIGGER_SHORT_NAME,
  TOOL_LIST_SCHEDULE_TRIGGERS_SHORT_NAME,
  TOOL_GET_SCHEDULE_TRIGGER_SHORT_NAME,
  TOOL_LIST_SCHEDULE_TRIGGER_RUNS_SHORT_NAME,
  TOOL_GET_SCHEDULE_TRIGGER_RUN_SHORT_NAME,
  TOOL_GET_SCHEDULE_TRIGGER_RUN_TRANSCRIPT_SHORT_NAME,
  TOOL_ENABLE_SCHEDULE_TRIGGER_SHORT_NAME,
  TOOL_DISABLE_SCHEDULE_TRIGGER_SHORT_NAME,
  TOOL_RUN_SCHEDULE_TRIGGER_NOW_SHORT_NAME,
  TOOL_LIST_WEBHOOK_TRIGGERS_SHORT_NAME,
  TOOL_GET_WEBHOOK_TRIGGER_SHORT_NAME,
  TOOL_CREATE_WEBHOOK_TRIGGER_SHORT_NAME,
  TOOL_UPDATE_WEBHOOK_TRIGGER_SHORT_NAME,
  TOOL_DELETE_WEBHOOK_TRIGGER_SHORT_NAME,
  TOOL_ENABLE_WEBHOOK_TRIGGER_SHORT_NAME,
  TOOL_DISABLE_WEBHOOK_TRIGGER_SHORT_NAME,
  TOOL_LIST_WEBHOOK_TRIGGER_DELIVERIES_SHORT_NAME,
  TOOL_SEARCH_TOOLS_SHORT_NAME,
  TOOL_RUN_TOOL_SHORT_NAME,
  TOOL_LIST_SKILLS_SHORT_NAME,
  TOOL_LOAD_SKILL_SHORT_NAME,
  TOOL_CREATE_SKILL_SHORT_NAME,
  TOOL_DELETE_SKILL_SHORT_NAME,
  TOOL_UPDATE_SKILL_SHORT_NAME,
  TOOL_EDIT_SKILL_SHORT_NAME,
  TOOL_LIST_PLUGINS_SHORT_NAME,
  TOOL_GET_PLUGIN_SHORT_NAME,
  TOOL_CREATE_PLUGIN_SHORT_NAME,
  TOOL_UPDATE_PLUGIN_SHORT_NAME,
  TOOL_EDIT_PLUGIN_SHORT_NAME,
  TOOL_DELETE_PLUGIN_SHORT_NAME,
  TOOL_RUN_COMMAND_SHORT_NAME,
  TOOL_START_AGENT_RUN_SHORT_NAME,
  TOOL_GET_AGENT_RUN_SHORT_NAME,
  TOOL_LIST_AGENT_RUNS_SHORT_NAME,
  TOOL_STEER_AGENT_RUN_SHORT_NAME,
  TOOL_CANCEL_AGENT_RUN_SHORT_NAME,
  TOOL_POST_AGENT_RUN_FILE_SHORT_NAME,
  TOOL_POST_AGENT_RUN_MESSAGE_SHORT_NAME,
  TOOL_POST_CHANNEL_MESSAGE_SHORT_NAME,
  TOOL_READ_CHANNEL_MESSAGES_SHORT_NAME,
  TOOL_READ_WORKSPACE_FILE_SHORT_NAME,
  TOOL_WRITE_WORKSPACE_FILE_SHORT_NAME,
  TOOL_DELETE_WORKSPACE_SHORT_NAME,
  TOOL_TRANSFER_WORKSPACE_FILE_SHORT_NAME,
  TOOL_TRANSFER_CREDENTIAL_SHORT_NAME,
  TOOL_DOWNLOAD_FILE_SHORT_NAME,
  TOOL_UPLOAD_FILE_SHORT_NAME,
  TOOL_SEARCH_FILES_SHORT_NAME,
  TOOL_READ_FILE_SHORT_NAME,
  TOOL_SAVE_FILE_SHORT_NAME,
  TOOL_EDIT_FILE_SHORT_NAME,
  TOOL_DELETE_FILE_SHORT_NAME,
  TOOL_COPY_FILE_SHORT_NAME,
  TOOL_READ_FILE_RAW_SHORT_NAME,
  TOOL_SCAFFOLD_APP_SHORT_NAME,
  TOOL_REFINE_APP_SHORT_NAME,
  TOOL_LIST_APPS_SHORT_NAME,
  TOOL_LIST_APP_VERSIONS_SHORT_NAME,
  TOOL_RENDER_APP_SHORT_NAME,
  TOOL_READ_APP_SHORT_NAME,
  TOOL_RESTORE_APP_VERSION_SHORT_NAME,
  TOOL_EDIT_APP_SHORT_NAME,
  TOOL_SET_APP_TOOLS_SHORT_NAME,
  TOOL_SET_APP_LABELS_SHORT_NAME,
  TOOL_SET_APP_LOCK_SHORT_NAME,
  TOOL_VALIDATE_APP_SHORT_NAME,
  TOOL_PUBLISH_APP_SHORT_NAME,
  TOOL_DELETE_APP_SHORT_NAME,
  TOOL_PREVIEW_APP_TOOL_SHORT_NAME,
  TOOL_GET_APP_DIAGNOSTICS_SHORT_NAME,
  TOOL_APP_DATA_GET_SHORT_NAME,
  TOOL_APP_DATA_SET_SHORT_NAME,
  TOOL_APP_DATA_LIST_SHORT_NAME,
  TOOL_APP_DATA_DELETE_SHORT_NAME,
  TOOL_APP_LLM_COMPLETE_SHORT_NAME,
] as const;

export type ArchestraToolShortName =
  (typeof ARCHESTRA_TOOL_SHORT_NAMES)[number];
export type ArchestraToolFullName<
  ShortName extends ArchestraToolShortName = ArchestraToolShortName,
> = `${typeof ARCHESTRA_TOOL_PREFIX}${ShortName}`;

/**
 * Logical domain grouping of the built-in Archestra tools, in display order.
 * Single source of truth for both the generated MCP-server docs page and the
 * agent tool-picker UI, which render tools grouped by these domains rather than
 * as one flat list. Array order is the display order; `label` is the section
 * heading (a platform concept, never white-labeled — the product name never
 * appears here).
 */
export const ARCHESTRA_TOOL_GROUPS = [
  { id: "identity", label: "Identity" },
  { id: "openappa", label: "OpenAPPA" },
  { id: "agents", label: "Agents" },
  { id: "mcp_gateways", label: "MCP Gateways" },
  { id: "mcp_servers", label: "MCP Servers" },
  { id: "teams", label: "Teams" },
  { id: "permissions", label: "Permissions" },
  { id: "organization", label: "Organization" },
  { id: "llm", label: "LLM Configuration" },
  { id: "limits", label: "Limits" },
  { id: "logs", label: "Logs" },
  // Aggregated usage and cost reports, apart from the per-request logs.
  { id: "usage", label: "Usage" },
  { id: "tool_assignment", label: "Tool Assignment" },
  { id: "knowledge_management", label: "Knowledge Management" },
  { id: "chat", label: "Chat" },
  { id: "projects", label: "Projects" },
  { id: "meta", label: "Meta" },
  { id: "skills", label: "Skills" },
  { id: "plugins", label: "Plugins" },
  // Long-running work on other agents: the Agent Runtime lifecycle over MCP.
  // `id` keeps the original "tasks" spelling so the taxonomy keys stay stable;
  // the label follows the feature's user-facing name (Agent Runtime).
  { id: "tasks", label: "Agent Runtime" },
  // `id` keeps the original spelling so the taxonomy keys stay stable; the
  // label follows the feature's user-facing name (docs page "Code Sandbox").
  { id: "skill_sandbox", label: "Code Sandbox" },
  // The persistent file store, which the code runtime gates but never touches:
  // these operate on saved files, not on a container.
  { id: "files", label: "Files" },
  { id: "apps", label: "Apps" },
] as const;

export type ArchestraToolGroupId = (typeof ARCHESTRA_TOOL_GROUPS)[number]["id"];

/**
 * Maps every built-in Archestra tool to its domain group. Typed as a full
 * `Record<ArchestraToolShortName, ArchestraToolGroupId>` so adding a tool to
 * `ARCHESTRA_TOOL_SHORT_NAMES` without assigning it a group is a compile error.
 */
export const ARCHESTRA_TOOL_GROUP_BY_SHORT_NAME: Record<
  ArchestraToolShortName,
  ArchestraToolGroupId
> = {
  whoami: "identity",
  execute_remedy_plan: "openappa",
  yell: "openappa",
  get_remedy_plans: "openappa",
  list_peer_messages: "openappa",
  read_peer_message: "openappa",
  get_guardrails_policy: "openappa",
  get_openappa_policy_tests: "openappa",
  run_openappa_policy_tests: "openappa",
  preview_guardrails_validation_change: "openappa",
  update_guardrails_validation: "openappa",
  get_openappa_yell: "openappa",
  resolve_openappa_yell: "openappa",
  list_openappa_yells: "openappa",
  list_openappa_consults: "openappa",
  list_guardrails_battery_fits: "openappa",
  inspect_guardrails_server: "openappa",
  validate_guardrails_policy: "openappa",
  preview_guardrails_policy_change: "openappa",
  update_guardrails_policy: "openappa",
  bind_guardrails_credential: "openappa",
  get_guardrails_policy_change_status: "openappa",
  create_guardrails_repository: "openappa",
  connect_guardrails_repository: "openappa",
  sync_guardrails_repository: "openappa",
  get_guardrails_server_rules: "openappa",
  preview_guardrails_server_rules_change: "openappa",
  propose_guardrails_server_rules_change: "openappa",
  get_guardrails_server_rules_change_status: "openappa",
  list_runtime_credentials: "openappa",
  get_runtime_credential: "openappa",
  create_runtime_credential: "openappa",
  update_runtime_credential: "openappa",
  delete_runtime_credential: "openappa",
  request_runtime_credential_setup: "openappa",
  request_battery_credentials: "openappa",

  create_agent: "agents",
  get_agent: "agents",
  list_agents: "agents",
  list_llm_models: "agents",
  edit_agent: "agents",
  delete_agent: "agents",
  get_agent_skill_policy: "agents",
  patch_agent_skill_policy: "agents",
  list_hooks: "agents",
  create_hook: "agents",
  update_hook: "agents",
  delete_hook: "agents",

  create_mcp_gateway: "mcp_gateways",
  get_mcp_gateway: "mcp_gateways",
  edit_mcp_gateway: "mcp_gateways",

  search_private_mcp_registry: "mcp_servers",
  get_mcp_servers: "mcp_servers",
  get_mcp_server_tools: "mcp_servers",
  edit_mcp_description: "mcp_servers",
  edit_mcp_config: "mcp_servers",
  create_mcp_server: "mcp_servers",
  deploy_mcp_server: "mcp_servers",
  uninstall_mcp_server: "mcp_servers",
  delete_mcp_registry_entry: "mcp_servers",
  list_mcp_server_deployments: "mcp_servers",
  get_mcp_server_logs: "mcp_servers",
  reload_mcp_server_tools: "mcp_servers",

  create_team: "teams",
  get_team: "teams",
  list_teams: "teams",
  edit_team: "teams",
  delete_team: "teams",
  list_team_members: "teams",
  add_team_member: "teams",
  remove_team_member: "teams",
  list_team_external_groups: "teams",
  add_team_external_group: "teams",
  remove_team_external_group: "teams",

  get_resource_permissions: "permissions",
  update_resource_permissions: "permissions",
  transfer_ownership: "permissions",
  get_organization_settings: "organization",
  update_skills_settings: "organization",
  update_connection_settings: "organization",
  update_knowledge_settings: "organization",
  update_mcp_settings: "organization",
  update_agent_settings: "organization",
  update_integration_settings: "organization",
  update_default_environment: "organization",
  update_kubernetes_defaults: "organization",
  update_security_settings: "organization",
  update_auth_settings: "organization",
  list_identity_providers: "organization",
  get_identity_provider: "organization",
  list_oauth_clients: "organization",
  get_oauth_client: "organization",
  update_oauth_client: "organization",
  delete_oauth_client: "organization",
  list_workload_identity_providers: "organization",
  create_workload_identity_provider: "organization",
  update_workload_identity_provider: "organization",
  delete_workload_identity_provider: "organization",
  list_federated_credentials: "organization",
  create_federated_credential: "organization",
  update_federated_credential: "organization",
  delete_federated_credential: "organization",
  list_workload_agents: "organization",
  remove_workload_agent: "organization",
  list_members: "organization",
  get_member: "organization",
  get_member_owned_resources: "organization",
  remove_members: "organization",
  list_roles: "permissions",
  get_role: "permissions",
  create_role: "permissions",
  update_role: "permissions",
  delete_role: "permissions",
  list_service_accounts: "permissions",
  get_service_account: "permissions",
  get_service_account_owned_resources: "permissions",
  create_service_account: "permissions",
  update_service_account: "permissions",
  delete_service_account: "permissions",
  create_limit: "limits",
  get_limits: "limits",
  update_limit: "limits",
  delete_limit: "limits",
  get_agent_token_usage: "limits",
  get_llm_proxy_token_usage: "limits",
  update_llm_model: "llm",
  delete_llm_model: "llm",
  list_llm_provider_keys: "llm",
  get_llm_provider_key: "llm",
  update_llm_provider_key: "llm",
  delete_llm_provider_key: "llm",
  list_virtual_keys: "llm",
  get_virtual_key: "llm",
  create_virtual_key: "llm",
  update_virtual_key: "llm",
  delete_virtual_key: "llm",
  list_model_pools: "llm",
  create_model_pool: "llm",
  update_model_pool: "llm",
  delete_model_pool: "llm",
  list_environments: "organization",
  get_environment: "organization",
  create_environment: "organization",
  update_environment: "organization",
  delete_environment: "organization",
  list_audit_logs: "logs",
  get_audit_log: "logs",
  list_llm_interactions: "logs",
  get_llm_interaction: "logs",
  list_llm_sessions: "logs",
  get_team_statistics: "usage",
  get_llm_usage: "usage",
  get_llm_proxy_statistics: "usage",
  get_agent_statistics: "usage",
  get_model_statistics: "usage",
  get_user_statistics: "usage",
  get_my_statistics: "usage",
  get_my_usage_breakdown: "usage",
  get_app_statistics: "usage",
  get_skill_statistics: "usage",
  get_overview_statistics: "usage",
  get_cost_statistics: "usage",
  get_cost_savings_statistics: "usage",
  get_mcp_tool_call_usage: "usage",
  get_agent_usage: "usage",
  get_app_usage: "usage",
  get_skill_usage: "usage",
  get_model_usage: "usage",
  get_my_model_usage: "usage",
  get_llm_session_logs: "logs",

  bulk_assign_tools_to_agents: "tool_assignment",
  bulk_remove_tools_from_agents: "tool_assignment",
  bulk_assign_tools_to_mcp_gateways: "tool_assignment",

  query_knowledge_sources: "knowledge_management",
  create_knowledge_base: "knowledge_management",
  get_knowledge_bases: "knowledge_management",
  get_knowledge_base: "knowledge_management",
  update_knowledge_base: "knowledge_management",
  delete_knowledge_base: "knowledge_management",
  create_knowledge_connector: "knowledge_management",
  get_knowledge_connectors: "knowledge_management",
  get_knowledge_connector: "knowledge_management",
  update_knowledge_connector: "knowledge_management",
  delete_knowledge_connector: "knowledge_management",
  assign_knowledge_connector_to_knowledge_base: "knowledge_management",
  unassign_knowledge_connector_from_knowledge_base: "knowledge_management",
  assign_knowledge_base_to_agent: "knowledge_management",
  unassign_knowledge_base_from_agent: "knowledge_management",
  assign_knowledge_connector_to_agent: "knowledge_management",
  unassign_knowledge_connector_from_agent: "knowledge_management",

  todo_write: "chat",
  ask_user: "chat",
  request_secret: "chat",

  create_project_from_conversation: "projects",
  list_projects: "projects",
  get_project: "projects",
  link_app_to_project: "projects",
  unlink_app_from_project: "projects",
  // Scheduled tasks are a project surface in the product (a project's
  // Schedules section and its run history), so they group with Projects.
  create_schedule_trigger: "projects",
  update_schedule_trigger: "projects",
  delete_schedule_trigger: "projects",
  list_schedule_triggers: "projects",
  get_schedule_trigger: "projects",
  list_schedule_trigger_runs: "projects",
  get_schedule_trigger_run: "projects",
  get_schedule_trigger_run_transcript: "projects",
  enable_schedule_trigger: "projects",
  disable_schedule_trigger: "projects",
  run_schedule_trigger_now: "projects",
  // Webhook triggers are configured on an agent, so they group with Agents.
  list_webhook_triggers: "agents",
  get_webhook_trigger: "agents",
  create_webhook_trigger: "agents",
  update_webhook_trigger: "agents",
  delete_webhook_trigger: "agents",
  enable_webhook_trigger: "agents",
  disable_webhook_trigger: "agents",
  list_webhook_trigger_deliveries: "agents",

  search_tools: "meta",
  run_tool: "meta",

  list_skills: "skills",
  load_skill: "skills",
  create_skill: "skills",
  update_skill: "skills",
  delete_skill: "skills",
  edit_skill: "skills",

  list_plugins: "plugins",
  get_plugin: "plugins",
  create_plugin: "plugins",
  update_plugin: "plugins",
  edit_plugin: "plugins",
  delete_plugin: "plugins",

  run_command: "skill_sandbox",
  start_agent_run: "tasks",
  get_agent_run: "tasks",
  list_agent_runs: "tasks",
  steer_agent_run: "tasks",
  cancel_agent_run: "tasks",
  post_agent_run_file: "tasks",
  post_agent_run_message: "tasks",
  post_channel_message: "tasks",
  read_channel_messages: "tasks",
  read_workspace_file: "tasks",
  write_workspace_file: "tasks",
  transfer_workspace_file: "tasks",
  delete_workspace: "tasks",
  transfer_credential: "tasks",
  download_file: "skill_sandbox",
  upload_file: "skill_sandbox",

  search_files: "files",
  read_file: "files",
  save_file: "files",
  edit_file: "files",
  delete_file: "files",
  copy_file: "files",
  read_file_raw: "files",

  scaffold_app: "apps",
  refine_app: "apps",
  list_apps: "apps",
  list_app_versions: "apps",
  render_app: "apps",
  read_app: "apps",
  restore_app_version: "apps",
  edit_app: "apps",
  set_app_tools: "apps",
  set_app_labels: "apps",
  set_app_lock: "apps",
  validate_app: "apps",
  publish_app: "apps",
  delete_app: "apps",
  preview_app_tool: "apps",
  get_app_diagnostics: "apps",
  app_data_get: "apps",
  app_data_set: "apps",
  app_data_list: "apps",
  app_data_delete: "apps",
  llm_complete: "apps",
};

/**
 * The domain group of an Archestra tool short name, or null when the name is
 * not a built-in Archestra tool (e.g. an external MCP server's tool). Callers
 * that hold a full/branded tool name should resolve the short name first
 * (branding-aware) and pass it here.
 */
const groupIdByShortName = new Map<string, ArchestraToolGroupId>(
  Object.entries(ARCHESTRA_TOOL_GROUP_BY_SHORT_NAME) as [
    string,
    ArchestraToolGroupId,
  ][],
);

export function getArchestraToolGroupId(
  shortName: string | null | undefined,
): ArchestraToolGroupId | null {
  if (!shortName) return null;
  return groupIdByShortName.get(shortName) ?? null;
}

export type ArchestraMcpIdentityOptions = {
  appName?: string | null;
  fullWhiteLabeling?: boolean;
};

export const TOOL_WHOAMI_FULL_NAME =
  `${ARCHESTRA_TOOL_PREFIX}${TOOL_WHOAMI_SHORT_NAME}` as const;
export const TOOL_CREATE_AGENT_FULL_NAME =
  `${ARCHESTRA_TOOL_PREFIX}${TOOL_CREATE_AGENT_SHORT_NAME}` as const;
export const TOOL_GET_AGENT_FULL_NAME =
  `${ARCHESTRA_TOOL_PREFIX}${TOOL_GET_AGENT_SHORT_NAME}` as const;
export const TOOL_LIST_AGENTS_FULL_NAME =
  `${ARCHESTRA_TOOL_PREFIX}${TOOL_LIST_AGENTS_SHORT_NAME}` as const;
export const TOOL_EDIT_AGENT_FULL_NAME =
  `${ARCHESTRA_TOOL_PREFIX}${TOOL_EDIT_AGENT_SHORT_NAME}` as const;
export const TOOL_CREATE_MCP_GATEWAY_FULL_NAME =
  `${ARCHESTRA_TOOL_PREFIX}${TOOL_CREATE_MCP_GATEWAY_SHORT_NAME}` as const;
export const TOOL_GET_MCP_GATEWAY_FULL_NAME =
  `${ARCHESTRA_TOOL_PREFIX}${TOOL_GET_MCP_GATEWAY_SHORT_NAME}` as const;
export const TOOL_EDIT_MCP_GATEWAY_FULL_NAME =
  `${ARCHESTRA_TOOL_PREFIX}${TOOL_EDIT_MCP_GATEWAY_SHORT_NAME}` as const;
export const TOOL_SEARCH_PRIVATE_MCP_REGISTRY_FULL_NAME =
  `${ARCHESTRA_TOOL_PREFIX}${TOOL_SEARCH_PRIVATE_MCP_REGISTRY_SHORT_NAME}` as const;
export const TOOL_GET_MCP_SERVERS_FULL_NAME =
  `${ARCHESTRA_TOOL_PREFIX}${TOOL_GET_MCP_SERVERS_SHORT_NAME}` as const;
export const TOOL_GET_MCP_SERVER_TOOLS_FULL_NAME =
  `${ARCHESTRA_TOOL_PREFIX}${TOOL_GET_MCP_SERVER_TOOLS_SHORT_NAME}` as const;
export const TOOL_EDIT_MCP_DESCRIPTION_FULL_NAME =
  `${ARCHESTRA_TOOL_PREFIX}${TOOL_EDIT_MCP_DESCRIPTION_SHORT_NAME}` as const;
export const TOOL_EDIT_MCP_CONFIG_FULL_NAME =
  `${ARCHESTRA_TOOL_PREFIX}${TOOL_EDIT_MCP_CONFIG_SHORT_NAME}` as const;
export const TOOL_CREATE_MCP_SERVER_FULL_NAME =
  `${ARCHESTRA_TOOL_PREFIX}${TOOL_CREATE_MCP_SERVER_SHORT_NAME}` as const;
export const TOOL_DEPLOY_MCP_SERVER_FULL_NAME =
  `${ARCHESTRA_TOOL_PREFIX}${TOOL_DEPLOY_MCP_SERVER_SHORT_NAME}` as const;
export const TOOL_LIST_MCP_SERVER_DEPLOYMENTS_FULL_NAME =
  `${ARCHESTRA_TOOL_PREFIX}${TOOL_LIST_MCP_SERVER_DEPLOYMENTS_SHORT_NAME}` as const;
export const TOOL_GET_MCP_SERVER_LOGS_FULL_NAME =
  `${ARCHESTRA_TOOL_PREFIX}${TOOL_GET_MCP_SERVER_LOGS_SHORT_NAME}` as const;
export const TOOL_CREATE_LIMIT_FULL_NAME =
  `${ARCHESTRA_TOOL_PREFIX}${TOOL_CREATE_LIMIT_SHORT_NAME}` as const;
export const TOOL_GET_LIMITS_FULL_NAME =
  `${ARCHESTRA_TOOL_PREFIX}${TOOL_GET_LIMITS_SHORT_NAME}` as const;
export const TOOL_UPDATE_LIMIT_FULL_NAME =
  `${ARCHESTRA_TOOL_PREFIX}${TOOL_UPDATE_LIMIT_SHORT_NAME}` as const;
export const TOOL_DELETE_LIMIT_FULL_NAME =
  `${ARCHESTRA_TOOL_PREFIX}${TOOL_DELETE_LIMIT_SHORT_NAME}` as const;
export const TOOL_GET_AGENT_TOKEN_USAGE_FULL_NAME =
  `${ARCHESTRA_TOOL_PREFIX}${TOOL_GET_AGENT_TOKEN_USAGE_SHORT_NAME}` as const;
export const TOOL_GET_LLM_PROXY_TOKEN_USAGE_FULL_NAME =
  `${ARCHESTRA_TOOL_PREFIX}${TOOL_GET_LLM_PROXY_TOKEN_USAGE_SHORT_NAME}` as const;
export const TOOL_BULK_ASSIGN_TOOLS_TO_AGENTS_FULL_NAME =
  `${ARCHESTRA_TOOL_PREFIX}${TOOL_BULK_ASSIGN_TOOLS_TO_AGENTS_SHORT_NAME}` as const;
export const TOOL_BULK_ASSIGN_TOOLS_TO_MCP_GATEWAYS_FULL_NAME =
  `${ARCHESTRA_TOOL_PREFIX}${TOOL_BULK_ASSIGN_TOOLS_TO_MCP_GATEWAYS_SHORT_NAME}` as const;
export const TOOL_QUERY_KNOWLEDGE_SOURCES_FULL_NAME =
  `${ARCHESTRA_TOOL_PREFIX}${TOOL_QUERY_KNOWLEDGE_SOURCES_SHORT_NAME}` as const;
export const TOOL_CREATE_KNOWLEDGE_BASE_FULL_NAME =
  `${ARCHESTRA_TOOL_PREFIX}${TOOL_CREATE_KNOWLEDGE_BASE_SHORT_NAME}` as const;
export const TOOL_GET_KNOWLEDGE_BASES_FULL_NAME =
  `${ARCHESTRA_TOOL_PREFIX}${TOOL_GET_KNOWLEDGE_BASES_SHORT_NAME}` as const;
export const TOOL_GET_KNOWLEDGE_BASE_FULL_NAME =
  `${ARCHESTRA_TOOL_PREFIX}${TOOL_GET_KNOWLEDGE_BASE_SHORT_NAME}` as const;
export const TOOL_UPDATE_KNOWLEDGE_BASE_FULL_NAME =
  `${ARCHESTRA_TOOL_PREFIX}${TOOL_UPDATE_KNOWLEDGE_BASE_SHORT_NAME}` as const;
export const TOOL_DELETE_KNOWLEDGE_BASE_FULL_NAME =
  `${ARCHESTRA_TOOL_PREFIX}${TOOL_DELETE_KNOWLEDGE_BASE_SHORT_NAME}` as const;
export const TOOL_CREATE_KNOWLEDGE_CONNECTOR_FULL_NAME =
  `${ARCHESTRA_TOOL_PREFIX}${TOOL_CREATE_KNOWLEDGE_CONNECTOR_SHORT_NAME}` as const;
export const TOOL_GET_KNOWLEDGE_CONNECTORS_FULL_NAME =
  `${ARCHESTRA_TOOL_PREFIX}${TOOL_GET_KNOWLEDGE_CONNECTORS_SHORT_NAME}` as const;
export const TOOL_GET_KNOWLEDGE_CONNECTOR_FULL_NAME =
  `${ARCHESTRA_TOOL_PREFIX}${TOOL_GET_KNOWLEDGE_CONNECTOR_SHORT_NAME}` as const;
export const TOOL_UPDATE_KNOWLEDGE_CONNECTOR_FULL_NAME =
  `${ARCHESTRA_TOOL_PREFIX}${TOOL_UPDATE_KNOWLEDGE_CONNECTOR_SHORT_NAME}` as const;
export const TOOL_DELETE_KNOWLEDGE_CONNECTOR_FULL_NAME =
  `${ARCHESTRA_TOOL_PREFIX}${TOOL_DELETE_KNOWLEDGE_CONNECTOR_SHORT_NAME}` as const;
export const TOOL_ASSIGN_KNOWLEDGE_CONNECTOR_TO_KNOWLEDGE_BASE_FULL_NAME =
  `${ARCHESTRA_TOOL_PREFIX}${TOOL_ASSIGN_KNOWLEDGE_CONNECTOR_TO_KNOWLEDGE_BASE_SHORT_NAME}` as const;
export const TOOL_UNASSIGN_KNOWLEDGE_CONNECTOR_FROM_KNOWLEDGE_BASE_FULL_NAME =
  `${ARCHESTRA_TOOL_PREFIX}${TOOL_UNASSIGN_KNOWLEDGE_CONNECTOR_FROM_KNOWLEDGE_BASE_SHORT_NAME}` as const;
export const TOOL_ASSIGN_KNOWLEDGE_BASE_TO_AGENT_FULL_NAME =
  `${ARCHESTRA_TOOL_PREFIX}${TOOL_ASSIGN_KNOWLEDGE_BASE_TO_AGENT_SHORT_NAME}` as const;
export const TOOL_UNASSIGN_KNOWLEDGE_BASE_FROM_AGENT_FULL_NAME =
  `${ARCHESTRA_TOOL_PREFIX}${TOOL_UNASSIGN_KNOWLEDGE_BASE_FROM_AGENT_SHORT_NAME}` as const;
export const TOOL_ASSIGN_KNOWLEDGE_CONNECTOR_TO_AGENT_FULL_NAME =
  `${ARCHESTRA_TOOL_PREFIX}${TOOL_ASSIGN_KNOWLEDGE_CONNECTOR_TO_AGENT_SHORT_NAME}` as const;
export const TOOL_UNASSIGN_KNOWLEDGE_CONNECTOR_FROM_AGENT_FULL_NAME =
  `${ARCHESTRA_TOOL_PREFIX}${TOOL_UNASSIGN_KNOWLEDGE_CONNECTOR_FROM_AGENT_SHORT_NAME}` as const;
export const TOOL_TODO_WRITE_FULL_NAME =
  `${ARCHESTRA_TOOL_PREFIX}${TOOL_TODO_WRITE_SHORT_NAME}` as const;
export const TOOL_ASK_USER_FULL_NAME =
  `${ARCHESTRA_TOOL_PREFIX}${TOOL_ASK_USER_SHORT_NAME}` as const;
export const TOOL_SEARCH_TOOLS_FULL_NAME =
  `${ARCHESTRA_TOOL_PREFIX}${TOOL_SEARCH_TOOLS_SHORT_NAME}` as const;
export const TOOL_RUN_TOOL_FULL_NAME =
  `${ARCHESTRA_TOOL_PREFIX}${TOOL_RUN_TOOL_SHORT_NAME}` as const;
export const TOOL_LIST_SKILLS_FULL_NAME =
  `${ARCHESTRA_TOOL_PREFIX}${TOOL_LIST_SKILLS_SHORT_NAME}` as const;
export const TOOL_LOAD_SKILL_FULL_NAME =
  `${ARCHESTRA_TOOL_PREFIX}${TOOL_LOAD_SKILL_SHORT_NAME}` as const;
export const TOOL_CREATE_SKILL_FULL_NAME =
  `${ARCHESTRA_TOOL_PREFIX}${TOOL_CREATE_SKILL_SHORT_NAME}` as const;
export const TOOL_UPDATE_SKILL_FULL_NAME =
  `${ARCHESTRA_TOOL_PREFIX}${TOOL_UPDATE_SKILL_SHORT_NAME}` as const;
export const TOOL_EDIT_SKILL_FULL_NAME =
  `${ARCHESTRA_TOOL_PREFIX}${TOOL_EDIT_SKILL_SHORT_NAME}` as const;
export const TOOL_LIST_PLUGINS_FULL_NAME =
  `${ARCHESTRA_TOOL_PREFIX}${TOOL_LIST_PLUGINS_SHORT_NAME}` as const;
export const TOOL_GET_PLUGIN_FULL_NAME =
  `${ARCHESTRA_TOOL_PREFIX}${TOOL_GET_PLUGIN_SHORT_NAME}` as const;
export const TOOL_CREATE_PLUGIN_FULL_NAME =
  `${ARCHESTRA_TOOL_PREFIX}${TOOL_CREATE_PLUGIN_SHORT_NAME}` as const;
export const TOOL_UPDATE_PLUGIN_FULL_NAME =
  `${ARCHESTRA_TOOL_PREFIX}${TOOL_UPDATE_PLUGIN_SHORT_NAME}` as const;
export const TOOL_EDIT_PLUGIN_FULL_NAME =
  `${ARCHESTRA_TOOL_PREFIX}${TOOL_EDIT_PLUGIN_SHORT_NAME}` as const;
export const TOOL_DELETE_PLUGIN_FULL_NAME =
  `${ARCHESTRA_TOOL_PREFIX}${TOOL_DELETE_PLUGIN_SHORT_NAME}` as const;
export const TOOL_RUN_COMMAND_FULL_NAME =
  `${ARCHESTRA_TOOL_PREFIX}${TOOL_RUN_COMMAND_SHORT_NAME}` as const;
export const TOOL_START_AGENT_RUN_FULL_NAME =
  `${ARCHESTRA_TOOL_PREFIX}${TOOL_START_AGENT_RUN_SHORT_NAME}` as const;
export const TOOL_TRANSFER_CREDENTIAL_FULL_NAME =
  `${ARCHESTRA_TOOL_PREFIX}${TOOL_TRANSFER_CREDENTIAL_SHORT_NAME}` as const;
export const TOOL_GET_AGENT_RUN_FULL_NAME =
  `${ARCHESTRA_TOOL_PREFIX}${TOOL_GET_AGENT_RUN_SHORT_NAME}` as const;
export const TOOL_LIST_AGENT_RUNS_FULL_NAME =
  `${ARCHESTRA_TOOL_PREFIX}${TOOL_LIST_AGENT_RUNS_SHORT_NAME}` as const;
export const TOOL_STEER_AGENT_RUN_FULL_NAME =
  `${ARCHESTRA_TOOL_PREFIX}${TOOL_STEER_AGENT_RUN_SHORT_NAME}` as const;
export const TOOL_CANCEL_AGENT_RUN_FULL_NAME =
  `${ARCHESTRA_TOOL_PREFIX}${TOOL_CANCEL_AGENT_RUN_SHORT_NAME}` as const;
export const TOOL_POST_AGENT_RUN_FILE_FULL_NAME =
  `${ARCHESTRA_TOOL_PREFIX}${TOOL_POST_AGENT_RUN_FILE_SHORT_NAME}` as const;
export const TOOL_POST_AGENT_RUN_MESSAGE_FULL_NAME =
  `${ARCHESTRA_TOOL_PREFIX}${TOOL_POST_AGENT_RUN_MESSAGE_SHORT_NAME}` as const;
export const TOOL_DOWNLOAD_FILE_FULL_NAME =
  `${ARCHESTRA_TOOL_PREFIX}${TOOL_DOWNLOAD_FILE_SHORT_NAME}` as const;
export const TOOL_UPLOAD_FILE_FULL_NAME =
  `${ARCHESTRA_TOOL_PREFIX}${TOOL_UPLOAD_FILE_SHORT_NAME}` as const;
export const TOOL_SEARCH_FILES_FULL_NAME =
  `${ARCHESTRA_TOOL_PREFIX}${TOOL_SEARCH_FILES_SHORT_NAME}` as const;
export const TOOL_READ_FILE_FULL_NAME =
  `${ARCHESTRA_TOOL_PREFIX}${TOOL_READ_FILE_SHORT_NAME}` as const;
export const TOOL_SAVE_FILE_FULL_NAME =
  `${ARCHESTRA_TOOL_PREFIX}${TOOL_SAVE_FILE_SHORT_NAME}` as const;
export const TOOL_EDIT_FILE_FULL_NAME =
  `${ARCHESTRA_TOOL_PREFIX}${TOOL_EDIT_FILE_SHORT_NAME}` as const;
export const TOOL_DELETE_FILE_FULL_NAME =
  `${ARCHESTRA_TOOL_PREFIX}${TOOL_DELETE_FILE_SHORT_NAME}` as const;

export const DEFAULT_ARCHESTRA_TOOL_NAMES: readonly string[] = [
  TOOL_TODO_WRITE_FULL_NAME,
  TOOL_QUERY_KNOWLEDGE_SOURCES_FULL_NAME,
];

export const DEFAULT_ARCHESTRA_TOOL_SHORT_NAMES = [
  TOOL_TODO_WRITE_SHORT_NAME,
  TOOL_QUERY_KNOWLEDGE_SOURCES_SHORT_NAME,
] as const satisfies readonly ArchestraToolShortName[];

/** OpenAPPA recovery tools must remain available on every agent and gateway. */
export const REQUIRED_OPENAPPA_TOOL_SHORT_NAMES = [
  TOOL_GET_REMEDY_PLANS_SHORT_NAME,
  TOOL_EXECUTE_REMEDY_PLAN_SHORT_NAME,
  TOOL_LIST_PEER_MESSAGES_SHORT_NAME,
  TOOL_READ_PEER_MESSAGE_SHORT_NAME,
  "yell",
] as const satisfies readonly ArchestraToolShortName[];

/**
 * The OpenAPPA feedback tool: it reports to the Guardrails log and leaves how
 * the session's calls are checked unchanged.
 */
export const YELL_TOOL_SHORT_NAMES = [
  "yell",
] as const satisfies readonly ArchestraToolShortName[];
export type YellToolShortName = (typeof YELL_TOOL_SHORT_NAMES)[number];

export function isYellToolShortName(
  shortName: string | null | undefined,
): shortName is YellToolShortName {
  return (YELL_TOOL_SHORT_NAMES as readonly string[]).includes(shortName ?? "");
}

export function isRequiredOpenAppaToolShortName(shortName: string): boolean {
  return (REQUIRED_OPENAPPA_TOOL_SHORT_NAMES as readonly string[]).includes(
    shortName,
  );
}

/**
 * Side-effect-free OpenAPPA policy tools every agent and gateway may list and
 * run while OpenAPPA is enabled, without an assignment. Per-tool RBAC,
 * exclusions and the delegated-run gate still apply; policy writes stay
 * assignment-only.
 */
export const IMPLICIT_OPENAPPA_READ_TOOL_SHORT_NAMES = [
  "get_guardrails_policy",
  "list_guardrails_battery_fits",
  "inspect_guardrails_server",
  "validate_guardrails_policy",
  "preview_guardrails_policy_change",
  "get_guardrails_policy_change_status",
  "get_openappa_yell",
] as const satisfies readonly ArchestraToolShortName[];

const IMPLICIT_OPENAPPA_READ_TOOL_SHORT_NAME_SET: ReadonlySet<string> = new Set(
  IMPLICIT_OPENAPPA_READ_TOOL_SHORT_NAMES,
);

/** Tools whose chat card renders a policy diff from the result's structuredContent. */
export const OPENAPPA_POLICY_CHANGE_TOOL_SHORT_NAMES = [
  "preview_guardrails_policy_change",
  "update_guardrails_policy",
  "preview_guardrails_validation_change",
  "update_guardrails_validation",
] as const satisfies readonly ArchestraToolShortName[];

/**
 * The tools that preview or propose a change to one MCP server's own rules
 * file. A chat shows their result as a diff, like the policy's.
 */
export const OPENAPPA_SERVER_RULES_CHANGE_TOOL_SHORT_NAMES = [
  "preview_guardrails_server_rules_change",
  "propose_guardrails_server_rules_change",
] as const satisfies readonly ArchestraToolShortName[];

/**
 * The calls that change a Guardrails policy in a person's name: the
 * organization's, or one MCP server's own rules. A chat asks the person to
 * approve each before it runs, every time: no policy is saved, and no pull
 * request opened, on the model's word alone.
 */
export const OPENAPPA_PERSON_APPROVED_TOOL_SHORT_NAMES = [
  "update_guardrails_policy",
  "propose_guardrails_server_rules_change",
] as const satisfies readonly ArchestraToolShortName[];

export function isImplicitOpenAppaReadToolShortName(
  shortName: string | null | undefined,
): boolean {
  return IMPLICIT_OPENAPPA_READ_TOOL_SHORT_NAME_SET.has(shortName ?? "");
}

/**
 * Agent Skill tools — only assigned to agents once an org admin opts in via
 * the "Enable and create a new skill" empty-state action on /skills
 * (sets `organization.skillToolsEnabled`).
 */
export const SKILL_ARCHESTRA_TOOL_SHORT_NAMES = [
  TOOL_LIST_SKILLS_SHORT_NAME,
  TOOL_LOAD_SKILL_SHORT_NAME,
  TOOL_CREATE_SKILL_SHORT_NAME,
  TOOL_UPDATE_SKILL_SHORT_NAME,
  TOOL_EDIT_SKILL_SHORT_NAME,
] as const satisfies readonly ArchestraToolShortName[];

const SKILL_RUNTIME_TOOL_SHORT_NAMES: ReadonlySet<string> = new Set(
  SKILL_ARCHESTRA_TOOL_SHORT_NAMES,
);

/**
 * Plugin management tools. Never auto-assigned: the group stays out of
 * the default seed sets and is reached through manual assignment or the
 * search_tools/run_tool dynamic surface.
 */
export const PLUGIN_ARCHESTRA_TOOL_SHORT_NAMES = [
  TOOL_LIST_PLUGINS_SHORT_NAME,
  TOOL_GET_PLUGIN_SHORT_NAME,
  TOOL_CREATE_PLUGIN_SHORT_NAME,
  TOOL_UPDATE_PLUGIN_SHORT_NAME,
  TOOL_EDIT_PLUGIN_SHORT_NAME,
  TOOL_DELETE_PLUGIN_SHORT_NAME,
] as const satisfies readonly ArchestraToolShortName[];

const PLUGIN_ARCHESTRA_TOOL_SHORT_NAME_SET: ReadonlySet<string> = new Set(
  PLUGIN_ARCHESTRA_TOOL_SHORT_NAMES,
);

export function isPluginArchestraToolShortName(shortName: string): boolean {
  return PLUGIN_ARCHESTRA_TOOL_SHORT_NAME_SET.has(shortName);
}

/**
 * True for an Archestra skill-runtime/plumbing tool (list, load, create,
 * update), regardless of its server prefix. Every skill-enabled agent carries
 * the whole set once its org opts in, so recommending them inside a generated
 * skill is circular noise. Matched by short name (prefix stripped) so
 * white-labeled tool prefixes are caught too.
 */
export function isSkillRuntimeTool(toolName: string): boolean {
  const { toolName: shortName } = parseFullToolName(toolName);
  return SKILL_RUNTIME_TOOL_SHORT_NAMES.has(shortName);
}

/**
 * MCP App management tools — assigned to new agents by default, so "build me
 * an app" works without per-agent setup. In `search_and_run_only` mode the
 * whole group is reached through `search_tools`/`run_tool` (see
 * ALWAYS_EXPOSED_ARCHESTRA_TOOL_SHORT_NAMES).
 */
export const APP_ARCHESTRA_TOOL_SHORT_NAMES = [
  TOOL_SCAFFOLD_APP_SHORT_NAME,
  TOOL_REFINE_APP_SHORT_NAME,
  TOOL_EDIT_APP_SHORT_NAME,
  TOOL_SET_APP_TOOLS_SHORT_NAME,
  TOOL_SET_APP_LABELS_SHORT_NAME,
  TOOL_SET_APP_LOCK_SHORT_NAME,
  TOOL_VALIDATE_APP_SHORT_NAME,
  TOOL_PUBLISH_APP_SHORT_NAME,
  TOOL_READ_APP_SHORT_NAME,
  TOOL_PREVIEW_APP_TOOL_SHORT_NAME,
  TOOL_GET_APP_DIAGNOSTICS_SHORT_NAME,
  TOOL_RENDER_APP_SHORT_NAME,
  TOOL_LIST_APPS_SHORT_NAME,
  TOOL_DELETE_APP_SHORT_NAME,
] as const satisfies readonly ArchestraToolShortName[];

/**
 * Code-execution runtime tools. Gated by `agent:read` and only seeded when
 * the skills-sandbox runtime is on (`config.skillsSandbox.enabled`). They
 * run in a sandbox pod, so they genuinely need the runtime, and they
 * participate in the `search_tools`/`run_tool` dynamic tool access relaxation
 * (see `dynamic-tools.ts`) so a user with `agent:read` can reach them
 * without a manual assignment.
 */
export const SANDBOX_RUNTIME_ARCHESTRA_TOOL_SHORT_NAMES = [
  TOOL_RUN_COMMAND_SHORT_NAME,
  TOOL_DOWNLOAD_FILE_SHORT_NAME,
  TOOL_UPLOAD_FILE_SHORT_NAME,
] as const satisfies readonly ArchestraToolShortName[];

/**
 * Persistent-files ("My Files" / Projects) tools. Also gated by `agent:read`,
 * but they operate purely on persistent file storage and never touch the code
 * runtime, so they are available whether or not the code runtime is on.
 */
export const PROJECTS_FILE_ARCHESTRA_TOOL_SHORT_NAMES = [
  TOOL_SEARCH_FILES_SHORT_NAME,
  TOOL_READ_FILE_SHORT_NAME,
  TOOL_SAVE_FILE_SHORT_NAME,
  TOOL_EDIT_FILE_SHORT_NAME,
  TOOL_DELETE_FILE_SHORT_NAME,
  TOOL_COPY_FILE_SHORT_NAME,
] as const satisfies readonly ArchestraToolShortName[];

/**
 * Built-ins that exist ONLY inside an app runtime — never seeded as tool rows,
 * so they cannot be assigned to an agent, found by search_tools, or listed on
 * any gateway. They dispatch in-process through the app MCP proxy alone. A
 * program parsing a file wants its exact bytes; a model reading the same store
 * uses `read_file`'s paged, line-numbered window, so the raw read stays off the
 * agent surface entirely.
 */
export const APP_RUNTIME_ONLY_ARCHESTRA_TOOL_SHORT_NAMES = [
  TOOL_READ_FILE_RAW_SHORT_NAME,
] as const satisfies readonly ArchestraToolShortName[];

const APP_RUNTIME_ONLY_ARCHESTRA_TOOL_SHORT_NAME_SET: ReadonlySet<string> =
  new Set(APP_RUNTIME_ONLY_ARCHESTRA_TOOL_SHORT_NAMES);

export function isAppRuntimeOnlyArchestraToolShortName(
  shortName: string,
): boolean {
  return APP_RUNTIME_ONLY_ARCHESTRA_TOOL_SHORT_NAME_SET.has(shortName);
}

/**
 * Built-ins every internal chat has, whatever its agent assigns. They act on
 * the chat UI itself, so there is nothing to choose: they are never seeded as
 * tool rows (no assignment, no search_tools hit, not in the tool pickers), the
 * internal chat lists them on its own, and they run without an assignment.
 * They are chat-only as well, so no external gateway lists or runs them.
 */
export const CHAT_IMPLICIT_ARCHESTRA_TOOL_SHORT_NAMES = [
  TOOL_REQUEST_SECRET_SHORT_NAME,
] as const satisfies readonly ArchestraToolShortName[];

const CHAT_IMPLICIT_ARCHESTRA_TOOL_SHORT_NAME_SET: ReadonlySet<string> =
  new Set(CHAT_IMPLICIT_ARCHESTRA_TOOL_SHORT_NAMES);

export function isChatImplicitArchestraToolShortName(
  shortName: string | null,
): boolean {
  return (
    shortName !== null &&
    CHAT_IMPLICIT_ARCHESTRA_TOOL_SHORT_NAME_SET.has(shortName)
  );
}

/** Built-ins that never become tool rows: app-runtime-only and chat-implicit. */
export function isUnseededArchestraToolShortName(shortName: string): boolean {
  return (
    isAppRuntimeOnlyArchestraToolShortName(shortName) ||
    isChatImplicitArchestraToolShortName(shortName)
  );
}

/**
 * The file tools an MCP App's runtime may call: the persistent-files group
 * (minus `copy_file`) plus the two sandbox file-transfer tools. `run_command` is
 * deliberately excluded — an app is a UI surface, not an execution environment.
 * `copy_file` is the agent-side exchange between a chat and its open app; an
 * app's namespace is hermetic, so only the agent may broker across it.
 *
 * Apps address these against their own per-(app, viewer) namespace rather than a
 * conversation's files, so the set is meaningful on every app surface (chat
 * inline, the standalone page, and the shareable connector).
 */
export const APP_FILE_ARCHESTRA_TOOL_SHORT_NAMES = [
  TOOL_SEARCH_FILES_SHORT_NAME,
  TOOL_READ_FILE_SHORT_NAME,
  TOOL_SAVE_FILE_SHORT_NAME,
  TOOL_EDIT_FILE_SHORT_NAME,
  TOOL_DELETE_FILE_SHORT_NAME,
  TOOL_UPLOAD_FILE_SHORT_NAME,
  TOOL_DOWNLOAD_FILE_SHORT_NAME,
  TOOL_READ_FILE_RAW_SHORT_NAME,
] as const satisfies readonly ArchestraToolShortName[];

/**
 * The full sandbox tool group (runtime + persistent-files). All share the
 * `agent:read` RBAC permission; only the runtime tools need the code runtime.
 */
const SANDBOX_ARCHESTRA_TOOL_SHORT_NAMES = [
  ...SANDBOX_RUNTIME_ARCHESTRA_TOOL_SHORT_NAMES,
  ...PROJECTS_FILE_ARCHESTRA_TOOL_SHORT_NAMES,
] as const satisfies readonly ArchestraToolShortName[];

const SANDBOX_ARCHESTRA_TOOL_SHORT_NAME_SET: ReadonlySet<string> = new Set(
  SANDBOX_ARCHESTRA_TOOL_SHORT_NAMES,
);

export function isSandboxArchestraToolShortName(shortName: string): boolean {
  return SANDBOX_ARCHESTRA_TOOL_SHORT_NAME_SET.has(shortName);
}

const SANDBOX_RUNTIME_ARCHESTRA_TOOL_SHORT_NAME_SET: ReadonlySet<string> =
  new Set(SANDBOX_RUNTIME_ARCHESTRA_TOOL_SHORT_NAMES);

/**
 * Whether a built-in runs in a sandbox pod, so it exists only while
 * the code runtime is on (`config.skillsSandbox.enabled`).
 */
export function isCodeRuntimeArchestraToolShortName(
  shortName: string,
): boolean {
  return SANDBOX_RUNTIME_ARCHESTRA_TOOL_SHORT_NAME_SET.has(shortName);
}

/**
 * The built-in tool set assigned to a new agent at creation, composed from
 * the deployment/org feature flags:
 * - the always-on defaults (todo_write, query_knowledge_sources),
 * - the MCP App management tools (the apps feature is always on),
 * - the skill tools when the org opted in (`organization.skillToolsEnabled`),
 * - the persistent-files tools (always on),
 * - the sandbox runtime tools when the code runtime is on
 *   (`config.skillsSandbox.enabled`) — mirroring `assignSandboxToolsToAgent`.
 *
 * Single source of truth for creation defaults: the backend assigns exactly
 * this set in `AgentModel.create`, and the frontend create form pre-selects
 * it, so the two cannot drift.
 */
export function getCreationDefaultArchestraToolShortNames(params: {
  skillsEnabled: boolean;
  sandboxEnabled: boolean;
  openappaEnabled?: boolean;
}): ArchestraToolShortName[] {
  const { skillsEnabled, sandboxEnabled } = params;

  const shortNames: ArchestraToolShortName[] = [
    ...DEFAULT_ARCHESTRA_TOOL_SHORT_NAMES,
    ...(params.openappaEnabled ? REQUIRED_OPENAPPA_TOOL_SHORT_NAMES : []),
  ];
  if (skillsEnabled) {
    shortNames.push(...SKILL_ARCHESTRA_TOOL_SHORT_NAMES);
  }
  shortNames.push(...APP_ARCHESTRA_TOOL_SHORT_NAMES);
  shortNames.push(...PROJECTS_FILE_ARCHESTRA_TOOL_SHORT_NAMES);
  if (sandboxEnabled) {
    shortNames.push(...SANDBOX_RUNTIME_ARCHESTRA_TOOL_SHORT_NAMES);
  }
  return shortNames;
}

/**
 * Built-in tools exempt from the "All tools" exclusion pre-fill. When an
 * agent is created in (or switched to) All-tools mode, every unassigned
 * built-in tool is pre-added to its exclusion list EXCEPT this set: the
 * search_tools/run_tool dispatch surface that All-tools mode runs on, the
 * sandbox runtime + persistent-files tools, the skill tools, and
 * query_knowledge_sources. Skill tools are part of the default agent surface
 * (every org gets the opt-in enabled at startup), so pre-disabling them for
 * All-tools agents would diverge from what a newly created agent gets.
 */
const PREFILL_EXEMPT_ARCHESTRA_TOOL_SHORT_NAMES = [
  TOOL_SEARCH_TOOLS_SHORT_NAME,
  TOOL_RUN_TOOL_SHORT_NAME,
  TOOL_QUERY_KNOWLEDGE_SOURCES_SHORT_NAME,
  ...REQUIRED_OPENAPPA_TOOL_SHORT_NAMES,
  ...SANDBOX_ARCHESTRA_TOOL_SHORT_NAMES,
  ...SKILL_ARCHESTRA_TOOL_SHORT_NAMES,
] as const satisfies readonly ArchestraToolShortName[];

const PREFILL_EXEMPT_ARCHESTRA_TOOL_SHORT_NAME_SET: ReadonlySet<string> =
  new Set(PREFILL_EXEMPT_ARCHESTRA_TOOL_SHORT_NAMES);

/**
 * Agent Runtime handoff tools, additionally exempt from the pre-fill on a
 * personal MCP gateway. The personal gateway is what a user's own client
 * (Claude Code, Cursor, Codex) connects to, and handing a session over to the
 * runtime is a core flow there — excluding these by default leaves a fresh
 * install unable to start or retrieve a handoff. Custom All-tools agents keep
 * the stricter default.
 */
const PERSONAL_GATEWAY_PREFILL_EXEMPT_ARCHESTRA_TOOL_SHORT_NAMES = [
  TOOL_LIST_AGENTS_SHORT_NAME,
  TOOL_START_AGENT_RUN_SHORT_NAME,
  TOOL_GET_AGENT_RUN_SHORT_NAME,
  TOOL_LIST_AGENT_RUNS_SHORT_NAME,
  TOOL_STEER_AGENT_RUN_SHORT_NAME,
  TOOL_CANCEL_AGENT_RUN_SHORT_NAME,
  TOOL_READ_WORKSPACE_FILE_SHORT_NAME,
  TOOL_WRITE_WORKSPACE_FILE_SHORT_NAME,
  TOOL_TRANSFER_WORKSPACE_FILE_SHORT_NAME,
] as const satisfies readonly ArchestraToolShortName[];

const PERSONAL_GATEWAY_PREFILL_EXEMPT_ARCHESTRA_TOOL_SHORT_NAME_SET: ReadonlySet<string> =
  new Set(PERSONAL_GATEWAY_PREFILL_EXEMPT_ARCHESTRA_TOOL_SHORT_NAMES);

export function isPrefillExemptArchestraToolShortName(
  shortName: string,
  options?: { isPersonalGateway?: boolean },
): boolean {
  return (
    PREFILL_EXEMPT_ARCHESTRA_TOOL_SHORT_NAME_SET.has(shortName) ||
    (options?.isPersonalGateway === true &&
      PERSONAL_GATEWAY_PREFILL_EXEMPT_ARCHESTRA_TOOL_SHORT_NAME_SET.has(
        shortName,
      ))
  );
}

/**
 * Tools kept top-level by internal chat in progressive exposure mode.
 * External MCP gateways keep only `ask_user` from this set; they discover the
 * skill, sandbox and file capabilities through search_tools/run_tool.
 * `ask_user` is a conversation primitive (choice form /
 * native elicitation), not a capability to discover. skills and sandbox
 * runtime interaction are progressive-disclosure mechanisms, so hiding their
 * discover/activate/read/run and file-transfer path behind
 * `search_tools`/`run_tool` would make the common runtime flow depend on
 * deferred tool loading. App tools are deliberately
 * absent: apps are a secondary flow, reached through `search_tools`/`run_tool`
 * and steered by the `search_and_run_only` system-prompt section, which names
 * the authoring tools verbatim so `run_tool` can dispatch them without a
 * search round-trip. Inline chat rendering of app results is unaffected — chat
 * resolves a `run_tool` call to its target tool before the app-render check.
 */
export const ALWAYS_EXPOSED_ARCHESTRA_TOOL_SHORT_NAMES = [
  TOOL_ASK_USER_SHORT_NAME,
  TOOL_LIST_SKILLS_SHORT_NAME,
  TOOL_LOAD_SKILL_SHORT_NAME,
  // The full sandbox + persistent-files surface stays top-level. delete_file is
  // included too (unlike delete_app, which stays behind search/run): deleting a
  // persistent file is part of the everyday file-management flow, not a rare
  // destructive escape hatch.
  ...SANDBOX_ARCHESTRA_TOOL_SHORT_NAMES,
] as const satisfies readonly ArchestraToolShortName[];

const ALWAYS_EXPOSED_ARCHESTRA_TOOL_SHORT_NAME_SET: ReadonlySet<string> =
  new Set(ALWAYS_EXPOSED_ARCHESTRA_TOOL_SHORT_NAMES);

export function isAlwaysExposedArchestraToolShortName(
  shortName: string,
): boolean {
  return ALWAYS_EXPOSED_ARCHESTRA_TOOL_SHORT_NAME_SET.has(shortName);
}

// These tools need an internal chat and its open app; external MCP clients
// cannot use them, whether called directly or through run_tool.
const CHAT_ONLY_ARCHESTRA_TOOL_SHORT_NAMES: ReadonlySet<string> = new Set([
  TOOL_RENDER_APP_SHORT_NAME,
  TOOL_COPY_FILE_SHORT_NAME,
  TOOL_REQUEST_SECRET_SHORT_NAME,
]);

export function isChatOnlyArchestraToolShortName(
  shortName: string | null,
): boolean {
  return (
    shortName !== null && CHAT_ONLY_ARCHESTRA_TOOL_SHORT_NAMES.has(shortName)
  );
}

// Run handles remain usable without an assignment row. Gateways discover these
// controls through search/run; internal chat keeps their direct declarations.
export const RUN_CONTROL_ARCHESTRA_TOOL_SHORT_NAMES = [
  TOOL_GET_AGENT_RUN_SHORT_NAME,
  TOOL_LIST_AGENT_RUNS_SHORT_NAME,
  TOOL_STEER_AGENT_RUN_SHORT_NAME,
  TOOL_CANCEL_AGENT_RUN_SHORT_NAME,
  TOOL_POST_AGENT_RUN_MESSAGE_SHORT_NAME,
] as const satisfies readonly ArchestraToolShortName[];

export function isRunControlArchestraToolShortName(
  shortName: string | null,
): boolean {
  return RUN_CONTROL_ARCHESTRA_TOOL_SHORT_NAMES.some(
    (candidate) => candidate === shortName,
  );
}

export function buildElicitationMandateInstruction(params?: {
  askUserToolName?: string;
  nativeQuestionToolName?: string;
  nativeQuestionMaxOptions?: number;
  gatewayQuestionMaxOptions?: number;
  nativeQuestionSupportsMultiple?: boolean;
  gatewayQuestionUsesNativeForm?: boolean;
}): string {
  const nativeOnly = params?.gatewayQuestionUsesNativeForm === true;
  const convertedGateway =
    nativeOnly && params?.gatewayQuestionMaxOptions !== undefined;
  const reviews =
    nativeOnly && params?.askUserToolName
      ? ` For guardrail reviews, use ${params.askUserToolName} with the offer IDs. Keep the call blocked if no review form is available.`
      : "";
  if (nativeOnly && !params?.nativeQuestionToolName) {
    return `This client cannot show MCP elicitation forms and has no native question tool available. Do not send ordinary questions to the gateway; explain that the client cannot collect an answer.${reviews}`;
  }
  const tools: string[] = [];
  if (params?.nativeQuestionToolName) tools.push(params.nativeQuestionToolName);
  if (
    (!nativeOnly || convertedGateway) &&
    params?.askUserToolName &&
    !tools.includes(params.askUserToolName)
  ) {
    tools.push(params.askUserToolName);
  }
  const toolName =
    tools.length > 1
      ? `${tools[0]} (or ${tools[1]})`
      : (tools[0] ?? TOOL_ASK_USER_SHORT_NAME);
  const nativeLimit =
    params?.askUserToolName &&
    params.nativeQuestionToolName &&
    params.nativeQuestionMaxOptions !== undefined
      ? ` ${params.nativeQuestionToolName} accepts at most ${params.nativeQuestionMaxOptions} options${params.gatewayQuestionMaxOptions !== undefined ? " per question" : ""}.${
          nativeOnly && params.gatewayQuestionMaxOptions !== undefined
            ? ` For more options (up to ${params.gatewayQuestionMaxOptions}), call ${params.askUserToolName} with every choice. The platform groups them into native questions; never put more than ${params.nativeQuestionMaxOptions} options in one native question.`
            : nativeOnly
              ? " Do not discard choices to fit."
              : ` For more options, use ${params.askUserToolName} and keep all choices.`
        }`
      : "";
  const singleSelection =
    nativeOnly && params?.nativeQuestionSupportsMultiple === false
      ? " This tool accepts a single selection. Collect multiple selections with separate questions."
      : "";
  const toolChoice =
    tools.length > 1
      ? " Honor the user's explicit choice of question tool."
      : "";
  const presentation = convertedGateway
    ? " Archestra renders gateway questions through the client's native question UI. The native tool name in history identifies the renderer; it does not establish which tool the model originally requested. Use archestra_presentation in the result, when present, to describe the original call."
    : "";
  return `When you need a decision, a clarification, a preference, or an approval from the user, ask with ${toolName}. The user then answers in the client's question interface. Ask multiple-choice questions with ${toolName} too, not in plain text.${toolChoice}${nativeLimit}${singleSelection}${reviews}${presentation} A link or command the user must open or run goes in your reply text, not in the question.`;
}

/**
 * Maps tools to arguments stamped by the OpenAPPA proxy before dispatching to the client.
 * Includes the current trajectory, peer-message proofs, and the remedy receipt.
 * The model never writes these arguments. The proxy strips them from provider history
 * and tool declarations to keep provider state clean.
 */
export const OPENAPPA_RUNTIME_TOOL_SHORT_NAMES = [
  TOOL_START_AGENT_RUN_SHORT_NAME,
  TOOL_STEER_AGENT_RUN_SHORT_NAME,
  TOOL_GET_AGENT_RUN_SHORT_NAME,
  TOOL_LIST_AGENT_RUNS_SHORT_NAME,
  TOOL_READ_WORKSPACE_FILE_SHORT_NAME,
  TOOL_WRITE_WORKSPACE_FILE_SHORT_NAME,
  TOOL_TRANSFER_WORKSPACE_FILE_SHORT_NAME,
  TOOL_POST_AGENT_RUN_FILE_SHORT_NAME,
  TOOL_POST_AGENT_RUN_MESSAGE_SHORT_NAME,
] as const satisfies readonly ArchestraToolShortName[];

export const PROXY_STAMPED_TOOL_ARGUMENTS = {
  [TOOL_ASK_USER_SHORT_NAME]: ["remedy_offers", "trajectory"],
  [TOOL_LIST_PEER_MESSAGES_SHORT_NAME]: ["peer_proof"],
  [TOOL_READ_PEER_MESSAGE_SHORT_NAME]: ["peer_proof"],
  [TOOL_START_AGENT_RUN_SHORT_NAME]: ["runtime_proof"],
  [TOOL_STEER_AGENT_RUN_SHORT_NAME]: ["runtime_proof"],
  [TOOL_GET_AGENT_RUN_SHORT_NAME]: ["runtime_proof"],
  [TOOL_LIST_AGENT_RUNS_SHORT_NAME]: ["runtime_proof"],
  [TOOL_READ_WORKSPACE_FILE_SHORT_NAME]: ["runtime_proof"],
  [TOOL_WRITE_WORKSPACE_FILE_SHORT_NAME]: ["runtime_proof"],
  [TOOL_TRANSFER_WORKSPACE_FILE_SHORT_NAME]: ["runtime_proof"],
  [TOOL_POST_AGENT_RUN_FILE_SHORT_NAME]: ["runtime_proof"],
  [TOOL_POST_AGENT_RUN_MESSAGE_SHORT_NAME]: ["runtime_proof"],
  [TOOL_EXECUTE_REMEDY_PLAN_SHORT_NAME]: [
    "execution",
    "trajectory",
    // Strip legacy signed fields from persisted history without trusting them.
    "protected",
    "payload",
    "signature",
  ],
} as const satisfies Partial<Record<ArchestraToolShortName, readonly string[]>>;

/**
 * App-management tools whose successful result identifies a single owned MCP
 * App (`structuredContent.id`). Chat mounts the app-bound runtime inline for
 * these, so their results must keep `structuredContent` through the chat
 * serialization path. `list_apps`/`delete_app`/`read_app` deliberately excluded
 * — they render nothing (`read_app` returns source, not a new head to show).
 *
 * `scaffold_app` is excluded too: it only seeds the boilerplate starter
 * template, which is noise inline — the first `edit_app` (the first real build)
 * is the earliest render worth showing.
 */
export const APP_RENDERING_ARCHESTRA_TOOL_SHORT_NAMES = [
  TOOL_EDIT_APP_SHORT_NAME,
  TOOL_RENDER_APP_SHORT_NAME,
] as const satisfies readonly ArchestraToolShortName[];

const APP_RENDERING_ARCHESTRA_TOOL_SHORT_NAME_SET: ReadonlySet<string> =
  new Set(APP_RENDERING_ARCHESTRA_TOOL_SHORT_NAMES);

export function isAppRenderingArchestraToolShortName(
  shortName: string,
): boolean {
  return APP_RENDERING_ARCHESTRA_TOOL_SHORT_NAME_SET.has(shortName);
}

/**
 * Synthetic resource URI for an owned app's HTML. The app-bound MCP server
 * ignores the requested URI and always serves the head version, but hosts
 * need a stable identifier for the runtime's resource fetch and re-keying.
 */
export function getArchestraAppResourceUri(appId: string): string {
  return `ui://archestra-app/${appId}`;
}

/**
 * Inverse of {@link getArchestraAppResourceUri}: the owned-app id if `uri` is an
 * `ui://archestra-app/<appId>` URI, else null. A chat host uses this to route an
 * owned app's render (e.g. its `__open` launch tool) to the app-bound endpoint
 * instead of treating it as a generic external MCP-UI render.
 */
export function parseArchestraAppResourceUri(uri: string): string | null {
  const prefix = getArchestraAppResourceUri("");
  if (!uri.startsWith(prefix)) return null;
  const appId = uri.slice(prefix.length);
  return appId.length > 0 && !appId.includes("/") ? appId : null;
}

export function isArchestraMcpServerTool(
  toolName: string,
  options?: ArchestraMcpIdentityOptions & { includeDefaultPrefix?: boolean },
): toolName is ArchestraToolFullName {
  return getArchestraToolShortName(toolName, options) !== null;
}

export function getArchestraToolShortName(
  toolName: string,
  options?: ArchestraMcpIdentityOptions & { includeDefaultPrefix?: boolean },
): ArchestraToolShortName | null {
  const { serverName, toolName: rawToolName } = parseArchestraToolName({
    toolName,
    options,
  });

  if (!serverName || !isArchestraToolShortName(rawToolName)) {
    return null;
  }

  return rawToolName;
}

/**
 * Looser sibling of {@link isArchestraMcpServerTool} for the LLM-proxy
 * auto-discovery filter ONLY — never for tool dispatch, RBAC, or policy
 * evaluation, which must stay strict (use {@link getArchestraToolShortName}).
 *
 * Real MCP clients decorate our gateway tool names with their own labels, e.g.
 * `archestra_staging__my_mcp_gateway_1234567__run_tool`, where the client
 * inserts its own MCP-server label between our server name and the tool's short
 * name. The strict parser splits on the LAST `__` and requires everything
 * before it to be exactly an allowed server name, so it misses these decorated
 * twins and they get re-recorded as "discovered" proxy tools — duplicates of
 * tools we already serve.
 *
 * This matcher returns true when, after splitting the full name on
 * {@link MCP_SERVER_TOOL_NAME_SEPARATOR}:
 *  1. the trailing segment(s) form a known Archestra tool short name, AND
 *  2. some earlier segment equals one of the allowed server names (the default
 *     `archestra` or the org's branded name).
 *
 * Bare short names (`run_tool` with no server segment) are intentionally NOT
 * matched — an unrelated external MCP server could legitimately expose a tool
 * with the same short name, and there is no server segment to disambiguate.
 */
export function isLikelyArchestraToolName(
  toolName: string,
  options?: ArchestraMcpIdentityOptions & { includeDefaultPrefix?: boolean },
): boolean {
  // The canonical `<server>__<short>` shape is already covered strictly.
  if (getArchestraToolShortName(toolName, options) !== null) {
    return true;
  }

  const segments = toolName.split(MCP_SERVER_TOOL_NAME_SEPARATOR);
  // Need at least a server segment plus a short-name segment.
  if (segments.length < 2) {
    return false;
  }

  // Try each trailing-segment span as a candidate short name (from the longest
  // tail down to the last segment alone), requiring an allowed server name in
  // the segments that precede it. `tailStart >= 1` guarantees at least one
  // preceding segment to carry the server name, which also excludes bare short
  // names. This is a membership test, not a disambiguation: any matching span
  // wins, so the iteration order does not affect the result.
  for (let tailStart = 1; tailStart < segments.length; tailStart++) {
    const candidateShortName = segments
      .slice(tailStart)
      .join(MCP_SERVER_TOOL_NAME_SEPARATOR);
    if (!isArchestraToolShortName(candidateShortName)) {
      continue;
    }
    const precedesShortName = segments
      .slice(0, tailStart)
      .some((segment) => isAllowedServerName(segment, options));
    if (precedesShortName) {
      return true;
    }
  }

  return false;
}

export function getArchestraToolFullName<
  ShortName extends ArchestraToolShortName,
>(shortName: ShortName): ArchestraToolFullName<ShortName>;
export function getArchestraToolFullName<
  ShortName extends ArchestraToolShortName,
>(shortName: ShortName, options: ArchestraMcpIdentityOptions): string;
export function getArchestraToolFullName<
  ShortName extends ArchestraToolShortName,
>(
  shortName: ShortName,
  options?: ArchestraMcpIdentityOptions,
): ArchestraToolFullName<ShortName> | string {
  return `${getArchestraToolPrefix(options)}${shortName}`;
}

function isArchestraToolShortName(
  shortName: string,
): shortName is ArchestraToolShortName {
  return (ARCHESTRA_TOOL_SHORT_NAMES as readonly string[]).includes(shortName);
}

export function getArchestraMcpCatalogName(
  options?: ArchestraMcpIdentityOptions,
): string {
  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  if (!options?.fullWhiteLabeling) {
    return DEFAULT_APP_NAME;
  }

  const trimmedAppName = options.appName?.trim();
  return trimmedAppName || DEFAULT_APP_NAME;
  // SPDX-SnippetEnd
}

export function getArchestraMcpServerName(
  options?: ArchestraMcpIdentityOptions,
): string {
  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  if (!options?.fullWhiteLabeling) {
    return ARCHESTRA_MCP_SERVER_NAME;
  }

  const catalogName = getArchestraMcpCatalogName(options);
  const brandedServerName = slugify(catalogName);
  return brandedServerName || ARCHESTRA_MCP_SERVER_NAME;
  // SPDX-SnippetEnd
}

export function getArchestraToolPrefix(
  options?: ArchestraMcpIdentityOptions,
): string {
  return `${getArchestraMcpServerName(options)}${MCP_SERVER_TOOL_NAME_SEPARATOR}`;
}

/**
 * The MCP server name a gateway is registered under in an external client
 * (`claude mcp add <this> <url>`, `codex mcp add <this> …`). Clients build
 * their model-facing tool names from it (Claude Code: `mcp__<this>__<tool>`),
 * so everything that needs to recognize a gateway's decorated tool names must
 * derive the name exactly like the connection-setup script does.
 */
export function toMcpClientServerName(gatewayName: string): string {
  return gatewayName.trim().toLowerCase().replace(/\s+/g, "_");
}

/**
 * The deployment's own name as an MCP server name, e.g. "Acme AI" -> `acme_ai`.
 * Used when a gateway's own name would tell the user nothing (see
 * {@link resolveMcpClientServerName}).
 */
function toAppMcpServerName(appName: string): string {
  return slugify(appName) || ARCHESTRA_MCP_SERVER_NAME;
}

/**
 * The name a client registers the gateway under, as the user sees it in
 * `claude /mcp`, `~/.cursor/mcp.json` and the rest.
 *
 * Every user gets a pre-seeded personal gateway called "My Gateway", so the
 * literal gateway name put `my_gateway` in every client on the connect path.
 * That name says nothing about which platform serves it. A personal gateway
 * that still carries its seeded name therefore registers under the
 * deployment's app name instead. A gateway the owner renamed, and every shared
 * gateway, keeps its own name: those names were chosen deliberately.
 */
export function resolveMcpClientServerName(params: {
  gatewayName: string;
  appName: string;
  isPersonalGateway?: boolean | null;
}): string {
  const { gatewayName, appName, isPersonalGateway } = params;
  if (isPersonalGateway && isDefaultPersonalGatewayName(gatewayName)) {
    return toAppMcpServerName(appName);
  }
  return toMcpClientServerName(gatewayName) || toAppMcpServerName(appName);
}

/**
 * Names this same gateway was registered under by earlier versions of the
 * connect flow, so a re-run can clean up or move the stale entry instead of
 * leaving the client with two servers for one gateway. Empty when the current
 * name is the only one ever generated.
 */
export function legacyMcpClientServerNames(params: {
  gatewayName: string;
  appName: string;
  isPersonalGateway?: boolean | null;
}): string[] {
  const current = resolveMcpClientServerName(params);
  const previous = toMcpClientServerName(params.gatewayName);
  return previous && previous !== current ? [previous] : [];
}

function isDefaultPersonalGatewayName(gatewayName: string): boolean {
  return (
    gatewayName.trim().toLowerCase() ===
    PERSONAL_MCP_GATEWAY_NAME.trim().toLowerCase()
  );
}

function parseArchestraToolName(params: {
  toolName: string;
  options?: ArchestraMcpIdentityOptions & { includeDefaultPrefix?: boolean };
}): { serverName: string | null; toolName: string } {
  const { toolName, options } = params;
  const separatorIndex = toolName.lastIndexOf(MCP_SERVER_TOOL_NAME_SEPARATOR);
  if (separatorIndex <= 0) {
    return { serverName: null, toolName };
  }

  const serverName = toolName.slice(0, separatorIndex);
  const rawToolName = toolName.slice(
    separatorIndex + MCP_SERVER_TOOL_NAME_SEPARATOR.length,
  );

  if (!isAllowedServerName(serverName, options)) {
    return { serverName: null, toolName: rawToolName };
  }

  return { serverName, toolName: rawToolName };
}

/**
 * Whether `serverName` is accepted as "one of ours": the org's (possibly
 * branded) server name, or the default `archestra` unless the caller opts out
 * via `includeDefaultPrefix: false`. A direct comparison rather than a Set —
 * it runs on every tool-name parse, so it must not allocate.
 */
function isAllowedServerName(
  serverName: string,
  options?: ArchestraMcpIdentityOptions & { includeDefaultPrefix?: boolean },
): boolean {
  return (
    serverName === getArchestraMcpServerName(options) ||
    (options?.includeDefaultPrefix !== false &&
      serverName === ARCHESTRA_MCP_SERVER_NAME)
  );
}
