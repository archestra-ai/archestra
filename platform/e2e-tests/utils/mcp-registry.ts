import { E2eTestId, getManageCredentialsButtonTestId } from "@archestra/shared";
import type { Page } from "@playwright/test";
import { UI_BASE_URL } from "../consts";
import { expect, goToPage } from "../fixtures";
import { clickButton, closeOpenDialogs } from "./dialogs";
import { openManageCredentialsDialog } from "./mcp-gateway";

export async function goToMcpRegistry(page: Page): Promise<void> {
  await goToPage(page, "/mcp/registry");
  await page.waitForLoadState("domcontentloaded");
}

async function filterMcpRegistryByName(
  page: Page,
  catalogItemName: string,
): Promise<void> {
  const searchInput = page.getByRole("textbox", {
    name: "Search MCP servers by name",
  });
  await expect(searchInput).toBeVisible({ timeout: 10_000 });
  await searchInput.fill(catalogItemName);
}

/** Clicks "Add MCP Server" on the registry list, which navigates to the
 * routed /mcp/registry/new setup wizard. */
export async function goToAddMcpServerPage(page: Page): Promise<void> {
  await clickButton({
    page,
    options: { name: "Add MCP Server" },
  });
  await page.waitForLoadState("domcontentloaded");
}

export async function submitAddServer(page: Page): Promise<void> {
  await clickButton({ page, options: { name: "Add Server" } });
  await page.waitForLoadState("domcontentloaded");
}

export async function waitForInstallDialog(
  page: Page,
  options?: { titlePattern?: RegExp; timeoutMs?: number },
): Promise<void> {
  const titlePattern = options?.titlePattern ?? /Install -|Install Server/;
  const timeoutMs = options?.timeoutMs ?? 30_000;
  await page
    .getByRole("dialog")
    .filter({ hasText: titlePattern })
    .waitFor({ state: "visible", timeout: timeoutMs });
}

export async function installMcpServer(page: Page): Promise<void> {
  // Scope to the open install dialog — pages like the setup wizard's "Test
  // connection" step render their own "Install" button behind the dialog.
  await page
    .getByRole("dialog")
    .filter({ visible: true })
    .last()
    .getByRole("button", { name: "Install", disabled: false })
    .click();
  await page.waitForLoadState("domcontentloaded");
}

async function _selectTeamCredentialType(
  page: Page,
  teamName: string,
): Promise<void> {
  await page.getByTestId(E2eTestId.SelectCredentialTypeTeamDropdown).click();
  await page.getByRole("option", { name: teamName }).click();
}

export async function waitForMcpServerCard(
  page: Page,
  catalogItemName: string,
): Promise<void> {
  await filterMcpRegistryByName(page, catalogItemName);
  await page
    .getByTestId(`${E2eTestId.McpServerCard}-${catalogItemName}`)
    .waitFor({ state: "visible", timeout: 30_000 });
}

/**
 * Poll `GET /api/mcp_server/:id` until `localInstallationStatus` reaches
 * `"success"`. Used when the install path went via the API (so the
 * registry DOM doesn't refresh on its own and `waitForMcpServerToolsDiscovered`
 * has nothing to react to). Fails fast on backend `"error"` status with the
 * error message attached; treats a 404 as "row not yet visible, keep
 * polling" to absorb a brief window between the install POST returning
 * and the row becoming queryable.
 */
export async function waitForMcpServerReadyById(
  page: Page,
  mcpServerId: string,
  options?: { timeoutMs?: number },
): Promise<void> {
  const timeoutMs = options?.timeoutMs ?? 120_000;
  const start = Date.now();
  let delay = 500;
  let lastObserved: string | null = null;
  while (Date.now() - start < timeoutMs) {
    const response = await page.request.get(
      `${UI_BASE_URL}/api/mcp_server/${mcpServerId}`,
      { headers: { Origin: UI_BASE_URL } },
    );
    const status = response.status();
    if (status === 404) {
      lastObserved = "not-found";
    } else if (response.ok()) {
      const server = (await response.json()) as {
        localInstallationStatus?: string;
        localInstallationError?: string | null;
      };
      lastObserved = server.localInstallationStatus ?? "unknown";
      if (lastObserved === "success") {
        return;
      }
      if (lastObserved === "error") {
        throw new Error(
          `MCP server ${mcpServerId} install failed: ${server.localInstallationError ?? "unknown error"}`,
        );
      }
    } else if (status >= 400 && status < 500) {
      // Permanent client errors (401 unauthorized, 403 forbidden) — fail
      // fast rather than retrying to the 120s timeout.
      throw new Error(
        `MCP server ${mcpServerId} status fetch returned ${status}: ${await response.text()}`,
      );
    } else {
      // 5xx — keep polling, but record so the final timeout message is
      // diagnostic rather than the previous-iteration's stale value.
      lastObserved = `transient-${status}`;
    }
    await new Promise((resolve) => setTimeout(resolve, delay));
    delay = Math.min(delay * 1.5, 5000);
  }
  throw new Error(
    `MCP server ${mcpServerId} did not reach localInstallationStatus="success" within ${timeoutMs}ms (last observed: ${lastObserved ?? "n/a"})`,
  );
}

export async function waitForMcpServerAbsent(
  page: Page,
  mcpServerId: string,
  options?: { timeoutMs?: number },
): Promise<void> {
  const timeoutMs = options?.timeoutMs ?? 60_000;
  const start = Date.now();
  let delay = 500;
  let lastStatus: number | null = null;
  while (Date.now() - start < timeoutMs) {
    const response = await page.request.get(
      `${UI_BASE_URL}/api/mcp_server/${mcpServerId}`,
      { headers: { Origin: UI_BASE_URL } },
    );
    lastStatus = response.status();
    // Revoking a credential deletes its MCP server via async K8s pod
    // teardown; the row (and thus a 200) persists until teardown finishes.
    // A 404 is the authoritative "actually gone" signal.
    if (lastStatus === 404) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, delay));
    delay = Math.min(delay * 1.5, 5000);
  }
  throw new Error(
    `MCP server ${mcpServerId} was not deleted (never returned 404) within ${timeoutMs}ms (last status: ${lastStatus ?? "n/a"})`,
  );
}

export async function waitForMcpServerToolsDiscovered(
  page: Page,
  catalogItemName?: string,
  options?: { timeoutMs?: number },
): Promise<void> {
  const scope = catalogItemName
    ? page.getByTestId(`${E2eTestId.McpServerCard}-${catalogItemName}`)
    : page;
  const toolsCount = scope
    .getByTestId(E2eTestId.McpServerToolsCount)
    .getByText(/\d+/);
  // Per-connection banners suffix the testid (e.g. "-default"), so prefix-
  // match within the card scope rather than expecting an exact id.
  const errorBanner = scope
    .locator("[data-testid^='mcp-server-error-']")
    .first();

  await expect
    .poll(
      async () => {
        if (await toolsCount.isVisible().catch(() => false)) {
          return { state: "ready" as const };
        }

        if (await errorBanner.isVisible().catch(() => false)) {
          return {
            state: "error" as const,
            message: (await errorBanner.textContent().catch(() => "")) ?? "",
          };
        }

        return { state: "pending" as const };
      },
      {
        timeout: options?.timeoutMs ?? 120_000,
        intervals: [500, 1000, 2000, 5000],
      },
    )
    .toMatchObject({ state: "ready" });
}

async function openCatalogItemConnectDialog(
  page: Page,
  catalogItemName: string,
  options?: { timeoutMs?: number },
): Promise<void> {
  // 60s, not 30s: on standard GitHub-hosted runners the card can spend a
  // while with its Install button legitimately absent (e.g. the viewer's own
  // just-triggered install still settling) before it renders.
  const timeoutMs = options?.timeoutMs ?? 60_000;
  const connectButton = page.getByTestId(
    `${E2eTestId.ConnectCatalogItemButton}-${catalogItemName}`,
  );
  // Re-apply the filter until the card appears instead of filling once and
  // waiting: on slow runners a fill() can land before React hydration
  // attaches the input's onChange, so the DOM holds the text but the list
  // state never filters — no amount of waiting shows the button then.
  await expect
    .poll(
      async () => {
        await filterMcpRegistryByName(page, catalogItemName);
        return connectButton.isVisible().catch(() => false);
      },
      { timeout: timeoutMs, intervals: [1_000, 2_000, 3_000] },
    )
    .toBe(true);
  await expect(connectButton).toBeEnabled({ timeout: timeoutMs });
  await connectButton.click({ timeout: timeoutMs });
}

export async function installLocalCatalogItem(params: {
  page: Page;
  catalogItemName: string;
  envValues?: Record<string, string>;
  expectDialog?: boolean;
  vaultSecretName?: string;
  vaultSecretKey?: string;
  timeoutMs?: number;
}): Promise<void> {
  await openCatalogItemConnectDialog(params.page, params.catalogItemName, {
    timeoutMs: params.timeoutMs,
  });

  const shouldWaitForDialog =
    params.expectDialog ?? Object.keys(params.envValues ?? {}).length > 0;
  if (!shouldWaitForDialog) {
    if (await maybeWaitForInstallDialog(params.page, params.timeoutMs)) {
      await installMcpServer(params.page);
      await waitForInstalledCardActions(params.page, params.catalogItemName);
      await waitForMcpServerToolsDiscovered(
        params.page,
        params.catalogItemName,
      );
    }
    return;
  }

  await waitForInstallDialog(params.page, { timeoutMs: params.timeoutMs });

  await maybeSelectVaultSecret(params.page, {
    secretName: params.vaultSecretName,
    secretKey: params.vaultSecretKey,
  });
  await fillInstallDialogEnvValues(params.page, params.envValues);

  await installMcpServer(params.page);
  await waitForInstalledCardActions(params.page, params.catalogItemName);
  await waitForMcpServerToolsDiscovered(params.page, params.catalogItemName);
}

export async function addSharedLocalConnection(params: {
  page: Page;
  catalogItemName: string;
  teamName: string;
  envValues?: Record<string, string>;
  expectDialog?: boolean;
  timeoutMs?: number;
}): Promise<void> {
  // Opens the item detail page's Credentials section, where team/org connections
  // are added through the "Add service account" dialog.
  await openManageCredentialsDialog(params.page, params.catalogItemName);
  await params.page
    .getByTestId(E2eTestId.ManageCredentialsAddServiceAccountButton)
    .click({ timeout: params.timeoutMs ?? 15_000 });
  const serviceAccountDialog = params.page
    .getByRole("dialog")
    .filter({ visible: true })
    .last();
  // With the organization also on offer, pick the team owner first.
  const teamOwnerCard = serviceAccountDialog.getByTestId(
    E2eTestId.ManageCredentialsAddToTeamOption,
  );
  if (await teamOwnerCard.isVisible()) await teamOwnerCard.click();
  await serviceAccountDialog
    .getByRole("combobox", { name: "Team" })
    .click({ timeout: params.timeoutMs ?? 15_000 });
  await params.page
    .getByRole("combobox", { name: "Search teams" })
    .fill(params.teamName);
  await params.page
    .getByRole("option", {
      name: new RegExp(`^${escapeRegExp(params.teamName)}`),
    })
    .click({ timeout: params.timeoutMs ?? 15_000 });
  await serviceAccountDialog
    .getByTestId(E2eTestId.AddServiceAccountConfirmButton)
    .click({ timeout: params.timeoutMs ?? 15_000 });

  const shouldWaitForDialog =
    params.expectDialog ?? Object.keys(params.envValues ?? {}).length > 0;
  if (!shouldWaitForDialog) {
    if (await maybeWaitForInstallDialog(params.page, params.timeoutMs)) {
      await installMcpServer(params.page);
      await goToMcpRegistry(params.page);
      await waitForInstalledCardActions(params.page, params.catalogItemName);
      await waitForMcpServerToolsDiscovered(
        params.page,
        params.catalogItemName,
      );
      return;
    }

    // Direct install (no credential prompt): the new team credential shows up
    // as a row in the Credentials section.
    await expect(
      params.page
        .getByTestId(E2eTestId.CredentialOwner)
        .filter({ hasText: params.teamName }),
    ).toBeVisible({
      timeout: params.timeoutMs ?? 15_000,
    });
    return;
  }

  await waitForInstallDialog(params.page, { timeoutMs: params.timeoutMs });

  await fillInstallDialogEnvValues(params.page, params.envValues);

  await installMcpServer(params.page);
  await goToMcpRegistry(params.page);
  await waitForInstalledCardActions(params.page, params.catalogItemName);
  await waitForMcpServerToolsDiscovered(params.page, params.catalogItemName);
}

export async function settleRegistryAfterInstall(page: Page): Promise<void> {
  await page.waitForLoadState("domcontentloaded");
  await closeOpenDialogs(page, { timeoutMs: 15_000 });
}

async function fillInstallDialogEnvValues(
  page: Page,
  envValues?: Record<string, string>,
): Promise<void> {
  for (const [key, value] of Object.entries(envValues ?? {})) {
    const input = page.getByRole("textbox", { name: key });
    if (!(await input.isVisible().catch(() => false))) {
      continue;
    }
    await expect(input).toBeEnabled({ timeout: 15_000 });
    await input.fill(value);
  }
}

async function maybeWaitForInstallDialog(
  page: Page,
  timeoutMs?: number,
): Promise<boolean> {
  try {
    await waitForInstallDialog(page, {
      timeoutMs: Math.min(timeoutMs ?? 5_000, 5_000),
    });
    return true;
  } catch {
    return false;
  }
}

async function maybeSelectVaultSecret(
  page: Page,
  params?: {
    secretName?: string;
    secretKey?: string;
  },
): Promise<void> {
  const folderTrigger = page.getByRole("combobox").filter({
    has: page.getByText("-- Select Vault folder --"),
  });

  if (!(await folderTrigger.isVisible().catch(() => false))) {
    return;
  }

  await folderTrigger.click();
  const vaultFolderOption = page.getByRole("option").first();
  await expect(vaultFolderOption).toBeVisible({ timeout: 15_000 });
  await vaultFolderOption.click();

  const secretTrigger = page.getByTestId(
    E2eTestId.InlineVaultSecretSelectorSecretTrigger,
  );
  if (!(await secretTrigger.isVisible().catch(() => false))) {
    return;
  }
  await secretTrigger.click();
  if (params?.secretName) {
    await page.getByRole("option", { name: params.secretName }).click();
  } else {
    await page.getByRole("option").nth(1).click();
  }

  const secretKeyTrigger = page.getByTestId(
    E2eTestId.InlineVaultSecretSelectorSecretTriggerKey,
  );
  await expect(secretKeyTrigger).toBeVisible({ timeout: 15_000 });
  await secretKeyTrigger.click();
  if (params?.secretKey) {
    await page.getByRole("option", { name: params.secretKey }).click();
  } else {
    await page.getByRole("option").nth(1).click();
  }
}

async function waitForInstalledCardActions(
  page: Page,
  catalogItemName: string,
): Promise<void> {
  await filterMcpRegistryByName(page, catalogItemName);
  const targetCard = page.getByTestId(
    `${E2eTestId.McpServerCard}-${catalogItemName}`,
  );
  const manageButton = targetCard.getByTestId(
    getManageCredentialsButtonTestId(catalogItemName),
  );
  const deploymentButton = targetCard.getByRole("button", {
    name: /^\d+\/\d+$/,
  });
  const uninstallButton = targetCard.getByRole("button", { name: "Uninstall" });
  const progressBar = targetCard.getByRole("progressbar");

  await expect
    .poll(
      async () =>
        !(await progressBar.isVisible().catch(() => false)) &&
        ((await manageButton.isVisible().catch(() => false)) ||
          (await deploymentButton.isVisible().catch(() => false)) ||
          (await uninstallButton.isVisible().catch(() => false))),
      { timeout: 60_000, intervals: [500, 1000, 2000] },
    )
    .toBe(true);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
