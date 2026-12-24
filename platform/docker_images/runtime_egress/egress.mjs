// The Agent Runtime egress sidecar.
//
// It runs next to the agent container in every Agent Runtime Pod and holds the
// run's Archestra credentials (virtual key, MCP gateway token, runtime
// binding), so the agent container never does. The agent's environment holds
// placeholders instead, and its LLM proxy and MCP gateway URLs point here.
//
// For each request it:
// 1. accepts only an origin-form target (`/path`) on 127.0.0.1, so it can never
//    be used as a proxy to another host;
// 2. replaces each placeholder found in a request header value with the real
//    value (bodies are never read or changed);
// 3. forwards the request to the one upstream named in the bundle, the
//    platform's API, and streams the response back unchanged.
//
// A placeholder sent anywhere else, by any process, is worthless.
//
// The bundle `{taskId, upstream, replacements}` arrives two ways:
// - a Secret volume, present when a Pod is created for a run (its first turn);
// - `write-bundle`, run by the platform over exec for every later turn and for
//   warm Pods. That file wins whenever it exists, so no clock decides between
//   them.
// A bundle with no replacements releases its turn: from then on this Pod
// refuses that turn's credentials, whichever write arrives last.
//
// Subcommands: `serve` (default), `healthcheck` (startup probe),
// `write-bundle` (reads a bundle on stdin and writes it atomically).

import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { Agent as HttpAgent, createServer, get, request as httpRequest } from "node:http";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const PORT = Number(process.env.ARCHESTRA_EGRESS_PORT ?? 39391);
const LIVE_DIR = process.env.ARCHESTRA_EGRESS_LIVE_DIR ?? "/var/run/archestra-egress/live";
const SECRET_DIR =
  process.env.ARCHESTRA_EGRESS_SECRET_DIR ?? "/var/run/archestra-egress/secret";
const BUNDLE_FILE = "bundle.json";
const HEALTH_PATH = "/.archestra-egress/healthz";
const MAX_BUNDLE_BYTES = 64 * 1024;

// RFC 9110 hop-by-hop headers, plus Host, which is set for the upstream.
const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
]);

/**
 * Parse and check a bundle. Throws on anything unexpected: a malformed bundle
 * must fail loudly, never forward a request half-authenticated.
 */
export function parseBundle(text) {
  const bundle = JSON.parse(text);
  if (!bundle || typeof bundle !== "object" || Array.isArray(bundle))
    throw new Error("bundle must be an object");
  if (typeof bundle.taskId !== "string" || !/^[A-Za-z0-9._-]{1,128}$/.test(bundle.taskId))
    throw new Error("bundle.taskId must be 1-128 letters, digits, dots, dashes or underscores");
  if (typeof bundle.upstream !== "string")
    throw new Error("bundle.upstream must be a string");
  const upstream = new URL(bundle.upstream);
  if (upstream.protocol !== "http:" && upstream.protocol !== "https:")
    throw new Error("bundle.upstream must be an http or https URL");
  if (upstream.search || upstream.hash || upstream.username || upstream.password)
    throw new Error("bundle.upstream must not carry a query, fragment or user info");
  if (!Array.isArray(bundle.replacements))
    throw new Error("bundle.replacements must be an array");
  for (const pair of bundle.replacements) {
    if (
      !Array.isArray(pair) ||
      pair.length !== 2 ||
      !pair.every((part) => typeof part === "string" && /^[\x21-\x7e]+$/.test(part))
    )
      throw new Error(
        "bundle.replacements must hold [placeholder, value] pairs of visible ASCII",
      );
  }
  return { taskId: bundle.taskId, upstream, replacements: bundle.replacements };
}

/** The bundle in force: the exec-written file wins whenever it exists. */
export function readBundle({ liveDir = LIVE_DIR, secretDir = SECRET_DIR } = {}) {
  const live = join(liveDir, BUNDLE_FILE);
  if (existsSync(live)) return parseBundle(readFileSync(live, "utf8"));
  const secret = join(secretDir, BUNDLE_FILE);
  if (!existsSync(secret)) return null;
  const text = readFileSync(secret, "utf8");
  // A released run's Secret keeps the key with an empty value.
  return text === "" ? null : parseBundle(text);
}

/**
 * Write the bundle in force. An empty bundle releases its turn: it leaves a
 * marker first, and a bundle with credentials for a released turn is replaced
 * by an empty one and refused. The marker is checked after the rename, so a
 * release and a late delivery end with no credentials in either order.
 */
export function writeBundle(text, { liveDir = LIVE_DIR } = {}) {
  const bundle = parseBundle(text);
  mkdirSync(liveDir, { recursive: true, mode: 0o700 });
  const released = join(liveDir, `released-${bundle.taskId}`);
  const release = bundle.replacements.length === 0;
  if (release) writeFileSync(released, "", { mode: 0o600 });
  replaceLiveBundle(liveDir, text);
  if (release || !existsSync(released)) return;
  replaceLiveBundle(liveDir, JSON.stringify({ ...JSON.parse(text), replacements: [] }));
  throw new Error(`turn ${bundle.taskId} was released; its credentials are refused`);
}

function replaceLiveBundle(liveDir, text) {
  const target = join(liveDir, BUNDLE_FILE);
  const temporary = `${target}.${process.pid}.tmp`;
  writeFileSync(temporary, text, { mode: 0o600 });
  renameSync(temporary, target);
}

function replacePlaceholders(value, replacements) {
  let result = value;
  for (const [placeholder, real] of replacements)
    result = result.replaceAll(placeholder, real);
  return result;
}

/** Request headers for the upstream, as a flat raw list, placeholders swapped. */
export function upstreamRequestHeaders(rawHeaders, upstream, replacements) {
  const connectionTokens = new Set();
  for (let index = 0; index < rawHeaders.length; index += 2) {
    if (rawHeaders[index].toLowerCase() === "connection")
      for (const token of rawHeaders[index + 1].split(","))
        connectionTokens.add(token.trim().toLowerCase());
  }
  const headers = [];
  for (let index = 0; index < rawHeaders.length; index += 2) {
    const name = rawHeaders[index];
    const lower = name.toLowerCase();
    if (HOP_BY_HOP.has(lower) || connectionTokens.has(lower)) continue;
    headers.push(name, replacePlaceholders(rawHeaders[index + 1], replacements));
  }
  headers.push("Host", upstream.host);
  return headers;
}

function responseHeaders(rawHeaders) {
  const headers = [];
  for (let index = 0; index < rawHeaders.length; index += 2) {
    const lower = rawHeaders[index].toLowerCase();
    if (HOP_BY_HOP.has(lower)) continue;
    headers.push(rawHeaders[index], rawHeaders[index + 1]);
  }
  return headers;
}

function sendJson(response, status, body) {
  const text = JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(text),
  });
  response.end(text);
}

function logError(message, error) {
  process.stderr.write(
    `${JSON.stringify({ level: "error", message, error: error instanceof Error ? error.message : String(error) })}\n`,
  );
}

export function createEgressServer({ liveDir = LIVE_DIR, secretDir = SECRET_DIR } = {}) {
  const agents = {
    "http:": new HttpAgent({ keepAlive: true }),
    "https:": new HttpsAgent({ keepAlive: true }),
  };
  const server = createServer((request, response) => {
    if (request.method === "GET" && request.url === HEALTH_PATH)
      return sendJson(response, 200, { ok: true });
    // Origin form only: an absolute URL or CONNECT would name another host.
    if (!request.url?.startsWith("/") || request.method === "CONNECT")
      return sendJson(response, 400, {
        error: "This address only forwards requests to the Archestra platform.",
      });
    if (request.headers.upgrade)
      return sendJson(response, 501, {
        error: "Protocol upgrades are not forwarded.",
      });

    let bundle;
    try {
      bundle = readBundle({ liveDir, secretDir });
    } catch (error) {
      logError("the credential bundle could not be read", error);
      return sendJson(response, 500, {
        error: "This run's credentials could not be read.",
      });
    }
    if (!bundle || bundle.replacements.length === 0)
      return sendJson(response, 503, {
        error:
          "This run has no credentials right now. They arrive when a turn starts.",
      });

    const { upstream, replacements } = bundle;
    const basePath = upstream.pathname.replace(/\/+$/, "");
    const target = new URL(`${upstream.origin}${basePath}${request.url}`);
    if (target.origin !== upstream.origin)
      return sendJson(response, 400, {
        error: "This address only forwards requests to the Archestra platform.",
      });

    const send = upstream.protocol === "https:" ? httpsRequest : httpRequest;
    const upstreamRequest = send(target, {
      method: request.method,
      headers: upstreamRequestHeaders(request.rawHeaders, upstream, replacements),
      agent: agents[upstream.protocol],
    });
    upstreamRequest.on("response", (upstreamResponse) => {
      response.writeHead(
        upstreamResponse.statusCode ?? 502,
        upstreamResponse.statusMessage,
        responseHeaders(upstreamResponse.rawHeaders),
      );
      // Flush each chunk as it arrives: SSE and event streams must not wait.
      response.flushHeaders();
      upstreamResponse.pipe(response);
      upstreamResponse.on("error", () => response.destroy());
    });
    upstreamRequest.on("error", (error) => {
      if (response.headersSent) return response.destroy();
      logError("the platform could not be reached", error);
      sendJson(response, 502, {
        error: "The Archestra platform could not be reached.",
      });
    });
    // A client that goes away stops its upstream request too.
    response.on("close", () => {
      if (!response.writableFinished) upstreamRequest.destroy();
    });
    request.pipe(upstreamRequest);
  });
  // Model calls and gateway calls may take many minutes.
  server.requestTimeout = 0;
  server.timeout = 0;
  return server;
}

function serve() {
  const server = createEgressServer();
  server.listen(PORT, "127.0.0.1");
  // Kubernetes stops a sidecar only after the agent container has exited, so
  // nothing is left to drain; open streams must not delay the Pod's end.
  process.on("SIGTERM", () => process.exit(0));
  process.on("SIGINT", () => process.exit(0));
}

function healthcheck() {
  const probe = get(
    { host: "127.0.0.1", port: PORT, path: HEALTH_PATH, timeout: 2000 },
    (response) => {
      response.resume();
      process.exit(response.statusCode === 200 ? 0 : 1);
    },
  );
  probe.on("timeout", () => probe.destroy(new Error("timed out")));
  probe.on("error", (error) => {
    logError("the egress sidecar is not answering", error);
    process.exit(1);
  });
}

function readStdin() {
  const chunks = [];
  let size = 0;
  return new Promise((resolve, reject) => {
    process.stdin.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BUNDLE_BYTES) {
        process.stdin.destroy();
        reject(new Error("bundle is too large"));
        return;
      }
      chunks.push(chunk);
    });
    process.stdin.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    process.stdin.on("error", reject);
  });
}

async function main(command = "serve") {
  if (command === "serve") return serve();
  if (command === "healthcheck") return healthcheck();
  if (command === "write-bundle") {
    try {
      writeBundle(await readStdin());
    } catch (error) {
      logError("the credential bundle was not written", error);
      process.exit(1);
    }
    return;
  }
  logError("unknown command", command);
  process.exit(2);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await main(process.argv[2]);
