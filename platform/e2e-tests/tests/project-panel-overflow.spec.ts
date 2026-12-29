import type { APIResponse } from "@playwright/test";
import { UI_BASE_URL } from "../consts";
import { expect, test } from "../fixtures";

/**
 * The project page's right-hand file panel is one of several children laid
 * out inside a shared, viewport-locked scroll container
 * (`[data-page-scroll-container]`). Whether that container ends up with
 * scrollable overflow depends on real browser layout (clamped-text
 * measurement, flex sizing, nested `overflow` containment) that jsdom cannot
 * reproduce, so this class of "the whole page scrolls out of bounds" bug is
 * only observable with a real layout engine.
 *
 * Long instructions content plus a full file list are seeded through the API
 * (rather than stubbed) because that combination is what originally
 * triggered the bug: the instructions preview clamps at a fixed height, and
 * without `overflow-hidden` on the panel's content wrapper, the clipped
 * overflow — compounded by a file list tall enough to need its own scroller —
 * leaked past the panel and out to the page's own scroll container. Neither
 * alone reproduced it.
 */
const LONG_INSTRUCTIONS = Array.from(
  { length: 40 },
  (_, i) => `Instruction line ${i + 1}: keep this project's context in mind.`,
).join("\n\n");

const FILE_NAMES = [
  "reports-q1.md",
  "reports-q2.md",
  "reports-q3.md",
  "reports-q4.md",
  "reports-summary.json",
  "app-new.html",
  "app-publish.html",
  "index-new.json",
  "notes-1.md",
  "notes-2.md",
  "notes-3.md",
  "notes-4.md",
  "notes-5.md",
  "data-export.json",
  "readme.md",
  "changelog.md",
  "design-doc.md",
  "meeting-notes.md",
  "roadmap.md",
  "archive.json",
];

const mimeTypeFor = (name: string): string => {
  if (name.endsWith(".json")) return "application/json";
  if (name.endsWith(".html")) return "text/html";
  return "text/markdown";
};

test.use({ viewport: { width: 1400, height: 900 } });

test("project page content stays within the page's scroll container", async ({
  page,
  goToPage,
  makeRandomString,
}) => {
  const name = makeRandomString(8, "panel-overflow-project");
  const createResponse = await page.request.post(
    `${UI_BASE_URL}/api/projects`,
    {
      data: { name },
    },
  );
  await expectOk(createResponse);
  const project = await createResponse.json();

  try {
    await expectOk(
      await page.request.put(
        `${UI_BASE_URL}/api/projects/${project.id}/instructions`,
        { data: { content: LONG_INSTRUCTIONS } },
      ),
    );

    for (const fileName of FILE_NAMES) {
      await expectOk(
        await page.request.post(
          `${UI_BASE_URL}/api/projects/${project.id}/files`,
          {
            data: {
              name: fileName,
              mimeType: mimeTypeFor(fileName),
              dataBase64: Buffer.from(
                `Content for ${fileName}\n`.repeat(20),
              ).toString("base64"),
            },
          },
        ),
      );
    }

    await goToPage(page, `/projects/${project.id}`);

    const heading = page.getByRole("heading", { level: 1 });
    await expect(heading).toBeVisible();

    // Wait for the instructions and file list to finish loading: both are
    // fetched after navigation, and the layout only reaches its buggy (or
    // fixed) shape once the clamped instructions and the full file list have
    // actually rendered.
    await expect(page.getByRole("button", { name: "Show more" })).toBeVisible();
    await expect(
      page.getByText(FILE_NAMES[FILE_NAMES.length - 1], { exact: true }),
    ).toBeVisible();

    const scrollContainer = page.locator("[data-page-scroll-container]");

    const before = await scrollContainer.evaluate((el) => ({
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
    }));
    expect(before.scrollHeight).toBeLessThanOrEqual(before.clientHeight);

    const headingTopBefore = (await heading.first().boundingBox())?.y;

    // Dragging the container the way a mouse-wheel or trackpad scroll would
    // must not move it: there is nothing left for it to scroll.
    await scrollContainer.evaluate((el) => {
      el.scrollTop = 500;
    });
    const scrollTopAfter = await scrollContainer.evaluate((el) => el.scrollTop);
    expect(scrollTopAfter).toBe(0);

    const headingTopAfter = (await heading.first().boundingBox())?.y;
    expect(headingTopAfter).toBe(headingTopBefore);
  } finally {
    await expectOk(
      await page.request.delete(`${UI_BASE_URL}/api/projects/${project.id}`),
    );
    await expectOk(
      await page.request.delete(
        `${UI_BASE_URL}/api/projects/${project.id}/permanent`,
      ),
    );
  }
});

test("project header stays readable for service-account ownership and narrow panels", async ({
  page,
  goToPage,
  makeRandomString,
}) => {
  await page.setViewportSize({ width: 1920, height: 1084 });
  const accountName = `Project preparation automation service ${"with a long name ".repeat(4)}Unbroken${"x".repeat(80)}${makeRandomString(6)}`;
  const projectName = `Header layout ${makeRandomString(6)}`;
  const description =
    "Schedule, runs and ledger for the preparation agent. Keep the canonical file of the preparation agent available for every scheduled run.";
  let projectId: string | undefined;
  let serviceAccountId: string | undefined;
  let serviceAccountTokenId: string | undefined;
  let cleanupError: unknown;
  let testError: unknown;

  try {
    const accountResponse = await page.request.post(
      `${UI_BASE_URL}/api/service-accounts`,
      { data: { name: accountName, role: "admin" } },
    );
    await expectOk(accountResponse);
    const account = (await accountResponse.json()) as { id: string };
    serviceAccountId = account.id;

    const tokenResponse = await page.request.post(
      `${UI_BASE_URL}/api/service-accounts/${serviceAccountId}/tokens`,
      { data: { name: "Header layout test" } },
    );
    expect(
      tokenResponse.ok(),
      `Token creation failed with status ${tokenResponse.status()}`,
    ).toBe(true);
    const token = (await tokenResponse.json()) as { id: string; token: string };
    serviceAccountTokenId = token.id;

    const createResponse = await page.request.post(
      `${UI_BASE_URL}/api/projects`,
      {
        headers: { authorization: token.token },
        data: { name: projectName, description, icon: "📝" },
      },
    );
    await expectOk(createResponse);
    const project = (await createResponse.json()) as { id: string };
    projectId = project.id;

    await goToPage(page, "/projects");
    await page.evaluate(() => {
      localStorage.setItem("archestra-right-panel-width", "300");
    });
    await goToPage(page, `/projects/${projectId}`);

    const heading = page.getByRole("heading", {
      level: 1,
      name: projectName,
    });
    const descriptionElement = page.getByText(description, { exact: true });
    const titleRow = page.locator("[data-page-title-row]");
    const header = page.locator("[data-page-header]");
    const actions = page.locator("[data-page-actions]");
    const content = page.locator("[data-page-content]");
    const creator = page.getByText(accountName, { exact: true });
    await expect(creator).toBeVisible();
    await creator.hover();
    await expect(page.getByRole("tooltip")).toHaveText(
      `${accountName} · Service account`,
    );
    const creatorTooltip = page.locator("[data-slot='tooltip-content']");
    expect(
      await creatorTooltip.evaluate(
        (element) => element.scrollWidth <= element.clientWidth,
      ),
    ).toBe(true);
    const creatorTooltipBox = await creatorTooltip.boundingBox();
    if (!creatorTooltipBox)
      throw new Error("Creator tooltip geometry is unavailable");
    expect(creatorTooltipBox.x).toBeGreaterThanOrEqual(0);
    expect(creatorTooltipBox.x + creatorTooltipBox.width).toBeLessThanOrEqual(
      1920,
    );

    const expectReadableHeader = async () => {
      await expect(heading).toBeVisible();
      await expect(descriptionElement).toBeVisible();
      const [headerBox, titleBox, descriptionBox, actionsBox, contentBox] =
        await Promise.all([
          header.boundingBox(),
          titleRow.boundingBox(),
          descriptionElement.boundingBox(),
          actions.boundingBox(),
          content.boundingBox(),
        ]);
      if (
        !headerBox ||
        !titleBox ||
        !descriptionBox ||
        !actionsBox ||
        !contentBox
      ) {
        throw new Error("Project header geometry is unavailable");
      }

      expect(titleBox.width).toBeGreaterThanOrEqual(240);
      expect(descriptionBox.width).toBeGreaterThanOrEqual(240);
      expect(actionsBox.x).toBeGreaterThanOrEqual(titleBox.x + titleBox.width);
      expect(actionsBox.x + actionsBox.width).toBeLessThanOrEqual(
        headerBox.x + headerBox.width,
      );
      expect(descriptionBox.y + descriptionBox.height).toBeLessThanOrEqual(
        headerBox.y + headerBox.height,
      );
      expect(contentBox.y).toBeGreaterThanOrEqual(
        headerBox.y + headerBox.height,
      );
    };

    // A wide shared view retains the creator, truncated with its full name in
    // the tooltip; narrower views give that room to the title and description.
    await expectReadableHeader();

    await page.setViewportSize({ width: 1408, height: 1084 });
    await page.reload();
    await expect(creator).toBeVisible();
    await expectReadableHeader();

    // Just above the 42rem container cut, the capped creator still leaves a
    // full text column; below it, the creator yields that space entirely.
    await page.evaluate(() => {
      localStorage.setItem("archestra-right-panel-width", "490");
    });
    await page.reload();
    await expect(creator).toBeVisible();
    await expectReadableHeader();

    for (const panelWidth of [628, 700, 5000]) {
      await page.evaluate((width) => {
        localStorage.setItem("archestra-right-panel-width", String(width));
      }, panelWidth);
      await page.reload();
      await expect(heading).toBeVisible();
      await expect
        .poll(async () => (await header.boundingBox())?.width ?? 0)
        .toBeLessThanOrEqual(600);
      await expect(creator).toBeHidden();
      await expectReadableHeader();
    }

    await page.getByRole("button", { name: "Project actions" }).click();
    const creatorMenuLabel = page
      .getByRole("menu")
      .getByText(accountName, { exact: true });
    await expect(creatorMenuLabel).toBeVisible();
    const creatorMenuItem = page
      .getByRole("menuitem")
      .filter({ hasText: accountName });
    await page.keyboard.press("Home");
    await expect(creatorMenuItem).toBeFocused();
    expect(
      await creatorMenuLabel.evaluate(
        (element) => element.scrollWidth <= element.clientWidth,
      ),
    ).toBe(true);
    await page.keyboard.press("Escape");

    const projectApiPattern = `**/api/projects/${projectId}`;
    await page.route(projectApiPattern, async (route) => {
      const response = await route.fetch();
      const projectResponse = (await response.json()) as Record<
        string,
        unknown
      >;
      await route.fulfill({
        response,
        json: {
          ...projectResponse,
          viewerRole: "shared",
          createdBy: {
            id: "human-creator",
            name: "Human Creator",
            email: "creator@example.com",
          },
        },
      });
    });
    await page.reload();
    await page.getByRole("button", { name: "Project actions" }).click();
    await page.keyboard.press("Home");
    await expect(
      page.getByRole("menuitem").filter({ hasText: "Human Creator" }),
    ).toBeFocused();
    await expect(
      page.getByRole("menu").getByText("creator@example.com", { exact: true }),
    ).toBeVisible();
    await page.keyboard.press("Escape");
    await page.unroute(projectApiPattern);

    // Exercise the separate oversight header without depending on a particular
    // role setup: only the viewer relationship changes at the HTTP boundary.
    const ownerName =
      "OversightOwnerWithADeliberatelyLongUnbrokenNameForTruncation";
    const adminViewLabel = `Viewing as administrator · ${ownerName}`;
    await page.route(projectApiPattern, async (route) => {
      const response = await route.fetch();
      const projectResponse = (await response.json()) as Record<
        string,
        unknown
      >;
      await route.fulfill({
        response,
        json: { ...projectResponse, viewerRole: "admin", ownerName },
      });
    });
    await page.setViewportSize({ width: 1920, height: 1084 });
    await page.evaluate(() => {
      localStorage.setItem("archestra-right-panel-width", "300");
    });
    await page.reload();
    const oversightBadge = page.getByText(adminViewLabel, { exact: true });
    await expect(oversightBadge).toBeVisible();
    await oversightBadge.hover();
    await expect(page.getByRole("tooltip")).toHaveText(adminViewLabel);
    const tooltip = page.locator("[data-slot='tooltip-content']");
    expect(
      await tooltip.evaluate(
        (element) => element.scrollWidth <= element.clientWidth,
      ),
    ).toBe(true);
    const tooltipBox = await tooltip.boundingBox();
    if (!tooltipBox)
      throw new Error("Oversight tooltip geometry is unavailable");
    expect(tooltipBox.x).toBeGreaterThanOrEqual(0);
    expect(tooltipBox.x + tooltipBox.width).toBeLessThanOrEqual(1920);
    await expectReadableHeader();

    await page.setViewportSize({ width: 1408, height: 1084 });
    await page.evaluate(() => {
      localStorage.setItem("archestra-right-panel-width", "5000");
    });
    await page.reload();
    await expect(heading).toBeVisible();
    await expect(oversightBadge).toBeHidden();
    await expectReadableHeader();
    await page.getByRole("button", { name: "Project actions" }).click();
    const oversightMenuLabel = page
      .getByRole("menu")
      .getByText(adminViewLabel, { exact: true });
    await expect(oversightMenuLabel).toBeVisible();
    const oversightMenuItem = page
      .getByRole("menuitem")
      .filter({ hasText: adminViewLabel });
    await page.keyboard.press("Home");
    await expect(oversightMenuItem).toBeFocused();
    expect(
      await oversightMenuLabel.evaluate(
        (element) => element.scrollWidth <= element.clientWidth,
      ),
    ).toBe(true);
    await page.unroute(projectApiPattern);
  } catch (error) {
    testError = error;
  } finally {
    if (!serviceAccountId) {
      try {
        const accountsResponse = await page.request.get(
          `${UI_BASE_URL}/api/service-accounts`,
        );
        if (!accountsResponse.ok()) {
          cleanupError = new Error(
            `Service-account lookup failed with status ${accountsResponse.status()}`,
          );
        } else {
          const accounts = (await accountsResponse.json()) as Array<{
            id: string;
            name: string;
          }>;
          serviceAccountId = accounts.find(
            (candidate) => candidate.name === accountName,
          )?.id;
        }
      } catch (error) {
        cleanupError = error;
      }
    }
    const revokeToken = async () => {
      if (!serviceAccountId || !serviceAccountTokenId) return;
      try {
        await expectOk(
          await page.request.delete(
            `${UI_BASE_URL}/api/service-accounts/${serviceAccountId}/tokens/${serviceAccountTokenId}`,
          ),
        );
      } catch (error) {
        cleanupError ??= error;
      }
    };
    let projectPurged = !projectId;
    if (!projectId) {
      try {
        const lookupResponse = await page.request.get(
          `${UI_BASE_URL}/api/projects?search=${encodeURIComponent(projectName)}`,
        );
        if (!lookupResponse.ok()) {
          cleanupError = new Error(
            `Project lookup failed with status ${lookupResponse.status()}`,
          );
          projectPurged = false;
        } else {
          const matches = (await lookupResponse.json()) as {
            data?: Array<{ id: string; name: string }>;
          };
          projectId = matches.data?.find(
            (candidate) => candidate.name === projectName,
          )?.id;
        }
      } catch (error) {
        projectPurged = false;
        cleanupError = error;
      }
    }
    if (projectId) {
      try {
        await expectOk(
          await page.request.delete(`${UI_BASE_URL}/api/projects/${projectId}`),
        );
      } catch {
        // The permanent delete below is still required.
      }
      try {
        await expectOk(
          await page.request.delete(
            `${UI_BASE_URL}/api/projects/${projectId}/permanent`,
          ),
        );
        projectPurged = true;
      } catch (error) {
        projectPurged = false;
        cleanupError = error;
      }
    }
    // Delete the owner only after its project is purged; otherwise its cascade
    // can leave the project's permission policy behind. Revoke the token on
    // every other path so a failed cleanup leaves no usable credential.
    if (projectPurged && serviceAccountId) {
      try {
        await expectOk(
          await page.request.delete(
            `${UI_BASE_URL}/api/service-accounts/${serviceAccountId}`,
          ),
        );
      } catch (error) {
        cleanupError = error;
        await revokeToken();
      }
    } else {
      await revokeToken();
    }
  }
  const failures = [testError, cleanupError].filter(
    (error) => error !== undefined,
  );
  if (failures.length === 2) {
    throw new AggregateError(failures, "Test and cleanup both failed");
  }
  if (failures.length === 1) throw failures[0];
});

async function expectOk(response: APIResponse): Promise<void> {
  expect(response.ok(), `${response.status()} ${await response.text()}`).toBe(
    true,
  );
}
