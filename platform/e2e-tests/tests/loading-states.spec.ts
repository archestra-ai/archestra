import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures";

/**
 * The app reports loading in exactly one place — the spinner inside the
 * sidebar's circle toggle, which is fixed to the sidebar edge and therefore
 * never moves.
 *
 * Before this was pinned, a single refresh could put a spinner at the centre
 * of the viewport ("Loading your workspace…"), then at the centre of the
 * content column ("Checking access…"), then lower again for the list itself —
 * three indicators at three different positions in under a second, which read
 * as the loader jumping around the screen.
 */
const BOOT_LOADER_LABELS = [
  "Loading your workspace…",
  "Checking access…",
  "Loading LLM proxies…",
  "Loading LLM proxy…",
  "Loading agents…",
  "Loading results…",
];

/**
 * Record every visible loading indicator that appears from this point until
 * `readIndicatorsSeen` is called. Installed as an init script so it survives
 * the reload it is measuring, and samples on every frame so a spinner shown
 * for a few frames is still caught.
 */
async function recordIndicators(page: Page) {
  await page.addInitScript(() => {
    const seen = new Set<string>();
    (window as unknown as { __loadingSeen: Set<string> }).__loadingSeen = seen;
    const sample = () => {
      for (const element of document.querySelectorAll(
        'output, [role="status"]',
      )) {
        // A `quiet` loading state announces itself to assistive tech without
        // drawing anything; only an actual spinner counts as an indicator.
        if (!element.querySelector(".animate-spin")) continue;
        const inSidebarToggle = !!element.closest(
          '[data-slot="sidebar-circle-toggle"]',
        );
        seen.add(
          inSidebarToggle
            ? "sidebar-toggle"
            : (element.getAttribute("aria-label") ?? "unlabelled"),
        );
      }
      requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  });
}

const readIndicatorsSeen = (page: Page) =>
  page.evaluate(() => [
    ...(window as unknown as { __loadingSeen: Set<string> }).__loadingSeen,
  ]);

test.describe("loading states", () => {
  test("a refresh brings the page back without a full-screen loader", async ({
    page,
    goToPage,
  }) => {
    await goToPage(page, "/llm/proxy");
    await expect(
      page.getByRole("heading", { name: "LLM Proxy", exact: true }),
    ).toBeVisible();

    await recordIndicators(page);
    await page.reload();
    await expect(
      page.getByRole("heading", { name: "LLM Proxy", exact: true }),
    ).toBeVisible();

    const seen = await readIndicatorsSeen(page);
    expect(seen.filter((label) => label !== "sidebar-toggle")).toEqual([]);
    for (const label of BOOT_LOADER_LABELS) {
      expect(seen).not.toContain(label);
    }
  });

  test("the chat page's gates draw a loader, never a stringified value", async ({
    page,
    goToPage,
  }) => {
    // The chat page holds the screen until it knows whether a provider key
    // exists, and that gate once returned the *text* `null` where its loader
    // used to be — an early return for the whole page, so the version footer
    // went with it. Both queries behind the gate are pending on a cold load,
    // so it renders for at least a frame every time; sampling each frame is
    // what makes this deterministic rather than a race.
    await page.addInitScript(() => {
      const seen = new Set<string>();
      (window as unknown as { __placeholders: Set<string> }).__placeholders =
        seen;
      const sample = () => {
        for (const element of document.body?.querySelectorAll("*") ?? []) {
          if (element.children.length > 0) continue;
          const text = element.textContent?.trim();
          if (text === "null" || text === "undefined") seen.add(text);
        }
        requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    });

    await goToPage(page, "/chat");
    await expect(
      page.getByPlaceholder(/What would you like to get done\?/i),
    ).toBeVisible();

    const placeholders = await page.evaluate(() => [
      ...(window as unknown as { __placeholders: Set<string> }).__placeholders,
    ]);
    expect(placeholders).toEqual([]);
  });
});
