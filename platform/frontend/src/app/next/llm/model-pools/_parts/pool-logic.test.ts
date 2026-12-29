import { describe, expect, it } from "vitest";
import {
  type PoolFormMember,
  type PoolFormValues,
  toFormValues,
} from "@/app/llm/model-pools/_parts/pool-form";
import type { ModelPool } from "@/lib/model-pools.query";
import {
  changedSections,
  failoverSummary,
  filterPools,
  followRename,
  isHealthy,
  problemText,
  retryCount,
  secondsLeft,
  selectRows,
  usedProviders,
} from "./pool-logic";

const NOW = Date.parse("2026-12-20T12:00:00Z");
const LATER = "2026-12-20T12:00:30Z";
const EARLIER = "2026-12-20T11:59:00Z";

function savedMember(
  provider: string,
  overrides: Partial<ModelPool["members"][number]> = {},
): ModelPool["members"][number] {
  return {
    id: `${provider}-member`,
    poolId: "pool",
    providerApiKeyId: `${provider}-key`,
    providerApiKeyName: `${provider} key`,
    provider: provider as ModelPool["members"][number]["provider"],
    modelId: "glm-5",
    priority: 1,
    weight: 1,
    enabled: true,
    retrySettings: null,
    benchedUntil: null,
    benchReason: null,
    ...overrides,
  } as ModelPool["members"][number];
}

function pool(
  name: string,
  members: ModelPool["members"],
  id = name,
): ModelPool {
  return {
    id,
    organizationId: "org",
    name,
    routingStrategy: "weighted",
    streamTimeoutSeconds: null,
    timeoutSeconds: null,
    cooldownSeconds: null,
    retrySettings: null,
    createdAt: "",
    updatedAt: "",
    virtualApiKeyIds: [],
    members,
  } as ModelPool;
}

const healthy = pool("glm-5", [savedMember("zhipuai"), savedMember("bedrock")]);
const benched = pool("claude", [
  savedMember("anthropic", { benchedUntil: LATER }),
]);
const recovered = pool("gpt", [
  savedMember("openai", { benchedUntil: EARLIER }),
]);
const off = pool("off", [savedMember("openai", { enabled: false })]);

describe("filterPools", () => {
  const pools = [healthy, benched, recovered, off];
  const run = (args: Partial<Parameters<typeof filterPools>[0]>) =>
    filterPools({
      pools,
      search: "",
      provider: null,
      status: null,
      now: NOW,
      ...args,
    }).map((each) => each.name);

  it("searches names without case", () => {
    expect(run({ search: " GL " })).toEqual(["glm-5"]);
  });

  it("filters by a member's provider", () => {
    expect(run({ provider: "openai" })).toEqual(["gpt", "off"]);
  });

  it("finds pools cooling down only while the cooldown lasts", () => {
    expect(run({ status: "benched" })).toEqual(["claude"]);
  });

  it("calls a pool healthy when a member is on and none cools down", () => {
    expect(run({ status: "healthy" })).toEqual(["glm-5", "gpt"]);
    expect(isHealthy(off, NOW)).toBe(false);
  });
});

describe("usedProviders", () => {
  it("lists every provider once, sorted", () => {
    expect(usedProviders([healthy, recovered, off])).toEqual([
      "bedrock",
      "openai",
      "zhipuai",
    ]);
  });
});

describe("selectRows", () => {
  const ids = ["a", "b", "c", "d"];

  it("toggles one row on a plain click", () => {
    expect(
      selectRows({
        ids,
        selected: { a: true },
        id: "c",
        on: true,
        anchor: "a",
        shift: false,
      }),
    ).toEqual({ a: true, c: true });
  });

  it("sets the range from the last clicked row on a shift-click", () => {
    expect(
      selectRows({
        ids,
        selected: {},
        id: "b",
        on: true,
        anchor: "d",
        shift: true,
      }),
    ).toEqual({ b: true, c: true, d: true });
  });

  it("clears a range the same way", () => {
    expect(
      selectRows({
        ids,
        selected: { a: true, b: true, c: true },
        id: "c",
        on: false,
        anchor: "a",
        shift: true,
      }),
    ).toEqual({ a: false, b: false, c: false });
  });
});

describe("followRename", () => {
  const member = (
    providerApiKeyId: string,
    modelId: string,
  ): PoolFormMember => ({
    providerApiKeyId,
    modelId,
    priority: 1,
    weight: 1,
    enabled: true,
  });
  const keys: Record<string, { provider: string; models: string[] }> = {
    bedrock: { provider: "bedrock", models: ["zai.glm-5", "zai.glm-5.1"] },
    zhipu: { provider: "zhipuai", models: ["glm-5", "glm-5.1"] },
  };

  it("moves members still on the old name, by their key's own id", () => {
    const next = followRename({
      members: [
        member("bedrock", "zai.glm-5"),
        member("zhipu", "glm-5"),
        member("zhipu", "glm-4"),
        member("", ""),
      ],
      oldName: "glm-5",
      newName: "glm-5.1",
      keyOf: (id) => keys[id] ?? null,
    });
    expect(next.map((each) => each.modelId)).toEqual([
      "zai.glm-5.1",
      "glm-5.1",
      "glm-4",
      "glm-5.1",
    ]);
  });

  it("leaves members on someone else's connection alone", () => {
    const next = followRename({
      members: [member("theirs", "glm-5")],
      oldName: "glm-5",
      newName: "glm-6",
      keyOf: () => null,
    });
    expect(next[0]?.modelId).toBe("glm-5");
  });
});

describe("changedSections", () => {
  const saved = toFormValues(healthy);
  const edit = (change: (values: PoolFormValues) => PoolFormValues) =>
    changedSections(saved, change(structuredClone(saved)));

  it("is empty when nothing changed, or only blanks were trimmed", () => {
    expect(edit((v) => ({ ...v, name: " glm-5 " }))).toEqual([]);
  });

  it("names each part that changed", () => {
    expect(
      edit((v) => ({
        ...v,
        name: "glm-6",
        routingStrategy: "least-tokens",
        cooldownSeconds: "60",
        members: v.members.map((m, i) => (i === 0 ? { ...m, weight: 3 } : m)),
      })),
    ).toEqual(["Name", "Strategy", "Members", "Failover"]);
  });

  it("counts a member's own retries as Failover", () => {
    expect(
      edit((v) => ({
        ...v,
        members: v.members.map((m, i) =>
          i === 0 ? { ...m, retrySettings: { numRetries: 0 } } : m,
        ),
      })),
    ).toEqual(["Failover"]);
  });
});

describe("failoverSummary", () => {
  it("says the defaults in plain words", () => {
    expect(failoverSummary(toFormValues(healthy))).toBe(
      "Default timeouts and retries",
    );
  });

  it("lists only what differs from the defaults", () => {
    const values = toFormValues(healthy);
    values.cooldownSeconds = "60";
    values.retrySettings = { numRetries: 2 };
    values.members[0] = {
      ...values.members[0]!,
      retrySettings: { numRetries: 0 },
    };
    expect(failoverSummary(values)).toBe(
      "60 s cooldown, 2 retries, 1 member with own retries",
    );
  });
});

describe("small words", () => {
  it("names every problem in a sentence", () => {
    for (const problem of [
      "name",
      "taken",
      "members",
      "numbers",
      "repeated",
      "timing",
      "retries",
    ] as const) {
      expect(problemText(problem)).toMatch(/\.$/);
    }
    expect(problemText(null)).toBeNull();
  });

  it("counts retries with the default filled in", () => {
    expect(retryCount({ numRetries: 1 })).toBe("1 retry");
    expect(retryCount(null)).toMatch(/retries$/);
  });

  it("counts whole seconds down to zero", () => {
    expect(secondsLeft(LATER, NOW)).toBe(30);
    expect(secondsLeft(EARLIER, NOW)).toBe(0);
    expect(secondsLeft(null, NOW)).toBe(0);
  });
});
