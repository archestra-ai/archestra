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
    for (const request of requests)
      await makeInteraction(request.agent.id, {
        createdAt: at(request.hoursAgo),
        userId: request.user.id,
        sessionId: request.session,
        externalAgentId: request.externalAgentId,
        source: request.source,
      });
    // Two first requests at the same instant: the lower id counts.
    const tie = at(12);
    for (const user of [alice, bob])
      await makeInteraction(built.id, {
        createdAt: tie,
        userId: user.id,
        sessionId: "tie",
      });

    const call = (
      values: Partial<typeof schema.mcpToolCallsTable.$inferInsert>,
    ) =>
      db.insert(schema.mcpToolCallsTable).values({
        mcpServerName: "github",
        method: "tools/call",
        ...values,
      });
    // Older than every interaction: rolling starts from it.
    await call({ agentId: built.id, userId: alice.id, createdAt: at(75) });
    await call({
      agentId: built.id,
      userId: alice.id,
      runId: "run-1",
      createdAt: at(50),
    });
    for (const hoursAgo of [20.4, 20.1, 3])
      await call({
        agentId: gateway.id,
        userId: hoursAgo === 3 ? bob.id : alice.id,
        source: "api",
        authMethod: "oauth",
        oauthClientId: client.clientId,
        createdAt: at(hoursAgo),
      });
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

    await drain();
    const rolled = await rolledRows();
    expect(rolled.sessions).toBeGreaterThan(0);
    // Every organization's calls, but only `tools/call` and rolled hours.
    expect(rolled.toolCalls).toBe(8);
    expect((await LlmUsageRollupModel.window("30d"))?.served).toMatchObject({
      agentUsageFrom: expect.any(String),
    });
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
    const [state] = await db
      .select({ from: schema.llmUsageRollupStateTable.agentUsageFrom })
      .from(schema.llmUsageRollupStateTable);
    expect(state.from).toEqual(hourStart(at(75)));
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
