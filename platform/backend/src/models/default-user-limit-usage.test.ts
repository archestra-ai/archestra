import { PGlite } from "@electric-sql/pglite";
import { sql } from "drizzle-orm";
import db from "@/database";
import { expect, test, vi } from "@/test";
import EnvironmentDefaultUserLimitModel from "./environment-default-user-limit";
import LimitModel, { LimitValidationService } from "./limit";

test("the default user limit check reads no more calls when the user has made more of them", async ({
  makeAgent,
  makeMember,
  makeOrganization,
  makeUser,
}) => {
  const org = await makeOrganization();
  const user = await makeUser();
  await makeMember(user.id, org.id);
  const agent = await makeAgent({ organizationId: org.id });
  await EnvironmentDefaultUserLimitModel.create({
    organizationId: org.id,
    environmentId: null,
    limitValue: 1,
    model: null,
    cleanupInterval: "1m",
  });
  // 2,000 calls over the last 20 days, a quarter of them settled with a
  // billing receipt: $2 in all, over the $1 allowance.
  await db.execute(sql`
    INSERT INTO interactions
      (profile_id, user_id, type, model, request, response, cost,
       input_tokens, output_tokens, created_at)
    SELECT ${agent.id}::uuid, ${user.id}, 'openai:chatCompletions', 'gpt-4o',
      jsonb_build_object('ordinal', n), '{}'::jsonb, 0.001, 10, 5,
      now() - interval '1 hour' * (1 + n % 480)
    FROM generate_series(1, 2000) n
  `);
  await db.execute(sql`
    INSERT INTO interaction_billing
      (interaction_id, fingerprint, organization_id, user_id, billing_mode,
       created_at, usage)
    SELECT id, id::text, ${org.id}, user_id, 'metered', created_at,
      jsonb_build_object('mode', 'enforce', 'issues', '[]'::jsonb,
        'components', jsonb_build_array(jsonb_build_object(
          'model', 'gpt-4o', 'inputTokens', 10, 'outputTokens', 5,
          'cost', '0.001')))
    FROM interactions WHERE (request->>'ordinal')::int % 4 = 0
  `);

  const { result, statements } = await withStatements(() =>
    LimitValidationService.checkLimitsBeforeRequest({
      agentId: agent.id,
      userId: user.id,
    }),
  );

  expect(result?.[2]).toMatchObject({ source: "default_user" });
  expect(result?.[1]).toContain("$2.00");
  // The check must not re-read the user's calls of the period: their count
  // grows with every request until the period ends.
  expect(await callRowsRead(statements)).toBeLessThan(100);
});

test("a reset inside an hour counts only the calls after it", async ({
  makeAgent,
  makeMember,
  makeOrganization,
  makeUser,
}) => {
  const { org, user, agent } = await seed({
    makeAgent,
    makeMember,
    makeOrganization,
    makeUser,
  });
  await insertCall({
    agentId: agent.id,
    userId: user.id,
    cost: "5",
    ago: "50 minutes",
  });
  await insertCall({
    agentId: agent.id,
    userId: user.id,
    cost: "0.5",
    ago: "30 minutes",
  });
  await insertCall({
    agentId: agent.id,
    userId: user.id,
    cost: "0.25",
    ago: "0 minutes",
  });
  await db.execute(sql`
    INSERT INTO user_limit_usage_resets (organization_id, user_id, reset_at)
    VALUES (${org.id}, ${user.id}, now()::timestamp - interval '40 minutes')
  `);

  // Someone never reset still counts the whole window.
  const other = await makeUser();
  await makeMember(other.id, org.id);
  await insertCall({
    agentId: agent.id,
    userId: other.id,
    cost: "5",
    ago: "50 minutes",
  });

  expect(await spendOf(org.id, user.id)).toBe(0.75);
  expect(await spendOf(org.id, other.id)).toBe(5);
  const blocked = await LimitValidationService.checkLimitsBeforeRequest({
    agentId: agent.id,
    userId: user.id,
  });
  expect(blocked).toBeNull();
});

test("calls from before the totals started are read from the calls", async ({
  makeAgent,
  makeMember,
  makeOrganization,
  makeUser,
}) => {
  const { org, user, agent } = await seed({
    makeAgent,
    makeMember,
    makeOrganization,
    makeUser,
  });
  await insertCall({
    agentId: agent.id,
    userId: user.id,
    cost: "1",
    ago: "3 days",
  });
  await insertCall({
    agentId: agent.id,
    userId: user.id,
    cost: "0.5",
    ago: "0 minutes",
  });
  // As on a database upgraded during this hour: no totals for earlier calls.
  await db.execute(sql`DELETE FROM default_user_limit_interaction_usage`);
  await db.execute(sql`
    INSERT INTO default_user_limit_usage_state (id, counted_from)
    VALUES (1, date_trunc('hour', now()::timestamp) + interval '1 hour')
  `);

  expect(await spendOf(org.id, user.id)).toBe(1.5);
});

test("a deleted call no longer counts", async ({
  makeAgent,
  makeMember,
  makeOrganization,
  makeUser,
}) => {
  const { org, user, agent } = await seed({
    makeAgent,
    makeMember,
    makeOrganization,
    makeUser,
  });
  await insertCall({
    agentId: agent.id,
    userId: user.id,
    cost: "1",
    ago: "2 days",
  });
  const id = await insertCall({
    agentId: agent.id,
    userId: user.id,
    cost: "2",
    ago: "1 day",
  });
  expect(await spendOf(org.id, user.id)).toBe(3);

  await db.execute(sql`DELETE FROM interactions WHERE id = ${id}`);

  expect(await spendOf(org.id, user.id)).toBe(1);
});

test("a call counts through its receipt while the receipt is enforced", async ({
  makeAgent,
  makeMember,
  makeOrganization,
  makeUser,
}) => {
  const { org, user, agent } = await seed({
    makeAgent,
    makeMember,
    makeOrganization,
    makeUser,
  });
  const id = await insertCall({
    agentId: agent.id,
    userId: user.id,
    cost: "2",
    ago: "1 day",
  });
  await db.execute(sql`
    INSERT INTO interaction_billing
      (interaction_id, fingerprint, organization_id, user_id, billing_mode,
       created_at, usage)
    SELECT id, id::text, ${org.id}, user_id, 'metered', created_at,
      jsonb_build_object('mode', 'enforce', 'issues', '[]'::jsonb,
        'components', jsonb_build_array(jsonb_build_object(
          'model', 'gpt-4o', 'inputTokens', 10, 'outputTokens', 5,
          'cost', '0.5')))
    FROM interactions WHERE id = ${id}
  `);
  expect(await spendOf(org.id, user.id)).toBe(0.5);

  await db.execute(sql`
    UPDATE interaction_billing SET usage = jsonb_set(usage, '{mode}', '"shadow"')
    WHERE interaction_id = ${id}
  `);
  expect(await spendOf(org.id, user.id)).toBe(2);

  await db.execute(sql`
    UPDATE interaction_billing SET usage = jsonb_set(usage, '{mode}', '"enforce"')
    WHERE interaction_id = ${id}
  `);
  expect(await spendOf(org.id, user.id)).toBe(0.5);
});

test("pruning drops only the totals of hours older than any window", async ({
  makeAgent,
  makeMember,
  makeOrganization,
  makeUser,
}) => {
  const { org, user, agent } = await seed({
    makeAgent,
    makeMember,
    makeOrganization,
    makeUser,
  });
  await insertCall({
    agentId: agent.id,
    userId: user.id,
    cost: "1",
    ago: "1 day",
  });
  await db.execute(sql`
    INSERT INTO default_user_limit_interaction_usage (user_id, hour, cost)
    VALUES (${user.id}, date_trunc('hour', now()::timestamp) - interval '41 days', 7)
  `);

  await LimitModel.pruneDefaultUserLimitUsage();

  const left = await db.execute<{ cost: string }>(sql`
    SELECT cost::text FROM default_user_limit_interaction_usage
    WHERE user_id = ${user.id}
  `);
  expect(left.rows.map((row) => Number(row.cost))).toEqual([1]);
  expect(await spendOf(org.id, user.id)).toBe(1);
});

async function seed(fixtures: {
  makeAgent: (overrides: { organizationId: string }) => Promise<{ id: string }>;
  makeMember: (userId: string, organizationId: string) => Promise<unknown>;
  makeOrganization: () => Promise<{ id: string }>;
  makeUser: () => Promise<{ id: string }>;
}) {
  const org = await fixtures.makeOrganization();
  const user = await fixtures.makeUser();
  await fixtures.makeMember(user.id, org.id);
  const agent = await fixtures.makeAgent({ organizationId: org.id });
  await EnvironmentDefaultUserLimitModel.create({
    organizationId: org.id,
    environmentId: null,
    limitValue: 1,
    model: null,
    cleanupInterval: "1m",
  });
  return { org, user, agent };
}

async function insertCall(params: {
  agentId: string;
  userId: string;
  cost: string;
  ago: string;
}): Promise<string> {
  const result = await db.execute<{ id: string }>(sql`
    INSERT INTO interactions
      (profile_id, user_id, type, model, request, response, cost,
       input_tokens, output_tokens, created_at)
    VALUES (${params.agentId}::uuid, ${params.userId}, 'openai:chatCompletions',
      'gpt-4o', '{}'::jsonb, '{}'::jsonb, ${params.cost}::numeric, 10, 5,
      now()::timestamp - ${params.ago}::interval)
    RETURNING id
  `);
  return result.rows[0].id;
}

/** The user's spend toward a default user limit with a one-month window. */
async function spendOf(organizationId: string, userId: string) {
  const usage = await LimitModel.getDefaultUserLimitUsageByUser({
    organizationId,
    models: null,
    cleanupInterval: "1m",
  });
  return usage.get(userId)?.cost ?? 0;
}

type Statement = { text: string; params: unknown[] };

async function withStatements<T>(run: () => Promise<T>) {
  const statements: Statement[] = [];
  const prototype = PGlite.prototype as unknown as {
    query: (...args: unknown[]) => Promise<unknown>;
  };
  const query = prototype.query;
  const spy = vi.spyOn(prototype, "query").mockImplementation(function (
    this: unknown,
    ...args: unknown[]
  ) {
    statements.push({
      text: String(args[0]),
      params: (args[1] as unknown[] | undefined) ?? [],
    });
    return Reflect.apply(query, this, args);
  });
  try {
    return { result: await run(), statements };
  } finally {
    spy.mockRestore();
  }
}

/** Rows of `interactions` and `interaction_billing` the statements scanned. */
async function callRowsRead(statements: Statement[]): Promise<number> {
  const client = (db as unknown as { $client: PGlite }).$client;
  let rows = 0;
  for (const { text, params } of statements) {
    if (!/^\s*(select|with)\b/i.test(text)) continue;
    if (!/"?interaction(s|_billing)"?/.test(text)) continue;
    const explained = await client.query<{ "QUERY PLAN": unknown }>(
      `EXPLAIN (ANALYZE, FORMAT JSON) ${text}`,
      params,
    );
    const plan = explained.rows[0]?.["QUERY PLAN"];
    rows += scannedRows(
      (Array.isArray(plan) ? plan[0] : JSON.parse(String(plan))[0]).Plan,
    );
  }
  return rows;
}

type PlanNode = {
  "Relation Name"?: string;
  "Actual Rows"?: number;
  "Actual Loops"?: number;
  "Rows Removed by Filter"?: number;
  Plans?: PlanNode[];
};

function scannedRows(node: PlanNode): number {
  const own =
    node["Relation Name"] === "interactions" ||
    node["Relation Name"] === "interaction_billing"
      ? ((node["Actual Rows"] ?? 0) + (node["Rows Removed by Filter"] ?? 0)) *
        (node["Actual Loops"] ?? 1)
      : 0;
  return (node.Plans ?? []).reduce(
    (sum, child) => sum + scannedRows(child),
    own,
  );
}
