import { globSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import react from "@vitejs/plugin-react";
import { visualizer } from "rollup-plugin-visualizer";
import { defineConfig, type Plugin } from "vite";
import platformPackage from "../package.json" with { type: "json" };
import {
  pagePatterns,
  parseRouteFile,
  ROUTE_MANIFEST_FILE,
  type RouteManifest,
  routeFilesOfPage,
  routePattern,
} from "../shared/route-table";
import { notKitTags } from "./not-kit-plugin";
import { serviceIcons } from "./service-icons-plugin";
import { mockBackend } from "./tests-integration/mock-backend-plugin";

/**
 * `pnpm --dir frontend analyze` sets this: the build then also writes what
 * each chunk is made of, as a treemap to open in a browser and as JSON to
 * query, into this folder. A normal build writes neither.
 */
const bundleReportDir = process.env.ARCHESTRA_FRONTEND_BUNDLE_REPORT_DIR;

/** The dev server the integration tests open directly, with mocked APIs. */
const apiMocking = process.env.VITE_API_MOCKING === "enabled";

export default defineConfig({
  plugins: [
    react(),
    ...(apiMocking ? [] : [notKitTags()]),
    routeManifest(),
    serviceIcons(),
    ...(apiMocking ? [mockBackend()] : []),
    ...(bundleReportDir
      ? [
          visualizer({
            filename: path.join(bundleReportDir, "treemap.html"),
            template: "treemap",
            gzipSize: true,
            brotliSize: true,
          }),
          visualizer({
            filename: path.join(bundleReportDir, "modules.json"),
            template: "raw-data",
            gzipSize: true,
            brotliSize: true,
          }),
        ]
      : []),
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
              priority: 30,
            },
            // Each icon is a module of its own, and each set of pages that
            // share one would otherwise get a file for it.
            {
              name: "icons",
              test: /\/node_modules\/lucide-react\//,
              priority: 20,
            },
            // Code that at least this many pages use, in one file, instead
            // of a file per combination of pages. Measured over every page:
            // at 50 the median page asks for 23 files instead of 54 and the
            // heaviest pages download no more than before; at 40 the file
            // triples in size and every page pays for it.
            { name: "shared", minShareCount: 50, priority: 10 },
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
 * document, and for each page the built files its code is in, which the
 * document tells the browser to fetch at once.
 */
function routeManifest(): Plugin {
  let outDir: string;
  let chunks: BuiltChunk[] = [];
  return {
    name: "archestra-route-manifest",
    apply: "build",
    configResolved(config) {
      outDir = path.resolve(config.root, config.build.outDir);
    },
    generateBundle(_options, bundle) {
      chunks = Object.values(bundle).filter((file) => file.type === "chunk");
    },
    closeBundle() {
      const files = globSync("src/app/**/{page,layout}.tsx", {
        cwd: import.meta.dirname,
      });
      mkdirSync(outDir, { recursive: true });
      const manifest: RouteManifest = {
        pages: pagePatterns(files),
        preloads: pagePreloads(files, chunks),
      };
      writeFileSync(
        path.join(outDir, ROUTE_MANIFEST_FILE),
        `${JSON.stringify(manifest, null, 2)}\n`,
      );
    },
  };
}

/** What this plugin reads of a chunk the build wrote. */
interface BuiltChunk {
  fileName: string;
  isEntry: boolean;
  /** The chunks this one imports statically, by file name. */
  imports: string[];
  moduleIds: string[];
  viteMetadata?: { importedCss: Set<string> };
}

/**
 * For each page's URL pattern, the URLs of the built files that hold the page
 * and the layouts around it, with everything those import. Files the entry
 * loads are left out: `index.html` names them already.
 */
function pagePreloads(
  files: string[],
  chunks: BuiltChunk[],
): Record<string, string[]> {
  const byFileName = new Map(chunks.map((chunk) => [chunk.fileName, chunk]));
  const filesOf = (start: BuiltChunk[]): Set<string> => {
    const found = new Set<string>();
    const pending = [...start];
    for (let chunk = pending.pop(); chunk; chunk = pending.pop()) {
      if (found.has(chunk.fileName)) continue;
      found.add(chunk.fileName);
      for (const css of chunk.viteMetadata?.importedCss ?? []) found.add(css);
      for (const name of chunk.imports) {
        const imported = byFileName.get(name);
        if (imported) pending.push(imported);
      }
    }
    return found;
  };
  const chunkOf = (file: string) => {
    const id = path.resolve(import.meta.dirname, file);
    return chunks.find((chunk) => chunk.moduleIds.includes(id));
  };

  const entryFiles = filesOf(chunks.filter((chunk) => chunk.isEntry));
  const preloads: Record<string, string[]> = {};
  for (const file of files) {
    const route = parseRouteFile(file);
    if (route?.kind !== "page") continue;
    const routeChunks = routeFilesOfPage(file, files)
      .map(chunkOf)
      .filter((chunk) => chunk !== undefined);
    const urls = [...filesOf(routeChunks)]
      .filter((name) => !entryFiles.has(name))
      .sort()
      .map((name) => `/${name}`);
    if (urls.length > 0) preloads[routePattern(route.folders)] = urls;
  }
  return preloads;
}
