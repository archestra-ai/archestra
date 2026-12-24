import type { APIRequestContext } from "@playwright/test";
import {
  adminScopedCapabilitiesSeed,
  makeUserPermissions,
} from "@/mocks/data/auth";
import { expect, test } from "./fixtures";
import type { MswControl } from "./helpers/msw-control";

/**
 * The Studio area of the sidebar lists its pages in groups: the agents' own
 * pages first with no heading, then MCP, LLM and Insights under small
 * title-case headings. A page that shares a tab bar with its siblings has one
 * row (Model providers, Knowledge Base), and LLM Proxy's own pages (Model
 * pools, Auto routing, Cost management) show under it only while one of them
 * is open.
 *
 * What these pin is the part that is easy to break silently: every page is
 * reachable and named, each row lights only for its own pages, each shared
 * row opens the page its reader may actually see, a group disappears with
 * its heading when the reader may open none of it, and Plugins remains
 * available whatever the `plugins` feature flag says.
 */

/** Rows of the Studio list, in order, as a reader sees them on /agents. */
const STUDIO_NAV = [
  "Agents",
  "Guardrails",
  "Skills",
  "Plugins",
  "Knowledge Base",
  "MCP Registry",
  "MCP Gateways",
  "Model providers",
  "LLM Proxy",
  "Usage",
  "Logs",
  "Nocturne",
];

/** LLM Proxy's own pages, listed under it while one of them is open. */
const LLM_PROXY_PAGES = ["Model pools", "Auto routing", "Cost management"];

function studioNav(page: import("@playwright/test").Page) {
  return page.getByRole("navigation", { name: "Studio" });
}

/** The Studio pages' rows: each group is a list named for it. The community
 * links below them are a list with no name. */
function studioNavRows(page: import("@playwright/test").Page) {
  // A row's count badge is a link of its own, beside the row's.
  return studioNav(page).locator(
    'ul[aria-label] a[data-sidebar="menu-button"]',
  );
}

function sectionHeadings(page: import("@playwright/test").Page) {
  return studioNav(page).getByRole("heading");
}

function activeRow(page: import("@playwright/test").Page) {
  return studioNav(page).locator('a[data-active="true"]');
}

/** Chip suffixes ("Guardrails\nBeta") come from the row's badge, not its name. */
async function rowNames(page: import("@playwright/test").Page) {
  const texts = await studioNavRows(page).allInnerTexts();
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

async function disablePluginsFlag({
  mswControl,
  request,
}: {
  mswControl: MswControl;
  request: APIRequestContext;
}) {
  const config = await (
    await request.get("/internal-test/api/api/config")
  ).json();
  await mswControl.use({
    method: "get",
    url: "/api/config",
    body: {
      ...config,
      features: { ...config.features, plugins: false },
    },
  });
}

test.describe("studio sidebar navigation", () => {
  test("names every studio page under its section heading", async ({
    page,
  }) => {
    await page.goto("/agents");

    await expect(studioNavRows(page).first()).toBeVisible();
    expect(await rowNames(page)).toEqual(STUDIO_NAV);
    // Title case, not caps: set in caps these read as peers of the rows under
    // them. The agents' own pages lead with no heading.
    expect(await sectionHeadings(page).allInnerTexts()).toEqual([
      "MCP",
      "LLM",
      "Insights",
    ]);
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

    const row = studioNav(page).getByRole("link", {
      name: /^Cost management/,
    });
    await expect(row).toHaveAttribute("href", "/llm/cost-exports");
  });

  test("keeps Model providers selected when switching between its tabs", async ({
    page,
  }) => {
    await page.goto("/llm/model-providers");
    await expect(activeRow(page)).toHaveText(/^Model providers/);
    await page.getByRole("link", { name: "Models", exact: true }).click();
    await expect(page).toHaveURL(/\/llm\/models$/);
    await expect(activeRow(page)).toHaveText(/^Model providers/);
    await page
      .getByRole("link", { name: "Subscriptions & API Keys", exact: true })
      .click();
    await expect(page).toHaveURL(/\/llm\/model-providers$/);
    await expect(activeRow(page)).toHaveText(/^Model providers/);
  });

  test("opens Models from the shared sidebar row for a Models-only reader", async ({
    page,
    mswControl,
  }) => {
    await setPermissions({ mswControl }, { llmProviderApiKey: [] });
    await page.goto("/agents");

    const row = studioNav(page).getByRole("link", {
      name: /^Model providers/,
    });
    await expect(row).toHaveAttribute("href", "/llm/models");
    await row.click();
    await expect(page).toHaveURL(/\/llm\/models$/);
    await expect(
      page.getByRole("link", { name: "Subscriptions & API Keys", exact: true }),
    ).toHaveCount(0);
  });

  test("drops a row the reader may not open, and the group with the last of them", async ({
    page,
    mswControl,
  }) => {
    await setPermissions(
      { mswControl },
      { knowledgeSource: [], mcpRegistry: [], mcpGateway: [] },
    );
    await page.goto("/agents");

    await expect(studioNavRows(page).first()).toBeVisible();
    const names = await rowNames(page);
    expect(names).not.toContain("Knowledge Base");
    // Its siblings are gated separately and stay.
    expect(names).toContain("Skills");
    // Every MCP row is gone, so its heading goes with them.
    expect(names).not.toContain("MCP Registry");
    expect(names).not.toContain("MCP Gateways");
    expect(await sectionHeadings(page).allInnerTexts()).toEqual([
      "LLM",
      "Insights",
    ]);
  });

  test("offers Plugins whatever the plugins feature flag", async ({
    page,
    mswControl,
    request,
  }) => {
    await disablePluginsFlag({ mswControl, request });
    await page.goto("/agents");

    await expect(
      studioNav(page).getByRole("link", { name: /^Plugins/ }),
    ).toBeVisible();
    expect(await rowNames(page)).toEqual(STUDIO_NAV);
  });
});
