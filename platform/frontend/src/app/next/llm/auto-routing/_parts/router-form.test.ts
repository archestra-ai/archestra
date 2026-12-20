import { describe, expect, it } from "vitest";
import type { AutoRouter } from "@/lib/auto-routing.query";
import {
  changedFields,
  changedSections,
  DEFAULT_DECISION_KEY,
  missingTier,
  toCreateBody,
  toDraft,
  validateBudget,
  validateFactor,
  validateName,
} from "./router-form";

const KEY = { id: "key-1", name: "Org key" };
const tier = (modelId: string, index: number) => ({
  id: `model-${index}`,
  provider: "anthropic" as const,
  modelId,
  apiKey: KEY,
});

function makeRouter(overrides: Partial<AutoRouter> = {}): AutoRouter {
  return {
    id: "router-1",
    name: "auto:support",
    enabled: true,
    budgetUsdPerDay: null,
    budgetPreset: "balanced",
    tiers: {
      fast: tier("claude-haiku", 1),
      normal: tier("claude-sonnet", 2),
      smart: tier("claude-opus", 3),
    },
    decisionModel: { apiKeyId: null, model: "jev-1" },
    learnFromPastSessions: true,
    readsPastSessions: true,
    expectedTrafficFactor: 1,
    traffic: { volumeSource: "live", pastBaseline: null },
    virtualApiKeyIds: [],
    usage: { agentCount: 0, organizationDefault: false },
    generation: 1,
    plannedGeneration: 1,
    status: {
      activePlan: null,
      coldStart: {
        scorerVersionId: "v1",
        sessions: 0,
        required: 100,
        pastSessions: 0,
      },
      lastFitError: null,
      scorer: "ready",
      scorerApiKey: null,
    },
    ...overrides,
  } as AutoRouter;
}

describe("toDraft", () => {
  it("starts a new router on Balanced, learning from past sessions, with the default decision model", () => {
    const draft = toDraft({ router: null, defaultDecisionModel: "jev-1" });
    expect(draft).toMatchObject({
      nameSuffix: "",
      budgetMode: "balanced",
      learnFromPastSessions: true,
      expectedTrafficFactor: "1",
      decision: { apiKeyId: DEFAULT_DECISION_KEY, model: "jev-1" },
    });
    expect(missingTier(draft)).toBe("fast");
  });

  it("reads a saved router's name after auto: and its custom budget", () => {
    const draft = toDraft({
      router: makeRouter({ budgetPreset: null, budgetUsdPerDay: 12 }),
      defaultDecisionModel: "jev-1",
    });
    expect(draft.nameSuffix).toBe("support");
    expect(draft.budgetMode).toBe("custom");
    expect(draft.budgetUsdPerDay).toBe("12");
    expect(missingTier(draft)).toBeUndefined();
  });
});

describe("validateName", () => {
  it("allows the bare name auto while it is free", () => {
    expect(
      validateName({ suffix: "", savedName: null, otherNames: ["auto:x"] }),
    ).toBeNull();
  });

  it("asks for a name when auto is taken", () => {
    expect(
      validateName({ suffix: "", savedName: null, otherNames: ["auto"] }),
    ).toBe("Give the router a name.");
  });

  it("refuses a name another router has, but not the router's own", () => {
    expect(
      validateName({
        suffix: "support",
        savedName: null,
        otherNames: ["auto:support"],
      }),
    ).toBe("Another router is already named auto:support.");
    expect(
      validateName({
        suffix: "support",
        savedName: "auto:support",
        otherNames: [],
      }),
    ).toBeNull();
  });

  it("refuses characters a model name can't carry", () => {
    expect(
      validateName({ suffix: "Support Team", savedName: null, otherNames: [] }),
    ).toMatch(/lowercase letters/);
  });
});

describe("validateBudget and validateFactor", () => {
  it("bounds the daily budget", () => {
    expect(validateBudget("")).toBe("Set a daily budget.");
    expect(validateBudget("0")).toMatch(/between 0.01/);
    expect(validateBudget("25")).toBeNull();
  });

  it("bounds the traffic factor above 0 and up to 100", () => {
    expect(validateFactor("0")).toMatch(/above 0/);
    expect(validateFactor("101")).toMatch(/up to 100/);
    expect(validateFactor("1.5")).toBeNull();
  });
});

describe("changedSections and changedFields", () => {
  const router = makeRouter();
  const saved = toDraft({ router, defaultDecisionModel: "jev-1" });

  it("finds nothing changed in the saved draft", () => {
    expect(changedSections(saved, saved)).toEqual([]);
    expect(changedFields({ draft: saved, router, saved })).toEqual({});
  });

  it("sends only the budget when only the budget changed", () => {
    const draft = {
      ...saved,
      budgetMode: "custom" as const,
      budgetUsdPerDay: "40",
    };
    expect(changedSections(draft, saved)).toEqual(["Budget"]);
    expect(changedFields({ draft, router, saved })).toEqual({
      budgetPreset: null,
      budgetUsdPerDay: 40,
    });
  });

  it("sends all three tiers when one changes", () => {
    const draft = {
      ...saved,
      tiers: {
        ...saved.tiers,
        fast: { providerApiKeyId: "key-1", modelId: "model-9" },
      },
    };
    expect(changedSections(draft, saved)).toEqual(["Models"]);
    expect(changedFields({ draft, router, saved }).tiers).toEqual(draft.tiers);
  });

  it("leaves the traffic factor out while learning is turned off", () => {
    const draft = {
      ...saved,
      learnFromPastSessions: false,
      expectedTrafficFactor: "3",
    };
    expect(changedSections(draft, saved)).toEqual(["Learning"]);
    expect(changedFields({ draft, router, saved })).toEqual({
      learnFromPastSessions: false,
    });
  });

  it("renames to the bare auto when the suffix is emptied", () => {
    const draft = { ...saved, nameSuffix: " " };
    expect(changedSections(draft, saved)).toEqual(["Name"]);
    expect(changedFields({ draft, router, saved })).toEqual({ name: "auto" });
  });

  it("sends the organization default key as null", () => {
    const draft = {
      ...saved,
      decision: { apiKeyId: "jev-key", model: "jev-2" },
    };
    expect(changedFields({ draft, router, saved }).decisionModel).toEqual({
      apiKeyId: "jev-key",
      model: "jev-2",
    });
    expect(toCreateBody(saved).decisionModel).toEqual({
      apiKeyId: null,
      model: "jev-1",
    });
  });
});

describe("toCreateBody", () => {
  it("creates with a preset, or a custom budget, and the factor only while learning", () => {
    const draft = toDraft({ router: null, defaultDecisionModel: "jev-1" });
    expect(toCreateBody(draft)).toMatchObject({
      name: "auto",
      budgetPreset: "balanced",
      learnFromPastSessions: true,
      expectedTrafficFactor: 1,
    });
    const custom = toCreateBody({
      ...draft,
      nameSuffix: "ops",
      budgetMode: "custom",
      budgetUsdPerDay: "9.5",
      learnFromPastSessions: false,
    });
    expect(custom).toMatchObject({ name: "auto:ops", budgetUsdPerDay: 9.5 });
    expect(custom).not.toHaveProperty("budgetPreset");
    expect(custom).not.toHaveProperty("expectedTrafficFactor");
  });
});
