/* oxlint-disable no-empty-pattern -- oddly enough in extend below this is required */
// see https://vitest.dev/guide/test-context.html#extend-test-context
import {
  type Browser,
  type BrowserContext,
  test as base,
  type Page,
} from "@playwright/test";
import {
  basicUserAuthFile,
  E2eTestId,
  editorAuthFile,
  memberAuthFile,
  UI_BASE_URL,
} from "./consts";
import { skipWithoutDependencies } from "./dependencies";
import { keepOldPages } from "./old-pages";

/** Type for user-specific navigation function */
type GoToPageFn = (path?: string) => Promise<void>;

/**
 * Playwright test extension with fixtures
 * https://playwright.dev/docs/test-fixtures#creating-a-fixture
 */
interface TestFixtures {
  goToPage: typeof goToPage;
  makeRandomString: typeof makeRandomString;
  extractCookieHeaders: (page: Page) => Promise<string>;
  /** Page authenticated as admin (same as default `page`) */
  adminPage: Page;
  /** Page authenticated as editor */
  editorPage: Page;
  /** Page authenticated as member */
  memberPage: Page;
  /** Page authenticated as a user with a slim custom role (see auth.users.setup.ts) */
  basicUserPage: Page;
  /** Navigate admin page to a path */
  goToAdminPage: GoToPageFn;
  /** Navigate editor page to a path */
  goToEditorPage: GoToPageFn;
  /** Navigate member page to a path */
  goToMemberPage: GoToPageFn;
  /** Navigate basic-user page to a path */
  goToBasicUserPage: GoToPageFn;
  /** Skips a tagged test whose dependency E2E_UNAVAILABLE names (see dependencies.ts) */
  skipWithoutDependencies: undefined;
}

export const goToPage = async (page: Page, path = "") => {
  await page.goto(`${UI_BASE_URL}${path}`);
  await page.waitForTimeout(500);
  await dismissOnboarding(page);
};

const makeRandomString = (length = 10, prefix = "") =>
  `${prefix}-${Math.random()
    .toString(36)
    .substring(2, 2 + length)}`;

/**
 * Dismiss the onboarding dialog if it is currently visible.
 * Uses isVisible() which returns immediately (no wait) when the element isn't in the DOM.
 */
async function dismissOnboarding(page: Page): Promise<void> {
  const skipButton = page.getByTestId(E2eTestId.OnboardingSkipButton);
  if (await skipButton.isVisible().catch(() => false)) {
    await skipButton.click();
    await page.waitForTimeout(500);
  }
}

/**
 * Browser-side preferences the specs were written against. The MCP registry
 * opens in its table view by default; the registry helpers and specs drive
 * the cards (their test ids, the per-card tools count and error banners, the
 * Connect and credentials controls), so every context starts with that view
 * remembered, exactly as a user who picked it would. The specs drive the old
 * pages too, so the redesigned ones under /next don't replace them.
 */
async function applyPreferences(context: BrowserContext): Promise<void> {
  await keepOldPages(context);
  await context.addInitScript(() => {
    try {
      window.localStorage.setItem("archestra-mcp-registry-view", "cards");
    } catch {
      // Storage can be unavailable (opaque origins); the page then shows the
      // default view and the spec fails loudly where it looks for a card.
    }
  });
}

/**
 * Create a page with specific auth state
 */
async function createAuthenticatedPage(
  browser: Browser,
  storageState: string,
): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ storageState });
  await applyPreferences(context);
  const page = await context.newPage();
  return { context, page };
}

export * from "@playwright/test";
export const test = base.extend<TestFixtures>({
  skipWithoutDependencies: [skipWithoutDependencies, { auto: true }],
  // The default context (admin, via storageState in config) gets the same
  // preferences as the contexts created below.
  context: async ({ context }, use) => {
    await applyPreferences(context);
    await use(context);
  },
  goToPage: async ({}, use) => {
    await use(goToPage);
  },
  makeRandomString: async ({}, use) => {
    await use(makeRandomString);
  },
  extractCookieHeaders: async ({}, use) => {
    await use(async (page: Page) => {
      // Ensure page has navigated to establish cookie context
      // This is needed because some tests call extractCookieHeaders before navigating
      if (page.url() === "about:blank") {
        await page.goto(`${UI_BASE_URL}/`);
        // Use "domcontentloaded" instead of "networkidle" to avoid timeouts
        // caused by persistent WebSocket connections keeping the network busy
        await page.waitForLoadState("domcontentloaded");
      }
      const cookies = await page.context().cookies();
      return cookies
        .map((cookie) => `${cookie.name}=${cookie.value}`)
        .join("; ");
    });
  },
  /**
   * Admin page - same auth as default `page` fixture
   */
  adminPage: async ({ page }, use) => {
    // Default page is already admin (via storageState in config)
    await use(page);
  },
  /**
   * Editor page - creates a new browser context with editor auth
   */
  editorPage: async ({ browser }, use) => {
    const { context, page } = await createAuthenticatedPage(
      browser,
      editorAuthFile,
    );
    await use(page);
    await context.close();
  },
  /**
   * Member page - creates a new browser context with member auth
   */
  memberPage: async ({ browser }, use) => {
    const { context, page } = await createAuthenticatedPage(
      browser,
      memberAuthFile,
    );
    await use(page);
    await context.close();
  },
  /**
   * Basic-user page - creates a new browser context with basic-user (custom role) auth
   */
  basicUserPage: async ({ browser }, use) => {
    const { context, page } = await createAuthenticatedPage(
      browser,
      basicUserAuthFile,
    );
    await use(page);
    await context.close();
  },
  /**
   * Navigate admin page to a path
   */
  goToAdminPage: async ({ adminPage }, use) => {
    await use(async (path = "") => {
      await adminPage.goto(`${UI_BASE_URL}${path}`);
      await dismissOnboarding(adminPage);
    });
  },
  /**
   * Navigate editor page to a path
   */
  goToEditorPage: async ({ editorPage }, use) => {
    await use(async (path = "") => {
      await editorPage.goto(`${UI_BASE_URL}${path}`);
      await dismissOnboarding(editorPage);
    });
  },
  /**
   * Navigate member page to a path
   */
  goToMemberPage: async ({ memberPage }, use) => {
    await use(async (path = "") => {
      await memberPage.goto(`${UI_BASE_URL}${path}`);
      await dismissOnboarding(memberPage);
    });
  },
  /**
   * Navigate basic-user page to a path
   */
  goToBasicUserPage: async ({ basicUserPage }, use) => {
    await use(async (path = "") => {
      await basicUserPage.goto(`${UI_BASE_URL}${path}`);
      await dismissOnboarding(basicUserPage);
    });
  },
});
