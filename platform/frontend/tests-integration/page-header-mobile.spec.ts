import type { Locator } from "@playwright/test";
import { DEMO_SKILL_IDS } from "../src/mocks/data/skills";
import { expect, test } from "./fixtures";

// Exercise actual browser layout: jsdom cannot detect actions moving below
// the description or copy being squeezed into the title column.
for (const width of [320, 360, 640, 768, 1024, 1280]) {
  test.describe(`Page header at ${width}px`, () => {
    test.use({ viewport: { width, height: 800 } });

    for (const route of [
      "/skills",
      "/agents",
      "/mcp/registry",
      "/skills/new",
      `/skills/${DEMO_SKILL_IDS.jiraTask}`,
    ]) {
      test(`${route} keeps actions beside the title`, async ({ page }) => {
        await page.goto(route);
        const heading = page.getByRole("heading", { level: 1 });
        await expect(heading).toBeVisible();
        const header = page.locator("[data-page-header]");
        const actions = header.locator("[data-page-actions]");
        await expect(actions).toBeVisible();

        await expectActionsBesideTitle({ heading, actions, width });

        if (width < 640) {
          const description = header.locator("[data-page-description]");
          if (await description.isVisible()) {
            const title = await heading.boundingBox();
            const copy = await description.boundingBox();
            if (!title || !copy) throw new Error("Missing header copy");
            expect(copy.y).toBeGreaterThanOrEqual(title.y + title.height);
            expect(copy.width).toBeGreaterThan(width - 60);
          }
        }
      });
    }

    test("keeps the wizard title and actions inside the header", async ({
      page,
    }) => {
      await page.goto("/mcp/registry/new");
      const heading = page.getByRole("heading", {
        level: 1,
        name: "Add MCP Server",
      });
      await expect(heading).toBeVisible();
      const rect = await heading.boundingBox();
      expect(rect?.width).toBeGreaterThan(40);
      const actions = await page.locator("[data-page-actions]").boundingBox();
      if (!actions) throw new Error("Missing wizard actions");
      expect(actions.x + actions.width).toBeLessThanOrEqual(width + 1);
    });

    test("/llm/logs keeps its time range with its filters", async ({
      page,
    }) => {
      await page.goto("/llm/logs");
      const heading = page.getByRole("heading", { level: 1, name: "Logs" });
      await expect(heading).toBeVisible();
      const header = page.locator("[data-page-header]");
      const actions = header.locator("[data-page-actions]");

      if (width < 1024) {
        // Compact filter bars hold the time range in their popover, so the
        // header keeps no actions and the description has the full width.
        await expect(
          page.getByRole("button", { name: "Filters" }),
        ).toBeVisible();
        await expect(actions).toHaveCount(0);
        await page.getByRole("button", { name: "Filters" }).click();
        await expect(
          page.getByRole("dialog").getByRole("button", { name: /Any time/ }),
        ).toBeVisible();
        await page.keyboard.press("Escape");
      } else {
        // The time range is the header's only action: no permissions here.
        await expect(
          actions.getByRole("button", { name: /Any time/ }),
        ).toBeVisible();
        await expect(
          actions.getByRole("button", { name: /Permissions/ }),
        ).toHaveCount(0);
        await expectActionsBesideTitle({ heading, actions, width });
      }

      const title = await heading.boundingBox();
      const description = await header
        .locator("[data-page-description]")
        .boundingBox();
      if (!title || !description) throw new Error("Missing header copy");
      expect(description.y).toBeGreaterThanOrEqual(title.y + title.height);
      expect(description.x + description.width).toBeLessThanOrEqual(width);
      if (width < 640) {
        expect(description.width).toBeGreaterThan(width - 60);
      }
    });
  });
}

test("wraps a long catalog identifier without cutting the description on phones", async ({
  page,
}) => {
  const name = `example__${"long_repository_name_".repeat(6)}server`;
  const description =
    "This server lists and searches the files in a workspace for the signed-in user.";
  await page.route(`**/server/${name}`, (route) =>
    route.fulfill({
      json: {
        name,
        display_name: "Workspace files",
        description,
        server: { type: "remote" },
      },
    }),
  );
  await page.setViewportSize({ width: 320, height: 800 });
  await page.goto(`/mcp/registry/catalog/${name}`);
  const copy = page.locator("[data-page-description]");
  await expect(copy).toContainText(description);
  for (const width of [320, 360, 375, 390]) {
    await page.setViewportSize({ width, height: 800 });
    const rect = await copy.boundingBox();
    if (!rect) throw new Error("Missing catalog description");
    expect(rect.x + rect.width).toBeLessThanOrEqual(width);
    expect(
      await copy.evaluate((node) => node.scrollWidth - node.clientWidth),
    ).toBeLessThanOrEqual(1);
  }
});

// Actions sit on the title row at every width, so they stay in one place from
// page to page however long the description is: centred on the title on wider
// screens, and starting within its first line where a phone title wraps.
async function expectActionsBesideTitle({
  heading,
  actions,
  width,
}: {
  heading: Locator;
  actions: Locator;
  width: number;
}) {
  await expect(actions).toBeVisible();
  await expect
    .poll(async () => {
      const title = await heading.boundingBox();
      const rect = await actions.boundingBox();
      if (!title || !rect) throw new Error("Missing title or actions");
      const verticallyAligned =
        width < 1024
          ? rect.y < title.y + title.height
          : Math.abs(rect.y + rect.height / 2 - (title.y + title.height / 2)) <
            5;
      return (
        verticallyAligned &&
        rect.x >= title.x + title.width &&
        rect.x + rect.width <= width
      );
    })
    .toBe(true);
}
