import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

const DELEGATION = {
  userId: "00000000-0000-4000-8000-00000000d001",
  userName: "Test Admin",
  agentIds: [
    "00000000-0000-4000-8000-00000000d101",
    "00000000-0000-4000-8000-00000000d102",
  ],
  status: "pending_approval",
  pausedReasons: [],
  approvedAt: null,
  serviceAccount: {
    id: "00000000-0000-4000-8000-00000000d201",
    name: "client-calls",
    description: null,
  },
  agents: [
    {
      id: "00000000-0000-4000-8000-00000000d101",
      name: "Client Call Prep",
      version: 1,
    },
    {
      id: "00000000-0000-4000-8000-00000000d102",
      name: "Client Call Prep Writer",
      version: 1,
    },
  ],
  federatedCredentials: [],
  schedules: [
    {
      id: "00000000-0000-4000-8000-00000000d301",
      name: "Client Call Prep",
      projectId: null,
      cronExpression: "*/15 8-21 * * 1-5",
      timezone: "Atlantic/Reykjavik",
    },
  ],
  webhookTriggers: [],
};

test.beforeEach(async ({ mswControl }) => {
  await mswControl.use({
    method: "get",
    url: "/api/service-account-delegations/mine",
    body: [DELEGATION],
  });
});

for (const width of [1280, 1024]) {
  test(`a delegation's status stays clear of its actions at ${width}px`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width, height: 900 });
    const section = await openDelegations(page);
    await section.screenshot({
      path: testInfo.outputPath(`delegations-${width}.png`),
    });
    const status = await section
      .getByText("Needs approval", { exact: true })
      .boundingBox();
    const approve = await section
      .getByRole("button", { name: /Approve/ })
      .boundingBox();
    if (!status || !approve) throw new Error("Status or Approve missing");
    expect(status.x + status.width).toBeLessThanOrEqual(approve.x);
  });
}

test("on a phone, the count waiting for you sits beside the section title", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const section = await openDelegations(page);
  await section.screenshot({
    path: testInfo.outputPath("delegations-390.png"),
  });
  const title = await section
    .getByRole("heading", { name: "Acting on your behalf", exact: true })
    .boundingBox();
  const waiting = await section
    .getByText("1 waiting for you", { exact: true })
    .filter({ visible: true })
    .boundingBox();
  if (!title || !waiting) throw new Error("Title or count missing");
  expect(waiting.x).toBeGreaterThan(title.x + title.width);
  expect(
    Math.abs(waiting.y + waiting.height / 2 - (title.y + title.height / 2)),
  ).toBeLessThan(4);
});

async function openDelegations(page: Page) {
  await page.goto("/account");
  const section = page.locator("section", {
    has: page.getByRole("heading", { name: "Acting on your behalf" }),
  });
  await expect(section.getByText("client-calls")).toBeVisible();
  await section.scrollIntoViewIfNeeded();
  return section;
}
