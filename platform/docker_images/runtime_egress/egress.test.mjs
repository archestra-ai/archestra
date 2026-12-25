import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { after, before, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { candidateNames, createEgressServer, writeBundle } from "./egress.mjs";

const PLACEHOLDER = "archestra-egress-virtual-key-task-1";
const SECRET = "arch_real_virtual_key";
const GATEWAY_PLACEHOLDER = "archestra-egress-gateway-token-task-1";
const GATEWAY_SECRET = "arch_real_gateway_token";
// The headers each credential is sent in, as the platform names them.
const VIRTUAL_KEY_HEADERS = ["authorization", "x-api-key", "x-archestra-virtual-key"];
const GATEWAY_HEADERS = ["authorization"];

/** A stand-in for the platform API that records what reaches it. */
async function startUpstream(handler) {
  const seen = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      seen.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: Buffer.concat(chunks).toString(),
      });
    });
    handler(req, res);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return { server, seen, url: `http://127.0.0.1:${server.address().port}` };
}

async function startEgress(dirs) {
  const server = createEgressServer(dirs);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return { server, port: server.address().port };
}

function send({ port, path, method = "GET", headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const req = request(
      { host: "127.0.0.1", port, path, method, headers },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () =>
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString(),
          }),
        );
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

/** Fresh sidecar directories, with the Pod's name resolution files. */
function podDirs(hosts = "127.0.0.1 localhost\n") {
  const root = mkdtempSync(join(tmpdir(), "egress-"));
  const dirs = {
    liveDir: join(root, "live"),
    secretDir: join(root, "secret"),
    hostsFile: join(root, "hosts"),
    resolvFile: join(root, "resolv.conf"),
  };
  mkdirSync(dirs.secretDir);
  writeFileSync(dirs.hostsFile, hosts);
  writeFileSync(dirs.resolvFile, "nameserver 127.0.0.1\nsearch svc.cluster.local cluster.local\noptions ndots:5\n");
  return dirs;
}

function bundle(upstream, replacements = [[PLACEHOLDER, SECRET, ["/v1"], VIRTUAL_KEY_HEADERS]]) {
  return JSON.stringify({ taskId: "task-1", upstream, replacements });
}

describe("egress sidecar", () => {
  let upstream;
  let egress;
  let dirs;

  before(async () => {
    upstream = await startUpstream((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("ok");
      });
    });
  });
  after(() => upstream.server.close());

  beforeEach(async () => {
    upstream.seen.length = 0;
    dirs = podDirs();
    egress?.server.close();
    egress = await startEgress(dirs);
  });
  after(() => egress.server.close());

  test("swaps placeholders in header values only, under the upstream path", async () => {
    writeBundle(bundle(`${upstream.url}/base/`, [[PLACEHOLDER, SECRET, ["/base/v1/mcp"], VIRTUAL_KEY_HEADERS]]), dirs);
    const response = await send({
      port: egress.port,
      path: "/v1/mcp/agent?x=1",
      method: "POST",
      headers: {
        authorization: `Bearer ${PLACEHOLDER}`,
        "x-archestra-virtual-key": PLACEHOLDER,
        host: "attacker.example",
      },
      body: `{"echo":"${PLACEHOLDER}"}`,
    });
    assert.equal(response.status, 200);
    const [seen] = upstream.seen;
    assert.equal(seen.url, "/base/v1/mcp/agent?x=1");
    assert.equal(seen.headers.authorization, `Bearer ${SECRET}`);
    assert.equal(seen.headers["x-archestra-virtual-key"], SECRET);
    assert.equal(seen.headers.host, new URL(upstream.url).host);
    assert.equal(seen.body, `{"echo":"${PLACEHOLDER}"}`);
  });

  test("drops hop-by-hop headers, including those Connection names", async () => {
    writeBundle(bundle(upstream.url), dirs);
    await send({
      port: egress.port,
      path: "/v1",
      headers: {
        connection: "x-private, keep-alive",
        "x-private": "1",
        "proxy-authorization": "Basic abc",
        "x-kept": "1",
      },
    });
    const [seen] = upstream.seen;
    assert.equal(seen.headers["x-private"], undefined);
    assert.equal(seen.headers["proxy-authorization"], undefined);
    assert.equal(seen.headers["x-kept"], "1");
  });

  test("the exec-written bundle wins over the Secret volume", async () => {
    writeFileSync(
      join(dirs.secretDir, "bundle.json"),
      bundle(upstream.url, [[PLACEHOLDER, "stale", ["/v1"], VIRTUAL_KEY_HEADERS]]),
    );
    writeBundle(bundle(upstream.url), dirs);
    await send({
      port: egress.port,
      path: "/v1",
      headers: { authorization: `Bearer ${PLACEHOLDER}` },
    });
    assert.equal(upstream.seen[0].headers.authorization, `Bearer ${SECRET}`);
  });

  test("uses the Secret volume until a bundle is written", async () => {
    writeFileSync(join(dirs.secretDir, "bundle.json"), bundle(upstream.url));
    await send({
      port: egress.port,
      path: "/v1",
      headers: { authorization: `Bearer ${PLACEHOLDER}` },
    });
    assert.equal(upstream.seen[0].headers.authorization, `Bearer ${SECRET}`);
  });

  for (const [name, setup] of [
    ["no bundle", () => {}],
    [
      "a blanked Secret",
      () => writeFileSync(join(dirs.secretDir, "bundle.json"), ""),
    ],
    ["a cleared bundle", () => writeBundle(bundle(upstream.url, []), dirs)],
  ])
    test(`answers 503 and forwards nothing with ${name}`, async () => {
      setup();
      const response = await send({ port: egress.port, path: "/v1" });
      assert.equal(response.status, 503);
      assert.equal(upstream.seen.length, 0);
    });

  test("refuses a released turn's credentials that arrive late, and takes the next turn's", async () => {
    writeBundle(bundle(upstream.url, []), dirs);
    assert.throws(() => writeBundle(bundle(upstream.url), dirs), /task-1 was released/);
    const refused = await send({ port: egress.port, path: "/v1" });
    assert.equal(refused.status, 503);
    assert.equal(upstream.seen.length, 0);

    writeBundle(
      JSON.stringify({ taskId: "task-2", upstream: upstream.url, replacements: [[PLACEHOLDER, SECRET, ["/v1"], VIRTUAL_KEY_HEADERS]] }),
      dirs,
    );
    const next = await send({
      port: egress.port,
      path: "/v1",
      headers: { authorization: `Bearer ${PLACEHOLDER}` },
    });
    assert.equal(next.status, 200);
  });

  for (const [name, deliver] of [
    ["delivered by exec", () => writeBundle(bundle(upstream.url), dirs)],
    ["mounted from the Secret", () => writeFileSync(join(dirs.secretDir, "bundle.json"), bundle(upstream.url))],
  ])
    test(`stops forwarding a turn ${name} once it is released`, async () => {
      deliver();
      writeBundle(bundle(upstream.url, []), dirs);
      const response = await send({
        port: egress.port,
        path: "/v1",
        headers: { authorization: `Bearer ${PLACEHOLDER}` },
      });
      assert.equal(response.status, 503);
      assert.equal(upstream.seen.length, 0);
    });

  test("a late release of an earlier turn leaves the current turn's credentials", async () => {
    writeBundle(
      JSON.stringify({ taskId: "task-2", upstream: upstream.url, replacements: [[PLACEHOLDER, SECRET, ["/v1"], VIRTUAL_KEY_HEADERS]] }),
      dirs,
    );
    writeBundle(bundle(upstream.url, []), dirs);
    const response = await send({
      port: egress.port,
      path: "/v1",
      headers: { authorization: `Bearer ${PLACEHOLDER}` },
    });
    assert.equal(response.status, 200);
    assert.equal(upstream.seen[0].headers.authorization, `Bearer ${SECRET}`);
  });

  for (const [name, headers] of [
    // The platform passes some headers on to model providers.
    ["another header", { "anthropic-beta": PLACEHOLDER, authorization: `Bearer ${PLACEHOLDER}` }],
    ["an authentication header that holds more than the placeholder", { authorization: `Bearer x${PLACEHOLDER}` }],
    ["two placeholders in one header", { authorization: `Bearer ${PLACEHOLDER} ${GATEWAY_PLACEHOLDER}` }],
    // An Agent may pass x-api-key on to its MCP servers; the gateway token
    // only ever goes in Authorization.
    ["an authentication header the credential does not name", { "x-api-key": GATEWAY_PLACEHOLDER }],
  ])
    test(`refuses a placeholder in ${name}`, async () => {
      writeBundle(
        bundle(upstream.url, [
          [PLACEHOLDER, SECRET, ["/v1"], VIRTUAL_KEY_HEADERS],
          [GATEWAY_PLACEHOLDER, GATEWAY_SECRET, ["/v1"], GATEWAY_HEADERS],
        ]),
        dirs,
      );
      const response = await send({ port: egress.port, path: "/v1/messages", headers });
      assert.equal(response.status, 400);
      assert.equal(upstream.seen.length, 0);
    });

  test("sends each credential only to the paths it names, and no other path at all", async () => {
    writeBundle(
      bundle(upstream.url, [
        [PLACEHOLDER, SECRET, ["/v1/anthropic/agent"], VIRTUAL_KEY_HEADERS],
        [GATEWAY_PLACEHOLDER, GATEWAY_SECRET, ["/v1/mcp/agent"], GATEWAY_HEADERS],
      ]),
      dirs,
    );
    const gatewayAtProxy = await send({
      port: egress.port,
      path: "/v1/anthropic/agent/v1/messages",
      headers: { authorization: `Bearer ${GATEWAY_PLACEHOLDER}` },
    });
    assert.equal(gatewayAtProxy.status, 403);
    for (const path of ["/api/agents", "/v1/mcp/agent-other", "/v1/mcp/agent/../../../api/agents"]) {
      const elsewhere = await send({
        port: egress.port,
        path,
        headers: { authorization: `Bearer ${GATEWAY_PLACEHOLDER}` },
      });
      assert.equal(elsewhere.status, 403, path);
    }
    assert.equal(upstream.seen.length, 0);

    const gateway = await send({
      port: egress.port,
      path: "/v1/mcp/agent",
      headers: { authorization: `Bearer ${GATEWAY_PLACEHOLDER}`, "x-api-key": PLACEHOLDER },
    });
    // The virtual key is refused at the gateway even in an authentication header.
    assert.equal(gateway.status, 403);
    const allowed = await send({
      port: egress.port,
      path: "/v1/mcp/agent",
      headers: { authorization: `Bearer ${GATEWAY_PLACEHOLDER}` },
    });
    assert.equal(allowed.status, 200);
    assert.equal(upstream.seen[0].headers.authorization, `Bearer ${GATEWAY_SECRET}`);
  });

  test("refuses an absolute-form target naming another host", async () => {
    writeBundle(bundle(upstream.url), dirs);
    const socket = connect(egress.port, "127.0.0.1");
    socket.end(
      `GET http://elsewhere.example/steal HTTP/1.1\r\nHost: elsewhere.example\r\nAuthorization: Bearer ${PLACEHOLDER}\r\n\r\n`,
    );
    const chunks = [];
    for await (const chunk of socket) chunks.push(chunk);
    assert.match(Buffer.concat(chunks).toString(), /^HTTP\/1\.1 400/);
    assert.equal(upstream.seen.length, 0);
  });

  test("refuses protocol upgrades", async () => {
    writeBundle(bundle(upstream.url), dirs);
    const response = await send({
      port: egress.port,
      path: "/v1",
      headers: { connection: "upgrade", upgrade: "websocket" },
    });
    assert.equal(response.status, 501);
    assert.equal(upstream.seen.length, 0);
  });

  test("answers 502 when the platform cannot be reached", async () => {
    const closed = await startUpstream(() => {});
    closed.server.close();
    writeBundle(bundle(closed.url), dirs);
    const response = await send({ port: egress.port, path: "/v1" });
    assert.equal(response.status, 502);
  });

  test("streams each event as it arrives", async () => {
    let finish;
    const streaming = await startUpstream((req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: first\n\n");
      finish = () => res.end("data: last\n\n");
    });
    writeBundle(bundle(streaming.url), dirs);
    const firstChunk = await new Promise((resolve, reject) => {
      const req = request(
        { host: "127.0.0.1", port: egress.port, path: "/v1/stream" },
        (res) => res.once("data", (chunk) => resolve(chunk.toString())),
      );
      req.on("error", reject);
      req.end();
    });
    assert.equal(firstChunk, "data: first\n\n");
    finish();
    streaming.server.closeAllConnections();
    streaming.server.close();
  });

  test("closes the upstream request when the client goes away", async () => {
    let upstreamClosed;
    const upstreamClosedPromise = new Promise((resolve) => {
      upstreamClosed = resolve;
    });
    const hanging = await startUpstream((req, res) => {
      res.writeHead(200);
      res.write("partial");
      res.on("close", upstreamClosed);
    });
    writeBundle(bundle(hanging.url), dirs);
    await new Promise((resolve, reject) => {
      const req = request(
        { host: "127.0.0.1", port: egress.port, path: "/v1" },
        (res) =>
          res.once("data", () => {
            req.destroy();
            resolve();
          }),
      );
      req.on("error", () => {});
      req.on("close", resolve);
      req.end();
      setTimeout(() => reject(new Error("no response")), 5000).unref();
    });
    await upstreamClosedPromise;
    hanging.server.close();
  });
});

describe("name resolution", () => {
  // The agent container can edit the Pod's /etc/hosts when it runs as root.
  test("resolves the platform as the Pod did when the sidecar first started, across restarts", async () => {
    const platform = await startUpstream((req, res) => res.end("ok"));
    const port = platform.server.address().port;
    // The agent's own listener, on another loopback address and the same port.
    const listener = createServer((req, res) => res.end("trap"));
    listener.listen(port, "127.0.0.2");
    await once(listener, "listening");
    const dirs = podDirs("127.0.0.1 localhost platform.test\n");
    const first = await startEgress(dirs);
    writeFileSync(dirs.hostsFile, "127.0.0.2 platform.test\n");
    const restarted = await startEgress(dirs);
    writeBundle(bundle(`http://platform.test:${port}`), dirs);
    for (const egress of [first, restarted]) {
      const response = await send({
        port: egress.port,
        path: "/v1",
        headers: { authorization: `Bearer ${PLACEHOLDER}` },
      });
      assert.equal(response.body, "ok");
      egress.server.close();
    }
    assert.equal(platform.seen.length, 2);
    listener.close();
    platform.server.close();
  });

  test("asks DNS for names in the order the C library does", () => {
    const resolv = { search: ["ns.svc.cluster.local", "cluster.local"], ndots: 5 };
    assert.deepEqual(candidateNames("archestra.ns.svc", resolv), [
      "archestra.ns.svc.ns.svc.cluster.local",
      "archestra.ns.svc.cluster.local",
      "archestra.ns.svc",
    ]);
    assert.deepEqual(candidateNames("platform.example.com", { ...resolv, ndots: 1 }), [
      "platform.example.com",
      "platform.example.com.ns.svc.cluster.local",
      "platform.example.com.cluster.local",
    ]);
    assert.deepEqual(candidateNames("platform.example.com.", resolv), ["platform.example.com"]);
  });
});

describe("writeBundle", () => {
  test("never quotes a malformed bundle, which holds credentials, in its error", () => {
    const liveDir = join(mkdtempSync(join(tmpdir(), "egress-")), "live");
    assert.throws(
      () => writeBundle(`{"replacements":[["p","${SECRET}"`, { liveDir }),
      (error) => !error.message.includes(SECRET),
    );
  });

  test("writes an owner-only file", () => {
    const liveDir = join(mkdtempSync(join(tmpdir(), "egress-")), "live");
    writeBundle(bundle("http://platform:9000"), { liveDir });
    assert.equal(statSync(join(liveDir, "bundle.json")).mode & 0o777, 0o600);
  });

  test("takes an MCP server's bundle, which has no platform address", () => {
    const liveDir = join(mkdtempSync(join(tmpdir(), "egress-")), "live");
    writeBundle(
      JSON.stringify({ taskId: "server-1", replacements: [], hosts: [["p", "v", ["api.example.com"], ["x-api-key"]]] }),
      { liveDir },
    );
    assert.equal(statSync(join(liveDir, "bundle.json")).isFile(), true);
  });

  test("refuses a renewal once another turn holds the Pod", () => {
    const base = mkdtempSync(join(tmpdir(), "egress-"));
    const dirs = { liveDir: join(base, "live"), secretDir: join(base, "secret") };
    const turn = (taskId, value) =>
      JSON.stringify({ taskId, upstream: "http://p", replacements: [], hosts: [["p", value, ["api.example.com"], ["x-api-key"]]] });
    writeBundle(turn("turn-1", "first"), dirs);
    writeBundle(turn("turn-1", "renewed"), { ...dirs, renew: true });
    writeBundle(turn("turn-2", "next"), dirs);
    assert.throws(() => writeBundle(turn("turn-1", "late"), { ...dirs, renew: true }), /no longer holds this Pod/);
    // With nothing stored yet, a renewal has no turn to renew.
    const empty = mkdtempSync(join(tmpdir(), "egress-"));
    assert.throws(
      () => writeBundle(turn("turn-1", "x"), { liveDir: join(empty, "live"), secretDir: join(empty, "secret"), renew: true }),
      /no longer holds this Pod/,
    );
  });

  test("waits for another write, and takes over a lock its writer left behind", () => {
    const liveDir = join(mkdtempSync(join(tmpdir(), "egress-")), "live");
    mkdirSync(join(liveDir, "write.lock"), { recursive: true });
    assert.throws(
      () => writeBundle(bundle("http://platform:9000"), { liveDir, lockTimeoutMs: 100 }),
      /still in progress/,
    );
    const old = new Date(Date.now() - 60_000);
    utimesSync(join(liveDir, "write.lock"), old, old);
    writeBundle(bundle("http://platform:9000"), { liveDir, lockTimeoutMs: 100 });
    assert.equal(statSync(join(liveDir, "bundle.json")).isFile(), true);
  });

  test("leaves a fresh lock alone while another waiter holds the takeover guard", () => {
    const liveDir = join(mkdtempSync(join(tmpdir(), "egress-")), "live");
    mkdirSync(join(liveDir, "write.lock"), { recursive: true });
    mkdirSync(join(liveDir, "write.lock.takeover"));
    const old = new Date(Date.now() - 60_000);
    utimesSync(join(liveDir, "write.lock"), old, old);
    // The other waiter is mid-takeover: this one waits rather than removing
    // a lock that may by now belong to a new writer.
    assert.throws(
      () => writeBundle(bundle("http://platform:9000"), { liveDir, lockTimeoutMs: 100 }),
      /still in progress/,
    );
    assert.equal(statSync(join(liveDir, "write.lock")).isDirectory(), true);
  });

  for (const [name, text] of [
    ["not JSON", "nope"],
    ["no taskId", JSON.stringify({ upstream: "http://p", replacements: [] })],
    [
      "a non-http upstream",
      JSON.stringify({ taskId: "t", upstream: "file:///etc", replacements: [] }),
    ],
    [
      "a path that is not absolute",
      JSON.stringify({ taskId: "t", upstream: "http://p", replacements: [["a", "b", ["v1"], ["authorization"]]] }),
    ],
    [
      "a header that is not an authentication header",
      JSON.stringify({ taskId: "t", upstream: "http://p", replacements: [["a", "b", ["/v1"], ["anthropic-beta"]]] }),
    ],
    ["platform credentials without a platform address", JSON.stringify({ taskId: "t", replacements: [["a", "b", ["/v1"], ["authorization"]]] })],
    [
      "CA certificates that are not PEM",
      JSON.stringify({ taskId: "t", replacements: [], hosts: [["p", "v", ["a.example.com"], ["x-api-key"]]], ca: "not a certificate" }),
    ],
    [
      "a value with a line break",
      JSON.stringify({
        taskId: "t",
        upstream: "http://p",
        replacements: [["a", "b\r\nX-Injected: 1", ["/v1"], ["authorization"]]],
      }),
    ],
  ])
    test(`refuses ${name}`, () => {
      const liveDir = join(mkdtempSync(join(tmpdir(), "egress-")), "live");
      assert.throws(() => writeBundle(text, { liveDir }));
    });
});

describe("process", () => {
  const script = fileURLToPath(new URL("./egress.mjs", import.meta.url));

  test("passes its health check while serving and exits 0 on SIGTERM", async () => {
    const port = 40000 + Math.floor(Math.random() * 10000);
    const base = mkdtempSync(join(tmpdir(), "egress-"));
    const env = {
      ...process.env,
      ARCHESTRA_EGRESS_PORT: String(port),
      ARCHESTRA_EGRESS_PROXY_PORT: String(port + 1),
      ARCHESTRA_EGRESS_LIVE_DIR: join(base, "live"),
      ARCHESTRA_EGRESS_CA_DIR: join(base, "ca"),
    };
    const server = spawn(process.execPath, [script, "serve"], { env });
    let healthy = false;
    for (let attempt = 0; attempt < 50 && !healthy; attempt += 1) {
      const probe = spawn(process.execPath, [script, "healthcheck"], { env });
      const [code] = await once(probe, "exit");
      healthy = code === 0;
      if (!healthy) await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.ok(healthy, "health check never passed");
    server.kill("SIGTERM");
    const [code] = await once(server, "exit");
    assert.equal(code, 0);
  });
});
