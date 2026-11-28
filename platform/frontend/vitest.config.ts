import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import tsconfigPaths from "vite-tsconfig-paths";
import { defineConfig } from "vitest/config";
import {
  detectResourceEnvelope,
  frontendVitestResourceLimits,
  reportMemoryKillsAtExit,
} from "../vitest.resources";
import { vitestLogPolicy } from "../vitest.shared";
import { serviceIcons } from "./service-icons-plugin";
import { sharedBarrelImports } from "./vitest.shared-barrel";

const isCI = process.env.CI === "true";
const testFiles = partitionTestFiles();
// A third of the cores locally (see frontendVitestResourceLimits). CI runs
// on a dedicated high-RAM runner where the uncapped default is fine, so
// there it keeps the 8 GiB heap ceiling and Vitest's own worker count; a
// container with a memory limit is sized for the container either way.
// Override with `--maxWorkers=<n|%>`.
const envelope = detectResourceEnvelope();
const { maxWorkers, maxOldSpaceMb } =
  isCI && !envelope.constrained
    ? { maxWorkers: undefined, maxOldSpaceMb: 8192 }
    : frontendVitestResourceLimits(envelope);
// A worker the kernel killed for memory shows up only as a worker that exited
// unexpectedly; a failed run says so when the container's counters moved.
reportMemoryKillsAtExit({
  tool: "vitest",
  subject: "the tests",
  steps: [
    `Run fewer test workers: add --maxWorkers=1${maxWorkers === undefined ? "" : ` (this run allowed ${maxWorkers})`}, or run one test file at a time.`,
  ],
});

export default defineConfig({
  plugins: [
    sharedBarrelImports(path.resolve(__dirname, "../shared/index.ts")),
    tsconfigPaths(),
    serviceIcons(),
  ],
  resolve: {
    alias: {
      // Explicit absolute-path alias (tsconfigPaths also provides "@/", but
      // Vitest's Jest-style __mocks__ sibling resolution only works reliably
      // through resolve.alias — with tsconfig-paths-only aliasing it silently
      // falls back to automocking (vitest-dev/vitest#8343).
      "@": path.resolve(__dirname, "./src"),
      "@archestra/shared/access-control": path.resolve(
        __dirname,
        "../shared/access-control.ts",
      ),
      "@archestra/shared/api-sdk": path.resolve(
        __dirname,
        "../shared/hey-api/clients/api/sdk.gen.ts",
      ),
      "@archestra/shared/api-error": path.resolve(
        __dirname,
        "../shared/api-error.ts",
      ),
      "@archestra/shared/built-in-agents": path.resolve(
        __dirname,
        "../shared/built-in-agents.ts",
      ),
      "@archestra/shared/chatgpt-plugin": path.resolve(
        __dirname,
        "../shared/chatgpt-plugin.ts",
      ),
      "@archestra/shared/route-table": path.resolve(
        __dirname,
        "../shared/route-table.ts",
      ),
      "@archestra/shared/document-seed": path.resolve(
        __dirname,
        "../shared/document-seed.ts",
      ),
      "@archestra/shared/document-boot": path.resolve(
        __dirname,
        "../shared/document-boot.ts",
      ),
      "@archestra/shared/consts": path.resolve(
        __dirname,
        "../shared/consts.ts",
      ),
      "@archestra/shared/connection-setup": path.resolve(
        __dirname,
        "../shared/connection-setup.ts",
      ),
      "@archestra/shared/error-reporting": path.resolve(
        __dirname,
        "../shared/error-reporting.ts",
      ),
      "@archestra/shared/fixed-roles": path.resolve(
        __dirname,
        "../shared/fixed-roles.ts",
      ),
      "@archestra/shared/interactions/client": path.resolve(
        __dirname,
        "../shared/interactions/client.ts",
      ),
      "@archestra/shared/model-pool-retries": path.resolve(
        __dirname,
        "../shared/model-pool-retries.ts",
      ),
      "@archestra/shared/model-price": path.resolve(
        __dirname,
        "../shared/model-price.ts",
      ),
      "@archestra/shared/time-zone": path.resolve(
        __dirname,
        "../shared/time-zone.ts",
      ),
      "@archestra/shared/version": path.resolve(
        __dirname,
        "../shared/version.ts",
      ),
      "@archestra/shared": path.resolve(__dirname, "../shared/index.ts"),
    },
  },
  test: {
    ...vitestLogPolicy,
    globals: true,
    environment: "jsdom",
    setupFiles: ["./vitest-setup.ts"],
    testTimeout: 10_000,
    // JSDOM-heavy frontend tests need a larger worker heap on Node 24; inside
    // a container the heap ceiling is each fork's share of the container's
    // memory, because the kernel kills the container before V8 would give up.
    pool: "forks",
    execArgv: [`--max-old-space-size=${maxOldSpaceMb}`],
    // Each fork is a separate process, so worker count multiplies memory. The
    // cap keeps this suite from exhausting RAM when it runs alongside the
    // shared/type-check/lint tasks under `turbo test`, and from passing the
    // limit of an Agent Runtime pod.
    // Projects copy this value and ignore the CLI's, so a --maxWorkers flag
    // has to win here.
    ...(maxWorkers === undefined || cliSetsMaxWorkers() ? {} : { maxWorkers }),
    // Caps concurrent `test.concurrent` cases within a single file (plain
    // sequential test() is unaffected). Kept as a low guardrail so a future
    // concurrent suite can't pile jsdom work into one worker; worker count is
    // capped separately by maxWorkers above.
    maxConcurrency: 2,
    // Keeps transformed modules on disk between local runs (keyed by file
    // content and config), so a rerun transforms only what changed. CI starts
    // from an empty cache, so it gains nothing there.
    fsModuleCache: !isCI,
    // Mocks keep their recorded calls between tests unless a test clears
    // them, as before Vitest 5 made clearing the default.
    clearMocks: false,
    projects: [
      {
        extends: true,
        test: {
          name: "node",
          include: testFiles.node,
          environment: "node",
          setupFiles: [],
          isolate: false,
          unstubGlobals: true,
          unstubEnvs: true,
        },
      },
      // Both jsdom projects reuse each worker's process and jsdom window
      // across files: a fresh worker per file re-imported React, Testing
      // Library and Radix and rebuilt jsdom, most of this suite's CPU.
      // vitest-setup.ts puts the DOM, globals, timers and storage back
      // between files.
      {
        // Files with module mocks also get a fresh graph of the app's
        // modules and mocks per file, as `isolate: true` gives them.
        extends: true,
        test: {
          name: "jsdom",
          include: testFiles.jsdom,
          isolate: false,
          env: {
            ARCHESTRA_VITEST_SHARED_WINDOW: "true",
            ARCHESTRA_VITEST_RESET_MODULES: "true",
          },
        },
      },
      {
        // Files without module mocks keep the app's modules too.
        extends: true,
        test: {
          name: "jsdom-shared",
          include: testFiles.jsdomShared,
          isolate: false,
          env: { ARCHESTRA_VITEST_SHARED_WINDOW: "true" },
        },
      },
    ],
  },
});

/**
 * Node-environment files share a worker and its modules, so they may not
 * use module mocks. jsdom files with module mocks share a worker but not
 * its app modules: a mock holds only when the mocked graph is imported
 * again for each file.
 */
function partitionTestFiles(): {
  node: string[];
  jsdom: string[];
  jsdomShared: string[];
} {
  const node: string[] = [];
  const jsdom: string[] = [];
  const jsdomShared: string[] = [];
  const root = path.resolve(__dirname, "src");
  const moduleMock = /\bvi\.(mock|doMock|unmock|doUnmock|hoisted)\s*\(/;

  for (const entry of readdirSync(root, {
    recursive: true,
    withFileTypes: true,
  })) {
    if (!entry.isFile() || !/\.test\.tsx?$/.test(entry.name)) continue;

    const absolute = path.join(entry.parentPath, entry.name);
    const relative = `./${path.relative(__dirname, absolute)}`;
    const source = readFileSync(absolute, "utf8");
    if (/\bvi\.(mock|doMock)\(\s*["']@archestra\/shared["']/.test(source)) {
      throw new Error(
        `${relative} mocks the @archestra/shared barrel, which no code imports under test (see vitest.shared-barrel.ts). Mock the module that defines the export instead, such as "@archestra/shared/api-sdk" for archestraApiSdk.`,
      );
    }
    if (source.startsWith("// @vitest-environment node")) {
      if (moduleMock.test(source)) {
        throw new Error(
          `${relative} cannot use module mocks in the shared-worker Node project`,
        );
      }
      node.push(relative);
    } else if (moduleMock.test(source)) {
      jsdom.push(relative);
    } else {
      jsdomShared.push(relative);
    }
  }

  return { node, jsdom, jsdomShared };
}

function cliSetsMaxWorkers(): boolean {
  return process.argv.some((arg) => /^--max-?workers(=|$)/i.test(arg));
}
