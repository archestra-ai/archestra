import type { archestraApiTypes } from "@archestra/shared";
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { TopSessionsCard } from "./top-sessions-card";

type SessionCost =
  archestraApiTypes.GetMyUsageBreakdownResponses["200"]["topSessions"][number];

function makeSession(overrides: Partial<SessionCost> = {}): SessionCost {
  return {
    sessionId: "session-a",
    requests: 40,
    tokens: 1_200_000,
    cost: 6,
    billedCost: 0,
    startedAt: "2026-08-19T09:00:00.000Z",
    lastActiveAt: "2026-08-19T12:30:00.000Z",
    durationMinutes: 210,
    model: "claude-opus-4",
    client: "Claude",
    ...overrides,
  };
}

describe("My Usage TopSessionsCard", () => {
  it("states the listed sessions' share of the whole timeframe, not of themselves", () => {
    render(
      <TopSessionsCard
        sessions={[makeSession({ cost: 6 })]}
        totalCost={10}
        unsessionedRequests={0}
      />,
    );

    expect(
      screen.getByText(/60% of your list-price usage/),
    ).toBeInTheDocument();
  });

  it("does not present subscription-covered session usage as billed spend", () => {
    render(
      <TopSessionsCard
        sessions={[makeSession({ cost: 12.5, billedCost: 0 })]}
        totalCost={12.5}
        unsessionedRequests={0}
      />,
    );

    expect(screen.getByText("$0.00")).toBeInTheDocument();
    expect(screen.getByText("Sub")).toHaveAccessibleName(
      "Subscription-covered usage",
    );
    expect(screen.queryByText("$12.50")).not.toBeInTheDocument();
  });

  it("discloses requests that belong to no session", () => {
    render(
      <TopSessionsCard
        sessions={[makeSession()]}
        totalCost={10}
        unsessionedRequests={12}
      />,
    );

    expect(screen.getByText(/further 12 requests/)).toBeInTheDocument();
  });
});
