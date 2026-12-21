import { AsyncLocalStorage } from "node:async_hooks";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Plugin, ViteDevServer } from "vite";
import { connectPlatformOf } from "../../shared/connection-setup";
import { getAuthSessionCookieNames } from "../../shared/consts";
import {
  DOCUMENT_BOOT_GLOBAL,
  DOCUMENT_HEAD_PLACEHOLDER,
  type DocumentBoot,
  type DocumentShellSeed,
} from "../../shared/document-boot";
import {
  type DocumentSeedEntry,
  type DocumentSeedRead,
  documentSeedReads,
  isSeedable,
} from "../../shared/document-seed";

/**
 * The integration tests' mock backend, served by the dev server they run
 * against (see `playwright.config.ts`). It is added only when API mocking is
 * on, and only to a dev server: a build has no such endpoints.
 *
 * Two endpoints, both answered from the MSW handler chain in `src/mocks`:
 *
 * - `/internal-test/msw-handlers`: per-test overrides. POST registers them
 *   (the specs' `mswControl`), GET lists them, and DELETE clears them. The
 *   browser's worker fetches the list when it starts (`MswInit`) and applies
 *   each override, so one POST shapes what the page sees.
 * - `/internal-test/api/<backend path>`: the mocked response for a backend
 *   path, for specs that read the default fixtures to build their own.
 *
 * It also writes into each document what the backend writes into the ones it
 * serves (`backend/src/server/spa/document-boot.ts`): whether the request
 * carried a session cookie and, when it did, the session, the bootstrap and
 * the page's first reads, each answered by the same handler chain. A spec
 * that sets the session cookie gets a document that boots as a signed-in
 * visitor's does. One that sets none gets the document as it is, and the app
 * resolves everything in the browser; a spec may then write boot data of its
 * own before the page's scripts run.
 */
export function mockBackend(): Plugin {
  return {
    name: "archestra-mock-backend",
    apply: "serve",
    configureServer(server) {
      // The document is written in `transformIndexHtml`, which is not handed
      // the request; this keeps it within reach for the rest of the chain.
      server.middlewares.use((request, _response, next) => {
        documentRequests.run(request, next);
      });
      server.middlewares.use(CONTROL_PATH, (request, response) => {
        void answer(response, () => handleControl(server, request));
      });
      server.middlewares.use(API_PATH, (request, response) => {
        void answer(response, () => handleApi(server, request));
      });
    },
    transformIndexHtml: {
      order: "pre",
      async handler(html, context) {
        const request = documentRequests.getStore();
        if (!request || !context.server) return html;
        const boot = await documentBoot(
          context.server,
          request,
          context.originalUrl ?? context.path,
        );
        if (!boot) return html;
        return html.replace(
          DOCUMENT_HEAD_PLACEHOLDER,
          () =>
            `<script>window[${JSON.stringify(DOCUMENT_BOOT_GLOBAL)}]=${serializeForScript(boot)}</script>`,
        );
      },
    },
  };
}

// === Internal helpers

const documentRequests = new AsyncLocalStorage<IncomingMessage>();

/** As the backend's limit: a document waits this long for its seed. */
const SEED_TIMEOUT_MS = 2_000;

/** The cookie prefix the specs sign in with, the backend's default. */
const SESSION_COOKIE_NAMES = getAuthSessionCookieNames("archestra");

const CONTROL_PATH = "/internal-test/msw-handlers";
const API_PATH = "/internal-test/api";

type HandlerOverride = {
  method: "get" | "post" | "put" | "patch" | "delete";
  url: string;
  query?: Record<string, string>;
  status?: number;
  body?: unknown;
  once?: boolean;
  delayMs?: number;
};

/** Overrides as registered, for the browser's replay and for inspection. */
let overrides: HandlerOverride[] = [];
/** API requests to the mock backend that no handler matched. */
let unhandledRequests: string[] = [];

async function handleControl(
  server: ViteDevServer,
  request: IncomingMessage,
): Promise<Response> {
  const mocks = await loadMocks(server);
  if (request.method === "GET") {
    return Response.json({ overrides, unhandledRequests });
  }
  if (request.method === "DELETE") {
    mocks.clearOverrideHandlers();
    overrides = [];
    unhandledRequests = [];
    return Response.json({ ok: true });
  }
  if (request.method !== "POST") {
    return new Response("Method not allowed", { status: 405 });
  }
  const input: unknown = JSON.parse((await readBody(request)).toString());
  const items = Array.isArray(input) ? input : [input];
  if (items.length === 0 || !items.every(isValidOverride)) {
    return Response.json(
      { error: "invalid_override", override: input },
      { status: 400 },
    );
  }
  // Built once and kept, rather than rebuilt per request: a `once: true`
  // handler tracks on the instance whether it has already been spent.
  for (const override of items) {
    mocks.addOverrideHandler(
      mocks.buildHandler(mocks.msw, override.url, override),
    );
    overrides.push(override);
  }
  return Response.json({
    ok: true,
    registered: items.map((override) => override.url),
  });
}

async function handleApi(
  server: ViteDevServer,
  request: IncomingMessage,
): Promise<Response> {
  const mocks = await loadMocks(server);
  // The middleware is mounted at API_PATH, so `request.url` is already the
  // backend path the handlers are registered under.
  // On the host the browser uses, which is the only one `isApiRequest`
  // counts as the app's own API.
  const target = new URL(request.url ?? "/", "http://localhost");
  const method = request.method ?? "GET";
  const response = await mocks.resolveMockResponse(
    new Request(target, {
      method,
      headers: webHeaders(request),
      body:
        method === "GET" || method === "HEAD"
          ? undefined
          : new Uint8Array(await readBody(request)),
    }),
  );
  if (response) return response;
  // Recorded so the specs' fixture fails the test with the offending URL, and
  // answered as a fault so the caller does not take an unmocked endpoint for
  // a meaningful empty response.
  if (mocks.isApiRequest(target.toString())) {
    unhandledRequests.push(`${method} ${target.pathname}${target.search}`);
  }
  return Response.json(
    { error: "no_msw_handler", method, url: target.pathname },
    { status: 501 },
  );
}

/**
 * The boot data for one document, built as the backend builds it
 * (`resolveDocumentBoot`), from the mocks instead of the API; null for a
 * request without a session cookie.
 */
async function documentBoot(
  server: ViteDevServer,
  request: IncomingMessage,
  url: string,
): Promise<DocumentBoot | null> {
  const cookies = new Set(
    (request.headers.cookie ?? "")
      .split(";")
      .map((cookie) => cookie.split("=")[0]?.trim()),
  );
  const hasSessionCookie = SESSION_COOKIE_NAMES.some((name) =>
    cookies.has(name),
  );
  if (!hasSessionCookie) return null;
  return {
    env: { enterpriseLicenseActivated: false, fullWhiteLabeling: false },
    hasSessionCookie,
    shell: await shellSeed(server, request, url),
  };
}

/**
 * The session, the bootstrap and the page's own reads. Without a session and
 * bootstrap in time the document goes without a seed; a page read that is
 * refused or late is left out alone.
 */
async function shellSeed(
  server: ViteDevServer,
  request: IncomingMessage,
  url: string,
): Promise<DocumentShellSeed | null> {
  const mocks = await loadMocks(server);
  const read = async (path: string): Promise<unknown> => {
    const response = await mocks.resolveMockResponse(
      new Request(new URL(path, "http://localhost"), {
        headers: webHeaders(request),
      }),
    );
    return response?.status === 200 ? response.json() : REFUSED;
  };
  const target = new URL(url, "http://localhost");
  const page = {
    pathname: target.pathname,
    search: target.search,
    platform: connectPlatformOf(request.headers["user-agent"] ?? ""),
  };
  const seeds: DocumentSeedEntry[] = [];
  const readSeeds = (reads: DocumentSeedRead[]) =>
    Promise.all(
      reads.map(async ({ id, url: readUrl }) => {
        const entry = { id, data: await read(readUrl) };
        if (entry.data !== REFUSED && isSeedable(entry)) seeds.push(entry);
      }),
    );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<"late">((resolve) => {
    timer = setTimeout(() => resolve("late"), SEED_TIMEOUT_MS);
  });
  try {
    const sessionRead = read("/api/auth/get-session");
    const bootstrapRead = read("/api/bootstrap");
    const always = documentSeedReads({ ...page, features: {} });
    const seedReads = Promise.all([
      readSeeds(always),
      bootstrapRead.then((bootstrap) =>
        readSeeds(
          documentSeedReads({
            ...page,
            features: isRecord(bootstrap)
              ? ((bootstrap as DocumentShellSeed["bootstrap"]).config
                  ?.features ?? {})
              : {},
          }).filter((seed) => !always.some(({ id }) => id === seed.id)),
        ),
      ),
    ]);
    const core = await Promise.race([
      Promise.all([sessionRead, bootstrapRead]),
      deadline,
    ]);
    if (core === "late") return null;
    const [session, bootstrap] = core;
    if (!isSession(session) || !isRecord(bootstrap)) return null;
    await Promise.race([seedReads, deadline]);
    return {
      session: { user: session.user, session: session.session },
      bootstrap: bootstrap as DocumentShellSeed["bootstrap"],
      seeds: [...seeds],
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** What a read that did not succeed resolves to; an answer may be `null`. */
const REFUSED = Symbol("refused");

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isSession(
  value: unknown,
): value is { user: unknown; session: Record<string, unknown> } {
  return isRecord(value) && isRecord(value.user) && isRecord(value.session);
}

/** JSON for an inline `<script>`, as the backend writes it. */
function serializeForScript(value: unknown): string {
  return JSON.stringify(value).replace(
    /[<>&\u2028\u2029]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

/**
 * The mock modules, loaded through the dev server so they resolve the app's
 * import aliases and see edits to the fixtures without a restart.
 */
async function loadMocks(server: ViteDevServer) {
  const [resolve, build, match, msw] = await Promise.all([
    server.ssrLoadModule("/src/mocks/resolve.ts"),
    server.ssrLoadModule("/src/mocks/build-handler.ts"),
    server.ssrLoadModule("/src/mocks/match.ts"),
    import("msw"),
  ]);
  return {
    msw,
    resolveMockResponse:
      resolve.resolveMockResponse as typeof import("../src/mocks/resolve").resolveMockResponse,
    addOverrideHandler:
      resolve.addOverrideHandler as typeof import("../src/mocks/resolve").addOverrideHandler,
    clearOverrideHandlers:
      resolve.clearOverrideHandlers as typeof import("../src/mocks/resolve").clearOverrideHandlers,
    buildHandler:
      build.buildHandler as typeof import("../src/mocks/build-handler").buildHandler,
    isApiRequest:
      match.isApiRequest as typeof import("../src/mocks/match").isApiRequest,
  };
}

async function answer(
  response: ServerResponse,
  produce: () => Promise<Response>,
): Promise<void> {
  let result: Response;
  try {
    result = await produce();
  } catch (error) {
    result = Response.json(
      { error: "mock_backend_failed", message: String(error) },
      { status: 500 },
    );
  }
  response.statusCode = result.status;
  for (const [name, value] of result.headers) response.setHeader(name, value);
  response.end(Buffer.from(await result.arrayBuffer()));
}

async function readBody(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

function webHeaders(request: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    if (value !== undefined) headers.set(name, String(value));
  }
  return headers;
}

function isValidOverride(value: unknown): value is HandlerOverride {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.url === "string" &&
    typeof v.method === "string" &&
    ["get", "post", "put", "patch", "delete"].includes(v.method) &&
    (v.query === undefined ||
      (typeof v.query === "object" &&
        v.query !== null &&
        Object.values(v.query).every((entry) => typeof entry === "string"))) &&
    (v.delayMs === undefined ||
      (typeof v.delayMs === "number" && v.delayMs >= 0))
  );
}
