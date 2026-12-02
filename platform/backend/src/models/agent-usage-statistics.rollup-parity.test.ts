import type { StatisticsTimeFrame } from "@archestra/shared";
import { sql } from "drizzle-orm";
import db, { schema } from "@/database";
import { llmUsageRollup } from "@/services/llm-usage-rollup";
import { describe, expect, test } from "@/test";
import type { AgentUsageDimension } from "@/types";
import AgentUsageStatisticsModel from "./agent-usage-statistics";
import LlmUsageRollupModel from "./llm-usage-rollup";

/**
 * Agent usage reads the same numbers whether its hours come from raw
 * interactions and tool calls or from the session and tool-call rollups:
 * before anything is rolled (all raw), once every hour is rolled, while the
 * rollups are only filled in for recent hours (the state right after the
 * migration that added them), and once the backfill has filled in the rest.
 */
describe("agent usage over the hourly rollups", () => {
  test("every grouping matches its raw-row result", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeAgent,
    makeApp,
    makeOAuthClient,
    makeInteraction,
  }) => {
    const org = await makeOrganization();
    const elsewhere = await makeOrganization();
    const alice = await makeUser({ name: "Alice" });
    const bob = await makeUser({ name: "Bob" });
    for (const user of [alice, bob]) await makeMember(user.id, org.id);
    const built = await makeAgent({
      organizationId: org.id,
      agentType: "agent",
    });
    const proxy = await makeAgent({
      organizationId: org.id,
      agentType: "llm_proxy",
    });
    const gateway = await makeAgent({
      organizationId: org.id,
      agentType: "mcp_gateway",
    });
    const foreign = await makeAgent({
      organizationId: elsewhere.id,
      agentType: "llm_proxy",
    });
    const app = await makeApp({ organizationId: org.id });
    const client = await makeOAuthClient({ name: "Claude Code" });

    const now = Date.now();
    const at = (hours: number) => new Date(now - hours * 3600_000);
    const requests: {
      agent: { id: string };
      user: { id: string };
      hoursAgo: number;
      session: string;
      externalAgentId?: string;
      source?: "api" | "chat";
    }[] = [
      // A session over several hours and days.
      { agent: built, user: alice, hoursAgo: 70.4, session: "long" },
      { agent: built, user: alice, hoursAgo: 70.3, session: "long" },
      { agent: built, user: bob, hoursAgo: 30, session: "long" },
      // A client's session within one hour.
      ...[6.1, 6.05].map((hoursAgo) => ({
        agent: proxy,
        user: bob,
        hoursAgo,
        session: "client",
        externalAgentId: "claude-code",
        source: "api" as const,
      })),
      // Starts before a 24h window, so that window counts it at 23h, by Bob.
      { agent: built, user: alice, hoursAgo: 25, session: "straddles" },
      { agent: built, user: bob, hoursAgo: 23, session: "straddles" },
      // Two agents in one session and hour, and an earlier request of the
      // same session id in another organization, which does not count.
      { agent: foreign, user: bob, hoursAgo: 2.3, session: "shared" },
      { agent: proxy, user: bob, hoursAgo: 2.2, session: "shared" },
      { agent: built, user: alice, hoursAgo: 2.15, session: "shared" },
      // Too recent to be rolled: always read raw.
      { agent: built, user: alice, hoursAgo: 0.05, session: "recent" },
    ];
    const made: { id: string }[] = [];
    for (const request of requests)
      made.push(
        await makeInteraction(request.agent.id, {
          createdAt: at(request.hoursAgo),
          userId: request.user.id,
          sessionId: request.session,
          externalAgentId: request.externalAgentId,
          source: request.source,
        }),
      );
    // Two first requests at the same instant: the lower id counts.
    const tie = at(12);
    const tied: { id: string; userId: string | null }[] = [];
    for (const user of [alice, bob])
      tied.push(
        await makeInteraction(built.id, {
          createdAt: tie,
          userId: user.id,
          sessionId: "tie",
        }),
      );
    const tieWinner = tied.reduce((a, b) => (a.id < b.id ? a : b)).userId;

    const call = (
      values: Partial<typeof schema.mcpToolCallsTable.$inferInsert>,
    ) =>
      db
        .insert(schema.mcpToolCallsTable)
        .values({ mcpServerName: "github", method: "tools/call", ...values })
        .returning()
        .then(([row]) => row);
    // Older than every interaction: rolling starts from it.
    await call({ agentId: built.id, userId: alice.id, createdAt: at(75) });
    await call({
      agentId: built.id,
      userId: alice.id,
      runId: "run-1",
      createdAt: at(50),
    });
    const gatewayCalls: { id: string }[] = [];
    for (const hoursAgo of [20.4, 20.1, 3])
      gatewayCalls.push(
        await call({
          agentId: gateway.id,
          userId: hoursAgo === 3 ? bob.id : alice.id,
          source: "api",
          authMethod: "oauth",
          oauthClientId: client.clientId,
          createdAt: at(hoursAgo),
        }),
      );
    await call({
      agentId: gateway.id,
      userId: bob.id,
      source: null,
      authMethod: "oauth",
      oauthClientId: client.clientId,
      createdAt: at(26),
    });
    await call({
      ownerType: "app",
      appId: app.id,
      agentId: built.id,
      userId: bob.id,
      createdAt: at(10),
    });
    // Not counted: another organization's call, and other methods.
    await call({ agentId: foreign.id, userId: bob.id, createdAt: at(10) });
    await call({
      agentId: built.id,
      userId: bob.id,
      method: "tools/list",
      createdAt: at(10),
    });
    // Too recent to be rolled: always read raw.
    await call({
      agentId: gateway.id,
      userId: bob.id,
      source: "api",
      oauthClientId: client.clientId,
      createdAt: at(0.05),
    });

    const timeframes: StatisticsTimeFrame[] = [
      "24h",
      "7d",
      "30d",
      `custom:${at(71).toISOString()}_${at(5.5).toISOString()}`,
    ];
    const read = () =>
      Promise.all(
        timeframes.map((timeframe) =>
          readEveryGrouping({
            timeframe,
            organizationId: org.id,
            userId: alice.id,
          }),
        ),
      );

    const raw = await read();
    expect(raw[2].byDay.totals).toMatchObject({ sessions: 6, toolCalls: 8 });
    // Each session counts once, for whoever sent its first in-range request
    // in this organization: in 24h, "straddles" is Bob's (23h), "shared" is
    // Bob's (2.2h; the earlier request is another organization's), "client"
    // is Bob's, "recent" Alice's, and "tie" goes to the lower request id.
    const bySender = async (timeframe: StatisticsTimeFrame) => {
      const usage = await AgentUsageStatisticsModel.getUsage({
        timeframe,
        organizationId: org.id,
        groupBy: ["userId"],
      });
      return Object.fromEntries(
        usage.data
          .filter((row) => row.sessions > 0)
          .map((row) => [row.userId, row.sessions]),
      );
    };
    const expected24h = { [alice.id]: 1, [bob.id]: 3 };
    if (tieWinner) expected24h[tieWinner] += 1;
    expect(await bySender("24h")).toEqual(expected24h);
    const kinds = await AgentUsageStatisticsModel.getUsage({
      timeframe: "30d",
      organizationId: org.id,
      groupBy: ["kind"],
    });
    expect(
      Object.fromEntries(kinds.data.map((row) => [row.kind, row.toolCalls])),
    ).toEqual({ agent: 3, client: 5 });

    await drain();
    const rolled = await rolledRows();
    expect(rolled.sessions).toBeGreaterThan(0);
    // Every organization's calls, but only `tools/call` and rolled hours.
    expect(rolled.toolCalls).toBe(8);
    expect(
      (await LlmUsageRollupModel.window("30d"))?.served?.agentUsage,
    ).not.toBeNull();
    expect(await read()).toEqual(raw);
    expect(await bySender("24h")).toEqual(expected24h);

    // Changes to rolled hours are read from raw rows until recomputed. Moving
    // a call and a request by a millisecond marks their hours and keeps every
    // number.
    const straddles = made[requests.findIndex((r) => r.hoursAgo === 23)];
    await db.execute(sql`
      UPDATE ${schema.mcpToolCallsTable} SET created_at = created_at + interval '1 millisecond'
      WHERE id = ${gatewayCalls[0].id}`);
    await db.execute(sql`
      UPDATE ${schema.interactionsTable} SET created_at = created_at + interval '1 millisecond'
      WHERE id = ${straddles.id}`);
    expect(await agentMarks()).toBe(2);
    expect(await read()).toEqual(raw);

    // An older version still running during the rollout clears the LLM
    // marks without recomputing agent usage rows, and rolls the last hours
    // without them.
    await db.delete(schema.llmUsageRollupDirtyTable);
    await db.execute(sql`
      UPDATE ${schema.llmUsageRollupStateTable}
      SET agent_usage_through = agent_usage_through - interval '3 hours'`);
    for (const rollup of [
      schema.llmSessionHourlyTable,
      schema.mcpToolCallHourlyTable,
    ])
      await db.execute(sql`
        DELETE FROM ${rollup}
        WHERE hour >= (SELECT agent_usage_through FROM ${schema.llmUsageRollupStateTable})`);
    expect(await read()).toEqual(raw);

    // As right after the migration: only hours from 30h ago have rows.
    await db.execute(sql`
      UPDATE ${schema.llmUsageRollupStateTable}
      SET agent_usage_from = date_trunc('hour', now()::timestamp - interval '30 hours')`);
    await db.execute(
      sql`DELETE FROM ${schema.llmSessionHourlyTable} WHERE hour < date_trunc('hour', now()::timestamp - interval '30 hours')`,
    );
    await db.execute(
      sql`DELETE FROM ${schema.mcpToolCallHourlyTable} WHERE hour < date_trunc('hour', now()::timestamp - interval '30 hours')`,
    );
    expect(await read()).toEqual(raw);

    await drain();
    expect(await rolledRows()).toEqual(rolled);
    expect(await agentMarks()).toBe(0);
    const [state] = await db.select().from(schema.llmUsageRollupStateTable);
    expect(state.agentUsageFrom).toEqual(hourStart(at(75)));
    expect(state.agentUsageThrough).toEqual(state.rolledThrough);
    expect(await read()).toEqual(raw);
  });
});

// =============================================================================
// Helpers
// =============================================================================

const GROUPINGS: AgentUsageDimension[][] = [
  ["day"],
  ["agent"],
  ["day", "agent", "kind"],
  ["day", "agent", "userId", "kind"],
  ["source", "kind"],
];

async function readEveryGrouping(params: {
  timeframe: StatisticsTimeFrame;
  organizationId: string;
  userId: string;
}) {
  const read = async (
    groupBy: AgentUsageDimension[],
    restrictToUserId?: string,
  ) => {
    const usage = await AgentUsageStatisticsModel.getUsage({
      timeframe: params.timeframe,
      organizationId: params.organizationId,
      groupBy,
      restrictToUserId,
    });
    // Rows that tie on the sort key may come in either order.
    const key = (row: object) => JSON.stringify(row);
    return {
      totals: usage.totals,
      data: [...usage.data].sort((a, b) => key(a).localeCompare(key(b))),
    };
  };
  const [byDay, ...others] = await Promise.all(
    GROUPINGS.map((groupBy) => read(groupBy)),
  );
  return {
    byDay,
    others,
    mine: await read(["day", "agent"], params.userId),
  };
}

/** Rows in the two agent usage rollups. */
async function rolledRows() {
  const { rows } = await db.execute<{ sessions: number; tool_calls: number }>(
    sql`SELECT (SELECT COUNT(*) FROM ${schema.llmSessionHourlyTable})::int AS sessions,
      (SELECT SUM(calls) FROM ${schema.mcpToolCallHourlyTable})::int AS tool_calls`,
  );
  return { sessions: rows[0].sessions, toolCalls: rows[0].tool_calls };
}

async function agentMarks() {
  return db.$count(schema.agentUsageRollupDirtyTable);
}

/** Run the rollup until nothing is left to do. */
async function drain() {
  for (let run = 0; run < 20; run++) {
    const result = await llmUsageRollup.run({
      timeBudgetMs: 60_000,
      throttleRatio: 0,
    });
    if (Object.values(result).every((count) => count === 0)) return;
  }
  throw new Error("rollup did not drain");
}

function hourStart(date: Date) {
  const hour = new Date(date);
  hour.setUTCMinutes(0, 0, 0);
  return hour;
}
