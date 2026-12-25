import { existsSync, globSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  pagePatterns,
  ROUTE_MANIFEST_FILE,
  type RouteManifest,
} from "@archestra/shared/route-table";
import { ApiError } from "@/types";
import {
  type DevServerFetch,
  fetchingDevServer,
  startingDevServerOnDemand,
} from "./dev-server-start";
import { isFillableTemplate } from "./document";

/**
 * The frontend the backend serves: its page URLs, its `index.html`, and the
 * folder of built files, if there is one.
 */
export interface FrontendSource {
  /** URL patterns of the app's pages, such as `/skills/:id/edit`. */
  pages: string[];
  /** The `index.html` to fill for a document request. */
  readTemplate(): Promise<string>;
  /** Folder of built static files, absent when a dev server has them. */
  staticRoot?: string;
  /** The frontend dev server that has the app's files, in development. */
  devServerUrl?: string;
  /** Fetches a path of that dev server, starting it first where it is started on demand. */
  fetchFromDevServer?: DevServerFetch;
  /** URL of the built font file for a font family, when the build has one. */
  fontUrl(family: string): string | undefined;
  /**
   * URLs of the built files the page at `pattern` runs, for its document to
   * preload. Empty when the build names none, and with a dev server.
   */
  preloads(pattern: string): string[];
}

/**
 * A production build (`vite build` output): everything is read once at
 * startup, so a missing or incomplete build fails the start instead of a
 * later request.
 */
export function builtFrontend(distDir: string): FrontendSource {
  if (!existsSync(path.join(distDir, "index.html"))) {
    throw new Error(
      `No frontend build in ${distDir}. Build it (pnpm --dir frontend build), point ARCHESTRA_FRONTEND_DIST_DIR at a build, or set ARCHESTRA_FRONTEND_DEV_SERVER_URL to the frontend dev server.`,
    );
  }
  const template = readFileSync(path.join(distDir, "index.html"), "utf8");
  if (!isFillableTemplate(template)) {
    throw new Error(
      `${path.join(distDir, "index.html")} is not a frontend build this server can serve: it lacks the root tag or head placeholder the backend fills. Point ARCHESTRA_FRONTEND_DIST_DIR at the frontend's build output, or rebuild it (pnpm --dir frontend build).`,
    );
  }
  const manifest = JSON.parse(
    readFileSync(path.join(distDir, ROUTE_MANIFEST_FILE), "utf8"),
  ) as RouteManifest;
  const fonts = builtFontUrls(path.join(distDir, ASSETS_DIR));
  const preloads = builtPreloads(manifest);
  return {
    pages: manifest.pages,
    readTemplate: async () => template,
    staticRoot: distDir,
    fontUrl: (family) => fonts.get(family),
    preloads: (pattern) => preloads.get(pattern) ?? [],
  };
}

/**
 * The frontend's dev server: `index.html` comes from it on every request, so
 * it carries the dev server's own scripts (hot reload), and the page list
 * comes from the source folder as it is at each start of the backend. A page
 * added later still opens: its URL is not in the list, so the request falls
 * through to the dev server, which answers with the unfilled `index.html`.
 *
 * With `startCommand`, a dev server that is not running is started by the
 * request for a page (see `dev-server-start.ts`).
 */
export function devServerFrontend(params: {
  devServerUrl: string;
  sourceDir: string;
  startCommand?: string;
}): FrontendSource {
  const fetchFromDevServer = params.startCommand
    ? startingDevServerOnDemand({
        devServerUrl: params.devServerUrl,
        startCommand: params.startCommand,
      })
    : fetchingDevServer(params.devServerUrl);
  return {
    pages: pagePatterns(
      globSync("src/app/**/page.tsx", { cwd: params.sourceDir }),
    ),
    devServerUrl: params.devServerUrl,
    fetchFromDevServer,
    readTemplate: async () => {
      const response = await fetchFromDevServer("/index.html", () => ({
        signal: AbortSignal.timeout(DEV_TEMPLATE_TIMEOUT_MS),
      }));
      if (!response.ok) {
        throw new Error(
          `The frontend dev server at ${params.devServerUrl} answered ${response.status} for index.html`,
        );
      }
      const template = await response.text();
      // Another web server on that address answers too, with its own page.
      // That is the deployment's setting to correct, not a fault here.
      if (!isFillableTemplate(template)) {
        throw Object.assign(
          new ApiError(
            502,
            `The server at ${params.devServerUrl} (ARCHESTRA_FRONTEND_DEV_SERVER_URL) answered an index.html that is not this app's frontend. Point the setting at the frontend dev server, or unset it to serve the built frontend.`,
          ),
          { upstream: true },
        );
      }
      return template;
    },
    fontUrl: () => undefined,
    preloads: () => [],
  };
}

/** Folder of content-hashed files inside the build, served as immutable. */
export const ASSETS_DIR = "assets";

// === Internal helpers

const DEV_TEMPLATE_TIMEOUT_MS = 10_000;

/**
 * The font files a document can preload, by the family a theme names. Inter
 * preloads its latin subset only. The build names each file after its source
 * with a content hash: `Geist-Variable-<hash>.woff2`.
 */
const PRELOADED_FONT_FILE_BY_FAMILY: Record<string, string> = {
  Geist: "Geist-Variable",
  Inter: "Inter-Variable-latin",
};

/**
 * Only a URL that names a script or stylesheet in the build's hashed folder
 * is kept: these are written into every document of the page.
 */
const PRELOADABLE_URL = new RegExp(
  `^/${ASSETS_DIR}/[A-Za-z0-9_.-]+\\.(js|css)$`,
);

function builtPreloads(manifest: RouteManifest): Map<string, string[]> {
  const preloads = new Map<string, string[]>();
  for (const [pattern, urls] of Object.entries(manifest.preloads ?? {})) {
    if (!Array.isArray(urls)) continue;
    preloads.set(
      pattern,
      urls.filter(
        (url) => typeof url === "string" && PRELOADABLE_URL.test(url),
      ),
    );
  }
  return preloads;
}

function builtFontUrls(assetsDir: string): Map<string, string> {
  const files = readdirSync(assetsDir);
  const urls = new Map<string, string>();
  for (const [family, base] of Object.entries(PRELOADED_FONT_FILE_BY_FAMILY)) {
    // Only a name the build gives a font is used, and its URL encodes it.
    const file = files.find((name) =>
      new RegExp(`^${base}-[A-Za-z0-9_-]{8,}\\.woff2$`).test(name),
    );
    if (file) urls.set(family, `/${ASSETS_DIR}/${encodeURIComponent(file)}`);
  }
  return urls;
}
