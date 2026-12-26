import fs from "node:fs";
import path from "node:path";
import { expect, type Locator, test } from "@playwright/test";
import {
  FIXTURE_TIME,
  normalizeIdentifiers,
  waitForAppReady,
} from "../src/determinism";
import { ARCHESTRA_URL, ONLY } from "../src/env";
import { assetPath, type Theme, writeIfChanged } from "../src/image";
import { SHOTS } from "../src/manifest";
import { readSeedState } from "../src/seed";

const THEMES: Theme[] = ["light", "dark"];
const DOCS_SCREENSHOT_COOKIE = "archestra_docs_screenshot";
// A step such as creating a key raises a toast that can cover the shot. A
// development build also shows the Next.js issues badge.
const HIDE_TOASTS =
  "[data-sonner-toaster], nextjs-portal { display: none !important; }";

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
      const options = {
        animations: "disabled",
        caret: "hide",
        style: HIDE_TOASTS,
      } as const;
      if (target && shot.flat) await flatten(target);
      const png = target
        ? await target.screenshot(options)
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

/**
 * Makes the target a plain rectangle for the shot. Its corners are squared, so
 * none shows what is behind it. A dialog also moves to whole pixels, and its
 * dimmed backdrop takes the page color, which its translucent border lets through.
 */
async function flatten(target: Locator) {
  await target.evaluate((element) => {
    if (!(element instanceof HTMLElement)) return;
    element.style.borderRadius = "0";
    element.style.boxShadow = "none";
    if (element.getAttribute("role") !== "dialog") return;
    Object.assign(element.style, {
      animation: "none",
      inset: "24px auto auto 24px",
      transform: "none",
      translate: "none",
    });
    for (const overlay of document.querySelectorAll<HTMLElement>(
      '[data-slot="dialog-overlay"], [data-slot="sheet-overlay"]',
    )) {
      overlay.style.background = "var(--background)";
    }
  });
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
