import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, devices } from "@playwright/test";

const IS_CI = !!process.env.CI;
// Mirrors ARCHESTRA_FRONTEND_INT_TESTS_PORT in dev/Tiltfile.dev so a parallel
// Tilt session (separate worktree) runs tests against its own MSW frontend
// instead of the main worktree's :3010. `pnpm dev:stack:up` writes the value
// to platform/.env, so we fall back to reading it from there when the env var
// isn't already exported into the Playwright process.
const INT_TESTS_PORT = readIntTestsPort() ?? "3010";
const INT_TESTS_URL = `http://127.0.0.1:${INT_TESTS_PORT}`;
const CI_SHARD = process.env.ARCHESTRA_FRONTEND_INT_TESTS_SHARD;
const CI_SHARD_SUFFIX = CI_SHARD ? `-shard-${CI_SHARD}` : "";

function readIntTestsPort(): string | undefined {
  if (process.env.ARCHESTRA_FRONTEND_INT_TESTS_PORT) {
    return process.env.ARCHESTRA_FRONTEND_INT_TESTS_PORT;
  }
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const content = readFileSync(resolve(here, "../.env"), "utf8");
    return content.match(
      /^\s*ARCHESTRA_FRONTEND_INT_TESTS_PORT\s*=\s*(\S+)/m,
    )?.[1];
  } catch {
    return undefined;
  }
}

export default defineConfig({
  testDir: "./tests-integration",
  // Path aliases live in tests-integration/tsconfig.json (resolves @archestra/shared/*
  // onto the workspace's shared sources directly, so specs can import shared
  // subpaths without going through the package's published exports map).
  tsconfig: "./tests-integration/tsconfig.json",
  // Tests within one shard share a dev server with one list of MSW handler
  // overrides and must remain serial. CI runs four Playwright processes on
  // one runner, each with its own port, dependency cache, and output
  // directory, so the shards overlap without leaking handler overrides.
  fullyParallel: false,
  workers: 1,
  forbidOnly: IS_CI,
  retries: IS_CI ? 2 : 0,
  // Generous timeouts: the suite runs against the dev server, which
  // transforms each module on first request. On loaded CI runners that cold
  // path can exceed a 10s assertion budget (the same render is near-instant
  // locally), so the first test to touch a route would flake.
  timeout: 90_000,
  reporter: IS_CI
    ? [
        ["github"],
        [
          "html",
          {
            open: "never",
            outputFolder: `playwright-report${CI_SHARD_SUFFIX}`,
          },
        ],
      ]
    : [["list"], ["html", { open: "never" }]],
  outputDir: `test-results${CI_SHARD_SUFFIX}`,
  use: {
    baseURL: INT_TESTS_URL,
    trace: "on-first-retry",
    screenshot: "only-on-failure",
    video: "retain-on-failure",
    actionTimeout: 20_000,
    navigationTimeout: 45_000,
  },
  expect: { timeout: 30_000 },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    // The Tilt resource for this server is manual; this starts one when
    // nothing listens.
    // CI reaps servers a cancelled run left behind by this command line
    // (.github/workflows/on-pull-requests.yml).
    command: `vite --host 127.0.0.1 --port ${INT_TESTS_PORT} --strictPort`,
    url: INT_TESTS_URL,
    reuseExistingServer: !IS_CI,
    timeout: 120_000,
    env: {
      // Its own cache of pre-bundled dependencies, apart from the app's dev
      // server and from the other shards'.
      ARCHESTRA_FRONTEND_VITE_CACHE_DIR: `node_modules/.vite-int-tests${CI_SHARD_SUFFIX}`,
      VITE_API_MOCKING: "enabled",
    },
  },
});
