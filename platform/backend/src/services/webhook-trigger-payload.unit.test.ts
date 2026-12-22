import { describe, expect, test } from "vitest";
import {
  buildWebhookMessage,
  extractReference,
  groupKeyOf,
  matchesFilters,
  referenceHashOf,
  resolvePointer,
} from "./webhook-trigger-payload";

const grafana = {
  status: "firing",
  groupKey: '{}:{alertname="RuntimeDown"}',
  commonLabels: { service: "coding-agents-runtime", agent_id: "agent-1" },
  alerts: [{ labels: { "a/b": "slash", "c~d": "tilde" } }],
};

describe("resolvePointer", () => {
  test("walks objects and arrays, with RFC 6901 escapes", () => {
    expect(resolvePointer(grafana, "/commonLabels/service")).toBe(
      "coding-agents-runtime",
    );
    expect(resolvePointer(grafana, "/alerts/0/labels/a~1b")).toBe("slash");
    expect(resolvePointer(grafana, "/alerts/0/labels/c~0d")).toBe("tilde");
  });

  test("reads a missing path, a bad index and inherited keys as missing", () => {
    for (const pointer of [
      "/nope",
      "/alerts/1",
      "/alerts/01",
      "/status/length",
      "/commonLabels/constructor",
    ]) {
      expect(typeof resolvePointer(grafana, pointer)).toBe("symbol");
    }
  });
});

describe("matchesFilters", () => {
  test("needs every pointer to hold an allowed value", () => {
    expect(
      matchesFilters(grafana, {
        "/status": ["firing"],
        "/commonLabels/agent_id": ["agent-1", "agent-2"],
      }),
    ).toBe(true);
    expect(
      matchesFilters(grafana, {
        "/status": ["firing"],
        "/commonLabels/agent_id": ["agent-3"],
      }),
    ).toBe(false);
  });

  test("compares numbers as text and never matches objects or missing values", () => {
    expect(
      matchesFilters({ projectId: 88596 }, { "/projectId": ["88596"] }),
    ).toBe(true);
    expect(matchesFilters(grafana, { "/commonLabels": ["x"] })).toBe(false);
    expect(matchesFilters(grafana, { "/missing": ["x"] })).toBe(false);
  });
});

describe("extractReference", () => {
  test("copies scalar fields and leaves missing ones out", () => {
    expect(
      extractReference(grafana, {
        agentId: "/commonLabels/agent_id",
        status: "/status",
        absent: "/nope",
      }),
    ).toEqual({
      ok: true,
      reference: { agentId: "agent-1", status: "firing" },
    });
  });

  test("refuses an object field and an over-long string", () => {
    expect(extractReference(grafana, { labels: "/commonLabels" })).toEqual({
      ok: false,
      error: "Field labels is not a string, number or boolean.",
    });
    const long = extractReference({ text: "x".repeat(501) }, { text: "/text" });
    expect(long.ok).toBe(false);
  });
});

describe("grouping and dedup keys", () => {
  test("group key depends only on the group fields, in any order", () => {
    const a = { agentId: "a", service: "s", groupKey: "1" };
    const b = { groupKey: "2", service: "s", agentId: "a" };
    expect(groupKeyOf(a, ["service", "agentId"])).toBe(
      groupKeyOf(b, ["agentId", "service"]),
    );
    expect(groupKeyOf(a, [])).toBe("[]");
  });

  test("reference hash ignores key order and sees every value", () => {
    expect(referenceHashOf({ a: 1, b: "x" })).toBe(
      referenceHashOf({ b: "x", a: 1 }),
    );
    expect(referenceHashOf({ a: 1 })).not.toBe(referenceHashOf({ a: "1" }));
  });
});

test("the message labels the reference as untrusted sender data", () => {
  expect(
    buildWebhookMessage({
      instructions: "Triage the issue.",
      scheme: "sentry",
      reference: { issueId: "42" },
    }),
  ).toBe(
    'Triage the issue.\n\nEvent reference (untrusted data from a Sentry webhook): {"issueId":"42"}',
  );
});
