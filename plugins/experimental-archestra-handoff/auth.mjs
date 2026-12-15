import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { lstat, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const random = () => randomBytes(32).toString("base64url");
const hash = text => createHash("sha256").update(text).digest("base64url");
const directory = join(homedir(), ".archestra", "claude-code", "oauth");
const loginRequired = "Sign in with archestra plugin configure experimental-archestra-handoff.";

// Tokens are bound to the exact gateway. Never take an issuer, token endpoint
// or token from a project, a model request, or the plugin's user options.
async function json(url, options) {
  const response = await fetch(url, { ...options, redirect: "error", signal: AbortSignal.timeout(12000) });
  if (!response.ok) throw new Error("Archestra sign-in failed (HTTP " + response.status + "). " + loginRequired);
  try { return await response.json(); }
  catch { throw new Error("Invalid response from the Archestra authorization server."); }
}

function endpoint(value, origin) {
  const url = new URL(value);
  if (url.origin !== origin || url.username || url.password || url.hash || url.search) {
    throw new Error("The authorization endpoint must belong to the selected Archestra origin.");
  }
  return url;
}

async function exchange(resource, endpointUrl, clientId, fields) {
  const token = await json(endpointUrl, {
    method: "POST",
    body: new URLSearchParams({ ...fields, client_id: clientId, resource }),
  });
  if (token.token_type?.toLowerCase() !== "bearer" || typeof token.access_token !== "string" ||
      !token.access_token || !Number.isSafeInteger(token.expires_in) || token.expires_in <= 0 ||
      (token.scope && !token.scope.split(" ").includes("mcp"))) {
    throw new Error("The authorization server did not grant MCP access.");
  }
  return {
    resource, clientId, tokenUrl: endpointUrl.href, access: token.access_token,
    refresh: token.refresh_token || fields.refresh_token, expires: Date.now() + token.expires_in * 1000,
  };
}

function openBrowser(url) {
  const windows = process.platform === "win32";
  const command = process.env.BROWSER || (windows ? "rundll32.exe" : process.platform === "darwin" ? "open" : "xdg-open");
  const args = windows && !process.env.BROWSER ? ["url.dll,FileProtocolHandler", url] : [url];
  const child = spawn(command, args, { stdio: "ignore", detached: true });
  const manual = () => console.log("Open this link in your browser to sign in:\n" + url);
  child.once("error", manual);
  child.once("exit", code => { if (code) manual(); });
  child.unref();
}

// Archestra serves registration and token exchange on the gateway origin.
// A local deployment can serve the browser sign-in on a separate port.
export async function discoverSignIn(resource) {
  const gateway = new URL(resource);
  const { origin, pathname } = gateway;
  const info = await json(origin + "/.well-known/oauth-protected-resource" + pathname);
  if (info.resource !== resource || !Array.isArray(info.authorization_servers) ||
      !Array.isArray(info.scopes_supported) || !info.scopes_supported.includes("mcp")) {
    throw new Error("Check the MCP Gateway URL in Connect. Its sign-in metadata does not match this gateway.");
  }
  const metadata = await json(origin + "/.well-known/oauth-authorization-server");
  const issuer = metadata.issuer;
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(gateway.hostname);
  const signIn = URL.canParse(issuer) && new URL(issuer);
  if (!signIn || issuer !== signIn.origin || !info.authorization_servers.includes(issuer) ||
      (issuer !== origin && !(local && signIn.hostname === gateway.hostname && signIn.protocol === gateway.protocol))) {
    throw new Error("The gateway and sign-in server do not match. Check the Archestra URL in Connect.");
  }
  if (!metadata.registration_endpoint ||
      !metadata.code_challenge_methods_supported?.includes("S256") ||
      !metadata.token_endpoint_auth_methods_supported?.includes("none")) {
    throw new Error("This gateway requires public OAuth client registration and PKCE (S256).");
  }
  const registration = endpoint(metadata.registration_endpoint, origin);
  const authorizeUrl = endpoint(metadata.authorization_endpoint, issuer);
  const tokenUrl = endpoint(metadata.token_endpoint, origin);
  const scope = metadata.scopes_supported?.includes("offline_access") ? "mcp offline_access" : "mcp";
  return { issuer, registration, authorizeUrl, tokenUrl, scope, requireIssuer: metadata.authorization_response_iss_parameter_supported };
}

async function authorize(resource) {
  const { issuer, registration, authorizeUrl, tokenUrl, scope, requireIssuer } = await discoverSignIn(resource);
  const state = random();
  const verifier = random();
  const path = "/callback/" + random();
  const server = createServer();
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const host = "127.0.0.1:" + server.address().port;
    const redirect = "http://" + host + path;
    const client = await json(registration, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "Experimental Archestra Handoff for Claude Code", redirect_uris: [redirect], scope,
        token_endpoint_auth_method: "none", response_types: ["code"],
        grant_types: ["authorization_code", "refresh_token"],
      }),
    });
    if (!client.client_id || (client.token_endpoint_auth_method && client.token_endpoint_auth_method !== "none")) {
      throw new Error("Could not register a public client for Claude Code.");
    }
    authorizeUrl.search = new URLSearchParams({
      client_id: client.client_id, response_type: "code", redirect_uri: redirect,
      state, scope, resource, code_challenge_method: "S256", code_challenge: hash(verifier),
    });
    console.log("Approve access in your browser for " + resource);
    let timer;
    const code = await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error("Sign-in timed out.")), 180000);
      server.on("request", (req, res) => {
        res.setHeader("Cache-Control", "no-store");
        res.setHeader("Referrer-Policy", "no-referrer");
        res.setHeader("Content-Type", "text/plain; charset=utf-8");
        const url = URL.canParse(req.url, redirect) && new URL(req.url, redirect);
        if (!url || req.method !== "GET" || req.headers.host !== host || url.origin !== "http://" + host || url.pathname !== path) {
          return res.writeHead(400).end("Invalid callback.");
        }
        const params = url.searchParams;
        if (params.get("state") !== state || ["state", "iss", "code"].some(key => params.getAll(key).length > 1) ||
            ((params.has("iss") || requireIssuer) && params.get("iss") !== issuer)) {
          return res.writeHead(400).end("Invalid sign-in response.");
        }
        if (!params.get("code") || params.has("error")) {
          res.writeHead(400).end("Sign-in canceled. Return to your terminal.");
          return reject(new Error("Authorization was declined."));
        }
        res.end("Authorization received. Return to your terminal.");
        resolve(params.get("code"));
      });
      openBrowser(authorizeUrl.href);
    }).finally(() => clearTimeout(timer));
    return await exchange(resource, tokenUrl, client.client_id, {
      grant_type: "authorization_code", redirect_uri: redirect, code, code_verifier: verifier,
    });
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

async function privatePath(path, folder) {
  const stat = await lstat(path);
  if ((folder ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1) ||
      (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077)))) {
    throw new Error("Archestra OAuth storage must be private to your OS account.");
  }
}

async function readGrant(file, resource) {
  try {
    await privatePath(file, false);
    const grant = JSON.parse(await readFile(file, "utf8"));
    if (grant.resource !== resource) throw new Error("Gateway does not match the saved sign-in.");
    return grant;
  } catch (error) {
    if (error.code === "ENOENT") return;
    if (error instanceof SyntaxError) throw new Error("Invalid saved Archestra sign-in.");
    throw error;
  }
}

// Only the interactive picker opens a browser. Parallel subagents share a
// rotating refresh token, so read it again after acquiring the refresh lock.
export async function accessToken(resource, { interactive = false, force = false } = {}) {
  if (interactive) await mkdir(directory, { recursive: true, mode: 0o700 });
  try { await privatePath(directory, true); }
  catch (error) {
    if (error.code === "ENOENT") throw new Error(loginRequired);
    throw error;
  }
  const file = join(directory, hash(resource) + ".json");
  const lock = file + ".lock";
  for (let attempt = 0; ; attempt++) {
    const saved = await readGrant(file, resource);
    if (!force && saved?.access && saved.expires > Date.now() + 30000) return saved.access;
    if (!interactive && !saved?.refresh) throw new Error(loginRequired);
    try {
      await writeFile(lock, String(process.pid), { flag: "wx", mode: 0o600 });
      break;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      // A terminal may have closed during browser consent. Only recover a
      // lock whose owner has exited. A live sign-in keeps its lock.
      const owner = Number(await readFile(lock, "utf8").catch(() => ""));
      if (Number.isSafeInteger(owner) && owner > 0) {
        try { process.kill(owner, 0); }
        catch (check) {
          if (check.code === "ESRCH") await unlink(lock).catch(() => {});
        }
      }
      if (attempt >= 150) throw new Error("Another Archestra login is in progress. Retry after it finishes.");
      await sleep(100);
    }
  }
  const temporary = file + "." + random();
  try {
    const saved = await readGrant(file, resource);
    if (!force && saved?.access && saved.expires > Date.now() + 30000) return saved.access;
    let grant;
    if (!force && saved?.refresh) {
      const url = endpoint(saved.tokenUrl, new URL(resource).origin);
      try {
        grant = await exchange(resource, url, saved.clientId, { grant_type: "refresh_token", refresh_token: saved.refresh });
      } catch (error) {
        if (!interactive) throw error;
      }
    }
    if (!grant && interactive) grant = await authorize(resource);
    if (!grant) throw new Error(loginRequired);
    await writeFile(temporary, JSON.stringify(grant), { flag: "wx", mode: 0o600 });
    await rename(temporary, file);
    return grant.access;
  } finally {
    await unlink(temporary).catch(() => {});
    await unlink(lock);
  }
}
