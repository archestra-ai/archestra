// @vitest-environment node
import { describe, expect, it } from "vitest";
import { resolveAgentConnectionGate } from "./agent-connection-gate";

const readiness = (
  overrides: Partial<{
    agentId: string;
    missingCredentialBehavior: "allow" | "warn" | "block";
    missingConnections: Array<{ catalogId: string; catalogName: string }>;
  }> = {},
) => ({
  agentId: "agent-1",
  missingCredentialBehavior: "warn" as const,
  missingConnections: [{ catalogId: "cat-1", catalogName: "Acme Docs" }],
  ...overrides,
});

describe("resolveAgentConnectionGate", () => {
  it("leaves a configured agent alone once the caller is fully connected", () => {
    expect(
      resolveAgentConnectionGate(
        readiness({
          missingCredentialBehavior: "block",
          missingConnections: [],
        }),
      ),
    ).toEqual({ kind: "ok" });
  });

  it("warns with the server names when the agent only warns", () => {
    expect(resolveAgentConnectionGate(readiness())).toEqual({
      kind: "warn",
      serverNames: ["Acme Docs"],
      catalogIds: ["cat-1"],
    });
  });

  it("blocks with the server names when the agent blocks", () => {
    expect(
      resolveAgentConnectionGate(
        readiness({ missingCredentialBehavior: "block" }),
      ),
    ).toEqual({
      kind: "block",
      serverNames: ["Acme Docs"],
      catalogIds: ["cat-1"],
    });
  });
});
