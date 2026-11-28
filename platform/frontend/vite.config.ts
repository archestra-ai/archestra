import { globSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";
import platformPackage from "../package.json" with { type: "json" };
import {
  pagePatterns,
  ROUTE_MANIFEST_FILE,
  type RouteManifest,
} from "../shared/route-table";
import { serviceIcons } from "./service-icons-plugin";
import { mockBackend } from "./tests-integration/mock-backend-plugin";

/** The dev server the integration tests open directly, with mocked APIs. */
const apiMocking = process.env.VITE_API_MOCKING === "enabled";

export default defineConfig({
  plugins: [
    react(),
    routeManifest(),
    serviceIcons(),
    ...(apiMocking ? [mockBackend()] : []),
  ],
  resolve: {
    alias: { "@": path.resolve(import.meta.dirname, "./src") },
  },
  define: {
    "import.meta.env.VITE_APP_VERSION": JSON.stringify(platformPackage.version),
    // The release error reports name: the one the build's source maps are
    // uploaded under (see the `sentry:sourcemaps` script).
    "import.meta.env.VITE_SENTRY_RELEASE": JSON.stringify(
      process.env.SENTRY_RELEASE || process.env.VERSION || "",
    ),
  },
  // Two dev servers of one checkout (the app's and the integration tests')
  // each keep their own cache of pre-bundled dependencies.
  cacheDir: process.env.ARCHESTRA_FRONTEND_VITE_CACHE_DIR || undefined,
  build: {
    outDir: "dist",
    // The backend serves hashed files as immutable, and nothing else.
    assetsDir: "assets",
    rolldownOptions: {
      output: {
        // Everything the app needs to start, in one file. Without this, the
        // code the entry shares with each lazily loaded page becomes a small
        // file of its own, and a first load asks for well over a hundred.
        codeSplitting: {
          groups: [
            {
              name: "app",
              test: /\/src\/main\.tsx$/,
              includeDependenciesRecursively: true,
            },
          ],
        },
      },
    },
    // Written beside the files and never referenced from them: for error
    // reporting, not for browsers. Off where the build must stay small.
    sourcemap:
      process.env.ARCHESTRA_FRONTEND_SOURCE_MAPS === "false" ? false : "hidden",
  },
  // The browser never opens this dev server: it talks to the backend, as in
  // a deployment, and the backend fetches the app's files from here (see the
  // backend's `server/spa`, and ARCHESTRA_FRONTEND_DEV_SERVER_URL).
  server: {
    port: Number(process.env.ARCHESTRA_FRONTEND_DEV_SERVER_PORT) || 5173,
    strictPort: true,
    host: "127.0.0.1",
  },
});

/**
 * Writes `routes.json` next to the built `index.html`: the URL pattern of
 * every page, which is the list of URLs the backend answers with the app's
 * document.
 */
function routeManifest(): Plugin {
  let outDir: string;
  return {
    name: "archestra-route-manifest",
    apply: "build",
    configResolved(config) {
      outDir = path.resolve(config.root, config.build.outDir);
    },
    closeBundle() {
      const files = globSync("src/app/**/page.tsx", {
        cwd: import.meta.dirname,
      });
      mkdirSync(outDir, { recursive: true });
      const manifest: RouteManifest = { pages: pagePatterns(files) };
      writeFileSync(
        path.join(outDir, ROUTE_MANIFEST_FILE),
        `${JSON.stringify(manifest, null, 2)}\n`,
      );
    },
  };
}
