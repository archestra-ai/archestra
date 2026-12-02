import type { StatisticsTimeFrame } from "@archestra/shared";
import { and, eq, isNotNull, type SQL, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import db, { schema } from "@/database";
import { notDeleted } from "@/database/schemas/soft-deletable-table";
import type {
  AgentUsageDimension,
  AgentUsageKind,
  AgentUsageResponse,
  AgentUsageRow,
} from "@/types";
import {
  agentGatewayTraffic,
  llmAgentIdentity,
  oauthAgentIdentity,
  UNKNOWN_AGENT,
} from "./connected-client";
import { mcpToolCallBelongsToOrganization } from "./log-organization";
import StatisticsModel, { llmUsageAggregates, usageFacts } from "./statistics";

type Numbers = AgentUsageResponse["totals"];

/** A raw group of either query, before clients are named and merged. */
type Group = Numbers & {
  kind: string;
  day?: string;
  source?: string | null;
  userId?: string | null;
  userName?: string | null;
  agentId?: string | null;
  agentName?: string | null;
  /** LLM proxy: what the client called itself. */
  externalAgent?: string | null;
  /** MCP gateway: the OAuth client the caller signed in as. */
  oauthClientId?: string | null;
  oauthClientName?: string | null;
  redirectUris?: string[] | null;
  /** Which log the group was read from. */
  from: "llm" | "mcp";
};

// Inlined, not bound: a bound value would make the SELECT and GROUP BY
// expressions differ.
const UUID = sql.raw(
  "'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'",
);

/**
 * How much agents are used, as one set of rows over two kinds of agent:
 * those built in the app, and the clients members connect to it (Claude Code,
 * Cursor and the like). LLM requests come from the usage rollup and tool
 * calls from the tool-call log; a client is told apart and named the way
 * {@link ConnectedClientModel.getAdoption} does it.
 */
class AgentUsageStatisticsModel {
  static async getUsage(params: {
    timeframe: StatisticsTimeFrame;
    organizationId: string;
    groupBy: AgentUsageDimension[];
    /** Only this person's usage, for callers who may not see others'. */
    restrictToUserId?: string;
  }): Promise<AgentUsageResponse> {
    const dimensions = new Set(params.groupBy);
    const [llm, mcp, sessions] = await Promise.all([
      llmGroups(params, dimensions),
      toolCallGroups(params, dimensions),
      sessionGroups(params, dimensions),
    ]);

    const rows = new Map<string, AgentUsageRow>();
    const totals = noNumbers();
    for (const group of [...llm, ...mcp, ...sessions]) {
      if (group.kind !== "agent" && group.kind !== "client") continue;
      const kind: AgentUsageKind = group.kind;
      const row: AgentUsageRow = { ...noNumbers() };
      if (dimensions.has("day")) row.day = group.day;
      if (dimensions.has("kind") || dimensions.has("agent")) row.kind = kind;
      if (dimensions.has("agent")) {
        if (kind === "agent") {
          row.agentKey = `agent:${group.agentId}`;
          row.agentName = group.agentName ?? "Deleted agent";
          row.agentId = group.agentId ?? null;
          row.clientId = null;
        } else {
          const identity = clientIdentity(group);
          row.agentKey = `client:${identity.clientId ?? `name:${identity.name.toLowerCase()}`}`;
          row.agentName = identity.name;
          row.agentId = null;
          row.clientId = identity.clientId;
        }
      }
      if (dimensions.has("source"))
        // Every client call arrives over the API, so what tells its calls
        // apart is which door they came through.
        row.source =
          kind === "client"
            ? group.from === "llm"
              ? "llm_proxy"
              : "mcp_gateway"
            : (group.source ?? null);
      if (dimensions.has("userId")) {
        row.userId = group.userId ?? null;
        row.userName = group.userName ?? null;
      }
      const key = [
        row.day,
        row.kind,
        row.agentKey,
        row.source,
        row.userId,
      ].join("\u0000");
      const merged = rows.get(key) ?? row;
      for (const metric of METRICS) {
        merged[metric] += group[metric];
        totals[metric] += group[metric];
      }
      rows.set(key, merged);
    }

    return {
      data: [...rows.values()].sort(
        (a, b) =>
          (a.day ?? "").localeCompare(b.day ?? "") ||
          b.requests + b.toolCalls - (a.requests + a.toolCalls),
      ),
      totals,
    };
  }
}

export default AgentUsageStatisticsModel;

const METRICS = [
  "requests",
  "failedRequests",
  "toolCalls",
  "sessions",
  "totalTokens",
  "billedCost",
  "subscriptionCost",
] as const satisfies readonly (keyof Numbers)[];

function noNumbers(): Numbers {
  return {
    requests: 0,
    failedRequests: 0,
    toolCalls: 0,
    sessions: 0,
    totalTokens: 0,
    billedCost: 0,
    subscriptionCost: 0,
  };
}

function clientIdentity(group: Group): {
  clientId: string | null;
  name: string;
} {
  if (group.from === "llm")
    return llmAgentIdentity(group.externalAgent ?? null);
  // A pasted token sends nothing to name the client by.
  if (!group.oauthClientId) return UNKNOWN_AGENT;
  return oauthAgentIdentity({
    user_id: "",
    oauth_client_id: group.oauthClientId,
    name: group.oauthClientName ?? null,
    redirect_uris: group.redirectUris ?? null,
  });
}

function utcDay(column: SQL): SQL<string> {
  return sql<string>`to_char(date_trunc('day', ${column} at time zone 'UTC'), 'YYYY-MM-DD')`;
}

/** LLM requests, grouped no finer than the dimensions need. */
async function llmGroups(
  params: {
    timeframe: StatisticsTimeFrame;
    organizationId: string;
    restrictToUserId?: string;
  },
  dimensions: Set<AgentUsageDimension>,
): Promise<Group[]> {
  const i = await usageFacts(params.timeframe);
  const agents = schema.agentsTable;
  const keys = schema.virtualApiKeysTable;
  const users = schema.usersTable;
  // A built agent's requests are its own. Anything else through a proxy is a
  // client's when it came over the API and does not name one of the app's
  // own agents as the caller, which built-in callers do.
  const kind = sql<string>`CASE
    WHEN ${agents.agentType} = 'agent' THEN 'agent'
    WHEN (${i.source} = 'api' OR ${i.source} IS NULL)
      AND (${i.externalAgentId} IS NULL OR ${i.externalAgentId} !~ ${UUID}) THEN 'client'
    ELSE 'other' END`;
  const isAgent = sql`${agents.agentType} = 'agent'`;
  // A passthrough key belongs to whoever made it; the user header is a hint.
  const userId = sql<string | null>`COALESCE(${keys.authorId}, ${i.userId})`;
  const selected: Record<string, SQL> = { kind };
  if (dimensions.has("day")) selected.day = utcDay(sql`${i.hour}`);
  if (dimensions.has("source")) selected.source = sql`${i.source}`;
  if (dimensions.has("agent")) {
    selected.agentId = sql`CASE WHEN ${isAgent} THEN ${agents.id}::text END`;
    selected.agentName = sql`CASE WHEN ${isAgent} THEN ${agents.name} END`;
    selected.externalAgent = sql`CASE WHEN ${isAgent} THEN NULL ELSE ${i.externalAgentId} END`;
  }
  if (dimensions.has("userId")) {
    selected.userId = userId;
    selected.userName = sql`${users.name}`;
  }
  const aggregates = llmUsageAggregates(i, false);
  let query = db
    .select({
      ...selected,
      requests: aggregates.requests,
      failedRequests: aggregates.failedRequests,
      totalTokens: aggregates.totalTokens,
      billedCost: aggregates.billedCost,
      subscriptionCost: aggregates.subscriptionCost,
    })
    .from(i)
    .innerJoin(agents, eq(agents.id, i.profileId))
    .$dynamic();
  const byUser = dimensions.has("userId");
  if (byUser || params.restrictToUserId)
    query = query.leftJoin(keys, eq(keys.id, i.passthroughVirtualKeyId));
  if (byUser) query = query.leftJoin(users, eq(users.id, userId));
  const rows = await query
    .where(
      and(
        eq(agents.organizationId, params.organizationId),
        sql`(NOT ${isAgent} OR ${notDeleted(agents)})`,
        params.restrictToUserId
          ? eq(userId, params.restrictToUserId)
          : undefined,
      ),
    )
    .groupBy(...Object.values(selected));
  return rows.map((row) => ({
    ...(row as Partial<Group>),
    kind: String((row as Partial<Group>).kind),
    from: "llm",
    requests: Number(row.requests) || 0,
    failedRequests: Number(row.failedRequests) || 0,
    toolCalls: 0,
    sessions: 0,
    totalTokens: Number(row.totalTokens) || 0,
    billedCost: Number(row.billedCost) || 0,
    subscriptionCost: Number(row.subscriptionCost) || 0,
  }));
}

/**
 * Sessions, each counted once: in the group its first LLM request of the
 * range belongs to. Counting a session wherever it shows up would count it
 * again for every day, source or person it touches, and the groups would no
 * longer add up to the total.
 */
async function sessionGroups(
  params: {
    timeframe: StatisticsTimeFrame;
    organizationId: string;
    restrictToUserId?: string;
  },
  dimensions: Set<AgentUsageDimension>,
): Promise<Group[]> {
  const requests = schema.interactionsTable;
  const agents = schema.agentsTable;
  const keys = schema.virtualApiKeysTable;
  const users = schema.usersTable;
  // When each session started, then that one request per session. A range
  // holds many requests per session; hash-aggregating the narrow
  // (session, time) pairs and probing the session index for the first row is
  // far cheaper than sorting every wide row in the range for DISTINCT ON.
  const startAgents = alias(agents, "session_start_agent");
  const started = db
    .select({
      sessionId: requests.sessionId,
      startedAt: sql<Date>`min(${requests.createdAt})`.as("started_at"),
    })
    .from(requests)
    .innerJoin(startAgents, eq(startAgents.id, requests.profileId))
    .where(
      and(
        eq(startAgents.organizationId, params.organizationId),
        isNotNull(requests.sessionId),
        ...StatisticsModel.timeframeConditions(params.timeframe),
      ),
    )
    .groupBy(requests.sessionId)
    .as("session_start");
  const firstRequests = alias(requests, "first_request_row");
  const firstAgents = alias(agents, "first_request_agent");
  const first = db
    .select({
      createdAt: firstRequests.createdAt,
      profileId: firstRequests.profileId,
      source: firstRequests.source,
      externalAgentId: firstRequests.externalAgentId,
      userId: firstRequests.userId,
      passthroughVirtualKeyId: firstRequests.passthroughVirtualKeyId,
    })
    .from(firstRequests)
    .innerJoin(firstAgents, eq(firstAgents.id, firstRequests.profileId))
    .where(
      and(
        eq(firstRequests.sessionId, started.sessionId),
        eq(firstRequests.createdAt, started.startedAt),
        eq(firstAgents.organizationId, params.organizationId),
      ),
    )
    .limit(1)
    .as("first_request");

  // The same reading of kind, agent and person as `llmGroups`.
  const isAgent = sql`${agents.agentType} = 'agent'`;
  const kind = sql<string>`CASE
    WHEN ${isAgent} THEN 'agent'
    WHEN (${first.source} = 'api' OR ${first.source} IS NULL)
      AND (${first.externalAgentId} IS NULL OR ${first.externalAgentId} !~ ${UUID}) THEN 'client'
    ELSE 'other' END`;
  const userId = sql<
    string | null
  >`COALESCE(${keys.authorId}, ${first.userId})`;
  const selected: Record<string, SQL> = { kind };
  if (dimensions.has("day")) selected.day = utcDay(sql`${first.createdAt}`);
  if (dimensions.has("source")) selected.source = sql`${first.source}`;
  if (dimensions.has("agent")) {
    selected.agentId = sql`CASE WHEN ${isAgent} THEN ${agents.id}::text END`;
    selected.agentName = sql`CASE WHEN ${isAgent} THEN ${agents.name} END`;
    selected.externalAgent = sql`CASE WHEN ${isAgent} THEN NULL ELSE ${first.externalAgentId} END`;
  }
  if (dimensions.has("userId")) {
    selected.userId = userId;
    selected.userName = sql`${users.name}`;
  }
  let query = db
    .select({ ...selected, sessions: sql<number>`CAST(COUNT(*) AS INTEGER)` })
    .from(started)
    .innerJoinLateral(first, sql`true`)
    .innerJoin(agents, eq(agents.id, first.profileId))
    .$dynamic();
  const byUser = dimensions.has("userId");
  if (byUser || params.restrictToUserId)
    query = query.leftJoin(keys, eq(keys.id, first.passthroughVirtualKeyId));
  if (byUser) query = query.leftJoin(users, eq(users.id, userId));
  const rows = await query
    .where(
      and(
        sql`(NOT ${isAgent} OR ${notDeleted(agents)})`,
        params.restrictToUserId
          ? eq(userId, params.restrictToUserId)
          : undefined,
      ),
    )
    .groupBy(...Object.values(selected));
  return rows.map((row) => ({
    ...(row as Partial<Group>),
    kind: String((row as Partial<Group>).kind),
    from: "llm",
    ...noNumbers(),
    sessions: Number(row.sessions) || 0,
  }));
}

/** MCP tool calls, grouped no finer than the dimensions need. */
async function toolCallGroups(
  params: {
    timeframe: StatisticsTimeFrame;
    organizationId: string;
    restrictToUserId?: string;
  },
  dimensions: Set<AgentUsageDimension>,
): Promise<Group[]> {
  const calls = schema.mcpToolCallsTable;
  const agents = schema.agentsTable;
  const clients = schema.oauthClientsTable;
  const users = schema.usersTable;
  const isAgent = sql`${agents.agentType} = 'agent'`;
  const kind = sql<string>`CASE
    WHEN ${isAgent} THEN 'agent'
    WHEN ${agentGatewayTraffic()} THEN 'client'
    ELSE 'other' END`;
  const selected: Record<string, SQL> = { kind };
  if (dimensions.has("day")) selected.day = utcDay(sql`${calls.createdAt}`);
  if (dimensions.has("source")) selected.source = sql`${calls.source}`;
  if (dimensions.has("agent")) {
    selected.agentId = sql`CASE WHEN ${isAgent} THEN ${agents.id}::text END`;
    selected.agentName = sql`CASE WHEN ${isAgent} THEN ${agents.name} END`;
    selected.oauthClientId = sql`CASE WHEN ${isAgent} THEN NULL ELSE ${calls.oauthClientId} END`;
    selected.oauthClientName = sql`CASE WHEN ${isAgent} THEN NULL ELSE ${clients.name} END`;
    selected.redirectUris = sql`CASE WHEN ${isAgent} THEN NULL ELSE ${clients.redirectUris} END`;
  }
  if (dimensions.has("userId")) {
    selected.userId = sql`${calls.userId}`;
    selected.userName = sql`${users.name}`;
  }
  let query = db
    .select({
      ...selected,
      toolCalls: sql<number>`CAST(COUNT(*) AS INTEGER)`,
    })
    .from(calls)
    .innerJoin(agents, eq(agents.id, calls.agentId))
    .$dynamic();
  if (dimensions.has("agent"))
    query = query.leftJoin(clients, eq(clients.clientId, calls.oauthClientId));
  if (dimensions.has("userId"))
    query = query.leftJoin(users, eq(users.id, calls.userId));
  const rows = await query
    .where(
      and(
        mcpToolCallBelongsToOrganization(params.organizationId),
        eq(agents.organizationId, params.organizationId),
        eq(calls.method, "tools/call"),
        params.restrictToUserId
          ? eq(calls.userId, params.restrictToUserId)
          : undefined,
        ...StatisticsModel.timeframeConditions(
          params.timeframe,
          calls.createdAt,
        ),
      ),
    )
    .groupBy(...Object.values(selected));
  return rows.map((row) => ({
    ...(row as Partial<Group>),
    kind: String((row as Partial<Group>).kind),
    from: "mcp",
    ...noNumbers(),
    toolCalls: Number(row.toolCalls) || 0,
  }));
}
