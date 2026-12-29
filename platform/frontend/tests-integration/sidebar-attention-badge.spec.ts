import { makeCatalogItem } from "@/mocks/data/catalog";
import { makeInstalledServer } from "@/mocks/data/servers";
import { expect, test } from "./fixtures";
import type { MswControl } from "./helpers/msw-control";

/**
 * The sidebar's "needs attention" count is a muted number at the end of the
 * MCP Registry row, and it rides on `SidebarMenuAction`, shadcn's slot for
 * square icon buttons. A square aspect derives height from width, so a wider
 * number would make the count taller than the row it sits in.
 *
 * So these assert geometry, not classes: one digit fills a 20px square, and
 * three digits keep the 20px height while the count grows sideways.
 */

const CATALOG_ID = "cat-broken";

function brokenServer(index: number) {
  return makeInstalledServer({
    id: `srv-broken-${index}`,
    name: `broken-${index}`,
    catalogId: `${CATALOG_ID}-${index}`,
    localInstallationStatus: "error",
    localInstallationError: "Container image could not be pulled.",
    // The seeded server carries an OAuth refresh failure; a second issue kind
    // would not change the count, but keeping it out makes the fixture say
    // exactly what it means.
    oauthRefreshError: undefined,
    oauthRefreshErrorMessage: null,
    oauthRefreshErrorDescription: null,
    oauthRefreshFailedAt: null,
  });
}

/**
 * `count` catalog items, each with one install that failed to start, so the
 * badge has something to count.
 */
async function seedServersNeedingAttention(
  { mswControl }: { mswControl: MswControl },
  count: number,
) {
  await mswControl.use({
    method: "get",
    url: "/api/internal_mcp_catalog",
    body: Array.from({ length: count }, (_, i) =>
      makeCatalogItem({
        id: `${CATALOG_ID}-${i}`,
        name: `broken-${i}`,
        serverType: "local",
      }),
    ),
  });
  await mswControl.use({
    method: "get",
    url: "/api/mcp_server",
    body: Array.from({ length: count }, (_, i) => brokenServer(i)),
  });
}

test.describe("sidebar attention badge", () => {
  test("fills a row-height square for a single-digit count", async ({
    page,
    mswControl,
  }) => {
    await seedServersNeedingAttention({ mswControl }, 3);
    await page.goto("/mcp/registry");

    const badge = page.getByTestId("sidebar-mcp-registry-attention-count");
    await expect(badge).toBeVisible();
    await expect(badge).toHaveText(/^3/);

    const box = await badge.boundingBox();
    if (!box) throw new Error("attention badge has no bounding box");
    expect(box.height).toBeCloseTo(20, 0);
    expect(Math.abs(box.width - box.height)).toBeLessThanOrEqual(1);
  });

  test("stays row-height and grows sideways for a three-digit count", async ({
    page,
    mswControl,
  }) => {
    await seedServersNeedingAttention({ mswControl }, 128);
    await page.goto("/mcp/registry");

    const badge = page.getByTestId("sidebar-mcp-registry-attention-count");
    await expect(badge).toBeVisible();
    await expect(badge).toHaveText(/^128/);

    const box = await badge.boundingBox();
    if (!box) throw new Error("attention badge has no bounding box");
    // 20px — the height every other sidebar count uses. A square aspect would
    // have grown this to match the wider number.
    expect(box.height).toBeCloseTo(20, 0);
    expect(box.width).toBeGreaterThan(box.height);
  });
});
