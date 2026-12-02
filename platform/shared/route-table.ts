/**
 * The app's routes come from the folders under `src/app`: a folder holding a
 * `page.tsx` is a page at that folder's path, and a `layout.tsx` wraps every
 * page below it. `[name]` is a dynamic segment, `(name)` groups pages under a
 * shared layout without adding to the URL, and a folder starting with `_`
 * holds no routes.
 *
 * This module is the one place that reads those conventions. The frontend's
 * router (`frontend/src/router.tsx`) builds its route tree from it, and the
 * backend takes from it the list of URLs it answers with the app's document:
 * from `routes.json`, which the frontend build writes, or in development from
 * the frontend's source folder.
 */

export interface RouteFile {
  kind: "page" | "layout";
  /** Folder names from `src/app` down to the file's folder. */
  folders: string[];
}

export interface RouteNode<Module> {
  /** URL segments this node adds under its parent; `:name` is dynamic. */
  segments: string[];
  layout?: Module;
  page?: Module;
  children: RouteNode<Module>[];
}

/**
 * Parses a path such as `./app/agents/(list)/page.tsx`. Null for a file that
 * defines no route: one outside `app`, under a `_private` folder, or not
 * named `page.tsx` or `layout.tsx`.
 */
export function parseRouteFile(file: string): RouteFile | null {
  const segments = file.split("/");
  const kind = ROUTE_FILE_KINDS[segments.pop() ?? ""];
  const app = segments.indexOf("app");
  if (!kind || app === -1) return null;
  const folders = segments.slice(app + 1);
  if (folders.some((folder) => folder.startsWith("_"))) return null;
  return { kind, folders };
}

/**
 * The URL pattern of a page's folders: `["agents", "(list)"]` is `/agents`
 * and `["skills", "[id]", "edit"]` is `/skills/:id/edit`.
 */
export function routePattern(folders: string[]): string {
  return `/${folders.flatMap(folderSegments).join("/")}`;
}

/**
 * Nests pages under the layouts of their ancestor folders. `modules` maps
 * each route file's path to whatever loads it; the root layout
 * (`app/layout.tsx`) is left out, because the app's root component is not a
 * route file.
 */
export function buildRouteTree<Module>(
  modules: Record<string, Module>,
): RouteNode<Module> {
  const root: RouteNode<Module> = { segments: [], children: [] };
  const layouts = new Map<string, RouteNode<Module>>([["", root]]);
  const entries = Object.entries(modules)
    .map(([file, module]) => ({ route: parseRouteFile(file), module }))
    .filter(
      (entry): entry is { route: RouteFile; module: Module } =>
        entry.route !== null,
    )
    // Shallow folders first, so a layout exists before anything below it.
    .sort((a, b) => a.route.folders.length - b.route.folders.length);

  const nearestLayout = (folders: string[]) => {
    for (let depth = folders.length; depth >= 0; depth--) {
      const node = layouts.get(folders.slice(0, depth).join("/"));
      if (node) return { node, depth };
    }
    throw new Error("unreachable: the root layout matches every path");
  };

  for (const { route, module } of entries) {
    if (route.kind !== "layout" || route.folders.length === 0) continue;
    const parent = nearestLayout(route.folders.slice(0, -1));
    const node: RouteNode<Module> = {
      segments: route.folders.slice(parent.depth).flatMap(folderSegments),
      layout: module,
      children: [],
    };
    parent.node.children.push(node);
    layouts.set(route.folders.join("/"), node);
  }
  for (const { route, module } of entries) {
    if (route.kind !== "page") continue;
    const parent = nearestLayout(route.folders);
    parent.node.children.push({
      segments: route.folders.slice(parent.depth).flatMap(folderSegments),
      page: module,
      children: [],
    });
  }
  return root;
}

/** The name of the file the frontend build writes beside `index.html`. */
export const ROUTE_MANIFEST_FILE = "routes.json";

/** The contents of {@link ROUTE_MANIFEST_FILE}. */
export interface RouteManifest {
  /** Every page's URL pattern, such as `/skills/:id/edit`. */
  pages: string[];
  /**
   * For a page's URL pattern, the URLs of the built files its code is in: the
   * page, the layouts around it, and what they import that the app's entry
   * does not already load. The document names them, so the browser fetches
   * them beside the entry instead of after it has run.
   */
  preloads?: Record<string, string[]>;
}

/** Every page's URL pattern, sorted. */
export function pagePatterns(files: string[]): string[] {
  return files
    .map(parseRouteFile)
    .filter((route): route is RouteFile => route?.kind === "page")
    .map((route) => routePattern(route.folders))
    .sort();
}

/**
 * The route files whose code a page's document runs: the layouts of the
 * page's ancestor folders, outermost first, then the page itself. The root
 * layout is left out, as in {@link buildRouteTree}. Empty for a file that is
 * not a page.
 */
export function routeFilesOfPage(pageFile: string, files: string[]): string[] {
  const page = parseRouteFile(pageFile);
  if (page?.kind !== "page") return [];
  const layouts = files
    .map((file) => ({ file, route: parseRouteFile(file) }))
    .filter(
      (entry): entry is { file: string; route: RouteFile } =>
        entry.route?.kind === "layout" &&
        entry.route.folders.length > 0 &&
        entry.route.folders.length <= page.folders.length &&
        entry.route.folders.every((folder, i) => folder === page.folders[i]),
    )
    .sort((a, b) => a.route.folders.length - b.route.folders.length);
  return [...layouts.map((entry) => entry.file), pageFile];
}

// === Internal helpers

const ROUTE_FILE_KINDS: Record<string, RouteFile["kind"] | undefined> = {
  "page.tsx": "page",
  "layout.tsx": "layout",
};

function folderSegments(folder: string): string[] {
  if (/^\(.+\)$/.test(folder)) return [];
  const dynamic = /^\[(\w+)\]$/.exec(folder);
  if (dynamic) return [`:${dynamic[1]}`];
  if (folder.includes("[")) {
    throw new Error(`Unsupported route folder "${folder}"`);
  }
  return [folder];
}

/**
 * The views `/auth/:path` serves. Flows without backend support (forgot or
 * reset password, magic link, email OTP) have no page, and sign-up with an
 * invitation lives at `/auth/sign-up-with-invitation`. Any other value is not
 * found, in the browser's router and in the backend that serves the document.
 */
export const AUTH_VIEW_PATHS = [
  "sign-in",
  "sign-out",
  "sign-up",
  "two-factor",
  "two-factor-setup",
  "recover-account",
] as const;

/**
 * Pages whose dynamic segment takes only listed values, by URL pattern. A
 * request with another value is answered as an unknown URL.
 */
export const PAGE_PARAM_VALUES: Record<
  string,
  { param: string; values: readonly string[] }
> = {
  "/auth/:path": { param: "path", values: AUTH_VIEW_PATHS },
};

/**
 * URL namespaces that belong to the backend's own endpoints. A request under
 * one of them is never answered with the app's document or its not-found
 * page: an unknown path there keeps the API's JSON errors, so an API client
 * that mistypes a URL does not get HTML back. A page of the app may not live
 * under any of them (the backend checks at startup).
 */
export const BACKEND_PATH_PREFIXES = [
  "/api",
  "/v1",
  "/v2",
  "/.well-known",
  "/_sandbox",
  "/ws",
  "/health",
  "/ready",
  "/metrics",
  "/openapi.json",
  "/test",
  "/skills/m",
  "/skills/marketplace.git",
  "/authorize",
  "/token",
  "/register",
] as const;
