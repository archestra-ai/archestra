import { expect, test } from "../fixtures";

/**
 * The settings section list sticks beside the page from `lg` up. Whether it
 * fits between the page header and the version line, and whether scrolling it
 * carries on into the page, depends on real layout and scrolling, which jsdom
 * does not do.
 */

// Wide enough for the side-by-side layout, short enough that the section
// list has to scroll inside itself.
test.use({ viewport: { width: 1280, height: 600 } });

test("scrolling the settings section list leaves the page where it is", async ({
  page,
  goToPage,
}) => {
  // A short settings page: nothing on it needs the page to scroll.
  await goToPage(page, "/settings/apps");
  const nav = page.getByRole("navigation", { name: "Settings sections" });
  await expect(nav).toBeVisible();

  const layout = () =>
    page.evaluate(() => {
      const scroller = document.querySelector<HTMLElement>(
        "[data-page-scroll-container]",
      );
      const header = document.querySelector("[data-page-header]");
      const list = document.querySelector(
        'nav[aria-label="Settings sections"]',
      )?.parentElement;
      if (!scroller || !header || !list) throw new Error("layout not found");
      return {
        pageScrollTop: scroller.scrollTop,
        pageOverflow: scroller.scrollHeight - scroller.clientHeight,
        headerBottom: header.getBoundingClientRect().bottom,
        listTop: list.getBoundingClientRect().top,
        listScrollTop: list.scrollTop,
      };
    });

  // The list alone must not make the page scroll.
  await expect.poll(async () => (await layout()).pageOverflow).toBe(0);

  const box = await nav.boundingBox();
  if (!box) throw new Error("section list has no box");
  await page.mouse.move(box.x + box.width / 2, box.y + 200);
  for (let i = 0; i < 10; i++) await page.mouse.wheel(0, 300);

  // The list scrolled; the page under it did not, so the footer stayed put
  // and the list stayed below the header.
  await expect
    .poll(async () => (await layout()).listScrollTop)
    .toBeGreaterThan(0);
  const after = await layout();
  expect(after.pageScrollTop).toBe(0);
  expect(after.listTop).toBeGreaterThanOrEqual(after.headerBottom);
});
