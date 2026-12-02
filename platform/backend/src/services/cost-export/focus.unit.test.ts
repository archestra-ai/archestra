import { describe, expect, test } from "vitest";
import type { CostExportUsageRow } from "@/types/cost-export";
import { buildFocusCsv } from "./focus";

describe("buildFocusCsv", () => {
  test("quotes names holding commas, quotes or line breaks", () => {
    const csv = buildFocusCsv({
      organization: { id: "org-1", name: 'Acme, "Inc"' },
      rows: [row({ agentName: "Bot,\nOne" })],
    });

    expect(csv).toContain('"Acme, ""Inc"""');
    expect(csv).toContain('"Bot,\nOne"');
  });
});

const ORGANIZATION = { id: "org-1", name: "Org" };

function row(overrides: Partial<CostExportUsageRow>): CostExportUsageRow {
  return {
    hour: "2026-11-10 13:00:00",
    provider: "openai:chatCompletions",
    model: "gpt-test",
    billingMode: "metered",
    teamId: null,
    teamName: null,
    agentId: "agent-1",
    agentName: "Agent",
    agentType: "llm_proxy",
    appId: null,
    appName: null,
    connectorId: null,
    connectorName: null,
    userId: null,
    userEmail: null,
    requests: "1",
    inputTokens: "10",
    outputTokens: "5",
    cacheReadTokens: "0",
    cacheWriteTokens: "0",
    cost: "0.01",
    ...overrides,
  };
}
