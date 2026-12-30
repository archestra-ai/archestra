import { describe, expect, it } from "vitest";
import {
  isMemberNotListed,
  isValidSeconds,
  orderShare,
  type PoolFormMember,
  type SavedMember,
  toFormValues,
  toPoolInput,
  withRetryValue,
} from "./pool-form";

function member(
  modelId: string,
  priority: number,
  weight = 1,
  enabled = true,
): PoolFormMember {
  return { providerApiKeyId: "key", modelId, priority, weight, enabled };
}

describe("toFormValues and toPoolInput", () => {
  it("renumbers orders 1, 2, 3 and lists members by order", () => {
    const values = toFormValues({
      id: "pool",
      organizationId: "org",
      name: "glm-5",
      routingStrategy: "weighted" as const,
      streamTimeoutSeconds: null,
      timeoutSeconds: null,
      cooldownSeconds: null,
      retrySettings: null,
      createdAt: "",
      updatedAt: "",
      virtualApiKeyIds: [],
      members: [5, 1, 5, 9].map((priority, index) => ({
        id: String(index),
        poolId: "pool",
        providerApiKeyId: "key",
        providerApiKeyName: "Key",
        provider: "zhipuai" as const,
        modelId: `m${index}`,
        priority,
        weight: 1,
        enabled: true,
        retrySettings: null,
        createdAt: "",
        benchedUntil: null,
        benchReason: null,
        notListed: false,
      })),
    });
    expect(
      toPoolInput(values).members.map((row) => [row.modelId, row.priority]),
    ).toEqual([
      ["m1", 1],
      ["m0", 2],
      ["m2", 2],
      ["m3", 3],
    ]);
  });
});

describe("selection strategy", () => {
  it("defaults to weighted and preserves member weights when opting into least-token selection", () => {
    const values = toFormValues(null);
    expect(values.routingStrategy).toBe("weighted");
    const input = toPoolInput({
      ...values,
      routingStrategy: "least-tokens",
      members: [member("one", 1, 7), member("two", 1, 3)],
    });
    expect(input.routingStrategy).toBe("least-tokens");
    expect(input.members.map((row) => row.weight)).toEqual([7, 3]);
  });
});

describe("retry settings", () => {
  it("preserves zero retries and per-member overrides when saving unrelated edits", () => {
    const input = toPoolInput({
      ...toFormValues(null),
      name: "test",
      retrySettings: { numRetries: 0, retryPolicy: { rateLimitError: 4 } },
      members: [
        {
          ...member("test", 1),
          retrySettings: { retryPolicy: { timeoutError: 0 } },
        },
      ],
    });
    expect(input.retrySettings).toEqual({
      numRetries: 0,
      retryPolicy: { rateLimitError: 4 },
    });
    expect(input.members[0].retrySettings).toEqual({
      retryPolicy: { timeoutError: 0 },
    });
    expect(toPoolInput(toFormValues(null)).retrySettings).toBeNull();
  });
});

describe("withRetryValue", () => {
  it("goes back to null, the defaults, once the last field is cleared", () => {
    const set = withRetryValue(null, "rateLimitError", 3);
    expect(set).toEqual({ retryPolicy: { rateLimitError: 3 } });
    expect(withRetryValue(set, "rateLimitError", undefined)).toBeNull();
  });

  it("keeps 0 as a value", () => {
    expect(withRetryValue(null, "numRetries", 0)).toEqual({ numRetries: 0 });
  });
});

describe("a pool's timing", () => {
  it("sends blank as null, to keep the default", () => {
    expect(
      toPoolInput({
        name: "glm-5",
        members: [],
        streamTimeoutSeconds: "45",
        timeoutSeconds: "",
        cooldownSeconds: "300",
      }),
    ).toMatchObject({
      streamTimeoutSeconds: 45,
      timeoutSeconds: null,
      cooldownSeconds: 300,
    });
  });

  it.each([
    ["streamTimeoutSeconds", "", true],
    ["streamTimeoutSeconds", "1800", true],
    ["streamTimeoutSeconds", "1801", false],
    ["cooldownSeconds", "3600", true],
    ["cooldownSeconds", "0", false],
  ] as const)("%s %j is valid: %s", (timing, value, valid) => {
    expect(isValidSeconds(timing, value)).toBe(valid);
  });
});

describe("orderShare", () => {
  it("splits an order's traffic by weight, among members that are on", () => {
    const members = [
      member("a", 1, 3),
      member("b", 1, 1),
      member("c", 1, 5, false),
      member("d", 2),
    ];
    expect(orderShare(members, 0)).toBe(75);
    expect(orderShare(members, 1)).toBe(25);
    expect(orderShare(members, 2)).toBeNull();
    expect(orderShare(members, 3)).toBeNull();
  });
});

describe("isMemberNotListed", () => {
  const saved = (notListed: boolean) =>
    ({
      providerApiKeyId: "key",
      modelId: "gpt-retired",
      notListed,
    }) as SavedMember;
  const listed = new Set(["gpt-live"]);

  it("takes the saved pool's answer for a member as it was saved", () => {
    const member = { providerApiKeyId: "key", modelId: "gpt-retired" };
    expect(
      isMemberNotListed({ member, saved: saved(true), keyModels: undefined }),
    ).toBe(true);
    expect(
      isMemberNotListed({ member, saved: saved(false), keyModels: listed }),
    ).toBe(false);
  });

  it("checks the key's list once the member's key or model is edited", () => {
    expect(
      isMemberNotListed({
        member: { providerApiKeyId: "key", modelId: "gpt-live" },
        saved: saved(true),
        keyModels: listed,
      }),
    ).toBe(false);
    expect(
      isMemberNotListed({
        member: { providerApiKeyId: "key", modelId: "gpt-typo" },
        saved: null,
        keyModels: listed,
      }),
    ).toBe(true);
  });

  it("says nothing for a key with no synced models or an empty model", () => {
    const member = { providerApiKeyId: "key", modelId: "anything" };
    expect(
      isMemberNotListed({ member, saved: null, keyModels: undefined }),
    ).toBe(false);
    expect(
      isMemberNotListed({ member, saved: null, keyModels: new Set() }),
    ).toBe(false);
    expect(
      isMemberNotListed({
        member: { providerApiKeyId: "key", modelId: " " },
        saved: null,
        keyModels: listed,
      }),
    ).toBe(false);
  });
});
