import { CLAUDE_CLIENT_ID, type CursorQuery } from "@archestra/shared";
import {
  connectAgentLabel,
  INSTALLER_CLIENT_LABELS,
  OAUTH_AGENTS,
} from "@archestra/shared/connection-setup";
import { clientForExternalAgentIds } from "@archestra/shared/interactions/client";
import { and, desc, eq, isNotNull, isNull, type SQL, sql } from "drizzle-orm";
import db, { schema, type Transaction } from "@/database";
import {
  type CursorPaginatedResult,
  createCursorPaginatedResult,
  decodeCursor,
} from "@/database/utils/pagination";
import {
  connectClientForOAuthClient,
  connectClientForOAuthClientSql,
} from "@/services/connected-client-oauth";
import type {
  AdoptionUse,
  ConnectedClientId,
  ConnectedClientRecord,
  ConnectionEvent,
  ConnectionEventAction,
  ConnectionSetupClientId,
  ConnectionSetupPlatform,
} from "@/types";

const setups = schema.connectionSetupsTable;

/**
 * Read-only views over data Archestra already keeps about connected clients.
 * A client counts as connected once its setup ticket is redeemed
 * (`consumedAt`) and until it is disconnected (`revokedAt`); tickets are
 * never purged, so they double as the history.
 */
class ConnectedClientModel {
  /**
   * The user's redeemed, not revoked setups, one entry per client. Gateway
   * sign-ins are merged in by services/connected-client.ts.
   */
  static async listRedeemedForUser(params: {
    organizationId: string;
    userId: string;
  }): Promise<ConnectedClientRecord[]> {
    const rows = await db
      .select({
        clientId: setups.clientId,
        platform: setups.platform,
        mcpGatewayId: setups.mcpGatewayId,
        llmProxyId: setups.llmProxyId,
        consumedAt: setups.consumedAt,
        deviceName: setups.deviceName,
      })
      .from(setups)
      .where(
        and(
          eq(setups.organizationId, params.organizationId),
          eq(setups.userId, params.userId),
          isNotNull(setups.consumedAt),
          isNull(setups.revokedAt),
        ),
      )
      .orderBy(desc(setups.consumedAt));

    // Newest first, so the first row per client carries its current setup.
    const byClient = new Map<ConnectedClientId, ConnectedClientRecord>();
    for (const { consumedAt, deviceName, ...row } of rows) {
      if (!consumedAt) continue;
      let client = byClient.get(row.clientId);
      if (client) {
        client.connectedAt = consumedAt;
      } else {
        client = {
          ...row,
          name: connectAgentLabel(row.clientId) ?? row.clientId,
          connectedAt: consumedAt,
          lastConnectedAt: consumedAt,
          deviceNames: [],
          lastSeenAt: null,
        };
        byClient.set(row.clientId, client);
      }
      if (deviceName && !client.deviceNames.includes(deviceName)) {
        client.deviceNames.push(deviceName);
      }
    }

    return [...byClient.values()];
  }

  /**
   * The organization's connection events, newest first: a "connected" event
   * each time a setup was redeemed, and a "disconnected" event each time a
   * user's client was disconnected (one event per disconnect, however many
   * setups it stamped). Agents known only from their gateway sign-in keep
   * no setup, and disconnecting one deletes the sign-in, so their disconnect
   * and the connect it ended come from the audit log's disconnect entry and
   * last as long as it is retained. Keyset-paginated on (time, event id).
   */
  static async listEvents(params: {
    organizationId: string;
    pagination: CursorQuery;
    userId?: string;
    action?: ConnectionEventAction;
    startDate?: string;
    endDate?: string;
  }): Promise<CursorPaginatedResult<ConnectionEvent>> {
    const { organizationId, pagination } = params;
    const users = schema.usersTable;
    const audit = schema.auditLogsTable;
    // Audit times are timestamptz; the rest hold UTC wall time.
    const auditAt = sql`(${audit.occurredAt} AT TIME ZONE 'UTC')`;
    const conditions = [
      params.userId ? sql`e.user_id = ${params.userId}` : undefined,
      params.action ? sql`e.action = ${params.action}` : undefined,
      params.startDate
        ? sql`e.occurred_at >= ${params.startDate}::timestamp`
        : undefined,
      params.endDate
        ? sql`e.occurred_at <= ${params.endDate}::timestamp`
        : undefined,
    ];
    const position = decodeCursor(pagination.cursor);
    if (position && !Number.isNaN(new Date(position.value).getTime())) {
      conditions.push(
        sql`(e.occurred_at, e.id) < (${position.value}::timestamp, ${position.id})`,
      );
    }
    const where = conditions.filter((c) => c !== undefined);

    // Timestamps are millisecond-truncated so a cursor taken from a JS Date
    // compares equal to the row it came from.
    const { rows } = await db.execute<ConnectionEventRow>(sql`
      WITH e AS (
        SELECT
          'c:' || ${setups.id}::text AS id,
          'connected' AS action,
          date_trunc('milliseconds', ${setups.consumedAt}) AS occurred_at,
          ${setups.userId} AS user_id,
          ${setups.clientId} AS client_id,
          ${setups.platform} AS platform,
          ${setups.deviceName} AS device_name,
          ${setups.mcpGatewayId} AS setup_gateway_id,
          ${setups.llmProxyId} AS llm_proxy_id,
          ${setups.includeSkills} AS include_skills,
          ${setups.id} AS setup_id,
          NULL::text AS actor_user_id,
          NULL::text AS oauth_client_id,
          NULL::text AS oauth_client_name,
          NULL::text[] AS redirect_uris,
          NULL::text AS signed_in_client_id,
          NULL::timestamp AS connected_until
        FROM ${setups}
        WHERE ${setups.organizationId} = ${organizationId}
          AND ${setups.consumedAt} IS NOT NULL
        UNION ALL
        SELECT
          'd:' || min(${setups.id}::text),
          'disconnected',
          date_trunc('milliseconds', ${setups.revokedAt}),
          ${setups.userId},
          ${setups.clientId},
          NULL,
          NULL,
          NULL,
          NULL,
          false,
          NULL,
          ${setups.revokedByUserId},
          NULL,
          NULL,
          NULL,
          NULL,
          NULL
        FROM ${setups}
        WHERE ${setups.organizationId} = ${organizationId}
          AND ${setups.revokedAt} IS NOT NULL
        GROUP BY ${setups.userId}, ${setups.clientId}, ${setups.revokedAt},
          ${setups.revokedByUserId}
        UNION ALL
        -- Agents set up by hand show up when they first sign in to the
        -- gateway with OAuth, under the name they registered.
        SELECT
          'o:' || k.id,
          'connected',
          date_trunc('milliseconds', k.created_at),
          k.user_id,
          NULL,
          NULL,
          NULL,
          -- A sign-in names no gateway: looked up below, for the page only.
          NULL,
          NULL,
          false,
          NULL,
          NULL,
          c.client_id,
          c.name,
          c.redirect_uris,
          NULL,
          NULL
        FROM ${schema.oauthConsentsTable} k
        JOIN ${schema.oauthClientsTable} c ON c.client_id = k.client_id
        WHERE k.user_id IN (
          SELECT ${schema.membersTable.userId} FROM ${schema.membersTable}
          WHERE ${schema.membersTable.organizationId} = ${organizationId})
        UNION ALL
        -- Disconnecting a sign-in-only agent deletes its sign-in above and
        -- revokes no setup; the audit entry and its snapshot of the client
        -- keep both the disconnect and the connect it ended.
        SELECT
          'a:' || x.action || ':' || ${audit.id}::text,
          x.action,
          date_trunc('milliseconds', x.occurred_at),
          ${audit.resourceId},
          NULL,
          NULL,
          NULL,
          NULL,
          NULL,
          false,
          NULL,
          CASE WHEN x.action = 'disconnected' THEN ${audit.actorId} END,
          NULL,
          ${audit.before}->>'name',
          NULL,
          ${audit.before}->>'clientId',
          CASE WHEN x.action = 'connected' THEN ${auditAt} END
        FROM ${audit}
        CROSS JOIN LATERAL (VALUES
          ('disconnected', ${auditAt}),
          ('connected',
            (${audit.before}->>'connectedAt')::timestamptz AT TIME ZONE 'UTC')
        ) AS x(action, occurred_at)
        WHERE ${audit.organizationId} = ${organizationId}
          AND ${audit.action} = 'connectedClient.disconnected'
          AND ${audit.outcome} = 'success'
          AND x.occurred_at IS NOT NULL
          -- Only sign-in-only agents: a snapshot with setup details is a
          -- setup disconnect, logged from the setups it revoked.
          AND ${audit.before}->>'platform' IS NULL
          AND ${audit.before}->>'mcpGatewayId' IS NULL
          AND ${audit.before}->>'llmProxyId' IS NULL
      ),
      page AS (
        SELECT e.*, u.name AS user_name, u.email AS user_email
        FROM e
        JOIN ${users} u ON u.id = e.user_id
        ${where.length > 0 ? sql`WHERE ${sql.join(where, sql` AND `)}` : sql``}
        ORDER BY e.occurred_at DESC, e.id DESC
        LIMIT ${pagination.limit + 1}
      )
      -- Lookups run for the page's events only, not the whole log.
      SELECT
        page.*,
        g.id AS mcp_gateway_id,
        g.name AS mcp_gateway_name,
        p.name AS llm_proxy_name,
        (SELECT count(*)::int FROM ${schema.connectionSetupSkillsTable} cs
          WHERE cs.connection_setup_id = page.setup_id) AS skill_count,
        actor.name AS actor_name,
        actor.email AS actor_email
      FROM page
      LEFT JOIN LATERAL (
        SELECT COALESCE(
          page.setup_gateway_id,
          -- The first gateway a signed-in agent called.
          CASE WHEN page.oauth_client_id IS NOT NULL THEN (
            SELECT t.agent_id FROM ${schema.mcpToolCallsTable} t
            WHERE t.user_id = page.user_id
              AND t.oauth_client_id = page.oauth_client_id
            ORDER BY t.created_at LIMIT 1) END,
          -- For one known only from its audit entry: the first it called
          -- while connected.
          CASE WHEN page.connected_until IS NOT NULL THEN (
            SELECT t.agent_id FROM ${schema.mcpToolCallsTable} t
            JOIN ${schema.oauthClientsTable} c ON c.client_id = t.oauth_client_id
            WHERE t.user_id = page.user_id
              AND t.created_at BETWEEN page.occurred_at AND page.connected_until
              -- The same agent: its known Connect id, or for one nobody
              -- listed, the very OAuth client it signed in with.
              AND (${connectClientForOAuthClientSql({
                clientId: sql`c.client_id`,
                name: sql`c.name`,
                redirectUris: sql`c.redirect_uris`,
              })} = page.signed_in_client_id
                OR 'oauth:' || c.client_id = page.signed_in_client_id)
            ORDER BY t.created_at LIMIT 1) END
        ) AS id
      ) gw ON true
      LEFT JOIN ${schema.agentsTable} g ON g.id = gw.id
      LEFT JOIN ${schema.agentsTable} p ON p.id = page.llm_proxy_id
      LEFT JOIN ${users} actor ON actor.id = page.actor_user_id
      ORDER BY page.occurred_at DESC, page.id DESC
    `);

    const events = rows.map((row): ConnectionEvent => ({
      id: row.id,
      action: row.action,
      occurredAt: toUtcDate(row.occurred_at),
      userId: row.user_id,
      userName: row.user_name,
      userEmail: row.user_email,
      ...(row.oauth_client_id
        ? {
            via: "oauthSignIn" as const,
            ...renameIdentity(
              oauthAgentIdentity({
                user_id: row.user_id,
                oauth_client_id: row.oauth_client_id,
                name: row.oauth_client_name,
                redirect_uris: row.redirect_uris,
              }),
            ),
          }
        : row.signed_in_client_id
          ? {
              via: "oauthSignIn" as const,
              ...signedInAgent(row.signed_in_client_id, row.oauth_client_name),
            }
          : {
              via: "setup" as const,
              clientId: row.client_id,
              agentName: row.client_id
                ? INSTALLER_CLIENT_LABELS[row.client_id]
                : "Unknown agent",
            }),
      platform: row.platform,
      deviceName: row.device_name,
      mcpGateway:
        row.mcp_gateway_id && row.mcp_gateway_name
          ? { id: row.mcp_gateway_id, name: row.mcp_gateway_name }
          : null,
      llmProxy: row.llm_proxy_id
        ? {
            id: row.llm_proxy_id,
            name: row.llm_proxy_name ?? "Deleted proxy",
          }
        : null,
      includeSkills: row.include_skills,
      skillCount: row.skill_count ?? 0,
      // Only an admin acting on someone else's client is worth naming.
      disconnectedBy:
        row.actor_user_id && row.actor_user_id !== row.user_id
          ? {
              id: row.actor_user_id,
              name: row.actor_name ?? row.actor_email ?? "Deleted user",
            }
          : null,
    }));
    return createCursorPaginatedResult(events, pagination, (event) => ({
      value: event.occurredAt.toISOString(),
      id: event.id,
    }));
  }

  /**
   * When each of one member's agents was last seen in the window: the newest
   * gateway call and the newest LLM proxy call per agent, counting the same
   * traffic the Usage page counts for that member's clients.
   * The Connect page needs only these times, so this reads the member's own
   * rows of the window by index instead of building the adoption report.
   */
  static async getLastSeenForUser(params: {
    organizationId: string;
    userId: string;
    window: AdoptionWindow;
  }): Promise<{ agent: AdoptionUse["agent"]; lastSeenAt: Date }[]> {
    const { organizationId, userId } = params;
    const interactions = schema.interactionsTable;
    const toolCalls = schema.mcpToolCallsTable;
    const keys = schema.virtualApiKeysTable;
    const agents = schema.agentsTable;
    const inWindow = (column: SQL) =>
      sql`${column} BETWEEN ${timestampSql(params.window.since)} AND ${timestampSql(params.window.until)}`;
    const llmTraffic = sql`(${interactions.source} = 'api' OR ${interactions.source} IS NULL)
      AND ${interactions.runId} IS NULL
      AND ${inWindow(sql`${interactions.createdAt}`)}`;
    // Agent lookups are correlated subqueries, so each probes the primary key
    // for one group rather than hashing every agent of the organization.
    const orgOfAgent = (id: SQL) =>
      sql`(SELECT a.organization_id FROM ${agents} a WHERE a.id = ${id})`;
    // Only members have agents.
    const isMember = sql`EXISTS (SELECT 1 FROM ${schema.membersTable} m
      WHERE m.organization_id = ${organizationId} AND m.user_id = ${userId})`;

    const { rows } = await db.execute<
      OAuthAgentRow & {
        kind: "gateway" | "llm";
        agent: string | null;
        last_seen_at: Date | string;
      }
    >(sql`
      WITH gateway AS MATERIALIZED (
        SELECT ${toolCalls.oauthClientId} AS oauth_client_id,
          ${toolCalls.agentId} AS via_id,
          max(${toolCalls.createdAt}) AS last_seen_at
        FROM ${toolCalls}
        WHERE ${toolCalls.userId} = ${userId}
          AND ${inWindow(sql`${toolCalls.createdAt}`)}
          AND ${agentGatewayTraffic()}
        GROUP BY 1, 2
      ),
      -- Calls are the member's when a passthrough key they authored was sent,
      -- or when they sent the call with no key or one nobody authors, as
      -- coalesce(key author, user) attributes them. Two
      -- disjoint branches, so each can read its own index.
      llm AS MATERIALIZED (
        SELECT x.agent, x.via_id, max(x.created_at) AS last_seen_at
        FROM (
          SELECT ${interactions.externalAgentId} AS agent,
            ${interactions.profileId} AS via_id,
            ${interactions.createdAt} AS created_at
          FROM ${interactions}
          WHERE ${interactions.userId} = ${userId}
            AND NOT EXISTS (
              SELECT 1 FROM ${keys} k
              WHERE k.id = ${interactions.passthroughVirtualKeyId}
                AND k.author_id IS NOT NULL)
            AND ${llmTraffic}
          UNION ALL
          SELECT ${interactions.externalAgentId},
            ${interactions.profileId},
            ${interactions.createdAt}
          FROM ${interactions}
          WHERE ${interactions.passthroughVirtualKeyId} IN (
              SELECT k.id FROM ${keys} k WHERE k.author_id = ${userId})
            AND ${llmTraffic}
        ) x
        GROUP BY 1, 2
      )
      SELECT 'gateway' AS kind, g.oauth_client_id, c.name, c.redirect_uris,
        ${userId} AS user_id, NULL AS agent, g.last_seen_at
      FROM gateway g
      LEFT JOIN ${schema.oauthClientsTable} c ON c.client_id = g.oauth_client_id
      WHERE ${isMember}
        AND ${orgOfAgent(sql`g.via_id`)} = ${organizationId}
      UNION ALL
      SELECT 'llm', NULL, NULL, NULL, ${userId}, l.agent, l.last_seen_at
      FROM llm l
      WHERE ${isMember}
        AND (l.via_id IS NULL OR ${orgOfAgent(sql`l.via_id`)} = ${organizationId})
        AND (l.agent IS NULL
          OR ${orgOfAgent(archestraAgentId(sql`l.agent`))} IS DISTINCT FROM ${organizationId})
    `);
    return rows.map((row) => ({
      agent:
        row.kind === "llm"
          ? llmAgentIdentity(row.agent)
          : row.oauth_client_id
            ? oauthAgentIdentity(row)
            : GENERIC_AGENT,
      lastSeenAt: toUtcDate(row.last_seen_at),
    }));
  }

  /**
   * Mark the user's redeemed setups for one client as disconnected, so the
   * client drops out of both lists. Returns the stamped setups' skill share
   * link ids (for revocation) and how many setups changed.
   */
  static async revokeForUser(params: {
    organizationId: string;
    userId: string;
    clientId: ConnectionSetupClientId;
    revokedByUserId: string;
    tx: Transaction;
  }): Promise<{ count: number; skillShareLinkIds: string[] }> {
    const rows = await params.tx
      .update(setups)
      .set({ revokedAt: new Date(), revokedByUserId: params.revokedByUserId })
      .where(
        and(
          eq(setups.organizationId, params.organizationId),
          eq(setups.userId, params.userId),
          eq(setups.clientId, params.clientId),
          isNotNull(setups.consumedAt),
          isNull(setups.revokedAt),
        ),
      )
      .returning({ skillShareLinkId: setups.skillShareLinkId });
    return {
      count: rows.length,
      skillShareLinkIds: rows.flatMap((r) =>
        r.skillShareLinkId ? [r.skillShareLinkId] : [],
      ),
    };
  }
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** The span adoption reads traffic over, start and end included. */
interface AdoptionWindow {
  since: Date;
  until: Date;
}

/** The last `days` days up to `now`. */
export function lastDays(days: number, now = new Date()): AdoptionWindow {
  return { since: new Date(now.getTime() - days * DAY_MS), until: now };
}

/** Raw timestamps hold UTC wall time; an ISO string cast drops its zone. */
function timestampSql(date: Date): SQL {
  return sql`${date.toISOString()}::timestamp`;
}

/**
 * Gateway calls a member's own agent made: anything sent over the HTTP
 * gateway except the built-in chat's loopback client and agent runs. Rows
 * from before the gateway recorded the sender count only when signed in with
 * OAuth, the one way outside agents could be told apart then.
 */
export function agentGatewayTraffic() {
  const toolCalls = schema.mcpToolCallsTable;
  return sql`${toolCalls.runId} IS NULL
    AND (${toolCalls.source} = 'api'
      OR (${toolCalls.source} IS NULL AND ${toolCalls.authMethod} = 'oauth'))`;
}

/**
 * The Archestra agent id an LLM call's external agent names, as a uuid for a
 * primary-key probe, or null when it names none: built-in callers name an
 * Archestra agent (`<agentId>` or `<agentId>:<agentId>`) as the external
 * agent. Only the canonical lowercase form of an id is one.
 */
function archestraAgentId(agent: SQL): SQL {
  return sql`CASE WHEN split_part(${agent}, ':', 1)
      ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    THEN split_part(${agent}, ':', 1)::uuid END`;
}

/** Gateway calls on a pasted token: the agent didn't say what it is. */
export const UNKNOWN_AGENT = { clientId: null, name: "Unknown agent" };

/**
 * Best effort ends here: an agent that sent nothing we can name is the
 * Connect page's "Generic client".
 */
const GENERIC_AGENT = { clientId: "generic", name: "Generic client" };

/** An OAuth client as the adoption queries read it. */
interface OAuthAgentRow extends Record<string, unknown> {
  user_id: string;
  oauth_client_id: string | null;
  name: string | null;
  redirect_uris: string[] | null;
}

/**
 * Which agent an OAuth client is: the Connect client it verifiably belongs to,
 * else whatever name it registered under (the UI matches that to an icon).
 */
export function oauthAgentIdentity(row: OAuthAgentRow): {
  clientId: string | null;
  name: string;
} {
  const connectClient = connectClientForOAuthClient({
    clientId: row.oauth_client_id ?? "",
    name: row.name,
    redirectUris: row.redirect_uris ?? [],
  });
  if (connectClient) {
    return { clientId: connectClient, name: OAUTH_AGENTS[connectClient].label };
  }
  const name = row.name?.trim();
  return name ? { clientId: null, name } : GENERIC_AGENT;
}

/**
 * A sign-in-only agent read from its audit entry: a known agent by its
 * Connect page name, any other by the name its snapshot kept.
 */
function signedInAgent(
  clientId: string,
  snapshotName: string | null,
): { clientId: string | null; agentName: string } {
  const label = connectAgentLabel(clientId);
  return label
    ? { clientId, agentName: label }
    : { clientId: null, agentName: snapshotName ?? "Unknown agent" };
}

/**
 * Which agent an LLM proxy call came from, best effort, by its
 * `external_agent_id`: a client family the proxy recognises, a Claude client
 * it couldn't tell apart, or the generic client when nothing named it.
 */
export function llmAgentIdentity(agent: string | null): {
  clientId: string | null;
  name: string;
} {
  if (!agent) return GENERIC_AGENT;
  if (agent === CLAUDE_CLIENT_ID) return { clientId: null, name: "Claude" };
  const family = clientForExternalAgentIds([agent]);
  return family
    ? { clientId: family.filter, name: family.label }
    : { clientId: agent, name: agent };
}

/** A raw row of {@link ConnectedClientModel.listEvents}' query. */
interface ConnectionEventRow extends Record<string, unknown> {
  id: string;
  action: ConnectionEventAction;
  occurred_at: Date | string;
  user_id: string;
  user_name: string;
  user_email: string;
  client_id: ConnectionSetupClientId | null;
  platform: ConnectionSetupPlatform | null;
  device_name: string | null;
  mcp_gateway_id: string | null;
  mcp_gateway_name: string | null;
  llm_proxy_id: string | null;
  llm_proxy_name: string | null;
  include_skills: boolean;
  skill_count: number | null;
  actor_user_id: string | null;
  actor_name: string | null;
  actor_email: string | null;
  oauth_client_id: string | null;
  oauth_client_name: string | null;
  redirect_uris: string[] | null;
  /** Connect client of a sign-in-only agent read from its audit entry. */
  signed_in_client_id: ConnectedClientId | null;
}

function renameIdentity(identity: { clientId: string | null; name: string }) {
  return { clientId: identity.clientId, agentName: identity.name };
}

/**
 * A raw `timestamp without time zone` holds UTC wall time; read it as UTC
 * whether the driver hands back a string or a local-time Date.
 */
function toUtcDate(value: Date | string): Date {
  if (value instanceof Date) {
    return new Date(value.getTime() - value.getTimezoneOffset() * 60_000);
  }
  return new Date(`${value.replace(" ", "T")}Z`);
}

export default ConnectedClientModel;
