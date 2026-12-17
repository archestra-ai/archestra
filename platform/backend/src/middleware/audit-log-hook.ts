import type { FastifyReply, FastifyRequest } from "fastify";
import type { FastifyInstanceWithZod } from "@/fastify-instance";
import logger from "@/logging";
import AuditLogModel from "@/models/audit-log";
import UserTokenModel from "@/models/user-token";
import { reportAuditWriteFailure } from "@/observability/metrics/audit";
import type { AuditActorType, AuditEventName, AuditOutcome } from "@/types";
import type { AuditableRouteConfig } from "@/types/audit-route-config";
import {
  extractAuditResourceName,
  extractAuditSourceIp,
  sanitizeAuditSnapshot,
} from "@/utils/audit-snapshot";
import { trackBackgroundWork } from "@/utils/background-work";
import {
  deriveAction,
  resolveAuditableRouteConfig,
} from "./audit-log-registry";

/**
 * @public — shared with the Archestra MCP tool dispatch's audit writer so
 * names resolve and snapshots sanitize identically on both surfaces.
 */
export { extractAuditResourceName, sanitizeAuditSnapshot };

function resolveEffectiveCfg(
  routePattern: string | undefined,
  method?: string,
): AuditableRouteConfig | undefined {
  const resolved = resolveAuditableRouteConfig(routePattern);
  if (!resolved) return undefined;
  // If the config was resolved via walk-up, and the request is a POST,
  // discard it to prevent unregistered child POSTs from inheriting parent create semantics.
  if (resolved.viaWalkUp && method === "POST") return undefined;
  return resolved.cfg;
}

export function registerAuditLogHook(fastify: FastifyInstanceWithZod): void {
  fastify.addHook("preHandler", async (request) => {
    if (
      shouldSkip(
        request.method,
        request.url,
        request.routeOptions.url,
        request.user,
      )
    )
      return;

    // Always stamp event time before the handler executes.
    request.auditOccurredAt = new Date();

    const cfg = getEffectiveCfg(request);
    if (!cfg?.fetchById) return;

    const id = await getAuditedResourceId(request, cfg);
    if (!id) return;

    const routeParams = request.params as Record<string, unknown> | undefined;
    request.auditBefore = sanitizeAuditSnapshot(
      await cfg
        .fetchById(id, request.organizationId, routeParams)
        .catch((err) => {
          logger.error({ err }, "audit: fetchById (prior) failed");
          return null;
        }),
    );
  });

  // Capture the created resource's id from POST response bodies so the
  // onResponse hook can call fetchById to populate `after`.
  fastify.addHook("onSend", async (request, _reply, payload) => {
    if (request.method !== "POST" || typeof payload !== "string")
      return payload;

    const cfg = getEffectiveCfg(request);
    if (!cfg?.fetchById) return payload;

    // Skip oversized payloads (e.g. file upload responses) — the `id` we
    // need lives near the top of typical create responses; large bodies just
    // burn CPU on JSON.parse.
    if (payload.length > AUDIT_ONSEND_MAX_PARSE_BYTES) return payload;

    try {
      const parsed = JSON.parse(payload) as unknown;
      const id = extractCreatedResourceId(parsed);
      if (id) {
        request.auditResponseBodyId = id;
      }
    } catch {
      // payload is not JSON (e.g. streaming response) — skip
    }

    return payload;
  });

  fastify.addHook("onResponse", (request, reply) => {
    // The response is already sent, so this write is background work. Track
    // it (and the row insert it launches) so the test harness can drain it
    // instead of sleeping; Fastify still awaits the hook as before.
    const work = recordResponseAudit(request, reply);
    trackBackgroundWork(work);
    return work;
  });
}

// === Internal helpers

async function recordResponseAudit(
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  if (request.auditSkip) return;
  // 4xx/5xx mutations are now recorded — outcome column carries the signal.
  const routePattern = request.routeOptions.url;
  if (shouldSkip(request.method, request.url, routePattern, request.user))
    return;

  const cfg = getEffectiveCfg(request);
  const outcome = deriveOutcome(reply.statusCode);
  if (cfg?.onlyWhenChanged && (outcome !== "success" || request.auditSkip)) {
    return;
  }
  const action = request.auditAction ?? resolveActionName(cfg, request.method);

  const id =
    (cfg ? await getAuditedResourceId(request, cfg) : null) ??
    request.auditResponseBodyId ??
    null;

  // A handler may supply the post-state directly (e.g. bulk creates whose
  // result can't be represented by a single fetchById); prefer it.
  const after =
    outcome !== "success"
      ? null
      : request.auditAfter !== undefined
        ? request.auditAfter
        : await resolveAfterState({
            method: request.method,
            action,
            id,
            organizationId: request.organizationId,
            cfg,
            routeParams: request.params as Record<string, unknown> | undefined,
          });

  const sourceIp = extractAuditSourceIp(request);
  const userAgent =
    (request.headers["user-agent"] as string | undefined) ?? null;
  const httpPath = stripQueryString(request.url).slice(0, 2048);
  const actorType: AuditActorType =
    request.authMethod === "api_key"
      ? "api_key"
      : request.authMethod === "service_account"
        ? "service_account"
        : "user";

  const payload = {
    organizationId: request.organizationId,
    actorId: actorType === "service_account" ? null : request.user.id,
    actorType,
    actorName: request.user.name ?? null,
    actorEmail: request.user.email,
    impersonatedBy: request.impersonatedBy ?? null,
    action,
    outcome,
    resourceType: cfg?.resourceType ?? null,
    resourceId: id,
    resourceName: extractAuditResourceName(after, request.auditBefore ?? null),
    // auditBefore is stored pre-sanitized by the preHandler hook.
    before: request.auditBefore ?? null,
    after: sanitizeAuditSnapshot(after),
    httpMethod: request.method,
    httpPath,
    httpRoute: routePattern ?? null,
    httpStatus: reply.statusCode,
    requestId: request.id,
    sourceIp,
    userAgent,
    occurredAt: request.auditOccurredAt ?? new Date(),
  };

  trackBackgroundWork(
    AuditLogModel.create(payload).catch((err) => {
      logger.error({ err }, "audit: failed to write audit log row");
      reportAuditWriteFailure({
        source: "http",
        resourceType: payload.resourceType,
      });
    }),
  );
}

/**
 * Resolve the effective audit route config once per request; the audit hooks
 * (preHandler/onSend/onResponse) all need it, so the first caller memoizes it
 * on the request. The wrapper marks "computed" even when the result is
 * undefined (unregistered route).
 */
function getEffectiveCfg(
  request: FastifyRequest,
): AuditableRouteConfig | undefined {
  request.auditEffectiveCfg ??= {
    value: resolveEffectiveCfg(request.routeOptions.url, request.method),
  };
  return request.auditEffectiveCfg.value;
}

/**
 * Resolve the audited resource id once per request (it can hit the database,
 * e.g. `currentUserPersonalToken`); preHandler and onResponse both need it.
 * The wrapper marks "computed" even when the resolved id is null.
 */
async function getAuditedResourceId(
  request: FastifyRequest,
  cfg: AuditableRouteConfig,
): Promise<string | null> {
  if (!request.auditResourceId) {
    request.auditResourceId = {
      value: await resolveAuditedResourceId(request, cfg),
    };
  }
  return request.auditResourceId.value;
}

const AUDIT_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/** Cap on the response body size we'll JSON.parse just to harvest a created id. */
const AUDIT_ONSEND_MAX_PARSE_BYTES = 64 * 1024;

function deriveOutcome(statusCode: number): AuditOutcome {
  if (statusCode >= 200 && statusCode < 300) return "success";
  if (statusCode === 401 || statusCode === 403) return "denied";
  return "failure";
}

function resolveActionName(
  cfg: AuditableRouteConfig | undefined,
  method: string,
): AuditEventName {
  if (cfg?.action) return cfg.action;
  const byMethod =
    cfg?.actionByMethod?.[method as "POST" | "PUT" | "PATCH" | "DELETE"];
  if (byMethod) return byMethod;
  const derived = deriveAction(cfg?.resourceType ?? null, method);
  if (derived) return derived;
  const unknown = fallbackUnknownAction(method);
  logger.warn(
    {
      method,
      resourceType: cfg?.resourceType ?? null,
      fallbackAction: unknown,
    },
    "audit: no action resolved for mutating route; using fallback. Add an entry to AUDITABLE_ROUTES.",
  );
  return unknown;
}

function fallbackUnknownAction(method: string): AuditEventName {
  switch (method) {
    case "POST":
      return "unknown.created";
    case "PUT":
    case "PATCH":
      return "unknown.updated";
    case "DELETE":
      return "unknown.deleted";
    default:
      return "unknown.created";
  }
}

/**
 * Pull a created resource's id from a typical create-response body. Handles
 * both the bare `{ id }` shape and the `{ data: { id } }` envelope used by
 * some Archestra routes.
 */
function extractCreatedResourceId(parsed: unknown): string | null {
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.id === "string") return obj.id;
  const link = obj.link;
  if (link && typeof link === "object" && !Array.isArray(link)) {
    const nested = (link as Record<string, unknown>).id;
    if (typeof nested === "string") return nested;
  }
  const data = obj.data;
  if (data && typeof data === "object" && !Array.isArray(data)) {
    const nested = (data as Record<string, unknown>).id;
    if (typeof nested === "string") return nested;
  }
  return null;
}

/**
 * High-volume or non-administrative `/api/*` surfaces excluded from org audit
 * (per product direction: MCP session proxy traffic and chat/browser streams
 * stay out of the org audit log; dedicated surfaces cover them).
 *
 * `exact` entries match the concrete URL precisely; `prefix` entries match any
 * concrete URL that starts with the value.  Use `exact` when a route and its
 * siblings share a common prefix that must NOT be excluded — the canonical
 * example is `/api/chat` (the streaming endpoint) vs `/api/chatops/*` (Slack/
 * Teams admin routes that ARE audited).
 *
 * `route` entries match the fastify route PATTERN (`request.routeOptions.url`)
 * exactly.  Use `route` for read-only/UI sub-routes shaped `/api/x/:id/suffix`
 * where a variable id sits before a static suffix — a concrete-URL prefix would
 * over-match the audited parent (`/api/apps/:appId`), and `exact` can't match a
 * varying id.
 */
type AuditDenylistEntry = {
  kind: "prefix" | "exact" | "route";
  value: string;
  /** Route patterns under a `prefix` entry that are audited after all. */
  exceptRoutes?: readonly string[];
};

const AUDIT_DENYLIST: readonly AuditDenylistEntry[] = [
  { kind: "prefix", value: "/api/auth/" },
  { kind: "prefix", value: "/api/health" },
  { kind: "prefix", value: "/api/ready" },
  { kind: "prefix", value: "/api/mcp/" },
  // Exact match: /api/chat is the single long-running chat stream endpoint.
  // Prefix would also silence /api/chatops/* (channel bindings, Slack/Teams
  // config, discovery refresh) which are explicitly registered for audit.
  { kind: "exact", value: "/api/chat" },
  // Prefix match to block high-volume chat surface sub-routes like conversations/messages.
  { kind: "prefix", value: "/api/chat/" },
  { kind: "prefix", value: "/api/browser-stream/" },
  { kind: "prefix", value: "/api/secrets/check-connectivity" },
  // GitHub skill read-only POSTs: discover/preview fetch remote repo data but
  // do not mutate org state — exclude them to avoid false-positive audit noise.
  { kind: "exact", value: "/api/skills/github/discover" },
  { kind: "exact", value: "/api/skills/github/preview" },
  // Parses a suite and answers what it holds: it only reads.
  { kind: "exact", value: "/api/openappa/policy-tests/inspect" },
  // The MCP registry list is a read sent as a POST body (its ranked ids can
  // outgrow a URL); it changes nothing.
  { kind: "exact", value: "/api/internal_mcp_catalog/registry/search" },
  { kind: "exact", value: "/api/internal_mcp_catalog/registry/search/ids" },
  // Read-only embedding/reranker connection tests: probe the provider but mutate
  // no org state. Auditing them recorded a misleading "Success" outcome on failed
  // probes (they return HTTP 200 with `{ success: false }`).
  {
    kind: "exact",
    value: "/api/organization/knowledge-settings/test-embedding",
  },
  {
    kind: "exact",
    value: "/api/organization/knowledge-settings/test-reranker",
  },

  // Per-user UI state / onboarding — personal preference, not an access change
  // (userOnboardingSeenItemsTable / projectPinsTable / appPinsTable /
  // agentPinsTable are
  // audited:false in AUDIT_DECISIONS).
  { kind: "prefix", value: "/api/onboarding" },
  { kind: "route", value: "/api/agents/:id/pin" },
  { kind: "route", value: "/api/apps/:appId/pin" },
  { kind: "route", value: "/api/apps/external/:mcpServerId/pin" },
  { kind: "route", value: "/api/mcp_server/:id/alert-mutes/:kind" },
  {
    kind: "route",
    value: "/api/internal_mcp_catalog/:id/alert-mutes/:kind",
  },
  // Deliberately-unaudited resource families (audited:false in AUDIT_DECISIONS):
  // ephemeral connection-setup render tickets (installer secrets), incoming-email
  // subscription config, oauth grant runtime (tokens are runtime state).
  { kind: "prefix", value: "/api/connection-setups" },
  // A setup code only lets the MCP bridge setup dialog find the sign-in that
  // its command starts; the approval itself is audited.
  { kind: "exact", value: "/api/desktop-devices/setup-codes" },
  // A connect run only lets the Connect page follow the connect that its
  // click starts; the approval itself is audited.
  { kind: "exact", value: "/api/client-connections/runs" },
  { kind: "prefix", value: "/api/incoming-email" },
  { kind: "exact", value: "/api/oauth/initiate" },
  { kind: "exact", value: "/api/oauth/callback" },
  // Device-authorization handshakes (github/microsoft/openai) — write better-auth
  // account/session material (audited:false); the /poll endpoints are high-volume.
  { kind: "prefix", value: "/api/github-copilot-auth/" },
  { kind: "prefix", value: "/api/microsoft-365-copilot-auth/" },
  { kind: "prefix", value: "/api/openai-codex-auth/" },
  // Ephemeral Telegram link code (the account-binding /link IS audited).
  { kind: "exact", value: "/api/chatops/telegram/link-code" },
  // High-volume / best-effort artifact surfaces.
  { kind: "prefix", value: "/api/skill-sandbox/artifacts" },
  // Read-only probes / navigational / suggestion routes — mutate no org state.
  {
    kind: "exact",
    value: "/api/internal_mcp_catalog/validate-deployment-yaml",
  },
  { kind: "route", value: "/api/mcp_server/:id/inspect" },
  { kind: "route", value: "/api/connectors/:id/test" },
  // Children of the now-audited /api/projects/:id that change nothing on the
  // project row: a pin is per-user state (projectPinsTable is audited:false),
  // and instructions are file content (filesTable is audited:false). These two
  // replace the blanket `/api/projects` prefix exclusion that stood while the
  // family was unaudited — without them they would inherit project.updated /
  // project.deleted by walk-up and log an empty diff.
  { kind: "route", value: "/api/projects/:id/pin" },
  { kind: "route", value: "/api/projects/:id/instructions" },
  // Rooms are not audited (audited:false in AUDIT_DECISIONS).
  { kind: "route", value: "/api/rooms" },
  { kind: "route", value: "/api/rooms/:roomId" },
  { kind: "route", value: "/api/rooms/:roomId/messages" },
  { kind: "route", value: "/api/rooms/:roomId/messages/:seq/close" },
  { kind: "route", value: "/api/rooms/:roomId/files" },
  // Dreamer is not audited (audited:false in AUDIT_DECISIONS), except the
  // repository access: it decides whose repositories the GitHub App reads.
  {
    kind: "prefix",
    value: "/api/dreamer/",
    exceptRoutes: ["/api/dreamer/settings/repo-access"],
  },
  { kind: "route", value: "/api/apps/:appId/diagnostics" },
  // Read-only: prices a recompute without changing anything.
  { kind: "route", value: "/api/llm-models/:id/cost-backfill/preview" },
  { kind: "route", value: "/api/apps/:appId/screenshot" },
  { kind: "route", value: "/api/apps/:appId/open-in-chat" },
  { kind: "route", value: "/api/apps/external/:mcpServerId/open-in-chat" },
  {
    kind: "route",
    value: "/api/schedule-triggers/:id/runs/:runId/conversation",
  },
];

function isDenylisted(url: string, routePattern: string | undefined): boolean {
  return AUDIT_DENYLIST.some((entry) => {
    switch (entry.kind) {
      case "exact":
        return url === entry.value;
      case "prefix":
        return (
          url.startsWith(entry.value) &&
          !(routePattern && entry.exceptRoutes?.includes(routePattern))
        );
      case "route":
        return routePattern === entry.value;
      default:
        return false;
    }
  });
}

function shouldSkip(
  method: string,
  url: string,
  routePattern: string | undefined,
  user: unknown,
): boolean {
  if (!AUDIT_METHODS.has(method)) return true;
  const path = stripQueryString(url);
  if (!path.startsWith("/api/")) return true;
  if (isDenylisted(path, routePattern)) return true;
  if (!user) return true;
  return false;
}

async function resolveAuditedResourceId(
  request: {
    params: unknown;
    organizationId?: string;
    user?: { id: string };
  },
  cfg: AuditableRouteConfig,
): Promise<string | null> {
  if (cfg.resourceIdSource === "organizationContext") {
    return request.organizationId ?? null;
  }

  if (cfg.resourceIdSource === "currentUser") {
    return request.user?.id ?? null;
  }

  if (cfg.resourceIdSource === "currentUserPersonalToken") {
    if (!request.user?.id || !request.organizationId) return null;
    const token = await UserTokenModel.findByUserAndOrg(
      request.user.id,
      request.organizationId,
    );
    return token?.id ?? null;
  }

  const params = request.params as Record<string, unknown> | undefined;
  if (!params) return null;
  const primary = cfg.resourceIdParam ?? "id";
  const v = params[primary];
  if (typeof v === "string") return v;
  // If the route explicitly names a non-default param (e.g. `agentId`,
  // `roleId`), do NOT silently fall back to `params.id` — nested routes like
  // `/api/agents/:agentId/tools/:id` would otherwise record the *child* id
  // under the parent resource's resourceType.
  if (cfg.resourceIdParam) return null;
  const fallback = params.id;
  return typeof fallback === "string" ? fallback : null;
}

/**
 * Strip the query string from a request URL.
 *
 * The audit log persists `httpPath` in long-lived storage and exposes it via
 * the admin `ilike` search filter, so query parameters must not be recorded:
 * a misconfigured caller may pass secrets such as `?token=…` or `?key=…`,
 * which would otherwise become permanently searchable admin-readable data.
 *
 * Returns the path-only portion. Falls back to a literal `?`-split when the
 * URL constructor cannot parse the input (defensive — `request.url` from
 * Fastify is always a well-formed path-and-query string in practice).
 */
function stripQueryString(url: string): string {
  try {
    return new URL(url, "http://x").pathname;
  } catch {
    const q = url.indexOf("?");
    return q === -1 ? url : url.slice(0, q);
  }
}

async function resolveAfterState(params: {
  method: string;
  action: AuditEventName;
  id: string | null;
  organizationId: string;
  cfg: AuditableRouteConfig | undefined;
  routeParams?: Record<string, unknown>;
}): Promise<Record<string, unknown> | null> {
  const { method, action, id, organizationId, cfg, routeParams } = params;

  // A genuine resource deletion has no post-state. But a DELETE registered with
  // a non-delete action (e.g. removing one delegation → agent.updated) leaves
  // the resource alive, so its after-state must be captured — otherwise the row
  // renders as a full teardown instead of the child-level diff.
  //
  // `.purged` (permanent deletion) is a teardown too — the row is physically
  // gone, so the fetch could only ever return null. Short-circuit rather than
  // issue a query against an id we just destroyed.
  if (
    method === "DELETE" &&
    (action.endsWith(".deleted") || action.endsWith(".purged"))
  )
    return null;
  if (!cfg?.fetchById || !id) return null;

  return cfg.fetchById(id, organizationId, routeParams).catch((err) => {
    logger.error({ err }, "audit: fetchById (post) failed");
    return null;
  });
}
