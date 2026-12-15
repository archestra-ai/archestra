import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { discoverSignIn } from "./auth.mjs";

test("browser consent binds the gateway, reuses the login and serializes refresh across workers", t => runSetup(t, false));
test("install accepts the Connect URL when browser sign-in uses a different local port", t => runSetup(t, true));

async function runSetup(t, splitPorts) {
  const home = await mkdtemp(join(tmpdir(), "plugin-login-"));
  const agent = randomUUID();
  let redirect, challenge;
  let registrations = 0, refreshes = 0, checks = 0;
  async function handle(req, res) {
    const url = new URL(req.url, origin);
    assert.equal(req.headers.host, new URL(url.pathname === "/authorize" ? issuer : origin).host);
    let body = "";
    for await (const chunk of req) body += chunk;
    const send = data => res.end(JSON.stringify(data));
    switch (url.pathname) {
      case "/.well-known/oauth-protected-resource/v1/mcp/me":
        return send({ resource, authorization_servers: [issuer], scopes_supported: ["mcp"] });
      case "/.well-known/oauth-authorization-server":
        return send({
          issuer, registration_endpoint: origin + "/register", token_endpoint: origin + "/token",
          authorization_endpoint: issuer + "/authorize", scopes_supported: ["mcp", "offline_access"],
          code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none"],
        });
      case "/register": {
        registrations++;
        const client = JSON.parse(body);
        assert.equal(client.scope, "mcp offline_access");
        [redirect] = client.redirect_uris;
        assert.equal(new URL(redirect).hostname, "127.0.0.1");
        return send({ client_id: "public", token_endpoint_auth_method: "none" });
      }
      case "/authorize": {
        assert.equal(url.searchParams.get("redirect_uri"), redirect);
        assert.equal(url.searchParams.get("resource"), resource);
        challenge = url.searchParams.get("code_challenge");
        const callback = new URL(redirect);
        callback.searchParams.set("code", "exchange");
        callback.searchParams.set("state", "wrong");
        assert.equal((await fetch(callback)).status, 400);
        callback.searchParams.set("state", url.searchParams.get("state"));
        callback.searchParams.set("iss", "https://wrong.example");
        assert.equal((await fetch(callback)).status, 400);
        callback.searchParams.set("iss", issuer);
        assert.equal((await fetch(callback)).status, 200);
        return res.end("Done");
      }
      case "/token": {
        const args = new URLSearchParams(body);
        assert.equal(args.get("resource"), resource);
        if (args.get("grant_type") === "authorization_code") {
          assert.equal(args.get("code"), "exchange");
          assert.equal(createHash("sha256").update(args.get("code_verifier")).digest("base64url"), challenge);
        } else {
          refreshes++;
          assert.equal(args.get("refresh_token"), "test-refresh");
        }
        return send({ token_type: "Bearer", access_token: "test-access", refresh_token: "test-refresh", expires_in: 3600 });
      }
      case "/v1/mcp/me": {
        assert.equal(req.headers.authorization, "Bearer test-access");
        const { id, method, params } = JSON.parse(body);
        const required = ["list_agents", "start_agent_run", "get_agent_run", "steer_agent_run", "cancel_agent_run"];
        if (method === "tools/list") {
          const advertised = splitPorts ? ["search_tools", "run_tool"] : required;
          return send({ id, result: { tools: advertised.map(name => ({ name: "archestra__" + name })) } });
        }
        if (params.name === "archestra__search_tools") {
          const tools = ++checks === 1 ? [] : required.map(key => ({ toolName: "archestra__" + key, available: true }));
          return send({ id, result: { structuredContent: { tools } } });
        }
        assert.equal(splitPorts ? params.arguments.tool_name : params.name, "archestra__list_agents");
        return send({ id, result: { structuredContent: { agents: [{ id: agent, name: "Reviewer", executionMode: "runtime" }] } } });
      }
      default: return res.writeHead(404).end();
    }
  }
  const server = createServer(handle);
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = "http://127.0.0.1:" + server.address().port;
  const frontend = splitPorts ? createServer(handle) : server;
  if (splitPorts) await new Promise(resolve => frontend.listen(0, "127.0.0.1", resolve));
  const issuer = "http://127.0.0.1:" + frontend.address().port;
  const resource = origin + "/v1/mcp/me";
  t.after(async () => {
    server.close();
    if (splitPorts) frontend.close();
    await rm(home, { recursive: true, force: true });
  });
  const browser = join(home, "browser");
  await writeFile(browser, '#!/usr/bin/env node\nfetch(process.argv[2]).catch(() => process.exit(1));\n', { mode: 0o700 });
  if (!splitPorts) await writeFile(join(home, ".claude.json"), JSON.stringify({ mcpServers: { personal: { type: "http", url: resource } } }));
  if (!process.env.TEST_REAL_CLAUDE) {
    await writeFile(join(home, "claude"), `#!/bin/sh
case "$2 $4" in
  'install --marketplace')
    test -f "$5/.claude-plugin/marketplace.json" && test "$6" = --json || exit 1
    echo '{"outcome":"ok","installedVersion":"0.6.0","availableVersion":"0.6.2","message":"3 userConfig options not yet set"}' ;;
  'update --scope')
    test "$3" = experimental-archestra-handoff@archestra-cli && test "$5" = user && test "$6" = --json || exit 1
    echo updated > "$HOME/update"
    echo '{"outcome":"ok","newVersion":"0.6.2"}' ;;
  'configure --json') echo '{"schema":{"gateway":{},"prompt":{"default":"English default"}},"inputs":{}}' ;;
  'configure --values-stdin') cat > "$HOME/settings.json" ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
  }
  const env = { PATH: home + ":" + process.env.PATH, HOME: home, CLAUDE_CONFIG_DIR: home, BROWSER: browser, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" };
  const setup = fileURLToPath(new URL("./setup.mjs", import.meta.url));
  function run(action) {
    const binary = process.env.TEST_ARCHESTRA_CLI;
    const args = binary ? ["plugin", action, "experimental-archestra-handoff"] : [setup, ...(action === "install" ? ["--install"] : [])];
    return new Promise((resolve, reject) => {
      const child = spawn(binary || process.execPath, args, { cwd: home, env, timeout: 15000 });
      let log = "";
      child.stdout.on("data", chunk => {
        log += chunk;
        if (/Gateway number or URL|Paste the URL/.test(log) && !child.stdin.writableEnded) {
          const retry = splitPorts && checks === 0 ? "\n" : "";
          child.stdin.end((splitPorts ? resource : "1") + "\n" + retry + "1=review\nUse review\n");
        }
      });
      child.stderr.on("data", chunk => { log += chunk; });
      child.on("close", code => code === 0 ? resolve(log) : reject(new Error(log)));
      child.on("error", reject);
      if (binary && action === "install") child.stdin.write("y\n");
    });
  }
  const log = await run("install");
  if (!process.env.TEST_REAL_CLAUDE) assert.equal(await readFile(join(home, "update"), "utf8"), "updated\n");
  if (splitPorts) assert.match(log, /missing list_agents, start_agent_run, get_agent_run, steer_agent_run, cancel_agent_run/);
  assert.match(log, /Saved/);
  assert.doesNotMatch(log, /test-refresh|test-access|userConfig|\/plugin configure|--config KEY|Adding marketplace/);
  const settings = await readFile(join(home, "settings.json"), "utf8");
  assert.ok(settings.includes("review=" + agent));
  assert.ok(settings.includes(resource));
  assert.doesNotMatch(settings, /test-refresh|test-access/);
  assert.doesNotMatch(await run("install"), /userConfig|\/plugin configure|Approve access/);
  await run("configure");
  const folder = join(home, ".archestra", "claude-code", "oauth");
  const file = join(folder, (await readdir(folder))[0]);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  const grant = JSON.parse(await readFile(file, "utf8"));
  await writeFile(file, JSON.stringify({ ...grant, expires: 0 }));
  await Promise.all([run("configure"), run("configure")]);
  assert.equal(registrations, 1);
  assert.equal(refreshes, 1);
  if (!process.env.TEST_REAL_CLAUDE) {
    await writeFile(join(home, "claude"), `#!/bin/sh
echo '{"outcome":"failed","message":"Marketplace unavailable"}'
exit 1
`);
    await assert.rejects(run("install"), /Marketplace unavailable/);
  }
}

test("a gateway cannot move authorization or token exchange to another host", async t => {
  let issuer = "https://untrusted.example";
  const server = createServer((req, res) => res.end(JSON.stringify(
    req.url.endsWith("/me")
      ? { resource, authorization_servers: [issuer], scopes_supported: ["mcp"] }
      : { issuer, registration_endpoint: origin + "/register", authorization_endpoint: issuer + "/authorize",
          token_endpoint: "https://untrusted.example/token", code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["none"] }
  )));
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const origin = "http://127.0.0.1:" + server.address().port;
  const resource = origin + "/v1/mcp/me";
  await assert.rejects(discoverSignIn(resource), /sign-in server do not match/);
  issuer = origin;
  await assert.rejects(discoverSignIn(resource), /selected Archestra origin/);
});
