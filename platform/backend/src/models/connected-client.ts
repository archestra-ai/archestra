import { CLAUDE_CLIENT_ID } from "@archestra/shared";
import {
  connectAgentLabel,
  OAUTH_AGENTS,
} from "@archestra/shared/connection-setup";
import { clientForExternalAgentIds } from "@archestra/shared/interactions/client";
import {
  and,
  desc,
  eq,
  isNotNull,
  isNull,
  type SQL,
  type SQLWrapper,
  sql,
} from "drizzle-orm";
import db, { schema, type Transaction } from "@/database";
import { connectClientForOAuthClient } from "@/services/connected-client-oauth";
import {
  type AdoptionUse,
  type ConnectedClientId,
  type ConnectedClientRecord,
  type ConnectionSetupClientId,
  type ConnectionSetupResult,
  readConnectionSetupResult,
} from "@/types";

const setups = schema.connectionSetupsTable;

/**
 * Read-only views over data Archestra already keeps about connected clients.
 * A client counts as connected once its setup ticket is redeemed
 * (`consumedAt`) and until it is disconnected (`revokedAt`); tickets are
 * never purged, so they double as the history. A setup that the `archestra`
 * program took off its computer and kept to connect again is listed, as not
 * connected, until it is revoked.
 */
class ConnectedClientModel {
  /**
   * The user's redeemed, not revoked setups, one entry per client. A client
   * is connected while one of its setups is: its newest connected setup
   * carries the entry, with the machines it is connected on. A client whose
   * every setup the program reported as disconnected has `disconnectedAt`
   * and the machines it was disconnected on. Gateway sign-ins are merged in
   * by services/connected-client.ts.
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
        connectResult: setups.connectResult,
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
    for (const { consumedAt, deviceName, connectResult, ...row } of rows) {
      if (!consumedAt) continue;
      const result = readConnectionSetupResult(connectResult);
      const disconnected = Boolean(result?.disconnectedAt);
      let client = byClient.get(row.clientId);
      // The first connected setup takes over from newer disconnected ones.
      if (!client || (client.disconnectedAt && !disconnected)) {
        client = {
          ...row,
          name: connectAgentLabel(row.clientId) ?? row.clientId,
          connectedAt: consumedAt,
          lastConnectedAt: consumedAt,
          deviceNames: [],
          lastSeenAt: null,
          ...reportedResult(result),
        };
        byClient.set(row.clientId, client);
      }
      client.connectedAt = consumedAt;
      if (
        deviceName &&
        disconnected === Boolean(client.disconnectedAt) &&
        !client.deviceNames.includes(deviceName)
      ) {
        client.deviceNames.push(deviceName);
      }
    }

    return [...byClient.values()];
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

/**
 * What a client shows of its newest setup's stored result: the parts, the
 * sign-in with how to do it by hand while it is not done, and when the
 * program disconnected it. Nothing for a setup the program reported nothing
 * about.
 */
function reportedResult(
  result: ConnectionSetupResult | null,
): Pick<
  ConnectedClientRecord,
  "parts" | "signIn" | "reportedAt" | "disconnectedAt"
> {
  if (!result) return {};
  const { parts, signIn, signInHowTo, reportedAt, disconnectedAt } = result;
  return {
    ...(parts ? { parts } : {}),
    ...(signIn
      ? {
          signIn: {
            ...signIn,
            ...(signIn.state !== "done" && signInHowTo
              ? { howTo: signInHowTo }
              : {}),
          },
        }
      : {}),
    ...(reportedAt ? { reportedAt } : {}),
    ...(disconnectedAt ? { disconnectedAt } : {}),
  };
}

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
export function agentGatewayTraffic(
  calls: { notRun: SQL; source: SQLWrapper; authMethod: SQLWrapper } = {
    notRun: sql`${schema.mcpToolCallsTable.runId} IS NULL`,
    source: schema.mcpToolCallsTable.source,
    authMethod: schema.mcpToolCallsTable.authMethod,
  },
) {
  return sql`${calls.notRun}
    AND (${calls.source} = 'api'
      OR (${calls.source} IS NULL AND ${calls.authMethod} = 'oauth'))`;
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
