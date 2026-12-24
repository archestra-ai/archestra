import fs from "node:fs";
import path from "node:path";
import { expect, type Locator, test } from "@playwright/test";
import {
  FIXTURE_TIME,
  normalizeIdentifiers,
  waitForAppReady,
} from "../src/determinism";
import { ARCHESTRA_URL, ONLY } from "../src/env";
import {
  assetPath,
  type Card,
  cutOutCard,
  type Theme,
  writeIfChanged,
} from "../src/image";
import { SHOTS } from "../src/manifest";
import { readSeedState } from "../src/seed";

const THEMES: Theme[] = ["light", "dark"];
const DOCS_SCREENSHOT_COOKIE = "archestra_docs_screenshot";
// A step such as creating a key raises a toast that can cover the shot. A
// development build also shows the Next.js issues badge and the "Not kit" chip.
const HIDE_TOASTS =
  '[data-sonner-toaster], nextjs-portal, [data-testid="not-kit-marker"] { display: none !important; }';
// Shows a dialog alone and at whole pixels: its translucent border would let the
// dimmed app through, and a centered dialog can start between two pixels.
const SHOW_DIALOG_ALONE =
  '[data-slot="dialog-overlay"], [data-slot="sheet-overlay"] { display: none !important; } [data-aria-hidden="true"] { visibility: hidden !important; } [role="dialog"] { animation: none !important; transition: none !important; box-shadow: none !important; inset: 24px auto auto 24px !important; translate: none !important; transform: none !important; }';

const selected = SHOTS.filter(
  (shot) =>
    ONLY.length === 0 || ONLY.some((prefix) => shot.asset.startsWith(prefix)),
);

for (const shot of selected) {
  for (const theme of THEMES) {
    test(`${shot.asset} (${theme})`, async ({ page, context }) => {
      const seed = readSeedState();
      if (shot.fixedTime) await page.clock.setFixedTime(new Date(FIXTURE_TIME));
      if (shot.viewport) await page.setViewportSize(shot.viewport);
      await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
      await context.addCookies([
        { name: DOCS_SCREENSHOT_COOKIE, value: "1", url: ARCHESTRA_URL },
      ]);
      // next-themes reads the theme before first paint. The sidebar is always
      // collapsed, so every shot gives the page the full width. The docs show
      // the old pages until they are reshot on the redesigned ones (/next).
      await page.addInitScript((value) => {
        window.localStorage.setItem("theme", value);
        window.localStorage.setItem("archestra-sidebar-open", "false");
        window.localStorage.setItem("archestra-old-pages", "1");
      }, theme);

      await shot.beforeNavigate?.(page, seed);

      await page.goto(shot.route(seed));
      await page.waitForLoadState("networkidle");
      await shot.prepare?.(page, seed);
      await settle(page);
      const target = shot.target?.(page);
      if (target) await expect(target).toBeVisible();
      await normalizeIdentifiers(page, seed, target);
      const isDialog = (await target?.getAttribute("role")) === "dialog";
      const options = {
        animations: "disabled",
        caret: "hide",
        style: isDialog ? `${HIDE_TOASTS} ${SHOW_DIALOG_ALONE}` : HIDE_TOASTS,
      } as const;
      const png = target
        ? await captureTarget(target, options)
        : await page.screenshot(options);

      if (process.env.DOCS_SCREENSHOTS_RAW_OUTPUT) {
        const file = path.join(
          process.env.DOCS_SCREENSHOTS_RAW_OUTPUT,
          `${shot.asset}.${theme}.png`,
        );
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, png);
      }
      const result = await writeIfChanged({
        png,
        file: assetPath(shot.asset, theme),
      });
      test.info().annotations.push({ type: "result", description: result });
    });
  }
}

/** Captures one element, cut out along its rounded corners when it has them. */
async function captureTarget(
  target: Locator,
  options: Parameters<Locator["screenshot"]>[0],
): Promise<Buffer> {
  // The styles of the capture can move the element, so they apply first.
  const style = await target.page().addStyleTag({ content: options?.style });
  const card = await target.evaluate((element): Card => {
    const { x, y, width, height } = element.getBoundingClientRect();
    const radius = Number.parseFloat(getComputedStyle(element).borderRadius);
    const scale = window.devicePixelRatio;
    return {
      x: (x - Math.floor(x)) * scale,
      y: (y - Math.floor(y)) * scale,
      width: width * scale,
      height: height * scale,
      radius: (radius || 0) * scale,
    };
  });
  const png = await target.screenshot(options);
  await style.evaluate((element) => (element as Element).remove());
  return card.radius > 0 ? cutOutCard(png, card) : png;
}

/** Waits for fonts, images, and skeleton loaders so the frame is final. */
async function settle(page: import("@playwright/test").Page) {
  await page.evaluate(() => document.fonts.ready);
  await page.waitForLoadState("networkidle");
  await page
    .locator('[data-slot="skeleton"], .animate-pulse')
    .first()
    .waitFor({ state: "detached", timeout: 15_000 })
    .catch(() => {});
  await waitForAppReady(page);
  await page.mouse.move(0, 0);
}
