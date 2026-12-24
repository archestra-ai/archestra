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
// 2. forwards only to the run's own platform endpoints: each credential names
//    the paths it may be sent to (the virtual key the LLM proxy, the gateway
//    token the MCP gateway), and other paths are refused;
// 3. puts a real value in place of its placeholder only in an authentication
//    header that holds exactly the placeholder (or `Bearer <placeholder>`),
//    and refuses a request with a placeholder anywhere else, since the
//    platform passes some other headers on to model providers and tool
//    servers (bodies are never read or changed);
// 4. forwards the request to the one upstream named in the bundle, the
//    platform's API, and streams the response back unchanged.
//
// A placeholder sent anywhere else, by any process, is worthless.
//
// The agent container shares this Pod's /etc/hosts and /etc/resolv.conf, and
// one running as root could edit them to point the platform's name at a
// listener of its own. So the sidecar copies both when it first starts,
// before any agent container does, keeps the copy in its own volume across
// restarts, and resolves the platform only from that copy.
//
// The bundle `{taskId, upstream, replacements: [[placeholder, value, paths, headers]]}`
// arrives two ways:
// - a Secret volume, present when a Pod is created for a run (its first turn);
// - `write-bundle`, run by the platform over exec for every later turn and for
//   warm Pods. That file wins whenever it exists, so no clock decides between
//   them.
// A bundle with no replacements releases its turn: from then on this Pod
// refuses that turn's credentials, whichever write arrives last. Releasing an
// earlier turn leaves a later turn's credentials in place.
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
import { Resolver } from "node:dns/promises";
import { Agent as HttpAgent, createServer, get, request as httpRequest } from "node:http";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const PORT = Number(process.env.ARCHESTRA_EGRESS_PORT ?? 39391);
const LIVE_DIR = process.env.ARCHESTRA_EGRESS_LIVE_DIR ?? "/var/run/archestra-egress/live";
const SECRET_DIR =
  process.env.ARCHESTRA_EGRESS_SECRET_DIR ?? "/var/run/archestra-egress/secret";
const BUNDLE_FILE = "bundle.json";
const RESOLVER_FILE = "resolver.json";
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

// The only headers a credential is ever put into; each credential names which
// of them it takes.
const CREDENTIAL_HEADERS = new Set([
  "authorization",
  "x-api-key",
  "x-archestra-virtual-key",
  "x-archestra-runtime-binding",
]);

/** A request the sidecar refuses, with the status and message to answer. */
class Refusal extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/**
 * Parse and check a bundle. Throws on anything unexpected: a malformed bundle
 * must fail loudly, never forward a request half-authenticated.
 */
export function parseBundle(text) {
  let bundle;
  try {
    bundle = JSON.parse(text);
  } catch {
    // The parser's message quotes the input, which holds credentials.
    throw new Error("bundle is not valid JSON");
  }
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
  for (const entry of bundle.replacements) {
    if (
      !Array.isArray(entry) ||
      entry.length !== 4 ||
      !entry
        .slice(0, 2)
        .every((part) => typeof part === "string" && /^[\x21-\x7e]+$/.test(part)) ||
      !Array.isArray(entry[2]) ||
      !entry[2].every((path) => typeof path === "string" && /^\/[\x21-\x7e]*$/.test(path)) ||
      !Array.isArray(entry[3]) ||
      !entry[3].every((header) => CREDENTIAL_HEADERS.has(header))
    )
      throw new Error(
        "bundle.replacements must hold [placeholder, value, paths, headers] entries of visible ASCII, paths starting with /, headers among the authentication headers",
      );
  }
  return { taskId: bundle.taskId, upstream, replacements: bundle.replacements };
}

/**
 * The bundle in force: the exec-written file wins whenever it exists. A
 * released turn's bundle is null, whichever file still holds it.
 */
export function readBundle({ liveDir = LIVE_DIR, secretDir = SECRET_DIR } = {}) {
  const bundle = readStoredBundle({ liveDir, secretDir });
  if (!bundle || existsSync(releasedMarker(liveDir, bundle.taskId))) return null;
  return bundle;
}

function readStoredBundle({ liveDir, secretDir }) {
  const live = join(liveDir, BUNDLE_FILE);
  if (existsSync(live)) return parseBundle(readFileSync(live, "utf8"));
  const secret = join(secretDir, BUNDLE_FILE);
  if (!existsSync(secret)) return null;
  const text = readFileSync(secret, "utf8");
  // A released run's Secret keeps the key with an empty value.
  return text === "" ? null : parseBundle(text);
}

function releasedMarker(liveDir, taskId) {
  return join(liveDir, `released-${taskId}`);
}

/**
 * Write the bundle in force, or, for an empty bundle, release its turn. A
 * release only leaves a marker, which every request checks, so it never
 * touches another turn's bundle and a late delivery of the released turn
 * forwards nothing in either order.
 */
export function writeBundle(text, { liveDir = LIVE_DIR } = {}) {
  const bundle = parseBundle(text);
  mkdirSync(liveDir, { recursive: true, mode: 0o700 });
  const released = releasedMarker(liveDir, bundle.taskId);
  if (bundle.replacements.length === 0) {
    writeFileSync(released, "", { mode: 0o600 });
    return;
  }
  if (existsSync(released))
    throw new Error(`turn ${bundle.taskId} was released; its credentials are refused`);
  replaceLiveBundle(liveDir, text);
}

function replaceLiveBundle(liveDir, text) {
  const target = join(liveDir, BUNDLE_FILE);
  const temporary = `${target}.${process.pid}.tmp`;
  writeFileSync(temporary, text, { mode: 0o600 });
  renameSync(temporary, target);
}

function withinPaths(pathname, paths) {
  return paths.some((path) => pathname === path || pathname.startsWith(`${path}/`));
}

/**
 * A header value with its credential in place: only a header the credential
 * names, holding exactly its placeholder or `Bearer <placeholder>`, sent to a
 * path the credential names. A placeholder anywhere else is refused: the
 * platform passes some headers on to MCP servers when an Agent allows it.
 */
function headerValue(lower, value, replacements, pathname) {
  const found = replacements.filter(([placeholder]) => value.includes(placeholder));
  if (found.length === 0) return value;
  if (found.length === 1 && found[0][3].includes(lower)) {
    const [placeholder, real, paths] = found[0];
    const bearer = /^Bearer /i.exec(value)?.[0] ?? "";
    if (value === `${bearer}${placeholder}`) {
      if (!withinPaths(pathname, paths))
        throw new Refusal(403, "This credential is not accepted at this address.");
      return `${bearer}${real}`;
    }
  }
  throw new Refusal(400, "This run credential is not added to this header.");
}

/**
 * Request headers for the upstream, as a flat raw list, credentials in place.
 * Throws a Refusal for a request the sidecar will not forward.
 */
export function upstreamRequestHeaders(rawHeaders, upstream, replacements, pathname) {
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
    headers.push(name, headerValue(lower, rawHeaders[index + 1], replacements, pathname));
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

/**
 * The Pod's name resolution as it was when this sidecar first started: read
 * from the live directory when an earlier start left it, else from the files
 * and saved there.
 */
export function resolverSnapshot({
  liveDir = LIVE_DIR,
  hostsFile = "/etc/hosts",
  resolvFile = "/etc/resolv.conf",
} = {}) {
  const saved = join(liveDir, RESOLVER_FILE);
  if (existsSync(saved)) return JSON.parse(readFileSync(saved, "utf8"));
  const hosts = {};
  for (const line of readFileSync(hostsFile, "utf8").split("\n")) {
    const [address, ...names] = line.replace(/#.*/, "").trim().split(/\s+/);
    if (!address || !isIP(address)) continue;
    for (const name of names) hosts[name.toLowerCase()] ??= address;
  }
  const nameservers = [];
  let search = [];
  let ndots = 1;
  for (const line of readFileSync(resolvFile, "utf8").split("\n")) {
    const [keyword, ...values] = line.replace(/[#;].*/, "").trim().split(/\s+/);
    if (keyword === "nameserver" && values[0]) nameservers.push(values[0]);
    else if (keyword === "search" || keyword === "domain") search = values;
    else if (keyword === "options")
      for (const option of values)
        if (option.startsWith("ndots:")) ndots = Number(option.slice(6)) || 0;
  }
  const snapshot = { hosts, nameservers, search, ndots };
  mkdirSync(liveDir, { recursive: true, mode: 0o700 });
  writeFileSync(saved, JSON.stringify(snapshot), { mode: 0o600 });
  return snapshot;
}

/** The names to ask DNS for, in the order the C library would. */
export function candidateNames(hostname, { search, ndots }) {
  if (hostname.endsWith(".")) return [hostname.slice(0, -1)];
  const searched = search.map((domain) => `${hostname}.${domain}`);
  const dots = hostname.split(".").length - 1;
  return dots >= ndots ? [hostname, ...searched] : [...searched, hostname];
}

/** A `dns.lookup` replacement that answers only from the snapshot. */
function snapshotLookup(snapshot) {
  const resolver = new Resolver();
  if (snapshot.nameservers.length > 0) resolver.setServers(snapshot.nameservers);
  const resolve = async (hostname) => {
    const family = isIP(hostname);
    if (family) return [{ address: hostname, family }];
    const fromHosts = snapshot.hosts[hostname.toLowerCase()];
    if (fromHosts) return [{ address: fromHosts, family: isIP(fromHosts) }];
    for (const name of candidateNames(hostname, snapshot)) {
      for (const [method, family] of [
        ["resolve4", 4],
        ["resolve6", 6],
      ]) {
        const addresses = await resolver[method](name).catch((error) => {
          if (error.code === "ENOTFOUND" || error.code === "ENODATA") return [];
          throw error;
        });
        if (addresses.length > 0) return addresses.map((address) => ({ address, family }));
      }
    }
    throw Object.assign(new Error(`${hostname} does not resolve`), { code: "ENOTFOUND" });
  };
  return (hostname, options, callback) => {
    resolve(hostname).then(
      (addresses) =>
        options.all
          ? callback(null, addresses)
          : callback(null, addresses[0].address, addresses[0].family),
      (error) => callback(error),
    );
  };
}

export function createEgressServer({
  liveDir = LIVE_DIR,
  secretDir = SECRET_DIR,
  hostsFile,
  resolvFile,
} = {}) {
  const lookup = snapshotLookup(resolverSnapshot({ liveDir, hostsFile, resolvFile }));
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
    if (!bundle)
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
    if (!withinPaths(target.pathname, replacements.flatMap(([, , paths]) => paths)))
      return sendJson(response, 403, {
        error: "This address only forwards requests to this run's LLM proxy and MCP gateway.",
      });
    let headers;
    try {
      headers = upstreamRequestHeaders(request.rawHeaders, upstream, replacements, target.pathname);
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      return sendJson(response, error.status, { error: error.message });
    }

    const send = upstream.protocol === "https:" ? httpsRequest : httpRequest;
    const upstreamRequest = send(target, {
      method: request.method,
      headers,
      agent: agents[upstream.protocol],
      lookup,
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
