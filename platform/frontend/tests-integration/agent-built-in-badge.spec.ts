import { BUILT_IN_AGENT_NAMES } from "@archestra/shared/built-in-agents";
import { makeAgent, makeAgentCatalog } from "../src/mocks/data/agents";
import { makeUserPermissions } from "../src/mocks/data/auth";
import { SYNTHETIC_SCHEDULES } from "../src/mocks/data/scheduled-runs";
import { expect, test } from "./fixtures";

// Widths where the name column is too narrow for a long name and its badge:
// before the fix, the badge of each long built-in name was hidden there.
for (const width of [900, 1200]) {
  test(`keeps every built-in agent badge visible beside its name at ${width}px`, async ({
    page,
    agentsPage,
    mswControl,
  }) => {
    const agents = Object.values(BUILT_IN_AGENT_NAMES).map((name, index) =>
      makeAgent({ id: `built-in-${index}`, name, builtIn: true }),
    );
    const customAgent = makeAgent({
      id: "custom-agent",
      name: "Custom assistant",
      builtIn: false,
    });
    await mswControl.registerMany([
      {
        method: "get",
        url: "/api/user/permissions",
        body: makeUserPermissions({ project: ["read"] }),
      },
      ...agents.map((agent) => ({
        method: "get" as const,
        url: "/api/schedule-triggers",
        query: { agentIds: agent.id },
        body: {
          data: [{ ...SYNTHETIC_SCHEDULES[0], agentId: agent.id }],
          pagination: {
            currentPage: 1,
            limit: 25,
            total: 1,
            totalPages: 1,
            hasNext: false,
            hasPrev: false,
          },
        },
      })),
      {
        method: "get",
        url: "/api/schedule-triggers",
        query: { agentIds: customAgent.id },
        body: {
          data: [],
          pagination: {
            currentPage: 1,
            limit: 25,
            total: 0,
            totalPages: 0,
            hasNext: false,
            hasPrev: false,
          },
        },
      },
      {
        method: "get",
        url: "/api/agent-catalog",
        query: { pinned: "false" },
        body: makeAgentCatalog({ agents: [...agents, customAgent] }),
      },
      {
        method: "get",
        url: "/api/agent-catalog",
        query: { pinned: "true" },
        body: makeAgentCatalog(),
      },
    ]);
    await page.setViewportSize({ width, height: 1000 });
    await page.goto("/agents?access=mine,shared,org,others&builtIn=true");

    for (const agent of agents) {
      const row = agentsPage.rowFor(agent.name);
      await row.scrollIntoViewIfNeeded();
      const name = row.getByRole("link", { name: agent.name, exact: true });
      const badge = row.getByText("Built-in", { exact: true });
      await expect(
        row.getByRole("button", { name: /1 schedule.*View schedules/ }),
      ).toBeInViewport({ ratio: 1 });
      await expect(badge).toBeInViewport({ ratio: 1 });
      // A squeezed badge stays in the cell but cuts off its own label.
      expect(
        await badge.evaluate((el) => el.scrollWidth <= el.clientWidth),
        `${agent.name}: the Built-in label is cut off`,
      ).toBe(true);
      const badgeBox = await badge.boundingBox();
      const nameBox = await name.boundingBox();
      const cellBox = await row
        .getByRole("cell")
        .filter({
          has: page.getByRole("link", { name: agent.name, exact: true }),
        })
        .boundingBox();
      if (!badgeBox || !nameBox || !cellBox) {
        throw new Error("Agent name and badge must be laid out");
      }
      expect(nameBox.width).toBeGreaterThan(0);
      expect(badgeBox.x).toBeGreaterThanOrEqual(nameBox.x + nameBox.width);
      expect(badgeBox.x + badgeBox.width).toBeLessThanOrEqual(
        cellBox.x + cellBox.width,
      );
      expect(
        Math.abs(
          badgeBox.y + badgeBox.height / 2 - (nameBox.y + nameBox.height / 2),
        ),
      ).toBeLessThan(4);
    }

    await expect(
      agentsPage
        .rowFor(customAgent.name)
        .getByText("Built-in", { exact: true }),
    ).toHaveCount(0);
  });
}
