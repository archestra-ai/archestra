import type { IncomingMessage, ServerResponse } from "node:http";
import type { Plugin, ViteDevServer } from "vite";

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
 */
export function mockBackend(): Plugin {
  return {
    name: "archestra-mock-backend",
    apply: "serve",
    configureServer(server) {
      server.middlewares.use(CONTROL_PATH, (request, response) => {
        void answer(response, () => handleControl(server, request));
      });
      server.middlewares.use(API_PATH, (request, response) => {
        void answer(response, () => handleApi(server, request));
      });
    },
  };
}

// === Internal helpers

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
