import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { RunTrace } from "@/components/agent-pages/run-trace";

describe("RunTrace", () => {
  it("links every step from the Slack thread down to this run", () => {
    render(
      <RunTrace
        runTitle="Fix billing export"
        trace={{
          truncated: false,
          steps: [
            {
              kind: "chat",
              provider: "slack",
              channelId: "C0TRIAGE",
              channelName: "eng-triage",
              url: "https://app.slack.com/client/T0ACME/C0TRIAGE/thread/C0TRIAGE-1764590400.000100",
            },
            {
              kind: "agent",
              agentId: "agent-concierge",
              agentName: "Slack Concierge",
              runId: "run-concierge",
              runTitle: "Billing export fails",
            },
            {
              kind: "agent",
              agentId: "agent-triage",
              agentName: "Issue Triage",
              runId: "run-triage",
              runTitle: "Triage billing export",
            },
          ],
        }}
      />,
    );

    const steps = within(
      screen.getByRole("list", { name: "Run flow" }),
    ).getAllByRole("listitem");
    expect(steps).toHaveLength(4);
    expect(
      within(steps[0]).getByRole("link", {
        name: "Slack #eng-triage (opens in a new tab)",
      }),
    ).toHaveAttribute(
      "href",
      "https://app.slack.com/client/T0ACME/C0TRIAGE/thread/C0TRIAGE-1764590400.000100",
    );
    expect(
      within(steps[1]).getByRole("link", { name: "Agent Slack Concierge" }),
    ).toHaveAttribute(
      "href",
      "/agents/agent-concierge?section=runs&run=run-concierge",
    );
    expect(steps[2]).toHaveTextContent("Triage billing export");
    expect(steps[3]).toHaveTextContent("This run");
    expect(steps[3]).toHaveTextContent("Fix billing export");
  });

  it("stops at an Agent the viewer cannot open, and says when steps were cut", () => {
    render(
      <RunTrace
        runTitle="Fix billing export"
        trace={{
          truncated: true,
          steps: [
            { kind: "hidden" },
            {
              kind: "schedule",
              triggerId: "trigger-1",
              triggerName: "Nightly triage",
              projectId: "project-1",
              agentId: "agent-triage",
            },
          ],
        }}
      />,
    );

    expect(screen.getByText("Earlier steps not shown")).toBeVisible();
    expect(screen.getByText("An Agent you can't open")).toBeVisible();
    expect(
      screen.queryByRole("link", { name: /An Agent you can't open/ }),
    ).toBeNull();
    expect(
      screen.getByRole("link", { name: "Schedule Nightly triage" }),
    ).toHaveAttribute("href", "/projects/project-1/schedules/trigger-1");
  });

  it("goes on past this run to the runs it started, and only counts those it may not name", () => {
    render(
      <RunTrace
        runTitle="Fix CSV export"
        trace={{ truncated: false, steps: [] }}
        startedRuns={{
          truncated: false,
          hiddenCount: 1,
          runs: [
            {
              agentId: "agent-tester",
              agentName: "Test Runner",
              runId: "run-tester",
              runTitle: "Prove the CSV fix",
              startedAt: "2026-12-01T10:00:00.000Z",
            },
          ],
        }}
      />,
    );

    const steps = within(
      screen.getByRole("list", { name: "Run flow" }),
    ).getAllByRole("listitem");
    expect(steps).toHaveLength(3);
    expect(steps[0]).toHaveTextContent("This run");
    expect(steps[1]).toHaveTextContent("Started");
    expect(
      within(steps[1]).getByRole("link", { name: "Agent Test Runner" }),
    ).toHaveAttribute(
      "href",
      "/agents/agent-tester?section=runs&run=run-tester",
    );
    expect(steps[2]).toHaveTextContent("1 run in an Agent you can't open");
  });
});
