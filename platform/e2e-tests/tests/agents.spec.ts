import { E2eTestId } from "@archestra/shared";
import { mergeTests, type Page } from "@playwright/test";
import { UI_BASE_URL } from "../consts";
import { expect, test as uiTest } from "../fixtures";
import {
  clickAgentRowMenuItem,
  clickButton,
  ensureWireMockAnthropicChatProvider,
  waitForAgentsTable,
  waitForElementWithReload,
} from "../utils";
import { test as apiTest } from "./api-fixtures";

const test = mergeTests(uiTest, apiTest);

test("opens agent import from the list actions menu", async ({
  page,
  goToPage,
}) => {
  await goToPage(page, "/agents");

  await page.getByRole("button", { name: "More actions", exact: true }).click();
  await page.getByRole("menuitem", { name: "Import Agent" }).click();

  await expect(
    page.getByRole("dialog", { name: "Import Agent" }),
  ).toBeVisible();
});

/**
 * Drive the routed setup wizard (`/<family>/new`, first step of the shared
 * AgentForm) to a submitted POST, then open the agent's summary or the gateway's
 * connection instructions.
 *
 * The list's Create button, the wizard's name input, and its submit render
 * before React finishes hydrating, so any interaction landing in that window
 * is silently lost — Playwright sees a visible/enabled element and reports
 * success, but the handler never ran. A longer timeout can't recover a
 * dropped interaction, so each step is driven by its observable end-state and
 * retried until that state is reached. (Same pre-hydration class as the
 * skills marketplace fix in #6339.)
 *
 * Returns the created record's id, read from the page it lands on.
 */
async function createViaWizard(
  page: Page,
  listPath: "/agents" | "/mcp/gateways",
  name: string,
): Promise<string> {
  const createButton = page.getByTestId(E2eTestId.CreateAgentButton);
  await waitForElementWithReload(page, createButton);

  // Anchored: the list page behind the wizard has a "Search … by name" box,
  // which a substring match would accept as the name field before the click
  // has navigated anywhere.
  const nameField = page.getByRole("textbox", { name: /^Name\b/ });
  const submitButton = page.getByTestId(E2eTestId.AgentSetupSubmitButton);
  const startFromScratchButton = page.getByRole("button", {
    name: /Built into .* for chat\./,
  });

  // 1. Open the wizard — retry the trigger until the name field mounts. The
  //    Agents page first opens its creation catalog, where this flow chooses
  //    its built-in agent; gateways continue straight to their form.
  await expect(async () => {
    if (!page.url().includes(`${listPath}/new`)) {
      await createButton.click();
    }
    if (listPath === "/agents" && (await startFromScratchButton.isVisible())) {
      await startFromScratchButton.click();
    }
    await expect(nameField).toBeVisible({ timeout: 3_000 });
  }).toPass({ timeout: 20_000 });

  // 2. Fill the name — retry until the form actually registered it, which the
  //    Next button becoming enabled confirms (it is disabled while the name
  //    is empty). fill() is idempotent, so re-filling after the input
  //    hydrates is safe and is what flips the button from disabled to enabled.
  const nextButton = page.getByTestId(E2eTestId.AgentSetupNextButton);
  await expect(async () => {
    await nameField.fill(name);
    await expect(nextButton).toBeEnabled({ timeout: 2_000 });
  }).toPass({ timeout: 20_000 });

  // 3. Walk the remaining steps: nothing is written until the last one, whose
  //    CTA is the Create button. Each Next is a plain state change, so the
  //    loop ends as soon as the submit is on screen.
  await expect(async () => {
    if (await submitButton.isVisible()) return;
    await nextButton.click();
    await expect(submitButton).toBeVisible({ timeout: 3_000 });
  }).toPass({ timeout: 20_000 });

  // 4. Create — retry the click until the POST is dispatched. waitForRequest
  //    resolves the instant the handler runs, so a click that landed is
  //    detected immediately and never re-clicked — there is no window in which
  //    a second record could be created.
  const createResponsePromise = page.waitForResponse(
    (response) =>
      response.url().includes("/api/agents") &&
      response.request().method() === "POST",
    { timeout: 30_000 },
  );
  await expect(async () => {
    const requestDispatched = page
      .waitForRequest(
        (request) =>
          request.url().includes("/api/agents") && request.method() === "POST",
        { timeout: 3_000 },
      )
      .catch(() => null);
    await submitButton.click();
    expect(await requestDispatched).not.toBeNull();
  }).toPass({ timeout: 20_000 });
  const response = await createResponsePromise;
  expect(response.ok()).toBe(true);

  // 5. Agents open chat with the new agent selected. Gateways still
  // open on Connect, their default detail section. The id comes from that
  // URL, not the creation response: the API answers in Brotli, and
  // Playwright's Firefox cannot read a Brotli response body back.
  const uuid = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
  const destination =
    listPath === "/mcp/gateways"
      ? new RegExp(`${listPath}/(${uuid})$`)
      : new RegExp(`/chat\\?agentId=(${uuid})$`);
  await page.waitForURL(destination, { timeout: 30_000 });
  const id = page.url().match(destination)?.[1] ?? "";
  // The page landed on the record this wizard created, not another one.
  const created = await page.request.get(`${UI_BASE_URL}/api/agents/${id}`);
  expect(created.ok()).toBe(true);
  expect(((await created.json()) as { name: string }).name).toBe(name);
  await page.waitForLoadState("domcontentloaded");
  // The pointer is still where the Create button was — the bottom-right
  // corner, where the "created" toast now sits and pauses its own dismissal
  // while hovered, covering whatever lands under it. Park the pointer away.
  await page.mouse.move(0, 0);
  return id;
}

test(
  "can create and delete an agent",
  {
    tag: ["@firefox", "@webkit"],
  },
  async ({
    page,
    request,
    makeApiRequest,
    syncModels,
    makeRandomString,
    goToPage,
  }) => {
    test.setTimeout(120_000);
    await ensureWireMockAnthropicChatProvider({
      request,
      makeApiRequest,
      syncModels,
    });

    const AGENT_NAME = makeRandomString(10, "Test Agent");
    await goToPage(page, "/agents");

    await page.waitForLoadState("domcontentloaded");

    // Creating lands in chat with the new agent selected.
    const agentId = await createViaWizard(page, "/agents", AGENT_NAME);

    // Check the rendered chat selection, not just the redirect URL: a stale
    // agent list must not silently substitute a different agent after creation.
    await expect(page.getByTestId(E2eTestId.ChatPromptTextarea)).toBeVisible({
      timeout: 15_000,
    });
    await expect(
      page.getByRole("combobox").filter({ hasText: AGENT_NAME }),
    ).toBeVisible();

    // The old A2A tab link opens the A2A details over the overview.
    await goToPage(page, `/agents/${agentId}?section=connect`);
    await expect(
      page
        .getByRole("dialog")
        .getByText(new RegExp(`/v2/a2a/${agentId}`))
        .first(),
    ).toBeVisible({ timeout: 15_000 });
    await page.keyboard.press("Escape");
    await expect(
      page.getByRole("heading", { level: 1, name: new RegExp(AGENT_NAME) }),
    ).toBeVisible({ timeout: 15_000 });

    // The overview's Edit opens the edit page; every step is one click away.
    await page.getByRole("link", { name: "Edit", exact: true }).first().click();
    await expect(page).toHaveURL(new RegExp(`/agents/${agentId}/edit$`), {
      timeout: 15_000,
    });
    await page.getByTestId(`${E2eTestId.AgentSetupStep}-tools`).click();
    await expect(page).toHaveURL(
      new RegExp(`/agents/${agentId}/edit\\?step=tools`),
      {
        timeout: 15_000,
      },
    );
    await expect(page.getByTestId(E2eTestId.AgentToolsSection)).toBeVisible({
      timeout: 15_000,
    });
    await expect(
      page.getByRole("heading", { level: 1, name: new RegExp(AGENT_NAME) }),
    ).toBeVisible();

    // Links to the old settings tabs land on the matching step.
    await goToPage(page, `/agents/${agentId}?section=advanced`);
    await expect(page).toHaveURL(
      new RegExp(`/agents/${agentId}/edit\\?step=advanced`),
      { timeout: 15_000 },
    );

    await goToPage(page, "/agents");
    await waitForAgentsTable(page);
    const agentLocator = page
      .getByTestId(E2eTestId.AgentsTable)
      .getByRole("link", { name: AGENT_NAME, exact: true });
    await waitForElementWithReload(page, agentLocator, {
      timeout: 30_000,
      intervals: [2000, 3000, 5000],
      checkEnabled: false,
    });

    // Click the name cell's padding, outside its link, to exercise whole-row
    // navigation. Retry until the URL changes for the same pre-hydration
    // reason as the wizard steps above.
    const agentDetailUrl = new RegExp(`/agents/${agentId}$`);
    // Locate the name cell through its accessible link, including long names.
    const rowNameCell = page
      .getByTestId(E2eTestId.AgentsTable)
      .getByRole("cell")
      .filter({
        has: page.getByRole("link", { name: AGENT_NAME, exact: true }),
      });
    // An instance where this is the admin's first personal agent pins it for
    // them as their personal agent, so it is a tile above the table instead of
    // a row; the tile's whole surface is its link.
    const isRow = (await rowNameCell.count()) > 0;
    await expect(async () => {
      if (!page.url().match(agentDetailUrl)) {
        if (isRow) await rowNameCell.click({ position: { x: 4, y: 4 } });
        else await agentLocator.click();
      }
      await expect(page).toHaveURL(agentDetailUrl, { timeout: 3_000 });
    }).toPass({ timeout: 20_000 });

    // Delete created agent from the table
    await goToPage(page, "/agents");
    await waitForAgentsTable(page);
    await waitForElementWithReload(page, agentLocator, {
      timeout: 30_000,
      intervals: [2000, 3000, 5000],
      checkEnabled: false,
    });
    await clickAgentRowMenuItem(page, {
      agentName: AGENT_NAME,
      itemTestId: `${E2eTestId.DeleteAgentButton}-${AGENT_NAME}`,
    });
    await clickButton({ page, options: { name: "Delete Agent" } });

    // Wait for deletion to complete
    await expect(agentLocator).not.toBeVisible({ timeout: 10000 });
  },
);

test(
  "can create an MCP gateway and land on its connection instructions",
  {
    tag: ["@firefox", "@webkit"],
  },
  async ({ page, request, deleteAgent, makeRandomString, goToPage }) => {
    test.setTimeout(120_000);

    const GATEWAY_NAME = makeRandomString(10, "Test MCP Gateway");
    await goToPage(page, "/mcp/gateways");

    await page.waitForLoadState("domcontentloaded");

    let gatewayId: string | undefined;
    try {
      gatewayId = await createViaWizard(page, "/mcp/gateways", GATEWAY_NAME);

      // The create lands on the gateway's connection instructions — Connect is
      // a gateway's own default section, so the endpoint someone needs in order
      // to connect is the first thing on screen. `createViaWizard` has already
      // asserted the URL; this asserts the section actually rendered.
      //
      // It used to click through a "set up a client step by step" footer link to
      // /connection. That footer is gone: the page it pointed at is the one the
      // reader is already on the equivalent of, and the link offered a Connect
      // page to someone standing on one. /connection keeps its own coverage in
      // skill-share.spec.ts.
      await expect(page.getByRole("heading", { name: "Endpoint" })).toBeVisible(
        {
          timeout: 15_000,
        },
      );
    } finally {
      if (gatewayId) await deleteAgent(request, gatewayId);
    }
  },
);

test("pins MCP gateways as tiles, reloads, and filters", async ({
  page,
  request,
  createAgent,
  deleteAgent,
  makeRandomString,
  goToPage,
}) => {
  test.setTimeout(120_000);
  const prefix = makeRandomString(8, "Pin gateways");
  const names = [`${prefix} Alpha`, `${prefix} Bravo`, `${prefix} Charlie`];
  const ids: string[] = [];
  try {
    for (const name of names) {
      const response = await createAgent(request, name, "mcp_gateway");
      ids.push((await response.json()).id);
    }
    const listPath = `/mcp/gateways?name=${encodeURIComponent(prefix)}&pageSize=1&sortBy=name&sortDirection=asc`;
    await goToPage(page, listPath);
    await waitForAgentsTable(page);
    // Pinning is the row's own button, beside Edit and the menu.
    const pinRow = (name: string) =>
      page
        .getByTestId(E2eTestId.AgentsTable)
        .getByRole("button", { name: `Pin ${name}`, exact: true })
        .click();
    await pinRow(names[0]);
    // The viewer's personal gateway is pinned for them as well, so the
    // section can be there whatever this test pins; only its own tiles count.
    const pinnedSection = page.locator("section").filter({
      has: page.getByRole("heading", { name: "Pinned", exact: true }),
    });
    const pinnedTile = (name: string) =>
      pinnedSection.getByRole("link", { name, exact: true });
    const ownTiles = pinnedSection.getByRole("link", {
      name: new RegExp(prefix),
    });
    await expect(pinnedTile(names[0])).toBeVisible();
    // Pinning frees a slot on the ordinary page; the next unpinned gateway appears.
    await expect(
      page.getByRole("link", { name: names[1], exact: true }),
    ).toBeVisible();
    await pinRow(names[1]);
    await expect(ownTiles).toHaveText([names[1], names[0]]);
    await page.reload();
    await expect(pinnedTile(names[0])).toBeVisible();
    await expect(
      page.getByRole("link", { name: names[2], exact: true }),
    ).toBeVisible();

    // A search applies to pins too; it must not leave unrelated favorites above the results.
    await goToPage(page, `/mcp/gateways?name=${encodeURIComponent(names[2])}`);
    await expect(
      page.getByRole("link", { name: names[2], exact: true }),
    ).toBeVisible();
    await expect(ownTiles).toHaveCount(0);

    await goToPage(page, listPath);
    await pinnedSection
      .getByRole("button", { name: `Unpin ${names[0]}`, exact: true })
      .click();
    await expect(pinnedTile(names[0])).toHaveCount(0);
    await expect(
      page.getByRole("link", { name: names[0], exact: true }),
    ).toBeVisible();
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(pinnedTile(names[1])).toBeVisible();
    await pinnedSection
      .getByRole("button", { name: `Unpin ${names[1]}`, exact: true })
      .click();
    await expect(ownTiles).toHaveCount(0);
    await page.reload();
    await expect(
      page.getByRole("link", { name: names[0], exact: true }),
    ).toBeVisible();
    await expect(ownTiles).toHaveCount(0);
    // Pinning the only row on the last page keeps the remaining list reachable.
    await page.setViewportSize({ width: 1280, height: 800 });
    await goToPage(page, `${listPath}&page=3`);
    await waitForAgentsTable(page);
    await pinRow(names[2]);
    await expect(pinnedTile(names[2])).toBeVisible();
    await expect(
      page.getByRole("link", { name: names[1], exact: true }),
    ).toBeVisible();
    await page
      .getByRole("checkbox", { name: `Select ${names[1]}`, exact: true })
      .check();
    await expect(
      page.getByText("1 gateway selected", { exact: true }).last(),
    ).toBeVisible();
  } finally {
    for (const id of ids) await deleteAgent(request, id);
  }
});

test("keeps the shared page header visible while desktop content scrolls", async ({
  page,
  goToPage,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await goToPage(page, "/agents");
  await expect(
    page.getByRole("heading", { level: 1, name: "Agents" }),
  ).toBeVisible();

  const scrollContainer = page.locator("[data-page-scroll-container]");
  const pageHeader = page.locator("[data-page-header]");
  await pageHeader.evaluate((element) => {
    const content = element.nextElementSibling;
    if (!content) throw new Error("Page content is missing");
    const spacer = document.createElement("div");
    spacer.style.height = "1600px";
    spacer.style.flexShrink = "0";
    spacer.setAttribute("aria-hidden", "true");
    content.append(spacer);
  });
  const initialTop = await pageHeader.evaluate(
    (element) => element.getBoundingClientRect().top,
  );

  await scrollContainer.evaluate((element) => {
    element.scrollTop = 1000;
  });

  await expect
    .poll(() =>
      pageHeader.evaluate((element) => element.getBoundingClientRect().top),
    )
    .toBe(initialTop);
});

test("keeps shared page chrome in normal document flow on mobile", async ({
  page,
  goToPage,
}) => {
  await page.setViewportSize({ width: 390, height: 720 });
  await goToPage(page, "/agents");
  const pageHeader = page.locator("[data-page-header]");
  await expect(pageHeader).toBeVisible();
  await page.locator("main").evaluate((element) => {
    const spacer = document.createElement("div");
    spacer.style.height = "1600px";
    spacer.style.flexShrink = "0";
    spacer.setAttribute("aria-hidden", "true");
    element.append(spacer);
  });
  const initialTop = await pageHeader.evaluate(
    (element) => element.getBoundingClientRect().top,
  );

  await page.locator("main").evaluate((element) => {
    element.scrollTop = 600;
  });

  await expect
    .poll(() =>
      pageHeader.evaluate((element) => element.getBoundingClientRect().top),
    )
    .toBeLessThan(initialTop);
});
