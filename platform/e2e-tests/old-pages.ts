import type { BrowserContext } from "@playwright/test";

/**
 * Keep the old pages open where a redesigned one exists under /next: an
 * old URL otherwise redirects there (`frontend/src/lib/next-pages.ts`), and
 * the specs are written against the old pages. Both fixture sets
 * (`fixtures.ts`, `tests/api-fixtures.ts`) apply it to every context.
 */
export async function keepOldPages(context: BrowserContext): Promise<void> {
  await context.addInitScript(() => {
    try {
      window.localStorage.setItem("archestra-old-pages", "1");
    } catch {
      // Storage can be unavailable (opaque origins); the page then redirects
      // to /next and the spec fails loudly where it looks for the old page.
    }
  });
}
