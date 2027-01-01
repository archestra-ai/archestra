import { makeAgent } from "../src/mocks/data/agents";
import { expect, test } from "./fixtures";

/**
 * My assets lists what the reader made, added or is required to have; the
 * registry in All settings lists everything they can open.
 */
const mine = makeAgent({ id: "a-mine", name: "Mine", scope: "personal" });
const shared = makeAgent({
  id: "a-shared",
  name: "Shared by Dana",
  authorId: "someone-else",
  scope: "org",
});

const EXCLUSIONS = {
  excludedToolIds: [],
  excludedSubagentIds: [],
  excludedConnectorIds: [],
};

const catalog = (agents: ReturnType<typeof makeAgent>[]) => ({
  data: agents.map((value) => ({ type: "agent", value })),
  pagination: {
    currentPage: 1,
    limit: 50,
    total: agents.length,
    totalPages: 1,
    hasNext: false,
    hasPrev: false,
  },
  totals: { agents: agents.length, externalAgents: 0 },
});

test.beforeEach(async ({ mswControl }) => {
  const url = "/api/agent-catalog";
  await mswControl.registerMany([
    { method: "get", url, body: catalog([mine, shared]) },
    { method: "get", url, query: { list: "mine" }, body: catalog([mine]) },
    { method: "get", url, query: { list: "new" }, body: catalog([shared]) },
    { method: "get", url, query: { pinned: "true" }, body: catalog([]) },
    {
      method: "get",
      url: "/api/my-list",
      body: [{ resource: "agent", id: shared.id, state: "new" }],
    },
    { method: "put", url: `/api/my-list/agent/${shared.id}`, body: [] },
  ]);
});

test("My assets shows only my list, and offers what is suggested", async ({
  page,
}) => {
  await page.goto("/next/agents");
  const main = page.locator("#main-content");
  await expect(
    main.getByRole("link", { name: "Mine", exact: true }),
  ).toBeVisible();
  await expect(
    main.getByRole("link", { name: shared.name, exact: true }),
  ).toHaveCount(0);

  await expect(main.getByText("1 new agent available to add")).toBeVisible();
  await main.getByRole("link", { name: "Review" }).click();
  await expect(
    main.getByRole("link", { name: shared.name, exact: true }),
  ).toBeVisible();
  const added = page.waitForRequest(
    (request) =>
      request.method() === "PUT" &&
      request.url().endsWith(`/api/my-list/agent/${shared.id}`),
  );
  await main.getByRole("button", { name: `Add ${shared.name}` }).click();
  expect((await added).postDataJSON()).toEqual({ inList: true });
});

test("the registry lists everything, and a record leads back to it", async ({
  page,
  mswControl,
}) => {
  const url = `/api/agents/${shared.id}`;
  await mswControl.registerMany([
    { method: "get", url, body: shared },
    ...[
      "tool-exclusions",
      "subagent-exclusions",
      "knowledge-source-exclusions",
    ].map((part) => ({
      method: "get" as const,
      url: `${url}/${part}`,
      body: EXCLUSIONS,
    })),
    {
      method: "get",
      url: `${url}/activation-skill-policy`,
      body: {
        mode: "all",
        revision: 0,
        allowedReferences: [],
        excludedReferences: [],
        hiddenAllowedCount: 0,
        hiddenExcludedCount: 0,
      },
    },
  ]);
  // An administrator sees what nobody shared with them from the start.
  const everything = page.waitForRequest(
    (request) =>
      request.url().includes("/api/agent-catalog") &&
      decodeURIComponent(request.url()).includes("others"),
  );
  // The sidebar's row opens it, as does the link on the page.
  await page.goto("/next/registries/skills");
  const main = page.locator("#main-content");
  await page.getByRole("link", { name: "Agents", exact: true }).click();
  await expect(page).toHaveURL(/\/next\/registries\/agents$/);
  await page.goto("/next/agents");
  await main.getByRole("link", { name: "All agents" }).click();
  await expect(page).toHaveURL(/\/next\/registries\/agents$/);
  await everything;
  await expect(
    main.getByRole("link", { name: "Mine", exact: true }),
  ).toBeVisible();
  await expect(
    main.getByRole("link", { name: shared.name, exact: true }),
  ).toBeVisible();

  const settings = page.getByRole("navigation", { name: "All settings" });
  await expect(
    settings.getByRole("link", { name: "All agents" }),
  ).toHaveAttribute("aria-current", "page");

  await main.getByRole("link", { name: shared.name, exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/next/agents/${shared.id}`));
  await expect(main.getByRole("link", { name: "All agents" })).toBeVisible();
  await expect(settings).toBeVisible();
});

test("an access filter opens the registry", async ({ page }) => {
  await page.goto("/next/agents?scope=built_in");
  await expect(page).toHaveURL(/\/next\/registries\/agents\?scope=built_in/);
});
