import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { after, before, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createEgressServer, writeBundle } from "./egress.mjs";

const PLACEHOLDER = "archestra-egress-virtual-key-task-1";
const SECRET = "arch_real_virtual_key";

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

function bundle(upstream, replacements = [[PLACEHOLDER, SECRET]]) {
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
    const root = mkdtempSync(join(tmpdir(), "egress-"));
    dirs = { liveDir: join(root, "live"), secretDir: join(root, "secret") };
    mkdirSync(dirs.secretDir);
    egress?.server.close();
    egress = await startEgress(dirs);
  });
  after(() => egress.server.close());

  test("swaps placeholders in header values only, under the upstream path", async () => {
    writeBundle(bundle(`${upstream.url}/base/`), dirs);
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
      path: "/",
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
      bundle(upstream.url, [[PLACEHOLDER, "stale"]]),
    );
    writeBundle(bundle(upstream.url), dirs);
    await send({
      port: egress.port,
      path: "/",
      headers: { authorization: `Bearer ${PLACEHOLDER}` },
    });
    assert.equal(upstream.seen[0].headers.authorization, `Bearer ${SECRET}`);
  });

  test("uses the Secret volume until a bundle is written", async () => {
    writeFileSync(join(dirs.secretDir, "bundle.json"), bundle(upstream.url));
    await send({
      port: egress.port,
      path: "/",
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
      const response = await send({ port: egress.port, path: "/" });
      assert.equal(response.status, 503);
      assert.equal(upstream.seen.length, 0);
    });

  test("refuses a released turn's credentials that arrive late, and takes the next turn's", async () => {
    writeBundle(bundle(upstream.url, []), dirs);
    assert.throws(() => writeBundle(bundle(upstream.url), dirs), /task-1 was released/);
    const refused = await send({ port: egress.port, path: "/" });
    assert.equal(refused.status, 503);
    assert.equal(upstream.seen.length, 0);

    writeBundle(
      JSON.stringify({ taskId: "task-2", upstream: upstream.url, replacements: [[PLACEHOLDER, SECRET]] }),
      dirs,
    );
    const next = await send({
      port: egress.port,
      path: "/",
      headers: { authorization: `Bearer ${PLACEHOLDER}` },
    });
    assert.equal(next.status, 200);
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
      path: "/",
      headers: { connection: "upgrade", upgrade: "websocket" },
    });
    assert.equal(response.status, 501);
    assert.equal(upstream.seen.length, 0);
  });

  test("answers 502 when the platform cannot be reached", async () => {
    const closed = await startUpstream(() => {});
    closed.server.close();
    writeBundle(bundle(closed.url), dirs);
    const response = await send({ port: egress.port, path: "/" });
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
        { host: "127.0.0.1", port: egress.port, path: "/stream" },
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
        { host: "127.0.0.1", port: egress.port, path: "/" },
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

describe("writeBundle", () => {
  test("writes an owner-only file", () => {
    const liveDir = join(mkdtempSync(join(tmpdir(), "egress-")), "live");
    writeBundle(bundle("http://platform:9000"), { liveDir });
    assert.equal(statSync(join(liveDir, "bundle.json")).mode & 0o777, 0o600);
  });

  for (const [name, text] of [
    ["not JSON", "nope"],
    ["no taskId", JSON.stringify({ upstream: "http://p", replacements: [] })],
    [
      "a non-http upstream",
      JSON.stringify({ taskId: "t", upstream: "file:///etc", replacements: [] }),
    ],
    [
      "a value with a line break",
      JSON.stringify({
        taskId: "t",
        upstream: "http://p",
        replacements: [["a", "b\r\nX-Injected: 1"]],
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
    const port = String(40000 + Math.floor(Math.random() * 10000));
    const env = { ...process.env, ARCHESTRA_EGRESS_PORT: port };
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
