import OpenAI from "openai";
import { vi } from "vitest";
import { ModelPoolModel } from "@/models";
import ModelPoolUsageModel from "@/models/model-pool-usage";
import { describe, expect, test } from "@/test";
import { setupTestCacheManager } from "@/test/cache-manager";
import { ApiError } from "@/types";
import {
  type ModelPoolCaller,
  type ModelPoolPlan,
  openThroughModelPool,
  orderPoolMembers,
  type PlannedMember,
  planModelPool,
  type UpstreamAttempt,
  withMemberHealth,
} from "./model-pool-failover";
import type { MemberTransport } from "./model-pool-transport";

setupTestCacheManager();

describe("orderPoolMembers", () => {
  const member = (id: string, priority: number, weight = 1) => ({
    id,
    priority,
    weight,
  });

  test("tries lower priorities first", () => {
    expect(
      orderPoolMembers({
        members: [member("b", 2), member("a", 1), member("c", 3)],
        benchedUntil: new Map(),
      }),
    ).toEqual(["a", "b", "c"]);
  });

  test("AC-W1: weights 1:2:7 split first picks within the lab's bounds", () => {
    const counts = { a: 0, b: 0, c: 0 };
    const draws = 2000;
    for (let i = 0; i < draws; i++) {
      const [first] = orderPoolMembers({
        members: [member("a", 1, 1), member("b", 1, 2), member("c", 1, 7)],
        benchedUntil: new Map(),
        seed: `session-${i}`,
      });
      counts[first as keyof typeof counts]++;
    }
    const expected = { a: 0.1, b: 0.2, c: 0.7 };
    let chiSquare = 0;
    for (const id of ["a", "b", "c"] as const) {
      const want = expected[id] * draws;
      chiSquare += (counts[id] - want) ** 2 / want;
      expect(Math.abs(counts[id] / draws - expected[id])).toBeLessThan(0.05);
    }
    // df = 2, p = 0.01
    expect(chiSquare).toBeLessThan(9.21);
  });

  test("keeps one session on one member", () => {
    const members = [member("a", 1), member("b", 1), member("c", 1)];
    const first = orderPoolMembers({
      members,
      benchedUntil: new Map(),
      seed: "s1",
    });
    for (let i = 0; i < 5; i++) {
      expect(
        orderPoolMembers({ members, benchedUntil: new Map(), seed: "s1" }),
      ).toEqual(first);
    }
  });

  test("puts benched members last, soonest back first", () => {
    expect(
      orderPoolMembers({
        members: [member("a", 1), member("b", 1), member("c", 2)],
        benchedUntil: new Map([
          ["a", 2000],
          ["b", 1000],
        ]),
      }),
    ).toEqual(["c", "b", "a"]);
  });
});

describe("planModelPool", () => {
  test("pool grants never share personal members, including cached plans and explicit selections", async ({
    makeOrganization,
    makeUser,
    makeLlmProviderApiKey,
  }) => {
    const org = await makeOrganization();
    const owner = await makeUser();
    const other = await makeUser();
    const personal = await makeLlmProviderApiKey(org.id, null, {
      provider: "github-copilot",
      userId: owner.id,
    });
    const shared = await makeLlmProviderApiKey(org.id, null, {
      provider: "openai",
    });
    const pool = await ModelPoolModel.create({
      organizationId: org.id,
      input: {
        name: "subscription-pool",
        members: [
          member(personal.id, "gpt-4.1", 1),
          member(shared.id, "gpt-4.1", 2),
        ],
      },
    });
    const plan = (userId?: string) =>
      planModelPool({
        organizationId: org.id,
        name: pool.name,
        inbound: "openai-chat",
        caller: {
          userId,
          providerApiKeyIds: [shared.id],
          modelPoolIds: [pool.id],
        },
      });
    expect(
      (await plan(owner.id))?.members.map((m) => m.providerApiKeyId),
    ).toEqual([personal.id, shared.id]);
    expect(
      (await plan(other.id))?.members.map((m) => m.providerApiKeyId),
    ).toEqual([shared.id]);
    expect((await plan())?.members.map((m) => m.providerApiKeyId)).toEqual([
      shared.id,
    ]);
    await ModelPoolModel.update({
      organizationId: org.id,
      id: pool.id,
      input: { name: pool.name, members: [member(personal.id, "gpt-4.1", 1)] },
    });
    for (const bypass of [
      {},
      { poolId: pool.id },
      { grantedPoolId: pool.id },
    ]) {
      await expect(
        planModelPool({
          organizationId: org.id,
          name: pool.name,
          inbound: "openai-chat",
          caller: { providerApiKeyIds: [], modelPoolIds: [pool.id] },
          ...bypass,
        }),
      ).rejects.toMatchObject({ statusCode: 403 });
    }
  });

  test("plans every member of the pool with that name, across providers", async ({
    makeOrganization,
    makeLlmProviderApiKey,
  }) => {
    const org = await makeOrganization();
    const zai = await makeLlmProviderApiKey(org.id, null, {
      provider: "zhipuai",
    });
    const bedrock = await makeLlmProviderApiKey(org.id, null, {
      provider: "bedrock",
    });
    const pool = await ModelPoolModel.create({
      organizationId: org.id,
      input: {
        name: "glm-5",
        members: [
          member(zai.id, "glm-5", 1),
          member(bedrock.id, "zai.glm-5", 2),
        ],
      },
    });

    const plan = await planModelPool({
      organizationId: org.id,
      name: "glm-5",
      inbound: "openai-chat",
      caller: { providerApiKeyIds: [zai.id] },
    });
    expect(plan).toEqual({
      poolId: pool.id,
      poolName: "glm-5",
      routingStrategy: "weighted",
      members: [
        expect.objectContaining({
          providerApiKeyId: zai.id,
          provider: "zhipuai",
          modelId: "glm-5",
        }),
        expect.objectContaining({
          providerApiKeyId: bedrock.id,
          provider: "bedrock",
          modelId: "zai.glm-5",
        }),
      ],
    });
    await expect(
      planModelPool({
        organizationId: org.id,
        name: "glm-4.6",
        inbound: "openai-chat",
        caller: { providerApiKeyIds: [zai.id] },
      }),
    ).resolves.toBeNull();
  });

  test("rejects a pool instead of silently skipping incompatible members", async ({
    makeOrganization,
    makeLlmProviderApiKey,
  }) => {
    const org = await makeOrganization();
    const zai = await makeLlmProviderApiKey(org.id, null, {
      provider: "zhipuai",
    });
    const bedrock = await makeLlmProviderApiKey(org.id, null, {
      provider: "bedrock",
    });
    await ModelPoolModel.create({
      organizationId: org.id,
      input: {
        name: "glm-5",
        members: [
          member(zai.id, "glm-5", 1),
          member(bedrock.id, "zai.glm-5", 1),
        ],
      },
    });

    // Anthropic's wire reaches OpenAI-style and Converse members alike.
    const plan = await planModelPool({
      organizationId: org.id,
      name: "glm-5",
      inbound: "anthropic",
      caller: { providerApiKeyIds: [zai.id] },
    });
    expect(plan?.members.map((m) => m.providerApiKeyId).sort()).toEqual(
      [zai.id, bedrock.id].sort(),
    );
    const converse = await planModelPool({
      organizationId: org.id,
      name: "glm-5",
      inbound: "bedrock-converse",
      caller: { providerApiKeyIds: [zai.id] },
    });
    expect(converse?.members.map((m) => m.providerApiKeyId).sort()).toEqual(
      [zai.id, bedrock.id].sort(),
    );
    await expect(
      planModelPool({
        organizationId: org.id,
        name: "glm-5",
        inbound: "openai-responses",
        caller: { providerApiKeyIds: [zai.id] },
      }),
    ).rejects.toThrow("cannot serve openai-responses requests");
  });

  test("plans the pool only for callers that may use it", async ({
    makeOrganization,
    makeLlmProviderApiKey,
    makeVirtualApiKey,
  }) => {
    const org = await makeOrganization();
    const zai = await makeLlmProviderApiKey(org.id, null, {
      provider: "zhipuai",
    });
    const openai = await makeLlmProviderApiKey(org.id, null);
    const granted = await makeVirtualApiKey(org.id, {
      providerApiKeys: [{ provider: "openai", providerApiKeyId: openai.id }],
    });
    const mapsMember = await makeVirtualApiKey(org.id, {
      providerApiKeys: [{ provider: "zhipuai", providerApiKeyId: zai.id }],
    });
    const neither = await makeVirtualApiKey(org.id, {
      providerApiKeys: [{ provider: "openai", providerApiKeyId: openai.id }],
    });
    const pool = await ModelPoolModel.create({
      organizationId: org.id,
      input: {
        name: "glm-5",
        members: [member(zai.id, "glm-5", 1)],
      },
    });
    await ModelPoolModel.setPoolsForVirtualApiKey({
      organizationId: org.id,
      virtualApiKeyId: granted.id,
      poolIds: [pool.id],
    });
    const plan = (caller: ModelPoolCaller, grantedPoolId?: string) =>
      planModelPool({
        organizationId: org.id,
        name: "glm-5",
        inbound: "openai-chat",
        caller,
        grantedPoolId,
      });

    // A virtual key gets in only when the pool was added to it: mapping a
    // member's key is not enough.
    expect(
      await plan({ virtualKeyId: granted.id, providerApiKeyIds: [openai.id] }),
    ).not.toBeNull();
    expect(
      await plan({ virtualKeyId: mapsMember.id, providerApiKeyIds: [zai.id] }),
    ).toBeNull();
    expect(
      await plan({ virtualKeyId: neither.id, providerApiKeyIds: [openai.id] }),
    ).toBeNull();
    // An OAuth client calling as the app gets in only by a pool added to it.
    expect(
      await plan({ providerApiKeyIds: [openai.id], modelPoolIds: [pool.id] }),
    ).not.toBeNull();
    expect(
      await plan({ providerApiKeyIds: [zai.id], modelPoolIds: [] }),
    ).toBeNull();
    // Any other caller must already use a member's key.
    expect(await plan({ providerApiKeyIds: [zai.id] })).not.toBeNull();
    expect(await plan({ providerApiKeyIds: [openai.id] })).toBeNull();
    expect(await plan({ providerApiKeyIds: [] })).toBeNull();
    // The Model Router passes on a pool it already let the caller use.
    expect(await plan({ providerApiKeyIds: [] }, pool.id)).not.toBeNull();
  });

  test("plans a chat's pool by id, whatever member model it sends", async ({
    makeOrganization,
    makeLlmProviderApiKey,
  }) => {
    const org = await makeOrganization();
    const zai = await makeLlmProviderApiKey(org.id, null, {
      provider: "zhipuai",
    });
    const bedrock = await makeLlmProviderApiKey(org.id, null, {
      provider: "bedrock",
    });
    const pool = await ModelPoolModel.create({
      organizationId: org.id,
      input: {
        name: "glm-5",
        members: [
          member(zai.id, "glm-5", 1),
          member(bedrock.id, "zai.glm-5", 2),
        ],
      },
    });

    const plan = await planModelPool({
      organizationId: org.id,
      name: "zai.glm-5",
      poolId: pool.id,
      inbound: "openai-chat",
      caller: { providerApiKeyIds: [] },
    });
    expect(plan?.poolId).toBe(pool.id);
    expect(plan?.members).toHaveLength(2);
  });

  test("moves a member that failed over behind the healthy ones", async ({
    makeOrganization,
    makeLlmProviderApiKey,
  }) => {
    const org = await makeOrganization();
    const first = await makeLlmProviderApiKey(org.id, null);
    const second = await makeLlmProviderApiKey(org.id, null);
    await ModelPoolModel.create({
      organizationId: org.id,
      input: {
        name: "claude-haiku-4-5",
        members: [
          member(first.id, "claude-haiku-4-5", 1),
          member(second.id, "claude-haiku-4-5", 2),
        ],
      },
    });
    const planParams = {
      organizationId: org.id,
      name: "claude-haiku-4-5",
      inbound: "anthropic" as const,
      caller: { providerApiKeyIds: [first.id] },
    };
    const plan = (await planModelPool(planParams)) as ModelPoolPlan;

    await openThroughModelPool({
      plan,
      attempt: {},
      transportFor: async (m) => transport(m.providerApiKeyId),
      open: async (t) => {
        const answer = await t.execute({});
        if (answer === first.id) throw httpError(429, { "retry-after": "20" });
        return "ok";
      },
      isRetryable: () => false,
      shouldContinue: () => true,
      prepareFailedAttempt: async () => async () => {},
    });

    expect(
      (await planModelPool(planParams))?.members.map((m) => m.providerApiKeyId),
    ).toEqual([second.id, first.id]);
    const [health] = await withMemberHealth(await ModelPoolModel.list(org.id));
    expect(health.members).toEqual([
      expect.objectContaining({
        providerApiKeyId: first.id,
        benchedUntil: expect.any(String),
        benchReason: "rate_limited (429)",
      }),
      expect.objectContaining({
        providerApiKeyId: second.id,
        benchedUntil: null,
        benchReason: null,
      }),
    ]);
  });
});

describe("a pool's own timeouts and cooldown", () => {
  test("go into the plan, and a pool that sets none keeps the defaults", async ({
    makeOrganization,
    makeLlmProviderApiKey,
  }) => {
    const org = await makeOrganization();
    const key = await makeLlmProviderApiKey(org.id, null);
    await ModelPoolModel.create({
      organizationId: org.id,
      input: {
        name: "gpt-oss-120b",
        members: [member(key.id, "gpt-oss-120b", 1)],
        streamTimeoutSeconds: 120,
        timeoutSeconds: 600,
        cooldownSeconds: 300,
      },
    });
    await ModelPoolModel.create({
      organizationId: org.id,
      input: { name: "glm-5", members: [member(key.id, "glm-5", 1)] },
    });
    const plan = (name: string) =>
      planModelPool({
        organizationId: org.id,
        name,
        inbound: "anthropic",
        caller: { providerApiKeyIds: [key.id] },
      });

    expect(await plan("gpt-oss-120b")).toMatchObject({
      streamTimeoutMs: 120_000,
      timeoutMs: 600_000,
      cooldownMs: 300_000,
    });
    expect(await plan("glm-5")).toMatchObject({
      streamTimeoutMs: undefined,
      timeoutMs: undefined,
      cooldownMs: undefined,
    });
  });

  test.for([
    { cooldownSeconds: undefined, retryAfter: undefined, seconds: 30 },
    { cooldownSeconds: undefined, retryAfter: "600", seconds: 60 },
    { cooldownSeconds: 300, retryAfter: undefined, seconds: 300 },
    { cooldownSeconds: undefined, retryAfter: "5", seconds: 5 },
    { cooldownSeconds: 300, retryAfter: "20", seconds: 300 },
    { cooldownSeconds: 300, retryAfter: "600", seconds: 300 },
    { cooldownSeconds: 10, retryAfter: "45", seconds: 45 },
    { cooldownSeconds: 10, retryAfter: "5", seconds: 10 },
  ])(
    "cools a member down for $seconds s with cooldown $cooldownSeconds and Retry-After $retryAfter",
    async (
      { cooldownSeconds, retryAfter, seconds },
      { makeOrganization, makeLlmProviderApiKey },
    ) => {
      const org = await makeOrganization();
      const first = await makeLlmProviderApiKey(org.id, null);
      const second = await makeLlmProviderApiKey(org.id, null);
      await ModelPoolModel.create({
        organizationId: org.id,
        input: {
          name: "claude-haiku-4-5",
          members: [
            member(first.id, "claude-haiku-4-5", 1),
            member(second.id, "claude-haiku-4-5", 2),
          ],
          cooldownSeconds,
          // One bench to measure: a retry after the Retry-After could hit the
          // first member again once its cooldown ends.
          retrySettings: { numRetries: 0 },
        },
      });
      const plan = (await planModelPool({
        organizationId: org.id,
        name: "claude-haiku-4-5",
        inbound: "anthropic",
        caller: { providerApiKeyIds: [first.id] },
      })) as ModelPoolPlan;

      const before = Date.now();
      await openThroughModelPool({
        plan,
        attempt: {},
        transportFor: async (m) => transport(m.providerApiKeyId),
        open: async (t) => {
          if ((await t.execute({})) === first.id) {
            throw httpError(
              429,
              retryAfter ? { "retry-after": retryAfter } : {},
            );
          }
          return "ok";
        },
        isRetryable: () => false,
        shouldContinue: () => true,
        prepareFailedAttempt: async () => async () => {},
      });

      const [health] = await withMemberHealth(
        await ModelPoolModel.list(org.id),
      );
      const benched = health.members.find(
        (m) => m.providerApiKeyId === first.id,
      );
      const ms = Date.parse(benched?.benchedUntil ?? "") - before;
      expect(ms).toBeGreaterThanOrEqual(seconds * 1000 - 1000);
      expect(ms).toBeLessThanOrEqual(seconds * 1000 + 1000);
    },
  );
});

describe("openThroughModelPool", () => {
  const keyA = "00000000-0000-4000-8000-00000000000a";
  const keyB = "00000000-0000-4000-8000-00000000000b";
  const plan: ModelPoolPlan = {
    poolId: "00000000-0000-4000-8000-000000000001",
    poolName: "glm-5",
    members: [
      {
        memberId: "00000000-0000-4000-8000-0000000000a1",
        providerApiKeyId: keyA,
        provider: "zhipuai",
        modelId: "glm-5",
        priority: 1,
        weight: 1,
      },
      {
        memberId: "00000000-0000-4000-8000-0000000000b1",
        providerApiKeyId: keyB,
        provider: "bedrock",
        modelId: "zai.glm-5",
        priority: 2,
        weight: 1,
      },
    ],
  };
  const openKey = (fail: (key: string) => Error | null) => ({
    transportFor: async (m: PlannedMember) => transport(m.providerApiKeyId),
    open: async (t: MemberTransport) => {
      const key = (await t.execute({})) as string;
      const error = fail(key);
      if (error) throw error;
      return `answer from ${key}`;
    },
  });

  test("least-token mode reselects within the first order without changing weighted affinity", async () => {
    const sameOrder = {
      ...plan,
      routingStrategy: "least-tokens" as const,
      members: plan.members.map((member) => ({ ...member, priority: 1 })),
    };
    await ModelPoolUsageModel.record({
      poolId: plan.poolId,
      ...plan.members[0],
      tokens: 100,
    });
    const run = (selected: ModelPoolPlan) =>
      openThroughModelPool({
        plan: selected,
        attempt: {},
        ...openKey(() => null),
        isRetryable: () => false,
        shouldContinue: () => true,
        prepareFailedAttempt: async () => async () => {},
      });
    expect(await run(sameOrder)).toBe(`answer from ${keyB}`);
    await ModelPoolUsageModel.record({
      poolId: plan.poolId,
      ...plan.members[1],
      tokens: 200,
    });
    expect(await run(sameOrder)).toBe(`answer from ${keyA}`);
    expect(await run({ ...sameOrder, members: plan.members })).toBe(
      `answer from ${keyA}`,
    );
    expect(await run({ ...sameOrder, routingStrategy: "weighted" })).toBe(
      `answer from ${keyA}`,
    );
  });

  test("configured retry backoff doubles with jitter and caps each wait", async () => {
    const random = vi.spyOn(Math, "random").mockReturnValue(0.5);
    const delays: number[] = [];
    let calls = 0;
    try {
      await expect(
        openThroughModelPool({
          plan: {
            ...plan,
            members: [plan.members[0]],
            retrySettings: {
              numRetries: 4,
              initialDelayMs: 100,
              maxDelayMs: 250,
            },
          },
          attempt: {},
          transportFor: async (m) => transport(m.providerApiKeyId),
          open: async () => {
            calls++;
            throw httpError(503);
          },
          isRetryable: () => false,
          shouldContinue: () => true,
          onRetry: ({ delayMs }) => delays.push(delayMs),
          prepareFailedAttempt: async () => async () => {},
        }),
      ).rejects.toMatchObject({ status: 503 });
      expect(delays).toEqual([88, 175, 219, 219]);
      expect(calls).toBe(5);
    } finally {
      random.mockRestore();
    }
  });

  test("does not wait after the last eligible member enters cooldown", async () => {
    // A previous request has already benched the later-order sibling.
    await expect(
      openThroughModelPool({
        plan: {
          ...plan,
          members: [plan.members[1]],
          retrySettings: { numRetries: 0 },
        },
        attempt: {},
        ...openKey(() => httpError(503)),
        isRetryable: () => false,
        shouldContinue: () => true,
        prepareFailedAttempt: async () => async () => {},
      }),
    ).rejects.toMatchObject({ status: 503 });

    const opened: string[] = [];
    const delays: number[] = [];
    const recorded: UpstreamAttempt[] = [];
    const attempt: UpstreamAttempt = {};
    await expect(
      openThroughModelPool({
        plan: {
          ...plan,
          retrySettings: { numRetries: 2, initialDelayMs: 100 },
        },
        attempt,
        ...openKey((key) => {
          opened.push(key);
          return httpError(503);
        }),
        isRetryable: () => false,
        shouldContinue: () => true,
        onRetry: ({ delayMs }) => delays.push(delayMs),
        prepareFailedAttempt: async (failed) => async (outcome) => {
          recorded.push({ ...failed, attemptOutcome: outcome });
        },
      }),
    ).rejects.toMatchObject({ status: 503 });
    expect(opened).toEqual([keyA]);
    expect(delays).toEqual([]);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({
      providerApiKeyId: keyA,
      attemptOutcome: "failed",
    });
    expect(attempt.interactionRecorded).toBe(true);
  });

  test("configured retries stop after a disconnect during backoff", async () => {
    const abort = new AbortController();
    let dispatched = 0;
    const recorded: UpstreamAttempt[] = [];
    const attempt: UpstreamAttempt = {};
    await expect(
      openThroughModelPool({
        plan: {
          ...plan,
          retrySettings: {
            numRetries: 2,
            initialDelayMs: 8000,
            maxDelayMs: 60000,
          },
        },
        attempt,
        transportFor: async (m) => transport(m.providerApiKeyId),
        open: async () => {
          dispatched++;
          throw httpError(429);
        },
        isRetryable: () => false,
        shouldContinue: () => true,
        signal: abort.signal,
        onRetry: () => {
          abort.abort();
        },
        prepareFailedAttempt: async (failed) => async (outcome) => {
          recorded.push({ ...failed, attemptOutcome: outcome });
        },
      }),
    ).rejects.toMatchObject({ status: 429 });
    expect(dispatched).toBe(1);
    expect(recorded).toHaveLength(1);
    expect(recorded[0].attemptOutcome).toBe("failed");
    expect(attempt.interactionRecorded).toBe(true);
  });

  test("hiding a member during configured backoff prevents its next dispatch", async () => {
    let hidden = false;
    const opened: string[] = [];
    const recorded: UpstreamAttempt[] = [];
    const result = await openThroughModelPool({
      plan: { ...plan, retrySettings: { numRetries: 2, initialDelayMs: 100 } },
      attempt: {},
      prepareAttempt: async (m) => {
        if (hidden && m.providerApiKeyId === keyA)
          throw new ApiError(403, "hidden", "model_hidden");
      },
      transportFor: async (m) => transport(m.providerApiKeyId),
      open: async (t) => {
        const key = (await t.execute({})) as string;
        opened.push(key);
        if (key === keyA) throw httpError(503);
        return "answer";
      },
      isRetryable: () => false,
      shouldContinue: () => true,
      onRetry: () => {
        hidden = true;
      },
      prepareFailedAttempt: async (failed) => async (outcome) => {
        recorded.push({ ...failed, attemptOutcome: outcome });
      },
    });
    expect(result).toBe("answer");
    expect(opened).toEqual([keyA, keyB]);
    expect(recorded).toHaveLength(1);
    expect(recorded[0].attemptOutcome).toBe("failed_over");
  });

  test("a configured retry rechecks admission after settling its failed attempt", async () => {
    const events: string[] = [];
    let dispatched = 0;
    await expect(
      openThroughModelPool({
        plan: {
          ...plan,
          retrySettings: { numRetries: 2, initialDelayMs: 100 },
        },
        attempt: {},
        beforeAttempt: async () => {
          events.push("admit");
          if (dispatched) throw new ApiError(402, "Budget exhausted");
        },
        transportFor: async (m) => transport(m.providerApiKeyId),
        open: async () => {
          dispatched++;
          throw httpError(503);
        },
        isRetryable: () => false,
        shouldContinue: () => true,
        prepareFailedAttempt: async () => {
          events.push("settle");
          return async () => {};
        },
      }),
    ).rejects.toMatchObject({ statusCode: 402 });
    expect(dispatched).toBe(1);
    expect(events).toEqual(["admit", "settle", "admit"]);
  });

  test("an unpriced member is passed over, and refuses the pool when no member is left", async () => {
    const opened: string[] = [];
    const run = (unpricedKeys: string[]) =>
      openThroughModelPool({
        plan,
        attempt: {},
        prepareAttempt: async (member) => {
          if (unpricedKeys.includes(member.providerApiKeyId))
            throw new ApiError(403, "unpriced", "model_unpriced");
        },
        transportFor: async (member) => transport(member.providerApiKeyId),
        open: async (t) => {
          const key = (await t.execute({})) as string;
          opened.push(key);
          return "answer";
        },
        isRetryable: () => false,
        shouldContinue: () => true,
        prepareFailedAttempt: async () => async () => {},
      });

    await expect(run([keyA])).resolves.toBe("answer");
    expect(opened).toEqual([keyB]);
    await expect(run([keyA, keyB])).rejects.toMatchObject({
      statusCode: 403,
      internalCode: "model_unpriced",
    });
    expect(opened).toEqual([keyB]);
  });

  test("a hide between selection and dispatch skips the member without recording an outage", async () => {
    const attempt: UpstreamAttempt = {};
    const recorded: UpstreamAttempt[] = [];
    const opened: string[] = [];
    const result = await openThroughModelPool({
      plan,
      attempt,
      transportFor: async (member) => transport(member.providerApiKeyId),
      open: async (transport) => {
        const key = (await transport.execute({})) as string;
        if (key === keyA) throw new ApiError(403, "hidden", "model_hidden");
        opened.push(key);
        return "answer";
      },
      isRetryable: () => false,
      shouldContinue: () => true,
      prepareFailedAttempt: async (failed) => async (outcome) => {
        recorded.push({ ...failed, attemptOutcome: outcome });
      },
    });
    expect(result).toBe("answer");
    expect(opened).toEqual([keyB]);
    expect(recorded).toEqual([]);
    expect(attempt).toMatchObject({
      attempt: 1,
      providerApiKeyId: keyB,
      attemptOutcome: "answered",
    });
  });

  test("a hidden trailing member preserves a timed-out attempt and records it once", async () => {
    const attempt: UpstreamAttempt = {};
    const recorded: UpstreamAttempt[] = [];
    await expect(
      openThroughModelPool({
        plan,
        attempt,
        prepareAttempt: async (member) => {
          if (member.providerApiKeyId === keyB)
            throw new ApiError(403, "hidden", "model_hidden");
        },
        transportFor: async (member) => transport(member.providerApiKeyId),
        open: async () => new Promise(() => {}),
        memberTimeoutMs: 5,
        isRetryable: () => false,
        shouldContinue: () => true,
        prepareFailedAttempt: async (failed) => async (outcome) => {
          recorded.push({ ...failed, attemptOutcome: outcome });
        },
      }),
    ).rejects.toMatchObject({ status: 408 });
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({
      providerApiKeyId: keyA,
      attemptOutcome: "failed",
      cutOff: true,
    });
    expect(attempt.interactionRecorded).toBe(true);
  });

  test("hiding during retry backoff preserves the dispatched member's connection failure", async () => {
    const attempt: UpstreamAttempt = {};
    const dropped = Object.assign(new Error("socket hang up"), {
      code: "ECONNRESET",
    });
    let hidden = false;
    let dispatched = 0;
    await expect(
      openThroughModelPool({
        plan: { ...plan, members: [plan.members[0]] },
        attempt,
        transportFor: async (member) => transport(member.providerApiKeyId),
        open: async () => {
          if (hidden) throw new ApiError(403, "hidden", "model_hidden");
          dispatched++;
          throw dropped;
        },
        isRetryable: (error) => error === dropped,
        shouldContinue: () => true,
        onRetry: () => {
          hidden = true;
        },
        prepareFailedAttempt: async () => async () => {},
      }),
    ).rejects.toBe(dropped);
    expect(dispatched).toBe(1);
    expect(attempt).toMatchObject({
      attempt: 1,
      providerApiKeyId: keyA,
      attemptOutcome: "failed",
      failureReason: "unreachable (502)",
    });
  });

  test("fails over before the first chunk and records the failed attempt", async () => {
    const attempt: UpstreamAttempt = {};
    const recorded: UpstreamAttempt[] = [];

    const result = await openThroughModelPool({
      plan,
      attempt,
      ...openKey((key) => (key === keyA ? httpError(529) : null)),
      isRetryable: () => false,
      shouldContinue: () => true,
      prepareFailedAttempt: async (failed) => async (outcome) => {
        recorded.push({ ...failed, attemptOutcome: outcome });
      },
    });

    expect(result).toBe(`answer from ${keyB}`);
    expect(recorded).toEqual([
      {
        modelPoolId: plan.poolId,
        modelPoolMemberId: plan.members[0].memberId,
        providerApiKeyId: keyA,
        provider: "zhipuai",
        modelId: "glm-5",
        attempt: 1,
        attemptOutcome: "failed_over",
        failureReason: "server_error (529)",
      },
    ]);
    expect(attempt).toEqual({
      modelPoolId: plan.poolId,
      modelPoolMemberId: plan.members[1].memberId,
      providerApiKeyId: keyB,
      provider: "bedrock",
      modelId: "zai.glm-5",
      attempt: 2,
      attemptOutcome: "answered",
      failureReason: undefined,
      // Its row's duration starts here, not when the request arrived.
      startedAt: expect.any(Number),
    });
  });

  test("fails over on a rejected member credential", async () => {
    const attempt: UpstreamAttempt = {};
    await openThroughModelPool({
      plan,
      attempt,
      ...openKey((key) => (key === keyA ? httpError(401) : null)),
      isRetryable: () => false,
      shouldContinue: () => true,
      prepareFailedAttempt: async () => async () => {},
    });
    expect(attempt.providerApiKeyId).toBe(keyB);
  });

  test("a conversation tied to another Copilot connection fails over without benching the member", async () => {
    const copilotPlan: ModelPoolPlan = {
      ...plan,
      members: plan.members.map((m) => ({
        ...m,
        provider: "github-copilot" as const,
      })),
    };
    const run = (fail: (key: string) => Error | null) => {
      const attempt: UpstreamAttempt = {};
      return openThroughModelPool({
        plan: copilotPlan,
        attempt,
        ...openKey(fail),
        isRetryable: () => false,
        shouldContinue: () => true,
        prepareFailedAttempt: async () => async () => {},
      }).then(() => attempt);
    };

    // The other connection serves the stale conversation...
    expect(
      await run((key) => (key === keyA ? copilotItemMismatch() : null)),
    ).toMatchObject({ providerApiKeyId: keyB, attempt: 2 });
    // ...and the first member stays first for everyone else.
    expect(await run(() => null)).toMatchObject({
      providerApiKeyId: keyA,
      attempt: 1,
    });
  });

  test("a sole Copilot member returns a conversation mismatch and keeps serving", async () => {
    const solePlan: ModelPoolPlan = {
      ...plan,
      members: [{ ...plan.members[0], provider: "github-copilot" }],
    };
    const run = (fail: (key: string) => Error | null) =>
      openThroughModelPool({
        plan: solePlan,
        attempt: {},
        ...openKey(fail),
        isRetryable: () => false,
        shouldContinue: () => true,
        prepareFailedAttempt: async () => async () => {},
      });
    const mismatch = copilotItemMismatch();

    await expect(run(() => mismatch)).rejects.toBe(mismatch);
    expect(await run(() => null)).toBe(`answer from ${keyA}`);
  });

  test("returns a bad request as is, on the first member", async () => {
    const attempt: UpstreamAttempt = {};
    const opened: string[] = [];
    const badRequest = httpError(400);

    await expect(
      openThroughModelPool({
        plan,
        attempt,
        ...openKey((key) => {
          opened.push(key);
          return badRequest;
        }),
        isRetryable: () => false,
        shouldContinue: () => true,
        prepareFailedAttempt: async () => async () => {},
      }),
    ).rejects.toBe(badRequest);
    expect(opened).toEqual([keyA]);
    expect(attempt).toMatchObject({
      providerApiKeyId: keyA,
      attempt: 1,
      attemptOutcome: "failed",
      failureReason: "error",
    });
  });

  test("moves past a member that sends nothing in time, and aborts its call", async () => {
    const attempt: UpstreamAttempt = {};
    const recorded: UpstreamAttempt[] = [];
    const signals = new Map<string, AbortSignal>();

    const result = await openThroughModelPool({
      plan,
      attempt,
      transportFor: async (m, signal) => {
        signals.set(m.providerApiKeyId, signal);
        return transport(m.providerApiKeyId);
      },
      open: async (t) => {
        const key = (await t.execute({})) as string;
        if (key === keyA) await new Promise(() => {});
        return `answer from ${key}`;
      },
      memberTimeoutMs: 20,
      isRetryable: () => false,
      shouldContinue: () => true,
      prepareFailedAttempt: async (failed) => async (outcome) => {
        recorded.push({ ...failed, attemptOutcome: outcome });
      },
    });

    expect(result).toBe(`answer from ${keyB}`);
    expect(recorded).toMatchObject([
      { providerApiKeyId: keyA, failureReason: "timeout (408)" },
    ]);
    expect(signals.get(keyA)?.aborted).toBe(true);
    expect(signals.get(keyB)?.aborted).toBe(false);
  });

  test("waits on a member that started answering, past the time a silent one gets", async () => {
    const attempt: UpstreamAttempt = {};
    const opened: string[] = [];

    const result = await openThroughModelPool({
      plan,
      attempt,
      transportFor: async (m) => transport(m.providerApiKeyId),
      open: async (t, answering) => {
        const key = (await t.execute({})) as string;
        opened.push(key);
        // Its first chunk arrived in time; its first output takes longer.
        answering();
        await new Promise((resolve) => setTimeout(resolve, 60));
        return `answer from ${key}`;
      },
      memberTimeoutMs: 20,
      isRetryable: () => false,
      shouldContinue: () => true,
      prepareFailedAttempt: async () => async () => {},
    });

    expect(result).toBe(`answer from ${keyA}`);
    expect(opened).toEqual([keyA]);
    expect(attempt).toMatchObject({ attempt: 1, attemptOutcome: "answered" });
  });

  test("a slow request-level refusal neither times out nor fails over", async () => {
    const checked: string[] = [];
    const loaded: string[] = [];
    const recorded: UpstreamAttempt[] = [];
    const refusal = httpError(402);

    await expect(
      openThroughModelPool({
        plan,
        attempt: {},
        memberTimeoutMs: 1,
        beforeAttempt: async (member) => {
          checked.push(member.modelId);
          await new Promise((resolve) => setTimeout(resolve, 20));
          throw refusal;
        },
        transportFor: async (member) => {
          loaded.push(member.providerApiKeyId);
          return transport(member.providerApiKeyId);
        },
        open: async () => "unexpected answer",
        isRetryable: () => false,
        shouldContinue: () => true,
        prepareFailedAttempt: async (failed) => async (outcome) => {
          recorded.push({ ...failed, attemptOutcome: outcome });
        },
      }),
    ).rejects.toBe(refusal);
    expect(checked).toEqual([plan.members[0].modelId]);
    expect(loaded).toEqual([]);
    expect(recorded).toEqual([]);
  });

  test("moves past a member whose key can't be loaded", async () => {
    const attempt: UpstreamAttempt = {};
    const recorded: UpstreamAttempt[] = [];
    const vaultDown = new Error("secret store unreachable");

    const result = await openThroughModelPool({
      plan,
      attempt,
      transportFor: async (m) => {
        if (m.providerApiKeyId === keyA) throw vaultDown;
        return transport(m.providerApiKeyId);
      },
      open: async (t) => `answer from ${await t.execute({})}`,
      isRetryable: () => false,
      shouldContinue: () => true,
      prepareFailedAttempt: async (failed) => async (outcome) => {
        recorded.push({ ...failed, attemptOutcome: outcome });
      },
    });

    expect(result).toBe(`answer from ${keyB}`);
    expect(recorded).toMatchObject([
      { providerApiKeyId: keyA, failureReason: "key_unavailable" },
    ]);
    // On the last member there is nowhere to go: its own error is returned.
    // keyA is cooling down from the call above, so use keyB.
    await expect(
      openThroughModelPool({
        plan: { ...plan, members: [plan.members[1]] },
        attempt: {},
        transportFor: async () => {
          throw vaultDown;
        },
        open: async () => "unreachable",
        isRetryable: () => false,
        shouldContinue: () => true,
        prepareFailedAttempt: async () => async () => {},
      }),
    ).rejects.toBe(vaultDown);
  });

  test("waits on the last member however slow", async () => {
    const attempt: UpstreamAttempt = {};
    const opened: string[] = [];

    const result = await openThroughModelPool({
      plan: { ...plan, retrySettings: { initialDelayMs: 100 } },
      attempt,
      ...openKey(() => null),
      open: async (t) => {
        const key = (await t.execute({})) as string;
        opened.push(key);
        if (key === keyA) throw httpError(503);
        await new Promise((resolve) => setTimeout(resolve, 40));
        return `answer from ${key}`;
      },
      memberTimeoutMs: 20,
      isRetryable: () => false,
      shouldContinue: () => true,
      prepareFailedAttempt: async () => async () => {},
    });

    expect(result).toBe(`answer from ${keyB}`);
    expect(opened).toEqual([keyA, keyB]);
  });

  test("does not retry a member's dropped connection while a sibling is left", async () => {
    const attempt: UpstreamAttempt = {};
    const opened: string[] = [];
    const dropped = Object.assign(new Error("socket hang up"), {
      code: "ECONNRESET",
    });

    await openThroughModelPool({
      plan,
      attempt,
      ...openKey(() => null),
      open: async (t) => {
        const key = (await t.execute({})) as string;
        opened.push(key);
        if (key === keyA) throw dropped;
        return `answer from ${key}`;
      },
      isRetryable: (error) => error === dropped,
      shouldContinue: () => true,
      prepareFailedAttempt: async () => async () => {},
    });

    expect(opened).toEqual([keyA, keyB]);
    expect(attempt.providerApiKeyId).toBe(keyB);
  });

  test("returns the last member's failure when every member fails", async () => {
    const attempt: UpstreamAttempt = {};
    const lastError = httpError(429);

    await expect(
      openThroughModelPool({
        plan,
        attempt,
        ...openKey((key) => (key === keyB ? lastError : httpError(503))),
        isRetryable: () => false,
        shouldContinue: () => true,
        prepareFailedAttempt: async () => async () => {},
      }),
    ).rejects.toBe(lastError);
    expect(attempt).toMatchObject({
      providerApiKeyId: keyB,
      attempt: 2,
      attemptOutcome: "failed",
      failureReason: "rate_limited (429)",
    });
  });
});

function member(providerApiKeyId: string, modelId: string, priority: number) {
  return { providerApiKeyId, modelId, priority, weight: 1, enabled: true };
}

/** A transport that answers with its member's key, so tests can tell them apart. */
function transport(key: string): MemberTransport {
  return {
    execute: async () => key,
    executeStream: async () => [][Symbol.iterator]() as never,
  };
}

function httpError(status: number, headers: Record<string, string> = {}) {
  return Object.assign(new Error(`HTTP ${status}`), {
    status,
    headers: new Headers(headers),
  });
}

/** Copilot's 401 for input items (encrypted reasoning) from another connection. */
function copilotItemMismatch() {
  return OpenAI.APIError.generate(
    401,
    {
      error: {
        message: "input item ID does not belong to this connection",
        code: "",
      },
    },
    undefined,
    new Headers(),
  );
}

test("an explicitly selected pool excludes disabled members and cannot disappear into direct routing", async ({
  makeOrganization,
  makeLlmProviderApiKey,
}) => {
  const org = await makeOrganization();
  const gemini = await makeLlmProviderApiKey(org.id, null, {
    provider: "gemini",
  });
  const anthropic = await makeLlmProviderApiKey(org.id, null, {
    provider: "anthropic",
  });
  const pool = await ModelPoolModel.create({
    organizationId: org.id,
    input: {
      name: "explicit-selection",
      members: [
        { ...member(anthropic.id, "claude-sonnet-4-5", 1), enabled: false },
        member(gemini.id, "gemini-3.8-flash", 2),
      ],
    },
  });
  const params = {
    organizationId: org.id,
    name: "gemini-3.8-flash",
    poolId: pool.id,
    inbound: "gemini" as const,
    caller: { providerApiKeyIds: [gemini.id] },
  };
  const plan = await planModelPool(params);
  expect(plan?.members.map((member) => member.provider)).toEqual(["gemini"]);
  await ModelPoolModel.update({
    organizationId: org.id,
    id: pool.id,
    input: {
      name: "explicit-selection",
      members: [
        { ...member(gemini.id, "gemini-3.8-flash", 2), enabled: false },
      ],
    },
  });
  await expect(planModelPool(params)).rejects.toThrow("no enabled members");
  await expect(
    planModelPool({
      ...params,
      poolId: "00000000-0000-4000-8000-000000000000",
    }),
  ).rejects.toThrow("no longer exists");
});
