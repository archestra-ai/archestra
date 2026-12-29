// The Agent Runtime egress sidecar.
//
// It runs next to the agent container in every Agent Runtime Pod and holds the
// run's credentials, so the agent container never does: Archestra's own
// (virtual key, MCP gateway token, runtime binding) and the third-party
// credentials that belong to a known host (a GitHub or GitLab token). The
// agent's environment holds placeholders instead.
//
// It listens twice, on 127.0.0.1 only:
//
// - The platform port. The agent's LLM proxy and MCP gateway URLs point here.
//   It forwards only to the run's own platform endpoints: each credential
//   names the paths it may be sent to (the virtual key the LLM proxy, the
//   gateway token the MCP gateway), and other paths are refused.
// - The HTTPS proxy port, which the agent's HTTPS_PROXY names. A CONNECT to a
//   host one of the run's third-party credentials belongs to, on port 443, is
//   read: the sidecar answers TLS with a certificate from its own authority,
//   which the agent container trusts, and forwards each request to that host
//   over a TLS connection of its own, verified against the public roots. Any
//   other CONNECT is a plain tunnel the sidecar does not read.
//
// On both, a real value replaces its placeholder only in an authentication
// header that holds exactly the placeholder in a form that credential takes
// (`Bearer <placeholder>`, or for a third-party credential also
// `token <placeholder>` and HTTP Basic, which git sends), and a request with a
// placeholder anywhere else is refused, since the platform passes some other
// headers on to model providers and tool servers. Bodies are never read or
// changed, and redirects are passed back to the client, never followed.
//
// A placeholder sent anywhere else, by any process, is worthless.
//
// It is also the workload's SSH agent (ssh-agent.mjs): it holds the bundle's
// `sshKeys` and signs SSH sign-ins with them over a Unix socket.
//
// The agent container shares this Pod's /etc/hosts and /etc/resolv.conf, and
// one running as root could edit them to point a host's name at a listener of
// its own. So the sidecar copies both when it first starts, before any agent
// container does, keeps the copy in its own volume across restarts, and
// resolves every name only from that copy.
//
// The bundle `{taskId, upstream?, replacements: [[placeholder, value, paths, headers]],
// hosts?: [[placeholder, value, hostnames, headers]], sshKeys?: [[public, private]], proxy?, ca?}` arrives two ways:
// - a Secret volume, present when a Pod is created for a run (its first turn);
// - `write-bundle`, run by the platform over exec for every later turn, when a
//   renewable credential changes, and for warm Pods. That file wins whenever
//   it exists, so no clock decides between them.
// `proxy` is the HTTP proxy the run's environment names, if any: the sidecar
// connects through it, as the agent would have. `ca` holds extra CA
// certificates the platform trusts, which the sidecar trusts too for the hosts
// it adds credentials for. An MCP server's bundle has no `upstream`: it sends
// nothing to the platform through the sidecar.
// A bundle with no credentials releases its turn: from then on this Pod
// refuses that turn's credentials, whichever write arrives last. Releasing an
// earlier turn leaves a later turn's credentials in place.
//
// Subcommands: `serve` (default), `healthcheck` (startup probe),
// `write-bundle` (reads a bundle on stdin and writes it atomically; with
// `--renew`, only over the same turn's bundle, so a late renewal never
// replaces a newer turn's).

import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { Resolver } from "node:dns/promises";
import { Agent as HttpAgent, createServer, get, request as httpRequest } from "node:http";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import { connect as netConnect, isIP } from "node:net";
import { join } from "node:path";
import { connect as tlsConnect, createSecureContext, rootCertificates, TLSSocket } from "node:tls";
import { pathToFileURL } from "node:url";
import { createAuthority, issueServerCertificate } from "./mint.mjs";
import { serveSshAgent } from "./ssh-agent.mjs";

const PORT = Number(process.env.ARCHESTRA_EGRESS_PORT ?? 39391);
const PROXY_PORT = Number(process.env.ARCHESTRA_EGRESS_PROXY_PORT ?? 39392);
// Shared with the agent container, which reads the authority's certificate
// from it; never anything secret.
const CA_DIR = process.env.ARCHESTRA_EGRESS_CA_DIR ?? "/var/run/archestra-egress/ca";
const LIVE_DIR = process.env.ARCHESTRA_EGRESS_LIVE_DIR ?? "/var/run/archestra-egress/live";
const SECRET_DIR =
  process.env.ARCHESTRA_EGRESS_SECRET_DIR ?? "/var/run/archestra-egress/secret";
const BUNDLE_FILE = "bundle.json";
const RESOLVER_FILE = "resolver.json";
const AUTHORITY_CERT_FILE = "ca.pem";
const AUTHORITY_KEY_FILE = "ca-key.pem";
const PUBLIC_ROOTS_FILE = "roots.pem";
// In the directory shared with the agent container; its SSH_AUTH_SOCK.
const SSH_AGENT_SOCKET = "ssh-agent.sock";
const HEALTH_PATH = "/.archestra-egress/healthz";
// Room for a company's CA certificates.
const MAX_BUNDLE_BYTES = 512 * 1024;
// Leaf certificates kept for reuse.
const MAX_CERTIFICATES = 256;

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
// The headers APIs read a credential from: `authorization` after any scheme
// (or inside Basic), the others as their whole value.
const HOST_CREDENTIAL_HEADERS = new Set(["authorization", "x-api-key", "api-key", "x-goog-api-key", "private-token"]);
const HOSTNAME = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/;

/** Whether `host` is one of `patterns`; `*.example.com` matches any name under it. */
export function hostAllowed(patterns, host) {
  return patterns.some((pattern) =>
    pattern.startsWith("*.") ? host.endsWith(pattern.slice(1)) && host.length > pattern.length - 1 : pattern === host,
  );
}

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
  if (!Array.isArray(bundle.replacements))
    throw new Error("bundle.replacements must be an array");
  let upstream = null;
  if (bundle.upstream !== undefined || bundle.replacements.length > 0) {
    if (typeof bundle.upstream !== "string")
      throw new Error("bundle.upstream must be a string");
    upstream = new URL(bundle.upstream);
    if (upstream.protocol !== "http:" && upstream.protocol !== "https:")
      throw new Error("bundle.upstream must be an http or https URL");
    if (upstream.search || upstream.hash || upstream.username || upstream.password)
      throw new Error("bundle.upstream must not carry a query, fragment or user info");
  }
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
  const hosts = bundle.hosts ?? [];
  if (!Array.isArray(hosts)) throw new Error("bundle.hosts must be an array");
  for (const entry of hosts) {
    if (
      !Array.isArray(entry) ||
      entry.length !== 4 ||
      !entry
        .slice(0, 2)
        .every((part) => typeof part === "string" && /^[\x21-\x7e]+$/.test(part)) ||
      !Array.isArray(entry[2]) ||
      entry[2].length === 0 ||
      !entry[2].every((host) => typeof host === "string" && HOSTNAME.test(host.replace(/^\*\./, ""))) ||
      !Array.isArray(entry[3]) ||
      !entry[3].every((header) => HOST_CREDENTIAL_HEADERS.has(header))
    )
      throw new Error(
        "bundle.hosts must hold [placeholder, value, hostnames, headers] entries of visible ASCII, lowercase host names, headers among the authentication headers",
      );
  }
  const sshKeys = bundle.sshKeys ?? [];
  if (
    !Array.isArray(sshKeys) ||
    !sshKeys.every(
      (entry) =>
        Array.isArray(entry) &&
        entry.length === 2 &&
        typeof entry[0] === "string" &&
        /^(?:ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(?:256|384|521)) [A-Za-z0-9+/]+={0,2}$/.test(entry[0]) &&
        typeof entry[1] === "string" &&
        entry[1].startsWith("-----BEGIN PRIVATE KEY-----"),
    )
  )
    throw new Error("bundle.sshKeys must hold [public key line, PKCS#8 private key PEM] entries");
  let proxy = null;
  if (bundle.proxy !== undefined && bundle.proxy !== null) {
    if (typeof bundle.proxy !== "string") throw new Error("bundle.proxy must be a string");
    proxy = new URL(bundle.proxy);
    if (proxy.protocol !== "http:" || proxy.pathname.replace(/\/+$/, "") || proxy.search || proxy.hash)
      throw new Error("bundle.proxy must be an http://host:port URL");
  }
  let ca = null;
  if (bundle.ca !== undefined && bundle.ca !== null) {
    if (
      typeof bundle.ca !== "string" ||
      !/^(?:\s*-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\s]+-----END CERTIFICATE-----)+\s*$/.test(bundle.ca)
    )
      throw new Error("bundle.ca must hold PEM certificates");
    ca = bundle.ca;
  }
  return { taskId: bundle.taskId, upstream, replacements: bundle.replacements, hosts, sshKeys, proxy, ca };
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
export function writeBundle(
  text,
  { liveDir = LIVE_DIR, secretDir = SECRET_DIR, renew = false, lockTimeoutMs = 5000 } = {},
) {
  const bundle = parseBundle(text);
  mkdirSync(liveDir, { recursive: true, mode: 0o700 });
  // Each write is its own exec'd process: a renewal's check and its write
  // must not straddle another turn's write.
  withWriteLock(liveDir, lockTimeoutMs, () => {
    if (renew && readStoredBundle({ liveDir, secretDir })?.taskId !== bundle.taskId)
      throw new Error(`turn ${bundle.taskId} no longer holds this Pod; its renewal is refused`);
    const released = releasedMarker(liveDir, bundle.taskId);
    if (bundle.replacements.length === 0 && bundle.hosts.length === 0 && bundle.sshKeys.length === 0) {
      writeFileSync(released, "", { mode: 0o600 });
      return;
    }
    if (existsSync(released))
      throw new Error(`turn ${bundle.taskId} was released; its credentials are refused`);
    replaceLiveBundle(liveDir, text);
  });
}

// A writer holds the lock for milliseconds; one killed mid-write leaves it.
const STALE_LOCK_MS = 10_000;

/** Run `write` holding the live directory's write lock (a directory: mkdir is atomic). */
function withWriteLock(liveDir, timeoutMs, write) {
  const lock = join(liveDir, "write.lock");
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      mkdirSync(lock, { mode: 0o700 });
      break;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
    const age = lockAge(lock);
    if (age === null) continue; // released meanwhile
    if (age > STALE_LOCK_MS && takeOverStaleLock(lock)) continue;
    if (Date.now() > deadline) throw new Error("another bundle write is still in progress");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
  try {
    write();
  } finally {
    rmdirSync(lock);
  }
}

/** Milliseconds since `dir` was created, or null if it is gone. */
function lockAge(dir) {
  try {
    return Date.now() - statSync(dir).mtimeMs;
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

/**
 * Remove a stale lock, unless another writer took it over first, and say
 * whether it is gone. Two waiters
 * can see the same stale lock: each removes it only while holding a guard,
 * and only if the lock is still stale then, so neither removes a lock a new
 * writer has taken meanwhile.
 */
function takeOverStaleLock(lock) {
  const guard = `${lock}.takeover`;
  try {
    mkdirSync(guard, { mode: 0o700 });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    // The guard is held for one stat and one rmdir; one this old was left
    // by a writer killed in between.
    if ((lockAge(guard) ?? 0) > STALE_LOCK_MS) rmdirIfPresent(guard);
    return false;
  }
  try {
    const age = lockAge(lock);
    if (age === null) return true;
    if (age <= STALE_LOCK_MS) return false;
    rmdirIfPresent(lock);
    return true;
  } finally {
    rmdirSync(guard);
  }
}

function rmdirIfPresent(dir) {
  try {
    rmdirSync(dir);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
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


// ---- Third-party credentials: the HTTPS proxy ----------------------------

/**
 * The authority the agent container trusts: made when this Pod's sidecar
 * first starts and kept in its own memory volume across restarts, so the
 * agent's trust, set up once, stays valid. Its certificate is written to the
 * shared directory on every start, in case the agent replaced it.
 */
export function loadAuthority({ liveDir = LIVE_DIR, caDir = CA_DIR, extraCa = null } = {}) {
  const certFile = join(liveDir, AUTHORITY_CERT_FILE);
  const keyFile = join(liveDir, AUTHORITY_KEY_FILE);
  let authority;
  if (existsSync(certFile) && existsSync(keyFile)) {
    authority = { cert: readFileSync(certFile, "utf8"), key: readFileSync(keyFile, "utf8") };
  } else {
    authority = createAuthority();
    mkdirSync(liveDir, { recursive: true, mode: 0o700 });
    writeFileSync(keyFile, authority.key, { mode: 0o600 });
    writeFileSync(certFile, authority.cert, { mode: 0o600 });
  }
  mkdirSync(caDir, { recursive: true });
  const publish = (name, content) => {
    const shared = join(caDir, name);
    const temporary = `${shared}.${process.pid}.tmp`;
    writeFileSync(temporary, content, { mode: 0o644 });
    renameSync(temporary, shared);
  };
  publish(AUTHORITY_CERT_FILE, authority.cert);
  // For a workload that cannot build its own bundle (no shell at start):
  // the public roots Node ships, the platform's extra CAs, and the authority.
  publish(
    PUBLIC_ROOTS_FILE,
    `${[...rootCertificates, ...(extraCa ? [extraCa.trim()] : []), authority.cert.trim()].join("\n")}\n`,
  );
  return authority;
}

/** `host:port` of a CONNECT request, or null for anything else. */
export function parseAuthority(target) {
  const match = /^(?:\[([0-9a-fA-F:.]+)\]|([^\s:/@[\]]+)):(\d{1,5})$/.exec(target ?? "");
  if (!match) return null;
  const host = (match[1] ?? match[2]).toLowerCase();
  const port = Number(match[3]);
  if (port < 1 || port > 65535) return null;
  if (!match[1] && !isIP(host) && !HOSTNAME.test(host)) return null;
  return { host, port };
}

/**
 * What an HTTP Basic value decodes to, read leniently so a placeholder hidden
 * in an odd encoding is still found, and whether it is the one canonical
 * encoding the sidecar will put a credential into.
 */
function basicCredentials(value) {
  const match = /^Basic +([A-Za-z0-9+/=_-]+)$/i.exec(value);
  if (!match) return null;
  const decoded = Buffer.from(match[1], "base64");
  const text = decoded.toString("utf8");
  const separator = text.indexOf(":");
  return {
    text,
    canonical: /^Basic [A-Za-z0-9+/]+={0,2}$/i.test(value) && decoded.toString("base64") === match[1] && separator >= 0,
    user: text.slice(0, Math.max(separator, 0)),
    password: text.slice(separator + 1),
  };
}

/**
 * A header value bound for `host`, with a third-party credential in place:
 * only a header the credential names, holding exactly its placeholder as a
 * Bearer or token value, as the user or password of HTTP Basic (git sends
 * `x-access-token:<token>`, some clients the token as the user), or, for a
 * plain token header, alone. A placeholder anywhere else is refused, and one
 * sent to a host it does not belong to.
 */
export function hostHeaderValue(lower, value, credentials, host) {
  const basic = lower === "authorization" ? basicCredentials(value) : null;
  const seen = basic ? basic.text : value;
  const found = credentials.filter(([placeholder]) => value.includes(placeholder) || seen.includes(placeholder));
  if (found.length === 0) return value;
  if (found.length === 1 && found[0][3].includes(lower)) {
    const [placeholder, real, hosts] = found[0];
    let replaced = null;
    if (lower === "authorization") {
      const scheme = /^[A-Za-z][A-Za-z0-9!#$%&'*+.^_`|~-]* +/.exec(value)?.[0];
      if (scheme && value === `${scheme}${placeholder}`) replaced = `${scheme}${real}`;
      else if (basic?.canonical && (basic.password === placeholder) !== (basic.user === placeholder)) {
        const user = basic.user === placeholder ? real : basic.user;
        const password = basic.password === placeholder ? real : basic.password;
        if (!user.includes(placeholder) && !password.includes(placeholder))
          replaced = `Basic ${Buffer.from(`${user}:${password}`, "utf8").toString("base64")}`;
      }
    } else if (value === placeholder) {
      replaced = real;
    }
    if (replaced !== null) {
      if (!hostAllowed(hosts, host)) throw new Refusal(403, "This credential is not accepted at this host.");
      return replaced;
    }
  }
  throw new Refusal(400, "This run credential is not added to this header.");
}

/**
 * Request headers for `host`, as a flat raw list, credentials in place.
 * One Host, naming the host the client connected to, and at most one of each
 * credential header: a proxy must never check one reading of a request and
 * forward another.
 */
export function hostRequestHeaders(rawHeaders, host, credentials) {
  const counts = new Map();
  for (let index = 0; index < rawHeaders.length; index += 2) {
    const lower = rawHeaders[index].toLowerCase();
    counts.set(lower, (counts.get(lower) ?? 0) + 1);
  }
  if (counts.get("host") !== 1) throw new Refusal(400, "A request needs exactly one Host header.");
  for (const header of HOST_CREDENTIAL_HEADERS)
    if ((counts.get(header) ?? 0) > 1) throw new Refusal(400, `A request may carry only one ${header} header.`);
  const connectionTokens = new Set();
  let requestHost = null;
  for (let index = 0; index < rawHeaders.length; index += 2) {
    const lower = rawHeaders[index].toLowerCase();
    if (lower === "connection")
      for (const token of rawHeaders[index + 1].split(",")) connectionTokens.add(token.trim().toLowerCase());
    if (lower === "host") requestHost = rawHeaders[index + 1].trim().toLowerCase();
  }
  if (requestHost !== host && requestHost !== `${host}:443`)
    throw new Refusal(421, "This connection is for another host.");
  const headers = [];
  for (let index = 0; index < rawHeaders.length; index += 2) {
    const name = rawHeaders[index];
    const lower = name.toLowerCase();
    if (HOP_BY_HOP.has(lower) || connectionTokens.has(lower)) continue;
    headers.push(name, hostHeaderValue(lower, rawHeaders[index + 1], credentials, host));
  }
  headers.push("Host", host);
  return headers;
}

/**
 * A TCP connection to `host:port`, through the run's HTTP proxy when it names
 * one (as the agent would have used it), else direct, resolving names only
 * from the snapshot.
 */
function dial({ host, port, proxy, lookup }, callback) {
  let done = false;
  const finish = (error, socket) => {
    if (done) return;
    done = true;
    callback(error, socket);
  };
  if (!proxy) {
    const socket = netConnect({ host, port, lookup });
    socket.once("connect", () => finish(null, socket));
    socket.once("error", (error) => finish(error));
    return;
  }
  const socket = netConnect({ host: proxy.hostname, port: Number(proxy.port || 80), lookup });
  socket.once("error", (error) => finish(error));
  socket.once("connect", () => {
    const authority = isIP(host) === 6 ? `[${host}]:${port}` : `${host}:${port}`;
    const credentials = proxy.username
      ? `Proxy-Authorization: Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString("base64")}\r\n`
      : "";
    socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n${credentials}\r\n`);
    let received = Buffer.alloc(0);
    const onData = (chunk) => {
      received = Buffer.concat([received, chunk]);
      const end = received.indexOf("\r\n\r\n");
      if (end < 0) {
        if (received.length > 16 * 1024) {
          socket.destroy();
          finish(new Error("the run's proxy sent an oversized answer"));
        }
        return;
      }
      socket.off("data", onData);
      const status = /^HTTP\/1\.[01] (\d{3})/.exec(received.subarray(0, end).toString("latin1"))?.[1];
      if (status !== "200") {
        socket.destroy();
        return finish(new Error(`the run's proxy refused the connection (${status ?? "no status"})`));
      }
      const rest = received.subarray(end + 4);
      if (rest.length > 0) socket.unshift(rest);
      finish(null, socket);
    };
    socket.on("data", onData);
  });
}

/** An HTTPS agent whose connections go through `dial` (so through the run's proxy). */
class DialingAgent extends HttpsAgent {
  constructor({ proxy, lookup, ca }) {
    super({ keepAlive: true });
    this.dialOptions = { proxy, lookup };
    this.trust = ca;
  }

  createConnection(options, callback) {
    dial({ host: options.host, port: Number(options.port), ...this.dialOptions }, (error, socket) => {
      if (error) return callback(error);
      const tls = tlsConnect({
        socket,
        servername: options.servername ?? options.host,
        ALPNProtocols: ["http/1.1"],
        ...(this.trust ? { ca: this.trust } : {}),
      });
      tls.once("secureConnect", () => callback(null, tls));
      tls.once("error", (error) => callback(error));
    });
  }
}

/**
 * The HTTPS proxy the agent's HTTPS_PROXY names. `upstreamCa` (the public
 * roots in its place) and `upstreamPort` (443 in its place) are for tests.
 */
export function createProxyServer({
  liveDir = LIVE_DIR,
  secretDir = SECRET_DIR,
  caDir = CA_DIR,
  hostsFile,
  resolvFile,
  upstreamCa,
  upstreamPort = 443,
} = {}) {
  const lookup = snapshotLookup(resolverSnapshot({ liveDir, hostsFile, resolvFile }));
  let startBundle = null;
  try {
    startBundle = readBundle({ liveDir, secretDir });
  } catch (error) {
    // Each request reads the bundle again and answers its error.
    logError("the credential bundle could not be read", error);
  }
  const authority = loadAuthority({ liveDir, caDir, extraCa: startBundle?.ca ?? null });
  const certificates = new Map();
  const contextFor = (host) => {
    const cached = certificates.get(host);
    if (cached && cached.notAfter.getTime() - Date.now() > 60 * 60 * 1000) return cached.context;
    const issued = issueServerCertificate(authority, host);
    const context = createSecureContext({ cert: issued.cert, key: issued.key });
    // Bounded: a wildcard host allows any number of names.
    certificates.delete(host);
    if (certificates.size >= MAX_CERTIFICATES) certificates.delete(certificates.keys().next().value);
    certificates.set(host, { context, notAfter: issued.notAfter });
    return context;
  };
  const agents = new Map();
  const agentFor = (proxy, ca) => {
    const key = `${proxy?.href ?? ""}\n${ca ?? ""}`;
    let agent = agents.get(key);
    if (!agent) {
      const trust = upstreamCa ?? (ca ? [...rootCertificates, ca] : undefined);
      agent = new DialingAgent({ proxy, lookup, ca: trust });
      agents.set(key, agent);
    }
    return agent;
  };

  // Requests read from an intercepted connection; `socket.archestraHost` is
  // the host its CONNECT named and its TLS client asked for.
  const intercepted = createServer((request, response) => {
    const host = request.socket.archestraHost;
    if (!request.url?.startsWith("/"))
      return sendJson(response, 400, { error: "Requests through this proxy must name a path." });
    if (request.headers.upgrade)
      return sendJson(response, 501, { error: "Protocol upgrades are not forwarded." });
    // TRACE would echo the request, credential included, back to the
    // workload. (Node's parser already refuses TRACK, which it does not know.)
    if (request.method === "TRACE")
      return sendJson(response, 405, { error: "TRACE is not forwarded." });
    let bundle;
    try {
      bundle = readBundle({ liveDir, secretDir });
    } catch (error) {
      logError("the credential bundle could not be read", error);
      return sendJson(response, 500, { error: "This run's credentials could not be read." });
    }
    let headers;
    try {
      headers = hostRequestHeaders(request.rawHeaders, host, bundle?.hosts ?? []);
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      return sendJson(response, error.status, { error: error.message });
    }
    const upstreamRequest = httpsRequest({
      host,
      port: upstreamPort,
      servername: host,
      path: request.url,
      method: request.method,
      headers,
      agent: agentFor(bundle?.proxy ?? null, bundle?.ca ?? null),
    });
    upstreamRequest.on("response", (upstreamResponse) => {
      response.writeHead(
        upstreamResponse.statusCode ?? 502,
        upstreamResponse.statusMessage,
        responseHeaders(upstreamResponse.rawHeaders),
      );
      response.flushHeaders();
      upstreamResponse.pipe(response);
      upstreamResponse.on("error", () => response.destroy());
    });
    upstreamRequest.on("error", (error) => {
      if (response.headersSent) return response.destroy();
      logError(`${host} could not be reached`, error);
      sendJson(response, 502, { error: `${host} could not be reached.` });
    });
    response.on("close", () => {
      if (!response.writableFinished) upstreamRequest.destroy();
    });
    request.pipe(upstreamRequest);
  });
  intercepted.requestTimeout = 0;
  intercepted.timeout = 0;

  const server = createServer((request, response) => {
    if (request.method === "GET" && request.url === HEALTH_PATH) return sendJson(response, 200, { ok: true });
    sendJson(response, 405, { error: "This address is an HTTPS proxy: it only answers CONNECT." });
  });
  server.on("connect", (request, client, head) => {
    const refuse = (status, reason) => {
      client.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    };
    client.on("error", () => client.destroy());
    const target = parseAuthority(request.url);
    if (!target) return refuse(400, "Bad Request");
    if ((target.port === PORT || target.port === PROXY_PORT) && (target.host === "localhost" || /^127\.|^::1$/.test(target.host)))
      return refuse(403, "Forbidden");
    let bundle;
    try {
      bundle = readBundle({ liveDir, secretDir });
    } catch (error) {
      logError("the credential bundle could not be read", error);
      return refuse(500, "Internal Server Error");
    }
    const read =
      target.port === 443 && (bundle?.hosts ?? []).some(([, , hosts]) => hostAllowed(hosts, target.host));
    if (read) {
      // A client waits for the answer before its TLS hello; bytes sent ahead
      // of it would be lost under the TLS layer.
      if (head.length > 0) return refuse(400, "Bad Request");
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      const tls = new TLSSocket(client, {
        isServer: true,
        ALPNProtocols: ["http/1.1"],
        // No SNI, or another name, gets no certificate and fails the handshake.
        SNICallback: (servername, done) =>
          servername.toLowerCase() === target.host
            ? done(null, contextFor(target.host))
            : done(new Error("the TLS server name is not the host this connection is for")),
      });
      tls.archestraHost = target.host;
      tls.on("error", () => tls.destroy());
      intercepted.emit("connection", tls);
      return;
    }
    dial({ host: target.host, port: target.port, proxy: bundle?.proxy ?? null, lookup }, (error, upstream) => {
      if (error) {
        logError(`${target.host}:${target.port} could not be reached`, error);
        return refuse(502, "Bad Gateway");
      }
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) upstream.write(head);
      upstream.on("error", () => client.destroy());
      client.on("close", () => upstream.destroy());
      upstream.on("close", () => client.destroy());
      upstream.pipe(client);
      client.pipe(upstream);
    });
  });
  server.requestTimeout = 0;
  server.timeout = 0;
  server.on("close", () => {
    intercepted.closeAllConnections();
    for (const agent of agents.values()) agent.destroy();
  });
  return server;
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
    if (!upstream)
      return sendJson(response, 404, {
        error: "This sidecar forwards nothing to the Archestra platform.",
      });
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
  // The proxy first: it writes the authority's certificate, which the agent
  // container reads once the platform port (the startup probe) answers.
  createProxyServer().listen(PROXY_PORT, "127.0.0.1");
  serveSshAgent({
    socketPath: join(CA_DIR, SSH_AGENT_SOCKET),
    readKeys: () => readBundle()?.sshKeys ?? [],
    onError: (error) => logError("the SSH agent failed", error),
  });
  const server = createEgressServer();
  server.listen(PORT, "127.0.0.1");
  // Kubernetes stops a sidecar only after the agent container has exited, so
  // nothing is left to drain; open streams must not delay the Pod's end.
  process.on("SIGTERM", () => process.exit(0));
  process.on("SIGINT", () => process.exit(0));
}

/** Healthy once both listeners answer. */
function healthcheck(ports = [PORT, PROXY_PORT]) {
  const [port, ...rest] = ports;
  if (port === undefined) process.exit(0);
  const probe = get(
    { host: "127.0.0.1", port, path: HEALTH_PATH, timeout: 2000 },
    (response) => {
      response.resume();
      if (response.statusCode !== 200) process.exit(1);
      healthcheck(rest);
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
      writeBundle(await readStdin(), { renew: process.argv.includes("--renew") });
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
