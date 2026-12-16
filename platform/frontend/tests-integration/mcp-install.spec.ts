import { makeUserPermissions } from "../src/mocks/data/auth";
import { makeCatalogItem } from "../src/mocks/data/catalog";
import { makeInstalledServer } from "../src/mocks/data/servers";
import { expect, test } from "./fixtures";

function makeConfidentialOAuthCatalog() {
  const serverUrl = "https://mcp.example.com/mcp";
  return makeCatalogItem({
    id: "12345678-1234-4234-8234-123456789020",
    name: "Confidential OAuth MCP",
    serverType: "remote",
    instructions:
      "Get the app credentials from [the provider](https://example.test/apps).",
    serverUrl,
    requiresAuth: true,
    multitenant: true,
    oauthConfig: {
      name: "Confidential OAuth",
      server_url: serverUrl,
      client_id: "",
      requires_client_credentials: true,
      redirect_uris: ["http://localhost:3000/oauth-callback"],
      scopes: [],
      default_scopes: [],
      supports_resource_metadata: true,
    },
  });
}

test.describe("Add Remote MCP Server", () => {
  test("A configured client requires both app credentials before Test Connection and accepts a saved secret", async ({
    page,
    context,
    mswControl,
  }) => {
    const catalog = makeConfidentialOAuthCatalog();
    const url = `/api/internal_mcp_catalog/${catalog.id}`;
    const editUrl = `/mcp/registry/${catalog.id}/edit`;
    await mswControl.use({ method: "get", url, body: catalog });

    // This old deep link cannot bypass configuration.
    await page.goto(`${editUrl}?step=test`);
    const clientId = page.getByLabel(/Client ID/);
    const secret = page.getByLabel(/Client Secret/);
    await expect(clientId).toBeVisible();
    await expect(
      page.getByRole("link", { name: "the provider" }),
    ).toHaveAttribute("href", "https://example.test/apps");
    await expect(
      page.getByText("App credentials", { exact: true }),
    ).toBeVisible();
    const callback = "https://demo.example.test/callback";
    const callbackField = page.getByLabel(/MCP OAuth callback URIs/);
    const originalCallback = await callbackField.inputValue();
    await callbackField.fill(
      `${callback}, https://example.test/second-callback`,
    );
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await page
      .getByRole("button", { name: "Copy to clipboard", exact: true })
      .click();
    await expect
      .poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toBe(callback);
    await callbackField.fill(originalCallback);

    await page
      .getByRole("button", { name: "Test Connection", exact: true })
      .click();
    await expect(page.getByText("Enter the Client ID.")).toBeVisible();
    await expect(page.getByText("Enter the Client Secret.")).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Install", exact: true }),
    ).toHaveCount(0);

    const saved = {
      ...catalog,
      oauthConfig: { ...catalog.oauthConfig, client_id: "fixture-client-id" },
      clientSecretId: "fixture-stored-secret-reference",
    };
    // PUT is authoritative: a slow GET must not return the wizard to Configuration.
    await mswControl.registerMany([
      { method: "put", url, body: saved },
      { method: "get", url, body: saved, delayMs: 10_000 },
    ]);
    await clientId.fill("fixture-client-id");
    await secret.fill("fixture-client-secret");
    await page.getByRole("button", { name: "Save & Continue" }).click();
    await expect(
      page.getByRole("button", { name: "Install", exact: true }),
    ).toBeVisible({ timeout: 3_000 });

    await mswControl.use({ method: "get", url, body: saved });
    await page.goto(`${editUrl}?step=configuration`);
    await expect(clientId).toHaveValue("fixture-client-id");
    await expect(secret).toHaveValue("");
    await page
      .getByRole("button", { name: "Test Connection", exact: true })
      .click();
    await expect(
      page.getByRole("button", { name: "Install", exact: true }),
    ).toBeVisible();
  });

  test("A configured client tells details-only editors who can add the missing credentials", async ({
    page,
    mswControl,
  }) => {
    const catalog = makeConfidentialOAuthCatalog();
    await mswControl.registerMany([
      {
        method: "get",
        url: `/api/internal_mcp_catalog/${catalog.id}`,
        body: catalog,
      },
      {
        method: "get",
        url: "/api/user/permissions",
        body: makeUserPermissions({ mcpRegistry: ["read", "update"] }),
      },
      { method: "get", url: "/api/resource-permissions", body: [] },
    ]);

    await page.goto(`/mcp/registry/${catalog.id}/edit?step=test`);
    await expect(
      page.getByText(
        /Ask someone who can change this server’s connection settings/,
      ),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Test Connection", exact: true }),
    ).toBeDisabled();
    await expect(page.getByLabel(/Client Secret/)).not.toBeVisible();
    await expect(
      page.getByRole("link", { name: "the provider" }),
    ).toBeVisible();
  });

  test("no-auth remote: create + install reports a working connection", async ({
    page,
    mcpRegistryPage,
    mswControl,
  }) => {
    const newCatalogItem = makeCatalogItem({
      id: "12345678-1234-4234-8234-123456789021",
      name: "test-remote-noauth",
      serverType: "remote",
      multitenant: true,
      requiresAuth: false,
      serverUrl: "https://example.test/mcp",
      toolCount: 3,
    });
    const installedServer = makeInstalledServer({
      id: "test-server-remote",
      name: "test-remote-noauth",
      catalogId: newCatalogItem.id,
      serverType: "remote",
      localInstallationStatus: "success",
    });

    await mcpRegistryPage.goto();
    await expect(mcpRegistryPage.heading).toBeVisible();

    await mswControl.use({
      method: "post",
      url: "/api/internal_mcp_catalog",
      body: newCatalogItem,
    });
    // Creating the item routes to /mcp/registry/:id/edit?step=test, which
    // resolves the item from the catalog list.
    await mswControl.use({
      method: "get",
      url: "/api/internal_mcp_catalog",
      body: [newCatalogItem],
    });
    await mswControl.use({
      method: "post",
      url: "/api/mcp_server",
      body: installedServer,
    });

    await page.getByRole("button", { name: "Add MCP Server" }).click();
    await page.getByRole("button", { name: "Start from scratch" }).click();
    await page
      .locator("label", { has: page.getByRole("radio", { name: /^Remote/ }) })
      .click();

    await page
      .getByRole("textbox", { name: "Name *" })
      .fill("test-remote-noauth");
    await page
      .getByRole("textbox", { name: "Server URL *" })
      .fill("https://example.test/mcp");

    await page.getByRole("button", { name: "Add Server" }).click();

    // Creating the item continues on the setup wizard's "Test connection"
    // step. Its Install button installs a no-auth remote directly (no
    // dialog), then refetches the servers list — which now reports the
    // successful connection.
    const installButton = page.getByRole("button", {
      name: "Install",
      exact: true,
    });
    await expect(installButton).toBeVisible();
    await mswControl.use({
      method: "get",
      url: "/api/mcp_server",
      body: [installedServer],
    });

    // Retry the click: a click landing before React attaches the handler is
    // silently lost (same next-dev quirk skill-share.spec works around).
    // Installing is idempotent against the mocked POST, so re-clicking is safe.
    // Click only while the button is still there: once a click lands, the
    // step replaces it, and a click waiting for a button that is gone would
    // spend the whole retry budget while "Connected" is on its way.
    await expect(async () => {
      if (await installButton.isVisible()) {
        await installButton.click({ timeout: 2_000 });
      }
      await expect(page.getByText("Connected", { exact: true })).toBeVisible({
        timeout: 3_000,
      });
    }).toPass({ timeout: 30_000 });
  });

  test("bearer-token remote: install failure surfaces the connection error", async ({
    page,
    mcpRegistryPage,
    mswControl,
  }) => {
    const newCatalogItem = makeCatalogItem({
      id: "12345678-1234-4234-8234-123456789022",
      name: "test-remote-bearer",
      serverType: "remote",
      multitenant: true,
      requiresAuth: true,
      serverUrl: "https://example.test/mcp",
      toolCount: 0,
      // The bearer-auth picker writes this userConfig shape; the install
      // dialog reads it to render the "Access Token *" input. See
      // mcp-catalog-form.utils.ts buildUserConfigForAuth().
      userConfig: {
        access_token: {
          type: "string",
          title: "Access Token",
          description: "Token for authentication",
          required: true,
          sensitive: true,
        },
      },
    });

    await mcpRegistryPage.goto();
    await expect(mcpRegistryPage.heading).toBeVisible();

    await mswControl.use({
      method: "post",
      url: "/api/internal_mcp_catalog",
      body: newCatalogItem,
    });
    // Creating the item routes to /mcp/registry/:id/edit?step=test, which
    // resolves the item from the catalog list.
    await mswControl.use({
      method: "get",
      url: "/api/internal_mcp_catalog",
      body: [newCatalogItem],
    });
    await mswControl.use({
      method: "post",
      url: "/api/mcp_server",
      status: 400,
      body: {
        error: {
          message: "Failed to connect to MCP server",
          type: "api_internal_server_error",
        },
      },
    });

    await page.getByRole("button", { name: "Add MCP Server" }).click();
    await page.getByRole("button", { name: "Start from scratch" }).click();
    await page
      .locator("label", { has: page.getByRole("radio", { name: /^Remote/ }) })
      .click();

    await page
      .getByRole("textbox", { name: "Name *" })
      .fill("test-remote-bearer");
    await page
      .getByRole("textbox", { name: "Server URL *" })
      .fill("https://example.test/mcp");
    // The auth picker is rendered as buttons (was a radio in older versions);
    // "Token header" selects bearer-token auth.
    await page.getByRole("button", { name: /Token header/ }).click();

    await page.getByRole("button", { name: "Add Server" }).click();

    // The setup wizard's "Test connection" step opens the install dialog to
    // collect the token (the item has promptable userConfig). Retry the
    // click: a click landing before React attaches the handler is silently
    // lost (same next-dev quirk skill-share.spec works around). "Install" is
    // matched exactly — the form's auth/env labels contain "installation".
    const installDialog = page
      .getByRole("dialog")
      .filter({ hasText: /Install Server/ });
    const stepInstallButton = page.getByRole("button", {
      name: "Install",
      exact: true,
    });
    await expect(stepInstallButton).toBeVisible();
    await expect(async () => {
      await stepInstallButton.click();
      await expect(installDialog).toBeVisible({ timeout: 3_000 });
    }).toPass({ timeout: 30_000 });

    await installDialog
      .getByRole("textbox", { name: "Access Token *" })
      .fill("fake-token");

    await installDialog.getByRole("button", { name: "Install" }).click();

    await expect(installDialog.getByText("Connection failed")).toBeVisible();
    const diagnostic = installDialog.getByText(
      "Failed to connect to MCP server",
      { exact: true },
    );
    await expect(diagnostic).not.toBeVisible();
    await installDialog
      .getByRole("button", { name: "Show diagnostics" })
      .click();
    await expect(diagnostic).toBeVisible();
    await installDialog
      .getByRole("button", { name: "Hide diagnostics" })
      .click();
    await expect(diagnostic).not.toBeVisible();
    await expect(
      installDialog.getByRole("button", { name: "Install" }),
    ).toBeEnabled();
  });
});
