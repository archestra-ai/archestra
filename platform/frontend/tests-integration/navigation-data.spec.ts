import { makeAgent, makeAgentCatalog } from "../src/mocks/data/agents";
import { expect, test } from "./fixtures";

test("the default Agents view loads each of its lists once", async ({
  page,
  mswControl,
}) => {
  await mswControl.use({
    method: "get",
    url: "/api/agent-catalog",
    query: { pinned: "false" },
    body: makeAgentCatalog({
      agents: [makeAgent({ name: "Listed agent" })],
    }),
  });
  await mswControl.use({
    method: "get",
    url: "/api/agent-catalog",
    query: { pinned: "true" },
    body: makeAgentCatalog(),
  });
  const listRequests: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname === "/api/agent-catalog")
      listRequests.push(`pinned=${url.searchParams.get("pinned")}`);
  });
  await page.goto("/agents");
  await expect(page.getByText("Listed agent", { exact: true })).toBeVisible();
  // A real interaction establishes that the page settled. Before the fix,
  // mounting the default visibility filter asked for the list a second time.
  const select = page.getByRole("checkbox", {
    name: "Select Listed agent",
  });
  await select.click();
  await expect(select).toBeChecked();
  expect(listRequests.sort()).toEqual(["pinned=false", "pinned=true"]);
});

test("hovering the sidebar Agents link loads the page's code without requesting the catalog", async ({
  page,
}) => {
  await page.goto("/mcp/registry");
  const link = page.locator('a[href="/agents"]').first();
  await expect(link).toBeVisible();
  const scripts: string[] = [];
  const catalogRequests: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname === "/api/agent-catalog") catalogRequests.push(url.href);
    if (request.resourceType() === "script") scripts.push(url.pathname);
  });

  await link.hover();

  await expect.poll(() => scripts.length).toBeGreaterThan(0);
  // Long enough for a request the hover would cause to have been sent.
  await page.waitForTimeout(1000);
  expect(catalogRequests).toEqual([]);
});
