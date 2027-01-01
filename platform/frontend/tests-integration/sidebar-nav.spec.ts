import {
  adminScopedCapabilitiesSeed,
  makeUserPermissions,
} from "@/mocks/data/auth";
import { expect, test } from "./fixtures";
import type { MswControl } from "./helpers/msw-control";

/**
 * The sidebar lists the product's pages in one list of groups, with Workspace
 * settings at the foot. LLM Proxy's own pages (Model pools, Auto routing, Cost
 * management) show under it only while one of them is open.
 *
 * What these pin is the part that is easy to break silently: every row is
 * named and opens its page, each lights only for its own pages, and a group
 * disappears with its heading when the reader may open none of it.
 */

/** Rows of the list, in order, as a reader sees them on /agents. */
const MAIN_NAV = [
  "Dreamer",
  "Hand-offs",
  "Recurrent tasks",
  "Token saving",
  "Usage",
  "Chat",
  "Agents",
  "Skills & Prompts",
  "MCPs",
  "AGENTS.md",
  "Guardrails",
  "Devices",
  "LLM Proxy",
  "MCP Gateway",
];

/** LLM Proxy's own pages, listed under it while one of them is open. */
const LLM_PROXY_PAGES = ["Model pools", "Auto routing", "Cost management"];

function mainNav(page: import("@playwright/test").Page) {
  return page.getByRole("navigation", { name: "Main" });
}

/** The pages' rows: each group is a list named for it. */
function mainNavRows(page: import("@playwright/test").Page) {
  // A row's count badge is a link of its own, beside the row's.
  return mainNav(page).locator('ul[aria-label] a[data-sidebar="menu-button"]');
}

function sectionHeadings(page: import("@playwright/test").Page) {
  return mainNav(page).getByRole("heading");
}

function activeRow(page: import("@playwright/test").Page) {
  return mainNav(page).locator('a[data-active="true"]');
}

/** Chip suffixes ("Guardrails\nBeta") come from the row's badge, not its name. */
async function rowNames(page: import("@playwright/test").Page) {
  const texts = await mainNavRows(page).allInnerTexts();
  return texts.map((text) => text.split("\n")[0]);
}

async function setPermissions(
  { mswControl }: { mswControl: MswControl },
  overrides: Parameters<typeof makeUserPermissions>[0],
) {
  await mswControl.use({
    method: "get",
    url: "/api/user/permissions",
    body: makeUserPermissions(overrides),
  });
  // A page also opens through a grant on one of its objects, so a resource
  // the reader has no role action on loses its grants too.
  const withdrawn = Object.entries(overrides ?? {})
    .filter(([, actions]) => actions?.length === 0)
    .map(([resource]) => resource);
  await mswControl.use({
    method: "get",
    url: "/api/resource-permissions",
    body: adminScopedCapabilitiesSeed.filter(
      (grant) => !withdrawn.includes(grant.resource),
    ),
  });
}

test.describe("sidebar navigation", () => {
  test("names every page under its section heading", async ({ page }) => {
    await page.goto("/agents");

    await expect(mainNavRows(page).first()).toBeVisible();
    expect(await rowNames(page)).toEqual(MAIN_NAV);
    expect(await sectionHeadings(page).allInnerTexts()).toEqual([
      "My assets",
      "Safety",
      "Connect",
    ]);
  });

  test("opens a placeholder for a page that is not built yet", async ({
    page,
  }) => {
    await page.goto("/agents");
    for (const name of [
      "Hand-offs",
      "Recurrent tasks",
      "Token saving",
      "AGENTS.md",
    ]) {
      await mainNav(page).getByRole("link", { name, exact: true }).click();
      await expect(
        page.getByRole("heading", { level: 1, name, exact: true }),
      ).toBeVisible();
      await expect(page.getByText("Coming soon")).toBeVisible();
      await expect(activeRow(page)).toHaveText(name);
    }
  });

  test("lights only the row for the page that is open", async ({ page }) => {
    // Virtual keys live on the LLM Proxy page, so their pages select it, and
    // LLM Proxy's own pages show under it.
    await page.goto("/llm/proxy/virtual-keys");
    await expect(activeRow(page)).toHaveText(/^LLM Proxy/);
    const names = await rowNames(page);
    const proxyAt = names.indexOf("LLM Proxy");
    expect(
      names.slice(proxyAt + 1, proxyAt + 1 + LLM_PROXY_PAGES.length),
    ).toEqual(LLM_PROXY_PAGES);

    await page.goto("/llm/proxy");
    await expect(activeRow(page)).toHaveText(/^LLM Proxy/);

    await page.goto("/a2a/agents/new");
    await expect(page).toHaveURL(/\/agents\/a2a\/new$/);
    await expect(activeRow(page)).toHaveText(/^Agents/);
    await expect(
      page.getByRole("link", { name: /^External Agents/ }),
    ).toHaveCount(0);
  });

  test("points the one shared row at the page its reader may open", async ({
    page,
    mswControl,
  }) => {
    await setPermissions({ mswControl }, { llmLimit: [] });
    // Cost management is one of LLM Proxy's own pages: listed while one of
    // them is open.
    await page.goto("/llm/proxy");

    const row = mainNav(page).getByRole("link", {
      name: /^Cost management/,
    });
    await expect(row).toHaveAttribute("href", "/llm/cost-exports");
  });

  test("drops a row the reader may not open, and the group with the last of them", async ({
    page,
    mswControl,
  }) => {
    await setPermissions(
      { mswControl },
      { guardrailsPolicy: [], mcpGateway: [] },
    );
    await page.goto("/agents");

    const row = (name: string) =>
      mainNav(page).getByRole("link", { name, exact: true });
    await expect(row("LLM Proxy")).toBeVisible();
    await expect(row("MCP Gateway")).toHaveCount(0);
    await expect(row("Guardrails")).toHaveCount(0);
    await expect(sectionHeadings(page)).toHaveText(["My assets", "Connect"]);
  });
});
