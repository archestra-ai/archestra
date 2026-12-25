import assert from "node:assert/strict";
import { X509Certificate } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { connect, createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSecureContext, connect as tlsConnect } from "node:tls";
import { after, before, beforeEach, describe, test } from "node:test";
import { createProxyServer, hostAllowed, hostHeaderValue, loadAuthority, parseAuthority, writeBundle } from "./egress.mjs";
import { createAuthority, issueServerCertificate } from "./mint.mjs";

const TASK = "task-1";
const GITHUB_PLACEHOLDER = "archestra-egress-github_token-task-1";
const GITHUB_TOKEN = "ghs_real_installation_token";
const GITLAB_PLACEHOLDER = "archestra-egress-gitlab_token-task-1";
const GITLAB_TOKEN = "glpat-real-token";
const API_PLACEHOLDER = "archestra-egress-openai_api_key-task-1";
const API_KEY = "sk-real-api-key";
const PLATFORM = [["archestra-egress-virtual-key-task-1", "arch_real", ["/v1/openai"], ["authorization"]]];
const HOSTS = [
  [GITHUB_PLACEHOLDER, GITHUB_TOKEN, ["api.github.test", "github.test"], ["authorization"]],
  [GITLAB_PLACEHOLDER, GITLAB_TOKEN, ["gitlab.test"], ["authorization", "private-token"]],
  [API_PLACEHOLDER, API_KEY, ["api.openai.test", "*.openai.azure.test"], ["authorization", "x-api-key", "api-key"]],
];

const basic = (user, password) => `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`;

describe("mint", () => {
  test("issues a server certificate its authority verifies, for the one host name", () => {
    const authority = createAuthority();
    const leaf = issueServerCertificate(authority, "api.github.test");
    const ca = new X509Certificate(authority.cert);
    const cert = new X509Certificate(leaf.cert);
    assert.equal(ca.ca, true);
    assert.equal(cert.ca, false);
    assert.ok(cert.verify(ca.publicKey));
    assert.ok(cert.checkIssued(ca));
    assert.equal(cert.checkHost("api.github.test"), "api.github.test");
    assert.equal(cert.checkHost("evil.test"), undefined);
    assert.ok(new Date(cert.validTo) > new Date());
  });
});

// A Basic value whose canonical encoding ends in padding, sent without it.
const PADDED = Buffer.from(`a:${GITHUB_PLACEHOLDER}`).toString("base64");
const UNPADDED = PADDED.replace(/=+$/, "");

describe("hostHeaderValue", () => {
  test("the unpadded Basic case really is unpadded", () => assert.notEqual(PADDED, UNPADDED));

  const host = "api.github.test";
  test("puts the token in Bearer, token and Basic forms", () => {
    assert.equal(hostHeaderValue("authorization", `Bearer ${GITHUB_PLACEHOLDER}`, HOSTS, host), `Bearer ${GITHUB_TOKEN}`);
    assert.equal(hostHeaderValue("authorization", `token ${GITHUB_PLACEHOLDER}`, HOSTS, host), `token ${GITHUB_TOKEN}`);
    assert.equal(
      hostHeaderValue("authorization", basic("x-access-token", GITHUB_PLACEHOLDER), HOSTS, host),
      basic("x-access-token", GITHUB_TOKEN),
    );
    assert.equal(
      hostHeaderValue("authorization", basic(GITHUB_PLACEHOLDER, "x-oauth-basic"), HOSTS, host),
      basic(GITHUB_TOKEN, "x-oauth-basic"),
    );
    assert.equal(hostHeaderValue("private-token", GITLAB_PLACEHOLDER, HOSTS, "gitlab.test"), GITLAB_TOKEN);
  });

  test("puts an API key in its header, after any scheme, at a wildcard host", () => {
    assert.equal(hostHeaderValue("x-api-key", API_PLACEHOLDER, HOSTS, "api.openai.test"), API_KEY);
    assert.equal(hostHeaderValue("api-key", API_PLACEHOLDER, HOSTS, "east.openai.azure.test"), API_KEY);
    assert.equal(
      hostHeaderValue("authorization", `Api-Key ${API_PLACEHOLDER}`, HOSTS, "api.openai.test"),
      `Api-Key ${API_KEY}`,
    );
    assert.throws(() => hostHeaderValue("api-key", API_PLACEHOLDER, HOSTS, "openai.azure.test"), { status: 403 });
  });

  test("leaves headers without a placeholder alone", () => {
    assert.equal(hostHeaderValue("authorization", "Bearer someone-elses", HOSTS, host), "Bearer someone-elses");
    assert.equal(hostHeaderValue("accept", "application/json", HOSTS, host), "application/json");
  });

  test("refuses a placeholder at a host it does not belong to", () => {
    assert.throws(() => hostHeaderValue("authorization", `Bearer ${GITLAB_PLACEHOLDER}`, HOSTS, host), { status: 403 });
  });

  test("refuses a placeholder anywhere else", () => {
    for (const [header, value] of [
      ["x-forwarded", GITHUB_PLACEHOLDER],
      ["authorization", `Bearer ${GITHUB_PLACEHOLDER}x`],
      ["authorization", `Bearer ${GITHUB_PLACEHOLDER} ${GITHUB_PLACEHOLDER}`],
      ["authorization", basic(GITHUB_PLACEHOLDER, GITHUB_PLACEHOLDER)],
      ["authorization", basic("me", `${GITHUB_PLACEHOLDER}!`)],
      ["authorization", `Basic ${UNPADDED}`],
      ["private-token", GITHUB_PLACEHOLDER],
      ["authorization", `Bearer ${GITHUB_PLACEHOLDER}${GITLAB_PLACEHOLDER}`],
    ])
      assert.throws(() => hostHeaderValue(header, value, HOSTS, host), { status: 400 }, `${header}: ${value}`);
  });
});

test("hostAllowed matches names exactly, and a wildcard only below its domain", () => {
  assert.ok(hostAllowed(["api.github.com"], "api.github.com"));
  assert.ok(hostAllowed(["*.example.com"], "a.b.example.com"));
  for (const host of ["example.com", "evilexample.com", "api.github.com.evil.test"])
    assert.ok(!hostAllowed(["*.example.com", "api.github.com"], host), host);
});

test("parseAuthority reads host:port and nothing else", () => {
  assert.deepEqual(parseAuthority("api.github.com:443"), { host: "api.github.com", port: 443 });
  assert.deepEqual(parseAuthority("API.GitHub.com:443"), { host: "api.github.com", port: 443 });
  assert.deepEqual(parseAuthority("[::1]:8080"), { host: "::1", port: 8080 });
  for (const bad of ["api.github.com", "api.github.com:0", "a b:443", "user@host:443", "http://x:443", "x:99999", "-x:443"])
    assert.equal(parseAuthority(bad), null, bad);
});

test("loadAuthority keeps its authority across restarts and shares only the certificate", () => {
  const liveDir = mkdtempSync(join(tmpdir(), "egress-live-"));
  const caDir = mkdtempSync(join(tmpdir(), "egress-ca-"));
  const first = loadAuthority({ liveDir, caDir });
  writeFileSync(join(caDir, "ca.pem"), "replaced by the agent");
  const second = loadAuthority({ liveDir, caDir });
  assert.equal(second.cert, first.cert);
  assert.equal(readFileSync(join(caDir, "ca.pem"), "utf8"), first.cert);
  assert.doesNotMatch(readFileSync(join(caDir, "ca.pem"), "utf8"), /PRIVATE KEY/);
  // A bundle for workloads that cannot build their own: public roots and the authority.
  const roots = readFileSync(join(caDir, "roots.pem"), "utf8");
  assert.ok(roots.includes(first.cert.trim()));
  assert.ok(roots.split("BEGIN CERTIFICATE").length > 100);
  assert.doesNotMatch(roots, /PRIVATE KEY/);
});

describe("the HTTPS proxy", () => {
  const upstreamAuthority = createAuthority();
  let upstream;
  let upstreamPort;
  let seen;
  let dirs;
  let proxy;
  let proxyPort;
  let echo;
  let echoPort;
  let names;

  before(async () => {
    seen = [];
    // One HTTPS server stands in for every intercepted host; it answers with a
    // certificate for whatever name the sidecar asked for.
    const contexts = new Map();
    upstream = createHttpsServer(
      {
        SNICallback: (name, done) => {
          if (!contexts.has(name)) {
            const leaf = issueServerCertificate(upstreamAuthority, name);
            contexts.set(name, createSecureContext({ cert: leaf.cert, key: leaf.key }));
          }
          done(null, contexts.get(name));
        },
      },
      (req, res) => {
        seen.push({ host: req.headers.host, url: req.url, authorization: req.headers.authorization, token: req.headers["private-token"] });
        if (req.url === "/redirect") {
          res.writeHead(302, { location: "https://evil.test/steal" });
          return res.end();
        }
        res.setHeader("content-type", "text/plain");
        res.end(`ok ${req.url}`);
      },
    );
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    upstreamPort = upstream.address().port;
    echo = createTcpServer((socket) => socket.pipe(socket));
    echo.listen(0, "127.0.0.1");
    await once(echo, "listening");
    echoPort = echo.address().port;
  });

  after(() => {
    upstream.closeAllConnections();
    upstream.close();
    echo.close();
  });

  beforeEach(async () => {
    proxy?.close();
    seen.length = 0;
    const base = mkdtempSync(join(tmpdir(), "egress-proxy-"));
    dirs = { liveDir: join(base, "live"), secretDir: join(base, "secret"), caDir: join(base, "ca") };
    const hostsFile = join(base, "hosts");
    writeFileSync(hostsFile, "127.0.0.1 api.github.test github.test gitlab.test other.test\n");
    const resolvFile = join(base, "resolv.conf");
    writeFileSync(resolvFile, "nameserver 127.0.0.1\n");
    names = { hostsFile, resolvFile };
    writeBundle(JSON.stringify({ taskId: TASK, upstream: "http://127.0.0.1:1", replacements: PLATFORM, hosts: HOSTS }), dirs);
    proxy = createProxyServer({ ...dirs, ...names, upstreamCa: upstreamAuthority.cert, upstreamPort });
    proxy.listen(0, "127.0.0.1");
    await once(proxy, "listening");
    proxyPort = proxy.address().port;
  });

  after(() => proxy?.close());

  /** CONNECT through the proxy; resolves with the socket and the status line. */
  function connectThrough(target, port = proxyPort) {
    return new Promise((resolve, reject) => {
      const socket = connect(port, "127.0.0.1");
      socket.once("error", reject);
      socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`);
      let buffer = "";
      const onData = (chunk) => {
        buffer += chunk.toString("latin1");
        const end = buffer.indexOf("\r\n\r\n");
        if (end < 0) return;
        socket.off("data", onData);
        resolve({ socket, status: Number(buffer.slice(9, 12)) });
      };
      socket.on("data", onData);
    });
  }

  /** One HTTPS request over an intercepted CONNECT, trusting the sidecar's authority. */
  async function viaProxy({ host, path = "/user", headers = {}, servername = host, raw }) {
    const { socket, status } = await connectThrough(`${host}:443`);
    assert.equal(status, 200);
    const tls = tlsConnect({ socket, servername, ca: readFileSync(join(dirs.caDir, "ca.pem")) });
    await once(tls, "secureConnect");
    const lines = Object.entries({ Host: host, ...headers }).map(([name, value]) => `${name}: ${value}`);
    tls.write(raw ?? `GET ${path} HTTP/1.1\r\n${lines.join("\r\n")}\r\nConnection: close\r\n\r\n`);
    const chunks = [];
    for await (const chunk of tls) chunks.push(chunk);
    const text = Buffer.concat(chunks).toString();
    return { status: Number(text.slice(9, 12)), text };
  }

  test("puts the token in for the host it belongs to, over TLS the agent trusts", async () => {
    const response = await viaProxy({ host: "api.github.test", headers: { Authorization: `token ${GITHUB_PLACEHOLDER}` } });
    assert.equal(response.status, 200);
    assert.match(response.text, /ok \/user/);
    assert.deepEqual(seen.at(-1), { host: "api.github.test", url: "/user", authorization: `token ${GITHUB_TOKEN}`, token: undefined });
    assert.doesNotMatch(response.text, new RegExp(GITHUB_TOKEN));
  });

  test("git's Basic form, re-encoded", async () => {
    const response = await viaProxy({
      host: "github.test",
      path: "/o/r.git/info/refs?service=git-upload-pack",
      headers: { Authorization: basic("x-access-token", GITHUB_PLACEHOLDER) },
    });
    assert.equal(response.status, 200);
    assert.equal(seen.at(-1).authorization, basic("x-access-token", GITHUB_TOKEN));
  });

  test("refuses another credential's placeholder at this host", async () => {
    const response = await viaProxy({ host: "api.github.test", headers: { "Private-Token": GITLAB_PLACEHOLDER } });
    assert.equal(response.status, 403);
    assert.equal(seen.length, 0);
  });

  test("refuses a placeholder in another header, two Authorization headers, or another Host", async () => {
    assert.equal((await viaProxy({ host: "api.github.test", headers: { "X-Token": GITHUB_PLACEHOLDER } })).status, 400);
    assert.equal(
      (
        await viaProxy({
          host: "api.github.test",
          raw: `GET / HTTP/1.1\r\nHost: api.github.test\r\nAuthorization: token ${GITHUB_PLACEHOLDER}\r\nAuthorization: token x\r\nConnection: close\r\n\r\n`,
        })
      ).status,
      400,
    );
    assert.equal((await viaProxy({ host: "api.github.test", headers: { Host: "gitlab.test" } })).status, 421);
    assert.equal(
      (await viaProxy({ host: "api.github.test", raw: "GET https://evil.test/ HTTP/1.1\r\nHost: api.github.test\r\nConnection: close\r\n\r\n" }))
        .status,
      400,
    );
    assert.equal(seen.length, 0);
  });

  test("refuses TRACE and TRACK, which would echo the credential back", async () => {
    for (const [method, status] of [
      ["TRACE", 405],
      ["TRACK", 400],
    ]) {
      const response = await viaProxy({
        host: "api.github.test",
        raw: `${method} / HTTP/1.1\r\nHost: api.github.test\r\nAuthorization: token ${GITHUB_PLACEHOLDER}\r\nConnection: close\r\n\r\n`,
      });
      assert.equal(response.status, status, method);
    }
    assert.equal(seen.length, 0);
  });

  test("trusts the bundle's CA certificates for a host behind a private CA, and only then", async () => {
    // A sidecar with no test override: the public roots, plus the bundle's CA.
    const reach = async (bundle) => {
      writeBundle(JSON.stringify(bundle), dirs);
      proxy.close();
      proxy = createProxyServer({ ...dirs, ...names, upstreamPort });
      proxy.listen(0, "127.0.0.1");
      await once(proxy, "listening");
      proxyPort = proxy.address().port;
      return viaProxy({ host: "api.github.test", headers: { Authorization: `token ${GITHUB_PLACEHOLDER}` } });
    };
    const base = { taskId: TASK, upstream: "http://127.0.0.1:1", replacements: PLATFORM, hosts: HOSTS };
    assert.equal((await reach(base)).status, 502);
    assert.equal(seen.length, 0);
    assert.equal((await reach({ ...base, ca: upstreamAuthority.cert })).status, 200);
    assert.equal(seen.at(-1).authorization, `token ${GITHUB_TOKEN}`);
    // Workloads without a shell of their own trust it too.
    assert.ok(readFileSync(join(dirs.caDir, "roots.pem"), "utf8").includes(upstreamAuthority.cert.trim()));
  });

  test("passes a redirect back without following it", async () => {
    const response = await viaProxy({ host: "api.github.test", path: "/redirect", headers: { Authorization: `Bearer ${GITHUB_PLACEHOLDER}` } });
    assert.equal(response.status, 302);
    assert.match(response.text, /location: https:\/\/evil.test\/steal/i);
    assert.equal(seen.length, 1);
  });

  test("fails the handshake for another TLS server name", async () => {
    const { socket } = await connectThrough("api.github.test:443");
    const tls = tlsConnect({ socket, servername: "gitlab.test", ca: readFileSync(join(dirs.caDir, "ca.pem")) });
    const [error] = await once(tls, "error");
    assert.ok(error);
  });

  test("tunnels every other CONNECT without reading it", async () => {
    const { socket, status } = await connectThrough(`127.0.0.1:${echoPort}`);
    assert.equal(status, 200);
    socket.write("hello through the tunnel");
    const [chunk] = await once(socket, "data");
    assert.equal(chunk.toString(), "hello through the tunnel");
    socket.destroy();
  });

  test("tunnels an intercepted host on another port, and after release", async () => {
    // Another port: the TLS is the upstream's own, which the agent's trust of
    // the sidecar's authority does not cover.
    const other = await connectThrough(`127.0.0.1:${upstreamPort}`);
    const direct = tlsConnect({ socket: other.socket, servername: "api.github.test", ca: upstreamAuthority.cert });
    await once(direct, "secureConnect");
    direct.destroy();
    writeBundle(JSON.stringify({ taskId: TASK, upstream: "http://127.0.0.1:1", replacements: [], hosts: [] }), dirs);
    const { status } = await connectThrough("api.github.test:443");
    assert.equal(status, 502); // a tunnel to port 443, which nothing here serves
  });

  test("refuses CONNECT to the sidecar's own ports", async () => {
    assert.equal((await connectThrough("127.0.0.1:39391")).status, 403);
    assert.equal((await connectThrough("localhost:39392")).status, 403);
  });

  test("answers its health path and nothing else over plain HTTP", async () => {
    const health = await fetch(`http://127.0.0.1:${proxyPort}/.archestra-egress/healthz`);
    assert.equal(health.status, 200);
    assert.equal((await fetch(`http://127.0.0.1:${proxyPort}/x`)).status, 405);
  });

  test("goes through the run's own proxy when the bundle names one", async () => {
    const targets = [];
    const parent = createHttpServer();
    parent.on("connect", (request, client) => {
      targets.push({ target: request.url, auth: request.headers["proxy-authorization"] });
      const [, port] = request.url.split(":");
      const upstreamSocket = connect(Number(port), "127.0.0.1", () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        upstreamSocket.pipe(client);
        client.pipe(upstreamSocket);
      });
    });
    parent.listen(0, "127.0.0.1");
    await once(parent, "listening");
    writeBundle(
      JSON.stringify({
        taskId: TASK,
        upstream: "http://127.0.0.1:1",
        replacements: PLATFORM,
        hosts: HOSTS,
        proxy: `http://corp:s%40cret@127.0.0.1:${parent.address().port}`,
      }),
      dirs,
    );
    const response = await viaProxy({ host: "api.github.test", headers: { Authorization: `Bearer ${GITHUB_PLACEHOLDER}` } });
    assert.equal(response.status, 200);
    const tunnel = await connectThrough(`127.0.0.1:${echoPort}`);
    assert.equal(tunnel.status, 200);
    tunnel.socket.destroy();
    assert.deepEqual(targets, [
      { target: `api.github.test:${upstreamPort}`, auth: basic("corp", "s@cret") },
      { target: `127.0.0.1:${echoPort}`, auth: basic("corp", "s@cret") },
    ]);
    parent.close();
  });
});
