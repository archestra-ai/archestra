import {
  type ArchestraToolShortName,
  ENVIRONMENT_DEPLOY_ACTIONS,
  type Permission,
  type ResourcePermissionAction,
  type ScopedResource,
} from "@archestra/shared";
import {
  allAvailableActions,
  roleActionResourceFor,
} from "@archestra/shared/access-control";
import type { RequestLookups } from "@/auth/request-lookups";
import { getPermissionsForUserContext, userHasPermission } from "@/auth/utils";
import logger from "@/logging";
import ResourcePermissionTargetModel from "@/models/resource-permission-target";
import { ResourcePermissions } from "@/services/resource-permissions";
import { archestraMcpBranding } from "./branding";
import { errorResult } from "./helpers";
import type { ArchestraContext } from "./types";

// === Exports ===

/**
 * Permission required to use each Archestra MCP tool.
 * `null` means the tool is available to all authenticated users (no additional RBAC check).
 * Typed as `Record<ArchestraToolShortName, ...>` so adding a new tool without
 * updating this map causes a compile error.
 */
export const TOOL_PERMISSIONS: Record<
  ArchestraToolShortName,
  | Permission
  | { resource: ScopedResource; action: ResourcePermissionAction }
  | null
> = {
  // Identity
  whoami: null,
  // OpenAPPA
  execute_remedy_plan: null,
  yell: null,
  get_remedy_plans: null,
  list_peer_messages: null,
  read_peer_message: null,
  get_openappa_yell: { resource: "guardrailsLog", action: "read" },
  resolve_openappa_yell: { resource: "guardrailsLog", action: "read" },
  list_openappa_yells: { resource: "guardrailsLog", action: "read" },
  list_openappa_consults: { resource: "guardrailsLog", action: "read" },
  get_guardrails_policy: { resource: "guardrailsPolicy", action: "read" },
  get_openappa_policy_tests: { resource: "guardrailsPolicy", action: "read" },
  run_openappa_policy_tests: { resource: "guardrailsPolicy", action: "update" },
  // A reader's replay runs no live battery helper: those checks report
  // cannot_run unless the caller may change the policy.
  preview_guardrails_validation_change: {
    resource: "guardrailsPolicy",
    action: "read",
  },
  update_guardrails_validation: {
    resource: "guardrailsPolicy",
    action: "update",
  },
  list_guardrails_battery_fits: {
    resource: "guardrailsPolicy",
    action: "read",
  },
  inspect_guardrails_server: { resource: "guardrailsPolicy", action: "read" },
  validate_guardrails_policy: { resource: "guardrailsPolicy", action: "read" },
  preview_guardrails_policy_change: {
    resource: "guardrailsPolicy",
    action: "read",
  },
  update_guardrails_policy: { resource: "guardrailsPolicy", action: "update" },
  // The handler also requires credential:update, as the REST route does.
  bind_guardrails_credential: {
    resource: "guardrailsPolicy",
    action: "update",
  },
  get_guardrails_policy_change_status: {
    resource: "guardrailsPolicy",
    action: "read",
  },
  create_guardrails_repository: {
    resource: "organizationSettings",
    action: "update",
  },
  connect_guardrails_repository: {
    resource: "organizationSettings",
    action: "update",
  },
  // Same permission as the REST route's sync action.
  sync_guardrails_repository: {
    resource: "organizationSettings",
    action: "update",
  },
  // A server's own rules take no Guardrails permission. Reading them takes
  // mcpRegistry:read, as on the server rules routes, and the handler then
  // allows only servers the caller may open. Proposing a change needs edit
  // access to the server, which the handlers check.
  get_guardrails_server_rules: { resource: "mcpRegistry", action: "read" },
  preview_guardrails_server_rules_change: null,
  propose_guardrails_server_rules_change: null,
  get_guardrails_server_rules_change_status: null,
  list_runtime_credentials: { resource: "credential", action: "read" },
  // As on the REST routes, the credential service decides: a credential just
  // for the caller is self-service, and the rest are checked per credential.
  get_runtime_credential: null,
  create_runtime_credential: null,
  update_runtime_credential: null,
  delete_runtime_credential: null,
  request_runtime_credential_setup: {
    resource: "credential",
    action: "create",
  },
  request_battery_credentials: { resource: "credential", action: "create" },
  // Stores the caller's own value of a personal credential, which is
  // self-service like create_runtime_credential for a personal one.
  request_secret: null,

  // Agents — as on the REST routes, no fixed permission: the handlers check
  // the agent type's create, read or update permission, or a grant on the
  // agent named.
  create_agent: null,
  get_agent: null,
  list_agents: null,
  list_llm_models: null,
  // The service checks the delete grant on the agent or gateway it names.
  delete_agent: null,
  edit_agent: null,
  // As on the routes: skill:read, then the handler checks the agent.
  get_agent_skill_policy: { resource: "skill", action: "read" },
  patch_agent_skill_policy: { resource: "skill", action: "read" },

  // As on the hook routes, which any member may call: the hook service
  // checks read or update on the agent or MCP gateway named.
  list_hooks: null,
  create_hook: null,
  update_hook: null,
  delete_hook: null,

  // MCP Gateways — checked in the handlers, as for agents.
  create_mcp_gateway: null,
  get_mcp_gateway: null,
  edit_mcp_gateway: null,

  // MCP Servers
  search_private_mcp_registry: { resource: "mcpRegistry", action: "read" },
  get_mcp_servers: { resource: "mcpRegistry", action: "read" },
  get_mcp_server_tools: { resource: "mcpRegistry", action: "read" },
  edit_mcp_description: { resource: "mcpRegistry", action: "update" },
  edit_mcp_config: { resource: "mcpRegistry", action: "update" },
  create_mcp_server: { resource: "mcpRegistry", action: "create" },
  uninstall_mcp_server: { resource: "mcpServerInstallation", action: "delete" },
  // The service checks the delete grant on the entry it names.
  delete_mcp_registry_entry: null,
  // As on the install route; the handler also needs the use grant on the
  // catalog item.
  deploy_mcp_server: { resource: "mcpServerInstallation", action: "create" },
  list_mcp_server_deployments: {
    resource: "mcpServerInstallation",
    action: "read",
  },
  get_mcp_server_logs: { resource: "mcpRegistry", action: "read" },
  // Same gate as the ReloadMcpServerTools route: a subset of reinstalling.
  reload_mcp_server_tools: {
    resource: "mcpServerInstallation",
    action: "create",
  },

  // Teams
  create_team: { resource: "team", action: "create" },
  get_team: { resource: "team", action: "read" },
  list_teams: { resource: "team", action: "read" },
  // As on the REST routes: team managers, and whoever holds the matching
  // permission on this one team. The team service makes the check.
  edit_team: null,
  delete_team: null,
  list_team_members: { resource: "team", action: "read" },
  // Membership mutations use team:read as the coarse gate and then enforce a
  // finer check in the handler (org-level team manager OR edit access to that
  // specific team), mirroring the REST route. Gating these on team:update
  // here would lock out people given edit access to one team, who are only
  // org members (they hold team:read, not team:update).
  add_team_member: { resource: "team", action: "read" },
  remove_team_member: { resource: "team", action: "read" },
  // Team Sync tools follow the same pattern as membership tools:
  // team:read as the coarse gate (matching the REST routes), with the finer
  // manage check (org-level team manager OR edit access to the team) and the enterprise
  // license gate enforced in the handlers.
  list_team_external_groups: { resource: "team", action: "read" },
  add_team_external_group: { resource: "team", action: "read" },
  remove_team_external_group: { resource: "team", action: "read" },

  // Permissions. No role gate here, as on the REST routes: the service
  // checks accessPolicies for an organization default and the caller's grants
  // for one object.
  get_resource_permissions: null,
  update_resource_permissions: null,
  // The service checks the permission of the transfer route for the kind,
  // then the grant on the object, as each route does.
  transfer_ownership: null,
  // Roles
  // Organization settings
  get_organization_settings: null,
  update_skills_settings: {
    resource: "organizationSettings",
    action: "update",
  },
  update_connection_settings: {
    resource: "organizationSettings",
    action: "update",
  },
  update_knowledge_settings: {
    resource: "organizationSettings",
    action: "update",
  },
  update_security_settings: {
    resource: "organizationSettings",
    action: "update",
  },
  update_auth_settings: { resource: "organizationSettings", action: "update" },
  update_mcp_settings: { resource: "organizationSettings", action: "update" },
  update_agent_settings: { resource: "organizationSettings", action: "update" },
  update_integration_settings: {
    resource: "organizationSettings",
    action: "update",
  },
  update_default_environment: { resource: "environment", action: "update" },
  update_kubernetes_defaults: { resource: "environment", action: "update" },
  // Identity providers (read only; secrets removed)
  list_identity_providers: { resource: "identityProvider", action: "read" },
  get_identity_provider: { resource: "identityProvider", action: "read" },
  // OAuth clients. The service checks the grant on each client, as the
  // routes do.
  list_oauth_clients: null,
  get_oauth_client: null,
  update_oauth_client: null,
  delete_oauth_client: null,
  // Workload identity providers of an OAuth client: the service checks read
  // or update on the client, as the routes do.
  list_workload_identity_providers: {
    resource: "identityProvider",
    action: "read",
  },
  create_workload_identity_provider: {
    resource: "identityProvider",
    action: "create",
  },
  update_workload_identity_provider: {
    resource: "identityProvider",
    action: "update",
  },
  delete_workload_identity_provider: {
    resource: "identityProvider",
    action: "delete",
  },
  list_federated_credentials: null,
  create_federated_credential: null,
  update_federated_credential: null,
  delete_federated_credential: null,
  list_workload_agents: null,
  remove_workload_agent: null,
  // Members
  list_members: { resource: "member", action: "read" },
  get_member: { resource: "member", action: "read" },
  get_member_owned_resources: { resource: "member", action: "delete" },
  remove_members: { resource: "member", action: "delete" },
  list_roles: { resource: "ac", action: "read" },
  get_role: { resource: "ac", action: "read" },
  create_role: { resource: "ac", action: "create" },
  update_role: { resource: "ac", action: "update" },
  delete_role: { resource: "ac", action: "delete" },
  // Service accounts. The service decides which accounts the caller reaches,
  // from grants on each one, as the routes do.
  list_service_accounts: null,
  get_service_account: null,
  get_service_account_owned_resources: null,
  create_service_account: { resource: "serviceAccount", action: "create" },
  update_service_account: null,
  delete_service_account: null,
  // Limits
  // The routes are open to any member: the limit service checks llmLimit, or
  // team administration from a signed-in session, which a tool call is not.
  create_limit: null,
  get_limits: null,
  update_limit: null,
  delete_limit: null,
  get_agent_token_usage: { resource: "llmLimit", action: "read" },
  get_llm_proxy_token_usage: { resource: "llmLimit", action: "read" },
  // Environments
  list_environments: { resource: "environment", action: "read" },
  get_environment: { resource: "environment", action: "read" },
  create_environment: { resource: "environment", action: "create" },
  update_environment: { resource: "environment", action: "update" },
  delete_environment: { resource: "environment", action: "delete" },
  // Models. Editing one is decided per model by the service; removing one
  // needs organization-wide llmModel:update, as the route does.
  update_llm_model: null,
  delete_llm_model: { resource: "llmModel", action: "update" },
  // Provider keys. The service decides which keys the caller sees and may
  // change, from scope and grants, as the routes do.
  list_llm_provider_keys: null,
  get_llm_provider_key: null,
  update_llm_provider_key: null,
  delete_llm_provider_key: null,
  // Virtual keys. The service decides which keys the caller sees and may
  // change, from grants on each one, as the routes do.
  list_virtual_keys: null,
  get_virtual_key: null,
  create_virtual_key: { resource: "llmVirtualKey", action: "create" },
  update_virtual_key: null,
  delete_virtual_key: null,
  // Model pools
  list_model_pools: { resource: "llmModel", action: "read" },
  create_model_pool: { resource: "llmModel", action: "update" },
  update_model_pool: { resource: "llmModel", action: "update" },
  delete_model_pool: { resource: "llmModel", action: "update" },
  // auditLog:read shows the caller their own actions; the service widens
  // the view for auditLog:admin, as the routes do.
  list_audit_logs: { resource: "auditLog", action: "read" },
  get_audit_log: { resource: "auditLog", action: "read" },
  list_llm_interactions: { resource: "log", action: "read" },
  get_llm_interaction: { resource: "log", action: "read" },
  // log:read-metadata like its route; the service withholds previews and
  // titles from a caller without log:read.
  list_llm_sessions: { resource: "log", action: "read-metadata" },
  // Open like its route: the handler requires usage:read, or scopes a team
  // admin to the teams they administer.
  get_team_statistics: null,
  get_llm_usage: { resource: "usage", action: "read" },
  // Open like its route, with the same team admin scoping as get_team_statistics.
  get_cost_statistics: null,
  get_overview_statistics: { resource: "usage", action: "read" },
  get_cost_savings_statistics: { resource: "usage", action: "read" },
  get_agent_statistics: { resource: "usage", action: "read" },
  get_model_statistics: { resource: "usage", action: "read" },
  get_user_statistics: { resource: "usage", action: "read" },
  get_llm_proxy_statistics: { resource: "usage", action: "read" },
  get_model_usage: { resource: "usage", action: "read" },
  // Open like their routes: they report only the caller's own usage.
  get_my_statistics: null,
  get_my_usage_breakdown: null,
  get_my_model_usage: null,
  get_agent_usage: { resource: "usage", action: "read" },
  get_mcp_tool_call_usage: { resource: "usage", action: "read" },
  // The app and skill reports also require app:read or skill:read, as their
  // routes do; the handlers check the route's whole entry.
  get_app_statistics: { resource: "usage", action: "read" },
  get_app_usage: { resource: "usage", action: "read" },
  get_skill_statistics: { resource: "usage", action: "read" },
  get_skill_usage: { resource: "usage", action: "read" },
  get_llm_session_logs: { resource: "log", action: "read" },

  // Tool Assignment — as on the REST routes, each agent or gateway named is
  // checked for update in the handler; there is no fixed permission.
  bulk_assign_tools_to_agents: null,
  bulk_remove_tools_from_agents: null,
  bulk_assign_tools_to_mcp_gateways: null,

  // Knowledge Management
  query_knowledge_sources: { resource: "knowledgeSource", action: "query" },
  create_knowledge_base: { resource: "knowledgeSource", action: "create" },
  get_knowledge_bases: { resource: "knowledgeSource", action: "read" },
  get_knowledge_base: { resource: "knowledgeSource", action: "read" },
  update_knowledge_base: { resource: "knowledgeSource", action: "update" },
  delete_knowledge_base: { resource: "knowledgeSource", action: "delete" },
  create_knowledge_connector: { resource: "knowledgeSource", action: "create" },
  get_knowledge_connectors: { resource: "knowledgeSource", action: "read" },
  get_knowledge_connector: { resource: "knowledgeSource", action: "read" },
  update_knowledge_connector: { resource: "knowledgeSource", action: "update" },
  delete_knowledge_connector: { resource: "knowledgeSource", action: "delete" },
  assign_knowledge_connector_to_knowledge_base: {
    resource: "knowledgeSource",
    action: "update",
  },
  unassign_knowledge_connector_from_knowledge_base: {
    resource: "knowledgeSource",
    action: "update",
  },
  // Linking a knowledge source to an agent is an agent update, as on the agent
  // routes: the handler checks update on the agent and access to the source.
  assign_knowledge_base_to_agent: null,
  unassign_knowledge_base_from_agent: null,
  assign_knowledge_connector_to_agent: null,
  unassign_knowledge_connector_from_agent: null,

  // Chat — available to all (operate within user's own chat session)
  todo_write: null,
  ask_user: null,
  create_project_from_conversation: { resource: "project", action: "create" },
  // Reads mirror the GetProjects/GetProject routes. The permission is only the
  // floor: both handlers narrow to what the caller can actually reach (owner or
  // shared-with), so `project:read` never widens visibility past their own set.
  list_projects: { resource: "project", action: "read" },
  get_project: { resource: "project", action: "read" },
  // Mirror the LinkProjectApp/UnlinkProjectApp routes: project membership is
  // the floor, and the handler re-checks the caller's read access to the app.
  link_app_to_project: { resource: "project", action: "read" },
  unlink_app_from_project: { resource: "project", action: "read" },

  // Scheduled tasks — mirror the /api/schedule-triggers routes. As with the
  // project reads the permission is only the floor: every handler runs the
  // same owner / `project:*` / project-member gate the REST routes use
  // (services/schedule-trigger-access.ts), so `project:read` never
  // widens visibility past the caller's own schedules.
  create_schedule_trigger: { resource: "project", action: "create" },
  update_schedule_trigger: { resource: "project", action: "update" },
  delete_schedule_trigger: { resource: "project", action: "delete" },
  list_schedule_triggers: { resource: "project", action: "read" },
  get_schedule_trigger: { resource: "project", action: "read" },
  list_schedule_trigger_runs: { resource: "project", action: "read" },
  get_schedule_trigger_run: { resource: "project", action: "read" },
  get_schedule_trigger_run_transcript: { resource: "project", action: "read" },
  enable_schedule_trigger: { resource: "project", action: "update" },
  disable_schedule_trigger: { resource: "project", action: "update" },
  // Starting a run creates a run row, matching RunScheduleTriggerNow.
  run_schedule_trigger_now: { resource: "project", action: "create" },

  // Webhook triggers — mirror the /api/webhook-triggers routes, which are
  // `{}`: every handler requires read or update access to the trigger's
  // agent (services/webhook-trigger-management.ts).
  list_webhook_triggers: null,
  get_webhook_trigger: null,
  create_webhook_trigger: null,
  update_webhook_trigger: null,
  delete_webhook_trigger: null,
  enable_webhook_trigger: null,
  disable_webhook_trigger: null,
  list_webhook_trigger_deliveries: null,

  // Meta — permission is enforced on the target tool, not on run_tool itself
  search_tools: null,
  run_tool: null,

  // skills — require skill:read; handlers further filter by per-skill scope.
  list_skills: { resource: "skill", action: "read" },
  load_skill: { resource: "skill", action: "read" },
  // Skill authoring — creating needs skill:create and always makes a personal
  // skill; changing one is checked on the skill itself.
  create_skill: { resource: "skill", action: "create" },
  // As on the skill routes, the service checks the skill named. A grant on
  // any skill also opens these (SCOPED_RESOURCE_TOOLS), so a caller who can
  // change no skill is not offered them.
  delete_skill: { resource: "skill", action: "delete" },
  update_skill: { resource: "skill", action: "update" },
  edit_skill: { resource: "skill", action: "update" },
  // Plugins — as on the REST routes, only creating one is a role action; the
  // plugin service checks the grant on each plugin a call names.
  list_plugins: null,
  get_plugin: null,
  create_plugin: { resource: "plugin", action: "create" },
  update_plugin: null,
  edit_plugin: null,
  delete_plugin: null,
  // Code execution sandbox — part of using an agent (`agent:read`) plus
  // per-agent tool assignment. The implicit per-conversation sandbox is
  // created lazily; the create step is not a tool. load_skill (skill:read)
  // mounts a skill into the sandbox when the caller also has agent:read.
  run_command: { resource: "agent", action: "read" },
  download_file: { resource: "agent", action: "read" },
  upload_file: { resource: "agent", action: "read" },

  // The agent run routes are open to any member and the handlers decide,
  // from access to the Agent and ownership of the run. A grant to use any
  // Agent also opens these (SCOPED_RESOURCE_TOOLS), so a caller who can run
  // no Agent is not offered them.
  start_agent_run: { resource: "agent", action: "read" },
  get_agent_run: { resource: "agent", action: "read" },
  list_agent_runs: { resource: "agent", action: "read" },
  steer_agent_run: { resource: "agent", action: "read" },
  cancel_agent_run: { resource: "agent", action: "read" },
  read_workspace_file: { resource: "agent", action: "read" },
  write_workspace_file: { resource: "agent", action: "read" },
  transfer_workspace_file: { resource: "agent", action: "read" },
  delete_workspace: { resource: "agent", action: "read" },
  // No route posts into a run's chat thread. Runs are an Agent capability.
  post_agent_run_file: { resource: "agent", action: "read" },
  post_agent_run_message: { resource: "agent", action: "read" },
  post_channel_message: { resource: "agent", action: "read" },
  read_channel_messages: { resource: "agent", action: "read" },
  // Writes only the caller's own personal credential, so it needs no elevated
  // permission; the handler additionally requires access to the target Agent
  // and refuses keys declared at organization scope.
  transfer_credential: { resource: "credential", action: "create" },
  // Persistent file store (`skill_sandbox_files`) — part of using an agent,
  // like the sandbox itself, so `agent:read`. Per-file authorization
  // (authorship, project membership) stays in the handlers.
  search_files: { resource: "agent", action: "read" },
  read_file: { resource: "agent", action: "read" },
  // Agent-side exchange with the chat's open app — pure PFS↔PFS.
  copy_file: { resource: "agent", action: "read" },
  // App-runtime only (never seeded/agent-visible); still viewer-RBAC-checked.
  read_file_raw: { resource: "agent", action: "read" },
  save_file: { resource: "agent", action: "read" },
  edit_file: { resource: "agent", action: "read" },
  delete_file: { resource: "agent", action: "read" },

  // MCP Apps. The data-store tools gate on app:read/update; the running app's
  // appId is route-bound (set by the app MCP proxy), so the permission check
  // plus that binding together confine a caller to apps it may use.
  scaffold_app: { resource: "app", action: "create" },
  // refine mutates the app head (persists its spec), mirroring edit_app.
  refine_app: { resource: "app", action: "update" },
  list_apps: { resource: "app", action: "read" },
  list_app_versions: { resource: "app", action: "read" },
  render_app: { resource: "app", action: "read" },
  read_app: { resource: "app", action: "read" },
  restore_app_version: { resource: "app", action: "update" },
  edit_app: { resource: "app", action: "update" },
  // set_app_tools replaces an app's assigned tool set; assertCallerMayModifyApp
  // is the real authority, app:update is the floor (mirrors edit_app).
  set_app_tools: { resource: "app", action: "update" },
  set_app_labels: { resource: "app", action: "update" },
  // set_app_lock flips the app's lock; the per-app authorization (scope +
  // author + teams) rides the same loadApp modify gate as the other mutations.
  set_app_lock: { resource: "app", action: "update" },
  // validate_app only reads the head html and reports static findings.
  validate_app: { resource: "app", action: "read" },
  // publish_app delegates read/use access through the resource permission policy; the handler
  // checks the target and prevents delegating actions the caller does not hold.
  publish_app: { resource: "app", action: "manage-permissions" },
  delete_app: { resource: "app", action: "delete" },
  // Authoring intent: the preview is exercised while building/fixing an app.
  preview_app_tool: { resource: "app", action: "update" },
  get_app_diagnostics: { resource: "app", action: "read" },
  app_data_get: { resource: "app", action: "read" },
  app_data_set: { resource: "app", action: "update" },
  app_data_list: { resource: "app", action: "read" },
  app_data_delete: { resource: "app", action: "update" },
  // A viewer who can use an app can run its archestra.llm.complete() calls.
  llm_complete: { resource: "app", action: "read" },
};

/**
 * Read-only tools that operate at organization scope and so may be used by
 * application credentials that carry no `userId`. Their handlers restrict
 * results to resources published to the organization when no user is present.
 */
const ORG_CONTEXT_READ_TOOLS: ReadonlySet<ArchestraToolShortName> = new Set([
  "list_skills",
  "load_skill",
  "query_knowledge_sources",
]);

/**
 * Check if a user has permission to execute a specific Archestra tool.
 * Returns an error result if denied, or null if allowed.
 */
export async function checkToolPermission(
  toolName: string,
  context: ArchestraContext,
) {
  const shortName = archestraMcpBranding.getToolShortName(toolName);
  if (!shortName) return null; // Not an Archestra tool — allow (handled elsewhere)

  // Cast is safe: unknown-but-prefixed tools return undefined here and are
  // allowed through — they'll fail in the handler chain with "unknown tool".
  // Known tools with `null` permission are also allowed (no RBAC needed).
  const typedShortName = shortName as ArchestraToolShortName;
  const perm = TOOL_PERMISSIONS[typedShortName];
  if (!perm) return null;

  if (!context.organizationId) {
    return errorResult("Organization context not available");
  }

  // Application credentials may have no user; they may still use read-only tools
  // that operate at organization scope — the handlers restrict the results.
  if (!context.userId) {
    if (ORG_CONTEXT_READ_TOOLS.has(typedShortName)) return null;
    // Name the cause: this is reached whenever the caller authenticated with a
    // credential that acts for an application rather than a person, and the
    // previous wording ("User context not available") read as an internal
    // fault rather than a fixable choice of credential.
    return errorResult(
      `${toolName} requires an acting user, but the credential used to authenticate does not identify one. An OAuth client-credentials token without a service-account binding acts for an application, not a user. Re-authenticate with a personal token, a service account API key, a user OAuth token, or an Identity Provider JWT.`,
    );
  }

  const allowed = isGrantOnlyAction(perm.action)
    ? false
    : await userHasPermission(
        context.userId,
        context.organizationId,
        // A scoped resource whose name is not a role action maps onto the
        // one that used to gate it, so knowledge tools keep asking for
        // `knowledgeSource`.
        roleActionResourceFor(perm.resource),
        perm.action,
      );

  const scopedAction = SCOPED_CATALOG_TOOLS[typedShortName];
  // People can edit what they create, so a role that can create the resource
  // reaches its per-item tools before it owns any item. The handler still
  // checks the specific item.
  if (
    !allowed &&
    isToolGrantGated(typedShortName) &&
    (await userHasPermission(
      context.userId,
      context.organizationId,
      roleActionResourceFor(perm.resource),
      "create",
    ))
  )
    return null;
  if (
    !allowed &&
    scopedAction &&
    (await ResourcePermissionTargetModel.hasAnyCatalogGrant({
      userId: context.userId,
      organizationId: context.organizationId,
      action: scopedAction,
    }))
  )
    return null;

  const scoped = SCOPED_RESOURCE_TOOLS[typedShortName];
  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  // Only whether the action is held at `*` or on any object matters, so the
  // read stops at the first such object instead of loading every grant.
  if (
    !allowed &&
    scoped &&
    (
      await ResourcePermissions.resolveWildcardsAndHeldActions({
        userId: context.userId,
        organizationId: context.organizationId,
        resources: [scoped.resource],
        actions: [scoped.action],
      })
    ).heldActions.has(`${scoped.resource}:${scoped.action}`)
  )
    return null;
  // SPDX-SnippetEnd

  if (!allowed) {
    logger.warn(
      {
        organizationId: context.organizationId,
        userId: context.userId,
        toolName,
        resource: perm.resource,
        action: perm.action,
      },
      "[ArchestraMCP] rbac denied tool execution",
    );
    const resource = roleActionResourceFor(perm.resource);
    return errorResult(
      allAvailableActions[resource]?.includes(perm.action as never)
        ? `You do not have permission to perform this action (requires ${perm.resource}:${perm.action}).`
        : `You do not have permission to perform this action (requires the ${perm.action} grant on the item).`,
    );
  }

  return null;
}

/**
 * Filter a list of tool names to only those the user has permission to use.
 * Non-Archestra tools are always included (their auth is handled separately).
 */
export async function filterToolNamesByPermission(
  toolNames: string[],
  userId: string | undefined,
  organizationId: string | undefined,
  lookups?: RequestLookups,
): Promise<Set<string>> {
  if (!userId || !organizationId) {
    // No user context — include tools with no permission requirement, plus
    // org-context read tools when an organization context is present.
    return new Set(
      toolNames.filter((name) => {
        const shortName = archestraMcpBranding.getToolShortName(name);
        if (!shortName) return true; // Non-Archestra tool
        const typed = shortName as ArchestraToolShortName;
        if (TOOL_PERMISSIONS[typed] === null) return true;
        return (
          organizationId !== undefined && ORG_CONTEXT_READ_TOOLS.has(typed)
        );
      }),
    );
  }

  const permissions = lookups
    ? await lookups.permissions({ userId, organizationId })
    : await getPermissionsForUserContext({ userId, organizationId });
  const scopedActions = new Set<ResourcePermissionAction>();
  const neededScopedActions = new Set(
    toolNames
      .map(
        (name) =>
          SCOPED_CATALOG_TOOLS[
            archestraMcpBranding.getToolShortName(
              name,
            ) as ArchestraToolShortName
          ],
      )
      .filter((action): action is ResourcePermissionAction => !!action),
  );
  await Promise.all(
    [...neededScopedActions].map(async (action) => {
      if (
        await ResourcePermissionTargetModel.hasAnyCatalogGrant({
          userId,
          organizationId,
          action,
          lookups,
        })
      )
        scopedActions.add(action);
    }),
  );

  // Collect unique permissions we need to check
  const permResults = new Map<string, boolean>();
  for (const name of toolNames) {
    const shortName = archestraMcpBranding.getToolShortName(name);
    if (!shortName) continue;
    const perm = TOOL_PERMISSIONS[shortName as ArchestraToolShortName];
    if (perm) {
      const key = `${perm.resource}:${perm.action}`;
      if (!permResults.has(key)) {
        permResults.set(
          key,
          isGrantOnlyAction(perm.action)
            ? false
            : (permissions[roleActionResourceFor(perm.resource)]?.includes(
                perm.action,
              ) ?? false),
        );
      }
    }
  }

  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  // Only whether each scoped tool's action is held at `*` or on any object
  // matters: read just those pairs, stopping at the first object, instead of
  // every grant the caller holds on every resource.
  const scopedResourceTools = toolNames.flatMap((name) => {
    const scoped =
      SCOPED_RESOURCE_TOOLS[
        archestraMcpBranding.getToolShortName(name) as ArchestraToolShortName
      ];
    return scoped ? [scoped] : [];
  });
  const heldScopedResourceActions =
    scopedResourceTools.length > 0
      ? (
          await ResourcePermissions.resolveWildcardsAndHeldActions({
            userId,
            organizationId,
            lookups,
            resources: [
              ...new Set(scopedResourceTools.map((tool) => tool.resource)),
            ],
            actions: [
              ...new Set(scopedResourceTools.map((tool) => tool.action)),
            ],
          })
        ).heldActions
      : new Set<string>();
  // SPDX-SnippetEnd

  // Filter tools
  const allowed = new Set<string>();
  for (const name of toolNames) {
    const shortName = archestraMcpBranding.getToolShortName(name);
    if (!shortName) {
      allowed.add(name); // Non-Archestra tool
      continue;
    }
    const perm = TOOL_PERMISSIONS[shortName as ArchestraToolShortName];
    if (!perm) {
      allowed.add(name); // No permission required
      continue;
    }
    const scopedAction =
      SCOPED_CATALOG_TOOLS[shortName as ArchestraToolShortName];
    if (
      permResults.get(`${perm.resource}:${perm.action}`) ||
      // Same rule as checkToolPermission: creators reach per-item tools.
      (isToolGrantGated(shortName as ArchestraToolShortName) &&
        (permissions[roleActionResourceFor(perm.resource)]?.includes(
          "create",
        ) ??
          false)) ||
      (scopedAction && scopedActions.has(scopedAction)) ||
      heldScopedResourceActions.has(
        `${SCOPED_RESOURCE_TOOLS[shortName as ArchestraToolShortName]?.resource}:${SCOPED_RESOURCE_TOOLS[shortName as ArchestraToolShortName]?.action}`,
      )
    ) {
      allowed.add(name);
    }
  }

  return allowed;
}

/**
 * Whether a per-object grant can open this tool, independently of the role.
 * @public — the coverage test uses it to prove every tool stays reachable.
 */
export function isToolGrantGated(shortName: ArchestraToolShortName): boolean {
  return Boolean(
    SCOPED_CATALOG_TOOLS[shortName] || SCOPED_RESOURCE_TOOLS[shortName],
  );
}

// Only handlers that enforce the exact object action or filter their list in
// SQL may bypass the organization-level permission gate through this map.
const SCOPED_CATALOG_TOOLS: Partial<
  Record<ArchestraToolShortName, ResourcePermissionAction>
> = {
  edit_mcp_description: "update",
  edit_mcp_config: "update",
  search_private_mcp_registry: "read",
  get_mcp_servers: "read",
  get_mcp_server_tools: "read",
};

const SCOPED_RESOURCE_TOOLS: Partial<
  Record<
    ArchestraToolShortName,
    { resource: ScopedResource; action: ResourcePermissionAction }
  >
> = {
  app_data_get: { resource: "app", action: "use" },
  app_data_set: { resource: "app", action: "use" },
  app_data_list: { resource: "app", action: "use" },
  app_data_delete: { resource: "app", action: "use" },
  llm_complete: { resource: "app", action: "use" },
  list_apps: { resource: "app", action: "read" },
  read_app: { resource: "app", action: "read" },
  list_app_versions: { resource: "app", action: "read" },
  render_app: { resource: "app", action: "use" },
  edit_app: { resource: "app", action: "update" },
  refine_app: { resource: "app", action: "update" },
  set_app_tools: { resource: "app", action: "update" },
  set_app_labels: { resource: "app", action: "update" },
  publish_app: { resource: "app", action: "manage-permissions" },
  restore_app_version: { resource: "app", action: "update" },
  set_app_lock: { resource: "app", action: "update" },
  validate_app: { resource: "app", action: "read" },
  get_app_diagnostics: { resource: "app", action: "read" },
  preview_app_tool: { resource: "app", action: "update" },
  delete_app: { resource: "app", action: "delete" },
  list_skills: { resource: "skill", action: "read" },
  load_skill: { resource: "skill", action: "use" },
  delete_skill: { resource: "skill", action: "delete" },
  update_skill: { resource: "skill", action: "update" },
  edit_skill: { resource: "skill", action: "update" },
  start_agent_run: { resource: "agent", action: "use" },
  get_agent_run: { resource: "agent", action: "use" },
  list_agent_runs: { resource: "agent", action: "use" },
  steer_agent_run: { resource: "agent", action: "use" },
  cancel_agent_run: { resource: "agent", action: "use" },
  read_workspace_file: { resource: "agent", action: "use" },
  write_workspace_file: { resource: "agent", action: "use" },
  transfer_workspace_file: { resource: "agent", action: "use" },
  delete_workspace: { resource: "agent", action: "use" },
};

/** Actions only a stored grant confers: no role holds them. */
type GrantOnlyAction = Exclude<
  ResourcePermissionAction,
  "read" | "update" | "delete"
>;

function isGrantOnlyAction<A extends string>(
  action: A,
): action is A & GrantOnlyAction {
  return GRANT_ONLY_ACTIONS.has(action);
}

const GRANT_ONLY_ACTIONS: ReadonlySet<string> = new Set<GrantOnlyAction>([
  "use",
  "manage-permissions",
  "configure-deployment-spec",
  "configure",
  ...Object.values(ENVIRONMENT_DEPLOY_ACTIONS),
]);
