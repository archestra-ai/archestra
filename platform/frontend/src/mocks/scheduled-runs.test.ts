import { setupServer } from "msw/node";
import { afterAll, beforeAll, expect, it } from "vitest";
import { AGENT_ID, PROJECT_ID } from "./data/scheduled-runs";
import { scheduledRunsHandlers } from "./scheduled-runs";

const server = setupServer(...scheduledRunsHandlers);
beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
afterAll(() => server.close());

it("previews unnamed schedules with the next free project name", async () => {
  const create = async (name?: string) => {
    const response = await fetch(
      new URL("/api/schedule-triggers", location.href),
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name,
          agentId: AGENT_ID,
          projectId: PROJECT_ID,
          cronExpression: "0 9 * * *",
          timezone: "UTC",
          messageTemplate: "Prepare a report",
          enabled: true,
        }),
      },
    );
    expect(response.status).toBe(201);
    return (await response.json()).name;
  };

  expect(await create()).toBe("Scheduled Briefing assistant run");
  await create("SCHEDULED BRIEFING ASSISTANT RUN (2)");
  expect(await create(" ")).toBe("Scheduled Briefing assistant run (3)");
});
