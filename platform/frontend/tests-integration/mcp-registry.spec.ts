import { expect, test } from "./fixtures";

test.describe("MCP Registry", () => {
  for (const parameter of ["install", "manageUsers", "reauth"]) {
    test(`ignores a malformed ${parameter} link without a failed request`, async ({
      page,
      mcpRegistryPage,
    }) => {
      const errors: string[] = [];
      const lookups: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      page.on("request", (request) => {
        if (
          new URL(request.url()).pathname ===
          "/api/internal_mcp_catalog/invalid-catalog"
        ) {
          lookups.push(request.url());
        }
      });

      await page.goto(`/mcp/registry?${parameter}=invalid-catalog`);
      await expect(mcpRegistryPage.heading).toBeVisible();
      await expect(
        page.getByText("filesystem", { exact: true }).first(),
      ).toBeVisible();
      await expect(page.getByRole("dialog")).toHaveCount(0);
      expect(errors).toEqual([]);
      expect(lookups).toEqual([]);
    });
  }

  test("lists catalog items and opens the routed edit form", async ({
    mcpRegistryPage,
    page,
  }) => {
    await mcpRegistryPage.goto();
    await expect(mcpRegistryPage.heading).toBeVisible();

    const filesystemCard = mcpRegistryPage.cardForCatalogItem("filesystem");
    const githubCard = mcpRegistryPage.cardForCatalogItem("github");
    await expect(filesystemCard).toBeVisible();
    await expect(githubCard).toBeVisible();
    await expect(filesystemCard).toContainText(
      "Read and write files on the local filesystem.",
    );

    await mcpRegistryPage.settingsButtonFor("filesystem").click();
    await page.waitForURL(/\/mcp\/registry\/[^/?#]+$/);
    await page.getByRole("link", { name: "Edit" }).click();
    await page.waitForURL(/\/mcp\/registry\/[^/?#]+\/edit/);

    const nameInput = page.getByPlaceholder("e.g., GitHub MCP Server");
    await expect(nameInput).toHaveValue("filesystem");
  });

  test("renders no cards when catalog and servers are overridden to empty", async ({
    mcpRegistryPage,
    mswControl,
  }) => {
    await mswControl.use({
      method: "get",
      url: "/api/internal_mcp_catalog",
      body: [],
    });
    await mswControl.use({
      method: "get",
      url: "/api/mcp_server",
      body: [],
    });

    await mcpRegistryPage.goto();

    await expect(mcpRegistryPage.heading).toBeVisible();
    await expect(mcpRegistryPage.serverCards).toHaveCount(0);
  });

  test("overrides propagate to the browser MSW worker, not just SSR", async ({
    page,
    mcpRegistryPage,
    mswControl,
  }) => {
    const sentinel = [
      { id: "browser-sentinel", name: "browser-propagation-marker" },
    ];
    await mswControl.use({
      method: "get",
      url: "/api/internal_mcp_catalog",
      body: sentinel,
    });

    await mcpRegistryPage.goto();
    await expect(mcpRegistryPage.heading).toBeVisible();

    // Direct browser-side fetch — bypasses SSR data and exercises the
    // setupWorker handlers exclusively. If overrides only reached the Node
    // server, this would fall through to the base handler (2 catalog items).
    const browserResponse = await page.evaluate(async () => {
      const res = await fetch("/api/internal_mcp_catalog");
      return res.json();
    });
    expect(browserResponse).toEqual(sentinel);
  });

  test("repeated overrides for the same endpoint — browser sees the latest", async ({
    page,
    mcpRegistryPage,
    mswControl,
  }) => {
    await mcpRegistryPage.goto();
    await expect(mcpRegistryPage.heading).toBeVisible();

    await mswControl.use({
      method: "get",
      url: "/api/internal_mcp_catalog",
      body: [{ id: "first", name: "first" }],
    });
    await mswControl.use({
      method: "get",
      url: "/api/internal_mcp_catalog",
      body: [{ id: "second", name: "second" }],
    });

    // Node and browser handler chains must agree on which override wins.
    // The browser sync replays the registry one entry at a time so that
    // repeated POSTs of the same method+url stack in latest-first order
    // exactly like the Node-side `server.use(...)` calls do.
    const browserResult = await page.evaluate(async () => {
      const res = await fetch("/api/internal_mcp_catalog");
      return res.json();
    });
    expect(browserResult).toEqual([{ id: "second", name: "second" }]);
  });

  test("overrides registered AFTER navigation reach the browser worker", async ({
    page,
    mcpRegistryPage,
    mswControl,
  }) => {
    // Navigate first — MswInit completes its initial registry replay before
    // any override exists. The override below is "late": registered after
    // the page has mounted.
    await mcpRegistryPage.goto();
    await expect(mcpRegistryPage.heading).toBeVisible();

    // Confirm the baseline is in effect at this point.
    const baseline = await page.evaluate(async () => {
      const res = await fetch("/api/internal_mcp_catalog");
      return res.json();
    });
    expect(baseline).toHaveLength(2);

    // Late override.
    const sentinel = [{ id: "late-marker", name: "late-marker" }];
    await mswControl.use({
      method: "get",
      url: "/api/internal_mcp_catalog",
      body: sentinel,
    });

    // Without live propagation the browser would still return the baseline
    // here — the worker only ran an initial registry replay at startup.
    const overridden = await page.evaluate(async () => {
      const res = await fetch("/api/internal_mcp_catalog");
      return res.json();
    });
    expect(overridden).toEqual(sentinel);
  });
});
