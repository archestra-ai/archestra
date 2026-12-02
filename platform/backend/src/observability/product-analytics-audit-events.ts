import type {
  AuditEventName,
  AuditLog,
  ProductEventCapture,
  ProductEventName,
  ProductEvents,
} from "@/types";
import { productAnalytics } from "./product-analytics";

/**
 * Mirrors the audit rows that mean "somebody created a main object" into
 * product events. Every audit writer (HTTP routes, Archestra MCP tools, sign-in
 * hooks) ends in one insert, so an object counts however it was created. The
 * few creating tools that write no audit row (`create_hook`,
 * `create_project_from_conversation`) capture their event themselves.
 *
 * Only successful rows are mirrored, and only what the table below names.
 * Properties are read from the row's `after` snapshot by explicit key.
 */
export function captureAuditProductEvents(row: AuditLog): void {
  if (row.outcome !== "success") return;
  // Rows read back from the database type `action` as a plain string.
  const toEvents = AUDIT_PRODUCT_EVENTS[row.action as AuditEventName];
  if (!toEvents) return;

  // An API key acts as the person who owns it. A service account, the system
  // and an SSO callback are attributed to the installation.
  const userId =
    row.actorType === "user" || row.actorType === "api_key"
      ? row.actorId
      : null;
  for (const captured of toEvents(row)) {
    productAnalytics.captureEvent(captured, userId);
  }
}

// === Internal helpers ===

type ToEvents = (row: AuditLog) => ProductEventCapture[];

/** The object the row created, as its model recorded it. */
function after(row: AuditLog): Record<string, unknown> {
  return row.after ?? {};
}

function text(snapshot: Record<string, unknown>, key: string) {
  const value = snapshot[key];
  return typeof value === "string" ? value : undefined;
}

function one<TName extends ProductEventName>(
  event: TName,
  properties: ProductEvents[TName],
): ProductEventCapture[] {
  return [{ event, properties } as ProductEventCapture];
}

/** Events that need nothing but who acted. */
type PlainCreatedEventName = {
  [TName in ProductEventName]: {
    actor_type: AuditLog["actorType"];
  } extends ProductEvents[TName]
    ? TName
    : never;
}[ProductEventName];

/** An object with nothing worth breaking down by: who created it is enough. */
function plain(event: PlainCreatedEventName): ToEvents {
  return (row) => one(event, { actor_type: row.actorType });
}

/**
 * A bulk import writes one audit row for everything it created, listed under
 * `after.created`. One event per created object, so counts stay per object.
 */
function createdEntries(row: AuditLog): Record<string, unknown>[] {
  return listed(after(row), "created");
}

/** The objects a snapshot lists under `key`. */
function listed(
  snapshot: Record<string, unknown>,
  key: string,
): Record<string, unknown>[] {
  const entries = snapshot[key];
  if (!Array.isArray(entries)) return [];
  return entries.filter(
    (entry): entry is Record<string, unknown> =>
      typeof entry === "object" && entry !== null,
  );
}

const AUDIT_PRODUCT_EVENTS: Partial<Record<AuditEventName, ToEvents>> = {
  "project.created": plain("project_created"),
  "app.created": plain("app_created"),
  // Remote A2A agents are audited as agents; they are a different object.
  "agent.created": (row) => {
    const snapshot = after(row);
    if ("discoveryMode" in snapshot) {
      return one("a2a_remote_agent_created", {
        actor_type: row.actorType,
        discovery_mode: text(snapshot, "discoveryMode"),
        auth_type: text(snapshot, "authType"),
      });
    }
    return one("agent_created", {
      actor_type: row.actorType,
      agent_type: text(snapshot, "agentType"),
      scope: text(snapshot, "scope"),
      llm_provider: text(snapshot, "llmProvider"),
      has_runtime:
        "runtime" in snapshot ? snapshot.runtime !== null : undefined,
      imported: false,
    });
  },
  // The import route records no snapshot of the agent it created.
  "agent.imported": (row) =>
    one("agent_created", { actor_type: row.actorType, imported: true }),
  "llmProviderApiKey.created": (row) =>
    one("llm_provider_api_key_created", {
      actor_type: row.actorType,
      provider: text(after(row), "provider"),
      scope: text(after(row), "scope"),
    }),
  "virtualApiKey.created": plain("virtual_api_key_created"),
  "apiKey.created": plain("api_key_created"),
  "mcpServer.created": (row) =>
    one("mcp_server_installed", {
      actor_type: row.actorType,
      serverId: text(after(row), "id") ?? row.resourceId ?? undefined,
      serverName: text(after(row), "name"),
      catalogId: text(after(row), "catalogId"),
      scope: text(after(row), "scope"),
      server_type: text(after(row), "serverType"),
    }),
  // A delete has no `after`; the server is in `before`.
  "mcpServer.deleted": (row) =>
    one("mcp_server_uninstalled", {
      actor_type: row.actorType,
      serverId: text(row.before ?? {}, "id") ?? row.resourceId ?? undefined,
      serverName: text(row.before ?? {}, "name"),
    }),
  // A bulk uninstall lists the servers before and after: the ones gone from
  // `after` are the ones it removed.
  "mcpServer.bulk_deleted": (row) => {
    const remaining = new Set(
      listed(after(row), "mcpServers").map((server) => text(server, "id")),
    );
    return listed(row.before ?? {}, "mcpServers")
      .filter((server) => !remaining.has(text(server, "id")))
      .flatMap((server) =>
        one("mcp_server_uninstalled", {
          actor_type: row.actorType,
          serverId: text(server, "id"),
          serverName: text(server, "name"),
        }),
      );
  },
  "internalMcpCatalog.created": (row) =>
    one("mcp_catalog_item_created", {
      actor_type: row.actorType,
      server_type: text(after(row), "serverType"),
      scope: text(after(row), "scope"),
    }),
  "knowledgeBase.created": plain("knowledge_base_created"),
  "connector.created": (row) =>
    one("knowledge_base_connector_created", {
      actor_type: row.actorType,
      connector_type: text(after(row), "connectorType"),
    }),
  "skill.created": (row) =>
    one("skill_created", {
      actor_type: row.actorType,
      skillId: text(after(row), "id") ?? row.resourceId ?? undefined,
      imported: false,
    }),
  "skill.imported": (row) =>
    createdEntries(row).flatMap((skill) =>
      one("skill_created", {
        actor_type: row.actorType,
        skillId: text(skill, "id"),
        imported: true,
      }),
    ),
  // A marketplace import lists its plugins under `created`; a single create
  // has the plugin itself as the snapshot.
  "plugin.created": (row) => {
    const snapshot = after(row);
    const plugins = "created" in snapshot ? createdEntries(row) : [snapshot];
    return plugins.flatMap((plugin) =>
      one("plugin_created", {
        actor_type: row.actorType,
        client_type: text(plugin, "clientType"),
        scope: text(plugin, "scope"),
      }),
    );
  },
  "scheduleTrigger.created": (row) =>
    one("schedule_trigger_created", {
      actor_type: row.actorType,
      in_project: Boolean(text(after(row), "projectId")),
    }),
  "costExport.created": (row) =>
    one("cost_export_created", {
      actor_type: row.actorType,
      schedule: text(after(row), "schedule"),
      format: text(after(row), "format"),
    }),
  "blobProvider.created": (row) =>
    one("blob_provider_created", {
      actor_type: row.actorType,
      type: text(after(row), "type"),
    }),
  "modelPool.created": (row) =>
    one("model_pool_created", {
      actor_type: row.actorType,
      routing_strategy: text(after(row), "routingStrategy"),
    }),
  "autoRouter.created": plain("auto_router_created"),
  "environment.created": plain("environment_created"),
  "team.created": plain("team_created"),
  "member.created": plain("member_created"),
  "invitation.created": plain("invitation_created"),
  "serviceAccount.created": plain("service_account_created"),
  "oauthClient.created": plain("oauth_client_created"),
  "identityProvider.created": plain("identity_provider_created"),
  "limit.created": (row) =>
    one("limit_created", {
      actor_type: row.actorType,
      entity_type: text(after(row), "entityType"),
      limit_type: text(after(row), "limitType"),
    }),
  "hook.created": (row) =>
    one("hook_created", {
      actor_type: row.actorType,
      event: text(after(row), "event"),
    }),
  "role.created": plain("role_created"),
  "skillShareLink.created": plain("skill_share_link_created"),
  "openappaBatteryInstall.created": plain("openappa_battery_installed"),
  "auth.signed_up": plain("user_signed_up"),
};
