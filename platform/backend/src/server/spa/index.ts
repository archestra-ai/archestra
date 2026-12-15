import path from "node:path";
import { PAGE_PARAM_VALUES } from "@archestra/shared/route-table";
import fastifyStatic from "@fastify/static";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import config from "@/config";
import logger from "@/logging";
import OrganizationModel from "@/models/organization";
import { compressText } from "./compress";
import { proxyToDevServer } from "./dev-server-proxy";
import {
  DEFAULT_FAVICON_PATH,
  FAVICON_PATH,
  parseFavicon,
  renderDocument,
} from "./document";
import { resolveDocumentBoot } from "./document-boot";
import {
  ASSETS_DIR,
  builtFrontend,
  devServerFrontend,
  type FrontendSource,
} from "./frontend-build";
import { NOT_FOUND_DOCUMENT } from "./not-found";
import { FORWARDING_PAGES, queryOf, registerMovedAddresses } from "./redirects";
import { isBackendPath } from "./reserved-paths";
import { registerSetupDocuments } from "./setup-documents";
import { isUnknownPageRequest } from "./unknown-page";

/**
 * Serves the frontend from the API server: the built static files, the HTML
 * document for each page of the app, and a not-found page for every other
 * URL outside the backend's own namespaces. In development the files come
 * from the frontend's dev server instead of a build, and so does the answer
 * for a URL this server does not know (see `./dev-server-proxy`).
 *
 * Pages are an allowlist. Each page pattern from the frontend's route
 * manifest becomes one GET route, so a URL gets the document only when the
 * app has a page there; there is no catch-all, and whether a request gets
 * HTML never depends on a header the client chooses. Register it after every
 * API route: a page whose URL an API route already takes fails the start.
 */
export async function registerSpa(
  fastify: FastifyInstance,
  frontend: FrontendSource = configuredFrontend(),
): Promise<void> {
  if (frontend.staticRoot) {
    await registerStaticFiles(fastify, frontend.staticRoot);
  }

  registerMovedAddresses(fastify);
  registerSetupDocuments(fastify);
  registerFavicon(fastify);

  for (const pattern of frontend.pages) {
    if (pattern.includes("*") || isBackendPath(pattern)) {
      throw new Error(
        `The frontend page "${pattern}" is a wildcard or lies in a backend namespace; it cannot be served`,
      );
    }
    const allowed = PAGE_PARAM_VALUES[pattern];
    const forwardTo = FORWARDING_PAGES[pattern];
    fastify.get(
      pattern,
      { config: { publicFrontendRoute: true }, schema: { hide: true } },
      async (request, reply) => {
        if (pattern === "/rooms" && !config.rooms.enabled) {
          return sendNotFound(fastify, frontend, request, reply);
        }
        if (forwardTo) {
          return reply.code(307).redirect(`${forwardTo}${queryOf(request)}`);
        }
        if (allowed) {
          const value = (request.params as Record<string, string>)[
            allowed.param
          ];
          if (!allowed.values.includes(value)) {
            return sendNotFound(fastify, frontend, request, reply);
          }
        }
        return sendDocument({ fastify, frontend, pattern, request, reply });
      },
    );
  }

  const { devServerUrl, fetchFromDevServer } = frontend;
  fastify.setNotFoundHandler((request, reply) => {
    if (isUnknownPageRequest(request)) {
      return devServerUrl && fetchFromDevServer
        ? proxyToDevServer(
            { url: devServerUrl, fetch: fetchFromDevServer },
            request,
            reply,
            () => sendNotFound(fastify, frontend, request, reply),
          )
        : sendNotFound(fastify, frontend, request, reply);
    }
    // Fastify's own answer for an unknown route, which API clients know.
    return reply.code(404).send({
      message: `Route ${request.method}:${request.url} not found`,
      error: "Not Found",
      statusCode: 404,
    });
  });
}

// === Internal helpers

const IMMUTABLE_CACHE = "public, max-age=31536000, immutable";
/** Unhashed public files (icons, logos): cached, but revalidated soon. */
const PUBLIC_FILE_CACHE = "public, max-age=3600";

function configuredFrontend(): FrontendSource {
  const { devServerUrl, devServerStartCommand, sourceDir, distDir } =
    config.frontend;
  if (devServerUrl) {
    logger.info(
      { devServerUrl, startedOnDemand: Boolean(devServerStartCommand) },
      "Serving page documents from the frontend dev server",
    );
    return devServerFrontend({
      devServerUrl,
      sourceDir,
      startCommand: devServerStartCommand,
    });
  }
  return builtFrontend(distDir);
}

/**
 * One route per built file, found at startup (`wildcard: false`), so a path
 * that is not a file of the build falls through to the not-found handler.
 * `index.html` and the route manifest are inputs of this module, not files
 * to serve.
 *
 * The build leaves a Brotli and a gzip copy beside each text file
 * (`preCompressed`): a browser that accepts one gets it under the file's own
 * URL, and a file without copies is sent as it is.
 */
async function registerStaticFiles(
  fastify: FastifyInstance,
  root: string,
): Promise<void> {
  await fastify.register(async (scope) => {
    scope.addHook("onRoute", (route) => {
      route.config = { ...route.config, publicFrontendRoute: true };
      route.schema = { ...route.schema, hide: true };
    });
    await scope.register(fastifyStatic, {
      root: path.resolve(root),
      wildcard: false,
      index: false,
      globIgnore: [
        "index.html",
        "routes.json",
        "**/*.map",
        "**/*.br",
        "**/*.gz",
      ],
      preCompressed: true,
      cacheControl: false,
      dotfiles: "ignore",
      setHeaders: (reply, filePath) => {
        const hashed = path
          .relative(path.resolve(root), filePath)
          .startsWith(`${ASSETS_DIR}${path.sep}`);
        void reply
          .header("Cache-Control", hashed ? IMMUTABLE_CACHE : PUBLIC_FILE_CACHE)
          .header("X-Content-Type-Options", "nosniff");
      },
    });
  });
}

/**
 * The organization's favicon at the origin root, so every document on the
 * origin resolves the same icon. Its URL carries a version of its content
 * (`?v=`), which is what lets it be cached forever: a request without the
 * current version is redirected to it, and one for a deployment without its
 * own icon to the default file.
 */
function registerFavicon(fastify: FastifyInstance): void {
  fastify.get(
    FAVICON_PATH,
    { config: { publicFrontendRoute: true }, schema: { hide: true } },
    async (request, reply) => {
      const favicon = parseFavicon(
        (await OrganizationModel.getAppearanceSettings()).favicon,
      );
      const requested = new URLSearchParams(queryOf(request)).get("v");
      if (!favicon || requested !== favicon.version) {
        return reply
          .header("Cache-Control", "no-store, max-age=0")
          .code(307)
          .redirect(favicon?.href ?? DEFAULT_FAVICON_PATH);
      }
      return reply
        .header("Cache-Control", IMMUTABLE_CACHE)
        .header("X-Content-Type-Options", "nosniff")
        .type("image/png")
        .send(favicon.bytes);
    },
  );
}

async function sendDocument(params: {
  fastify: FastifyInstance;
  frontend: FrontendSource;
  /**
   * The page's URL pattern, which names the code its document preloads.
   * Null for a URL that is no page: the app's not-found page preloads none.
   */
  pattern: string | null;
  request: FastifyRequest;
  reply: FastifyReply;
  statusCode?: number;
}): Promise<FastifyReply> {
  const {
    fastify,
    frontend,
    pattern,
    request,
    reply,
    statusCode = 200,
  } = params;
  const [template, appearance, boot] = await Promise.all([
    frontend.readTemplate(),
    OrganizationModel.getAppearanceSettings(),
    resolveDocumentBoot(fastify, request),
  ]);
  // A signed-in visitor's document carries the page's first data, which can
  // run to megabytes; nothing in front of the backend compresses it.
  const { body, encoding } = await compressText(
    renderDocument({
      template,
      appearance,
      boot,
      fontUrl: frontend.fontUrl,
      preloads: pattern === null ? [] : frontend.preloads(pattern),
    }),
    request.headers["accept-encoding"],
  );
  if (encoding) void reply.header("Content-Encoding", encoding);
  return (
    reply
      .code(statusCode)
      // The document can carry the visitor's session and permissions: no
      // shared cache may keep it, and the browser asks again every time.
      .header("Cache-Control", "private, no-store")
      .header("Vary", "Accept-Encoding")
      .header("X-Content-Type-Options", "nosniff")
      .type("text/html; charset=utf-8")
      .send(body)
  );
}

/**
 * The answer for a URL that is not a page. A browser opening it gets the app
 * itself, with the status 404: the app has no page for the address either and
 * shows its own not-found page, in the organization's theme and, for a
 * signed-in visitor, inside the usual shell. Anything else (a script, a
 * stylesheet or an image that is gone, a crawler, a probe) gets a small
 * static page, which costs nothing to make.
 */
function sendNotFound(
  fastify: FastifyInstance,
  frontend: FrontendSource,
  request: FastifyRequest,
  reply: FastifyReply,
): FastifyReply | Promise<FastifyReply> {
  if (isPageNavigation(request)) {
    return sendDocument({
      fastify,
      frontend,
      pattern: null,
      request,
      reply,
      statusCode: 404,
    });
  }
  return reply
    .code(404)
    .header("Cache-Control", "no-store")
    .type("text/html; charset=utf-8")
    .send(NOT_FOUND_DOCUMENT);
}

/**
 * Whether a browser is opening the URL as a page: it says so
 * (`Sec-Fetch-Dest: document`) or, where it sends no such header, asks for
 * HTML. A path that names a file (`/assets/app-1a2b.js`) is never a page.
 * This only picks between two public not-found answers; what a request may
 * read is decided elsewhere.
 */
function isPageNavigation(request: FastifyRequest): boolean {
  if (request.method !== "GET") return false;
  const pathname = request.url.split(/[?#]/)[0];
  if (/\.[^/]+$/.test(pathname)) return false;
  const destination = request.headers["sec-fetch-dest"];
  if (destination !== undefined) return destination === "document";
  return (request.headers.accept ?? "").includes("text/html");
}
