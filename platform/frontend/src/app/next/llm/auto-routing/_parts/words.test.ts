import { describe, expect, it } from "vitest";
import {
  clientRows,
  describeHistoryRow,
  type HistoryRow,
  isScanStale,
} from "./past-sessions-words";
import { budgetLabel, usageChip, usagePhrase } from "./router-words";

describe("router words", () => {
  const usage = (
    agentCount: number,
    organizationDefault: boolean,
    keys = 0,
  ) => ({
    usage: { agentCount, organizationDefault },
    virtualApiKeyIds: Array.from({ length: keys }, (_, i) => `key-${i}`),
  });

  it("says who uses a router as a phrase, with no middle dot", () => {
    expect(usagePhrase(usage(0, false))).toBe("Not used yet");
    expect(usagePhrase(usage(2, true))).toBe(
      "Organization default and 2 agents",
    );
    expect(usagePhrase(usage(1, true, 3))).toBe(
      "Organization default, 1 agent and 3 virtual keys",
    );
  });

  it("writes the usage chip as a phrase", () => {
    expect(usageChip(usage(2, false, 1))).toBe(
      "Used by 2 agents and 1 virtual key",
    );
    expect(usageChip(usage(0, true))).toBe("Organization default");
    expect(usageChip(usage(0, false))).toBe("Not used yet");
  });

  it("names the budget by its preset, its amount, or not set", () => {
    expect(
      budgetLabel({ budgetPreset: "balanced", budgetUsdPerDay: null }),
    ).toBe("Balanced");
    expect(budgetLabel({ budgetPreset: null, budgetUsdPerDay: 12 })).toBe(
      "$12.00/day",
    );
    expect(budgetLabel({ budgetPreset: null, budgetUsdPerDay: null })).toBe(
      "Not set",
    );
  });
});

describe("past sessions words", () => {
  const row = (overrides: Partial<HistoryRow>): HistoryRow =>
    ({
      id: "row-1",
      phase: "score",
      status: "done",
      createdAt: "2026-12-18T14:02:00Z",
      foundSessions: 0,
      scoredSessions: 120,
      spentCostUsd: 1.5,
      maxCostUsd: 5,
      error: null,
      startedByName: "Ann",
      ...overrides,
    }) as HistoryRow;

  it("describes a free scan and a paid scoring job", () => {
    expect(
      describeHistoryRow(
        row({ phase: "scan", foundSessions: 900, startedByName: null }),
      ),
    ).toMatchObject({
      what: "Found 900 past sessions",
      detail: "Counted automatically",
      cost: "Free",
    });
    expect(describeHistoryRow(row({}))).toMatchObject({
      what: "Scored 120 past sessions",
      detail: "Started by Ann",
      cost: "$1.50",
    });
  });

  it("shows a running job's spend against its limit, and a failure's error", () => {
    expect(describeHistoryRow(row({ status: "running" }))).toMatchObject({
      what: "Scoring past sessions",
      sessions: "120 scored",
      cost: "$1.50 of $5.00",
      running: true,
    });
    expect(
      describeHistoryRow(row({ status: "failed", error: "Jev refused" })),
    ).toMatchObject({
      what: "Scoring failed after 120 sessions",
      detail: "Jev refused",
      failed: true,
    });
  });

  it("counts again when the last scan is a day old, stopped or failed", () => {
    const now = Date.parse("2026-12-20T12:00:00Z");
    const backfill = (cutoff: string, status = "done", phase = "scan") =>
      ({ cutoff, status, phase }) as Parameters<typeof isScanStale>[0];
    expect(isScanStale(backfill("2026-12-20T00:00:00Z"), now)).toBe(false);
    expect(isScanStale(backfill("2026-12-18T00:00:00Z"), now)).toBe(true);
    expect(
      isScanStale(backfill("2026-12-20T00:00:00Z", "cancelled"), now),
    ).toBe(true);
  });

  it("folds agents' delegation chains and the tail past five clients", () => {
    const agent = "00000000-0000-4000-8000-000000000001";
    const rows = clientRows(
      [
        { apiShape: "chat_completions" as const, client: agent, sessions: 10 },
        {
          apiShape: "chat_completions" as const,
          client: `${agent}:${agent}`,
          sessions: 5,
        },
        ...["a", "b", "c", "d", "e", "f"].map((client, i) => ({
          apiShape: "messages" as const,
          client: `unknown-${client}`,
          sessions: i + 1,
        })),
      ],
      "Archestra",
    );
    expect(rows[0]).toEqual(["Archestra agents", 15]);
    expect(rows.at(-1)).toEqual(["Other", 21]);
  });
});
