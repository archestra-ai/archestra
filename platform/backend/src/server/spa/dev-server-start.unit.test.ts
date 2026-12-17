import fs from "node:fs";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { startingDevServerOnDemand } from "./dev-server-start";

/** A real server process, started by a real shell command. */
const SERVER_SCRIPT = `
const http = require("node:http");
const fs = require("node:fs");
const [port, dir] = process.argv.slice(2);
fs.appendFileSync(dir + "/starts", "started\\n");
fs.writeFileSync(dir + "/pid", String(process.pid));
http.createServer((request, response) => response.end("page " + request.url)).listen(Number(port), "127.0.0.1");
`;

describe("a dev server started on demand", () => {
  let dir: string;
  let devServerUrl: string;
  let startCommand: string;

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "dev-server-start-"));
    fs.writeFileSync(path.join(dir, "server.cjs"), SERVER_SCRIPT);
    const port = await freePort();
    devServerUrl = `http://127.0.0.1:${port}`;
    startCommand = `node ${dir}/server.cjs ${port} ${dir} > /dev/null 2>&1 &`;
  });

  afterEach(() => {
    const pidFile = path.join(dir, "pid");
    if (fs.existsSync(pidFile)) {
      process.kill(Number(fs.readFileSync(pidFile, "utf8")));
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const starts = () =>
    fs.existsSync(path.join(dir, "starts"))
      ? fs.readFileSync(path.join(dir, "starts"), "utf8").trim().split("\n")
          .length
      : 0;

  test("the first request starts it, and gets its answer", async () => {
    const fetchFromDevServer = startingDevServerOnDemand({
      devServerUrl,
      startCommand,
    });

    const response = await fetchFromDevServer("/index.html");

    expect(await response.text()).toBe("page /index.html");
    expect(starts()).toBe(1);
  });

  test("requests that arrive while it starts share one start", async () => {
    const fetchFromDevServer = startingDevServerOnDemand({
      devServerUrl,
      startCommand,
    });

    const responses = await Promise.all([
      fetchFromDevServer("/a"),
      fetchFromDevServer("/b"),
      fetchFromDevServer("/c"),
    ]);

    expect(await Promise.all(responses.map((r) => r.text()))).toEqual([
      "page /a",
      "page /b",
      "page /c",
    ]);
    expect(starts()).toBe(1);
  });

  test("a running one is not started again", async () => {
    const fetchFromDevServer = startingDevServerOnDemand({
      devServerUrl,
      startCommand,
    });
    await (await fetchFromDevServer("/index.html")).text();

    await (await fetchFromDevServer("/index.html")).text();

    expect(starts()).toBe(1);
  });

  test("a start command that fails is reported with what it printed", async () => {
    const fetchFromDevServer = startingDevServerOnDemand({
      devServerUrl,
      startCommand: "echo 'the backend is paused' >&2; exit 3",
    });

    await expect(fetchFromDevServer("/index.html")).rejects.toThrow(
      /start command failed .*the backend is paused/,
    );
  });

  test("a dev server that never answers is reported after the time limit", async () => {
    const fetchFromDevServer = startingDevServerOnDemand({
      devServerUrl,
      startCommand: "true",
      readyTimeoutMs: 300,
    });

    await expect(fetchFromDevServer("/index.html")).rejects.toThrow(
      /did not answer within 0.3s/,
    );
  });
});

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  await new Promise((resolve) => server.close(resolve));
  return port;
}
