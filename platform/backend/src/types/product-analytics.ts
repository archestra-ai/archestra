import type { AuditActorType } from "./audit-log";

/**
 * Product events the backend sends to PostHog, with their properties.
 *
 * Event names are stable identifiers used by PostHog insights: renaming one
 * breaks its history, so treat names as append-only. Properties are
 * identifiers and fixed vocabularies, never names, prompts or other content.
 *
 * New properties are snake_case. `mcp_server_installed`,
 * `mcp_server_uninstalled` and `skill_created` were first sent by the browser
 * and keep the camelCase properties their history already has.
 */
export type ProductEvents = {
  // === An object was created (mirrored from the audit log) ===
  project_created: Created<{ visibility?: string }>;
  app_created: Created;
  agent_created: Created<{
    agent_type?: string;
    scope?: string;
    llm_provider?: string;
    has_runtime?: boolean;
    imported: boolean;
  }>;
  a2a_remote_agent_created: Created<{
    discovery_mode?: string;
    auth_type?: string;
  }>;
  llm_provider_api_key_created: Created<{ provider?: string; scope?: string }>;
  virtual_api_key_created: Created;
  api_key_created: Created;
  mcp_server_installed: Created<{
    serverId?: string;
    serverName?: string;
    catalogId?: string;
    scope?: string;
    server_type?: string;
  }>;
  mcp_server_uninstalled: Created<{ serverId?: string; serverName?: string }>;
  mcp_catalog_item_created: Created<{ server_type?: string; scope?: string }>;
  knowledge_base_created: Created;
  knowledge_base_connector_created: Created<{ connector_type?: string }>;
  skill_created: Created<{ skillId?: string; imported: boolean }>;
  plugin_created: Created<{ client_type?: string; scope?: string }>;
  schedule_trigger_created: Created<{ in_project: boolean }>;
  chatops_binding_created: Created<{ provider?: string; is_dm?: boolean }>;
  cost_export_created: Created<{ schedule?: string; format?: string }>;
  blob_provider_created: Created<{ type?: string }>;
  model_pool_created: Created<{ routing_strategy?: string }>;
  auto_router_created: Created;
  environment_created: Created;
  team_created: Created;
  member_created: Created;
  invitation_created: Created;
  service_account_created: Created;
  oauth_client_created: Created;
  identity_provider_created: Created;
  limit_created: Created<{ entity_type?: string; limit_type?: string }>;
  hook_created: Created<{ event?: string }>;
  role_created: Created;
  skill_share_link_created: Created;
  openappa_battery_installed: Created;
  user_signed_up: Created;

  // === Something was used ===
  /** An Agent Runtime turn got its sandbox session (once per turn, not per retry). */
  agent_run_started: {
    /** The maintained harness (claude-code, codex, ...) or "custom". */
    harness: string;
    llm_provider?: string;
    /** A provider key, or somebody's own subscription. */
    authentication: "provider" | "subscription";
    actor_kind: string;
    run_mode: "interactive" | "one_shot";
    /** A follow-up turn in an existing session. */
    is_continuation: boolean;
    in_project: boolean;
    trigger: AgentRunTrigger;
  };
  /** Another system sent a message to an agent over A2A. */
  a2a_message_received: {
    api_version: "v1" | "v2";
    streaming: boolean;
    actor_kind: string;
  };
  /** An agent delegated work to a remote A2A agent. */
  a2a_outbound_run_started: {
    discovery_mode: string;
    auth_type: string;
    protocol_binding: string;
  };
  /** A chat message was accepted and handed to an agent. */
  chatops_message_handled: {
    provider: string;
    is_dm: boolean;
    is_thread_reply: boolean;
  };
  /** An incoming email was accepted and handed to an agent. */
  incoming_email_handled: {
    provider: string;
    security_mode: string;
  };
  schedule_trigger_run_started: {
    run_kind: string;
    in_project: boolean;
  };
  cost_export_run: {
    status: "success" | "failed";
    destination_type?: string;
    schedule: string;
    format: string;
  };
  /** An app's page was served to a host (once per mount or reload). */
  app_opened: {
    host: "archestra" | "external";
    is_author: boolean;
  };
};

export type ProductEventName = keyof ProductEvents;

/** One event with the properties that belong to it. */
export type ProductEventCapture = {
  [TName in ProductEventName]: {
    event: TName;
    properties: ProductEvents[TName];
  };
}[ProductEventName];

/** What started an Agent Runtime turn. */
export type AgentRunTrigger =
  | "chat"
  | "schedule"
  | "chatops"
  | "email"
  | "a2a"
  | "other";

/** Every mirrored audit event says who acted: a user, an API key, ... */
type Created<TProperties = Record<never, never>> = TProperties & {
  actor_type: AuditActorType;
};
