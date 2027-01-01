import type { archestraApiTypes } from "@archestra/shared";
import { makeUserPermissions } from "../src/mocks/data/auth";
import { makeCatalogItem } from "../src/mocks/data/catalog";
import { makeInstalledServer } from "../src/mocks/data/servers";
import { expect, test } from "./fixtures";

type Inventory = archestraApiTypes.GetMyAiResponses["200"];

let items = 0;
const item = (name: string) =>
  makeCatalogItem({
    id: `12345678-1234-4234-8234-1234567891${String(items++).padStart(2, "0")}`,
    name,
    serverType: "remote",
    serverUrl: `https://${name}.example/mcp`,
    authorId: "someone-else",
  });
const healthy = {
  oauthRefreshError: undefined,
  oauthRefreshErrorMessage: undefined,
  oauthRefreshErrorDescription: undefined,
  oauthRefreshFailedAt: undefined,
};
const offered = ["a", "b", "c", "d", "e", "f", "g"].map((letter) =>
  item(`${letter}-server`),
);
const mine = item("mine");
const installOf = (catalog: ReturnType<typeof item>) =>
  makeInstalledServer({
    id: `server-${catalog.id}`,
    name: catalog.name,
    catalogId: catalog.id,
    serverType: "remote",
    ...healthy,
  });

test.beforeEach(async ({ mswControl }) => {
  await mswControl.registerMany([
    {
      method: "get",
      url: "/api/internal_mcp_catalog",
      body: [...offered, mine],
    },
    { method: "get", url: "/api/mcp_server", body: [installOf(mine)] },
    {
      method: "get",
      url: "/api/my-list",
      body: [
        { resource: "mcpRegistry", id: offered[6].id, state: "new" },
        { resource: "mcpRegistry", id: mine.id, state: "added" },
      ],
    },
  ]);
});

test("offers what isn't theirs yet, suggested first, and opens the whole list in place", async ({
  page,
}) => {
  await page.goto("/next/mcp/registry");
  const available = page.getByRole("region", { name: "Available" });
  const yours = page.getByRole("region", { name: "Yours" });
  await expect(available.getByRole("row")).toHaveCount(5);
  await expect(available.getByRole("row").first()).toContainText("g-server");
  await expect(available.getByRole("row").first()).toContainText("Suggested");
  await expect(yours.getByRole("link", { name: "mine" })).toBeVisible();
  await expect(yours.getByRole("link", { name: "a-server" })).toHaveCount(0);

  await available.getByRole("button", { name: "Show all 7" }).click();
  await expect(available.getByRole("link", { name: /-server$/ })).toHaveCount(
    7,
  );
  await available.getByPlaceholder("Search available").fill("c-ser");
  await expect(available.getByRole("link", { name: /-server$/ })).toHaveCount(
    1,
  );
  await expect(yours.getByRole("link", { name: "mine" })).toBeVisible();

  await available.getByRole("button", { name: "Show fewer" }).click();
  await expect(available.getByRole("link", { name: /-server$/ })).toHaveCount(
    5,
  );
});

test("an added server keeps its row and is theirs at once", async ({
  page,
  mswControl,
}) => {
  const added = offered[1];
  await mswControl.use({
    method: "post",
    url: "/api/mcp_server",
    body: installOf(added),
  });
  await page.goto("/next/mcp/registry");
  const available = page.getByRole("region", { name: "Available" });
  const yours = page.getByRole("region", { name: "Yours" });
  const names = () =>
    available.getByRole("link", { name: /^.-server$/ }).allTextContents();
  await expect(available.getByRole("row")).toHaveCount(5);
  const before = await names();
  await mswControl.use({
    method: "get",
    url: "/api/mcp_server",
    body: [installOf(mine), installOf(added)],
  });
  await available.getByRole("button", { name: `Add ${added.name}` }).click();
  const confirm = page.getByRole("dialog").getByRole("button", {
    name: "Install",
    exact: true,
  });
  await confirm.or(available.getByText("Added", { exact: true })).waitFor();
  if (await confirm.isVisible()) await confirm.click();

  await expect(available.getByText("Added", { exact: true })).toBeVisible();
  await expect(
    available.getByRole("link", { name: `Open ${added.name}` }),
  ).toBeVisible();
  await expect(yours.getByRole("link", { name: added.name })).toBeVisible();
  expect(await names()).toEqual(before);
  await expect(
    available.getByRole("button", { name: "Show all 6" }),
  ).toBeVisible();
});

test("one search covers both lists until the whole list is open", async ({
  page,
}) => {
  await page.goto("/next/mcp/registry?search=server");
  const main = page.locator("#main-content");
  await expect(main.getByRole("heading", { name: "Results" })).toBeVisible();
  await expect(main.getByRole("link", { name: "a-server" })).toBeVisible();
  await expect(main.getByRole("heading", { name: "Available" })).toBeVisible();
});

test("servers found on their computer can be added", async ({
  page,
  mswControl,
}) => {
  const server = (
    name: string,
    registry: Inventory["servers"][number]["registry"],
  ): Inventory["servers"][number] => ({
    id: `device-${name}`,
    name,
    transport: "http",
    inlineValueCount: 0,
    sources: [
      {
        harness: "claude_code",
        scope: "user",
        scopeRef: null,
        name,
        enabled: true,
      },
    ],
    config: {
      url: `https://${name}.example/mcp`,
      headers: { Authorization: "" },
    },
    registry,
  });
  await mswControl.use({
    method: "get",
    url: "/api/my-ai",
    body: {
      computer: null,
      servers: [
        server("notes", null),
        server("a-server", { id: offered[0].id, inList: false }),
        server("mine", { id: mine.id, inList: true }),
      ],
      skills: [],
    } as unknown as Inventory,
  });
  await page.goto("/next/mcp/registry");
  const yours = page.getByRole("region", { name: "Yours" });
  await expect(
    yours.getByRole("button", { name: "Add a-server" }),
  ).toBeVisible();
  await expect(yours.getByText("mine", { exact: true })).toHaveCount(1);

  await yours.getByRole("link", { name: "Add notes" }).click();
  await expect(page).toHaveURL(/\/new\?device=device-notes$/);
  await expect(page.getByLabel(/^Name/).first()).toHaveValue("notes");
  await expect(page.getByLabel(/Server URL/)).toHaveValue(
    "https://notes.example/mcp",
  );
});

test("a member has no way into the whole registry, nor to new servers", async ({
  page,
  mswControl,
}) => {
  await mswControl.registerMany([
    {
      method: "get",
      url: "/api/user/permissions",
      body: makeUserPermissions({ mcpRegistry: ["read"] }),
    },
    { method: "get", url: "/api/resource-permissions", body: [] },
  ]);
  await page.goto("/next/mcp/registry");
  const main = page.locator("#main-content");
  await expect(
    main.getByRole("button", { name: "Add a-server" }),
  ).toBeVisible();
  await expect(main.getByText("New MCP server")).toHaveCount(0);
  await expect(main.getByText("Manage all", { exact: true })).toHaveCount(0);
});

test("a new server starts from scratch or from the online catalog", async ({
  page,
}) => {
  await page.goto("/next/mcp/registry");
  await page.getByRole("button", { name: "New MCP server" }).click();
  await expect(page.getByRole("menuitem")).toHaveText([
    "Start from scratch",
    "Select from online catalog",
  ]);
  await page.getByRole("menuitem", { name: "Start from scratch" }).click();
  await expect(page.getByLabel(/^Name/).first()).toHaveValue("");
  await expect(page.getByRole("button", { name: "Add Server" })).toBeVisible();
});
