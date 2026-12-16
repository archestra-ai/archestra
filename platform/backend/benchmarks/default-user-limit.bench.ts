/**
 * Synthetic PGlite benchmark of the check a default user limit adds before
 * each LLM proxy request. Run the same file on base and patched revisions with
 * an otherwise idle machine, from platform/:
 * pnpm --dir backend benchmark:queries default-user-limit
 *
 * 50 members share an organization-wide default user limit with the default
 * calendar-month window. Each step adds calls of this month for every member,
 * then times one check for one member (median of 7 after a warm-up). The last
 * line times writing one call through InteractionModel.create.
 */
import { sql } from "drizzle-orm";
import db from "@/database";
import { createInteractionsIndexes } from "@/database/index-maintenance";
import EnvironmentDefaultUserLimitModel from "@/models/environment-default-user-limit";
import InteractionModel from "@/models/interaction";
import { LimitValidationService } from "@/models/limit";
import { expect, test } from "@/test";

const MEMBERS = 50;
const SAMPLES = 7;

test("default user limit check as a member's calls of the month grow", async ({
  makeAgent,
  makeMember,
  makeOrganization,
  makeUser,
}) => {
  const org = await makeOrganization();
  const agent = await makeAgent({ organizationId: org.id });
  const users = [];
  for (let index = 0; index < MEMBERS; index++) {
    const user = await makeUser();
    await makeMember(user.id, org.id);
    users.push(user);
  }
  const userIds = users.map((user) => user.id);
  await EnvironmentDefaultUserLimitModel.create({
    organizationId: org.id,
    environmentId: null,
    limitValue: 1_000_000,
    model: null,
    cleanupInterval: "calendar_month",
  });
  await createInteractionsIndexes({
    concurrently: false,
    client: {
      query: (text: string, values?: unknown[]) =>
        db.$client.query(text, values),
    },
  });
  // Last month: 2,000 calls per member.
  await insertCalls({
    agentId: agent.id,
    userIds,
    perUser: 2_000,
    from: sql`date_trunc('month', now()) - interval '1 month'`,
    to: sql`date_trunc('month', now())`,
  });

  let perUser = 0;
  for (const target of [1_000, 6_000, 12_000]) {
    await insertCalls({
      agentId: agent.id,
      userIds,
      perUser: target - perUser,
      from: sql`date_trunc('month', now())`,
      to: sql`now()`,
    });
    perUser = target;
    await db.execute(sql`ANALYZE`);

    const check = () =>
      LimitValidationService.checkLimitsBeforeRequest({
        agentId: agent.id,
        userId: users[0].id,
      });
    expect(await check()).toBeNull();
    const samples = [];
    for (let iteration = 0; iteration < SAMPLES; iteration++) {
      const start = performance.now();
      await check();
      samples.push(Number((performance.now() - start).toFixed(1)));
    }
    report({ measured: "check", callsThisMonthPerMember: target, samples });
  }

  const write = () =>
    InteractionModel.create({
      profileId: agent.id,
      userId: users[0].id,
      type: "openai:chatCompletions",
      model: "gpt-4o",
      request: { model: "gpt-4o", messages: [] },
      response: { choices: [] },
      inputTokens: 10,
      outputTokens: 5,
      cost: "0.001",
    } as Parameters<typeof InteractionModel.create>[0]);
  await write();
  const samples = [];
  for (let iteration = 0; iteration < SAMPLES * 3; iteration++) {
    const start = performance.now();
    await write();
    samples.push(Number((performance.now() - start).toFixed(1)));
  }
  report({ measured: "write one call", samples });
}, 900_000);

async function insertCalls(params: {
  agentId: string;
  userIds: string[];
  perUser: number;
  from: ReturnType<typeof sql>;
  to: ReturnType<typeof sql>;
}) {
  // Interleaved across members and spread over the range, in batches.
  const batch = 2_000;
  for (let offset = 0; offset < params.perUser; offset += batch) {
    const count = Math.min(batch, params.perUser - offset);
    await db.execute(sql`
      INSERT INTO interactions
        (profile_id, user_id, type, model, request, response, cost,
         input_tokens, output_tokens, created_at)
      SELECT ${params.agentId}::uuid, member, 'openai:chatCompletions',
        'gpt-4o', '{}'::jsonb, '{}'::jsonb, 0.001, 10, 5,
        ${params.from} + (${params.to} - ${params.from}) * random()
      FROM generate_series(1, ${count}) n,
        unnest(${sql.raw(`ARRAY[${params.userIds.map((id) => `'${id}'`).join(", ")}]::text[]`)}) member
    `);
  }
}

function report(row: { samples: number[] } & Record<string, unknown>) {
  const sorted = [...row.samples].sort((a, b) => a - b);
  process.stdout.write(
    `${JSON.stringify({
      ...row,
      medianMs: sorted[Math.floor(sorted.length / 2)],
      minMs: sorted[0],
      maxMs: sorted[sorted.length - 1],
    })}\n`,
  );
}
