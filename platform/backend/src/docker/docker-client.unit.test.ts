import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import type { AddressInfo, Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  DockerClient,
  DockerFrameReader,
  resolveDockerEndpoint,
} from "./docker-client";

describe("DockerClient", () => {
  let directory: string;
  let engine: http.Server;
  let sockets: Set<Socket>;
  let client: DockerClient;
  let handle: (
    request: http.IncomingMessage,
    response: http.ServerResponse,
  ) => void;

  beforeEach(async () => {
    // Unix socket paths are limited to about 100 characters.
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "docker-"));
    const socketPath = path.join(directory, "engine.sock");
    sockets = new Set();
    engine = http.createServer((request, response) =>
      handle(request, response),
    );
    engine.on("connection", (socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
    });
    await new Promise<void>((resolve) => engine.listen(socketPath, resolve));
    client = new DockerClient(
      resolveDockerEndpoint({ DOCKER_HOST: `unix://${socketPath}` }),
    );
  });

  afterEach(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => engine.close(resolve));
    fs.rmSync(directory, { recursive: true, force: true });
  });

  test("answers undefined for a container that does not exist", async () => {
    handle = (_request, response) =>
      response.writeHead(404).end('{"message":"No such container: x"}');

    await expect(client.inspectContainer("x")).resolves.toBeUndefined();
  });

  test("fails with the engine's own reason", async () => {
    handle = (_request, response) =>
      response.writeHead(409).end('{"message":"The name is already in use"}');

    await expect(client.createContainer("x", {})).rejects.toThrow(
      "The name is already in use",
    );
  });

  test("a pull that breaks after it started fails", async () => {
    handle = (_request, response) => {
      response.writeHead(200);
      response.write('{"status":"Pulling"}\n{"error":"manifest ');
      setTimeout(() => response.end('unknown"}\n'), 5);
    };

    await expect(
      client.pullImage({ reference: "ghcr.io/acme/server:1" }),
    ).rejects.toThrow("manifest unknown");
  });

  test("asks for one tag, and sends the registry login only in its header", async () => {
    const seen: Array<{ url: URL; auth: unknown }> = [];
    handle = (request, response) => {
      seen.push({
        url: new URL(request.url ?? "", "http://docker"),
        auth: JSON.parse(
          Buffer.from(
            String(request.headers["x-registry-auth"]),
            "base64url",
          ).toString(),
        ),
      });
      response.end();
    };
    const auth = {
      username: "me",
      password: "pä/ss+",
      serveraddress: "localhost:5000",
    };

    for (const reference of [
      "localhost:5000/server",
      "localhost:5000/server:2",
      "localhost:5000/server:2@sha256:abc",
    ]) {
      await client.pullImage({ reference, auth });
    }

    expect(
      seen.map(({ url }) => [
        url.searchParams.get("fromImage"),
        url.searchParams.get("tag"),
      ]),
    ).toEqual([
      ["localhost:5000/server", "latest"],
      ["localhost:5000/server", "2"],
      ["localhost:5000/server", "sha256:abc"],
    ]);
    expect(seen[0].auth).toEqual(auth);
    expect(seen[0].url.href).not.toContain("ss");
  });

  test("attaches over an upgraded connection and keeps early output", async () => {
    engine.on("upgrade", (_request, socket: Socket) => {
      socket.write(
        "HTTP/1.1 101 UPGRADED\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\nearly",
      );
      socket.on("data", (data) => socket.write(`echo:${data}`));
    });

    const { socket, head } = await client.attach("abc");
    const echoed = new Promise((resolve) =>
      socket.once("data", (data) => resolve(String(data))),
    );
    socket.write("hi");

    expect(`${head}${await echoed}`).toBe("earlyecho:hi");
    socket.destroy();
  });

  test("an attach to a missing container fails", async () => {
    engine.on("upgrade", (_request, socket: Socket) => {
      const body = '{"message":"No such container: abc"}';
      socket.end(
        `HTTP/1.1 404 Not Found\r\nContent-Length: ${body.length}\r\n\r\n${body}`,
      );
    });

    await expect(client.attach("abc")).rejects.toThrow("No such container");
  });

  test("cancelling followed logs closes the connection", async () => {
    handle = (_request, response) => {
      response.writeHead(200);
      response.write(frame(1, "line\n"));
    };
    const abort = new AbortController();
    const output = new PassThrough();
    const first = new Promise((resolve) => output.once("data", resolve));
    const streamed = client.streamLogs("abc", {
      lines: 10,
      follow: true,
      output,
      signal: abort.signal,
    });

    expect(String(await first)).toBe("line\n");
    abort.abort();

    await expect(streamed).resolves.toBeUndefined();
    await vi.waitFor(() => expect(sockets.size).toBe(0));
  });

  test("a log stream the engine cuts off is an error", async () => {
    handle = (_request, response) => {
      response.writeHead(200);
      response.write(frame(1, "line\n"));
      setTimeout(() => response.destroy(), 5);
    };

    await expect(client.readLogs("abc", 10)).rejects.toThrow();
  });

  test("an engine that never answers does not hang the caller", async () => {
    handle = () => {};
    vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
      const abort = new AbortController();
      setTimeout(() => abort.abort(), 20);
      return abort.signal;
    });

    await expect(client.inspectContainer("abc")).rejects.toThrow(
      /did not answer GET \/containers\/abc\/json/,
    );
    vi.restoreAllMocks();
  });

  test("an error whose text never ends does not hang the caller", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let answered = () => {};
    const partAnswered = new Promise<void>((resolve) => {
      answered = resolve;
    });
    handle = (_request, response) => {
      response.writeHead(500);
      response.write('{"message":', () => answered());
    };
    const pull = client.pullImage({ reference: "ghcr.io/a/b:1" });
    const settled = expect(pull).rejects.toThrow();
    await partAnswered;
    // Long enough for the client to have read the headers.
    await sleep(50);
    await vi.runAllTimersAsync();
    await settled;
    vi.useRealTimers();
  });

  test("says what to check when nothing listens", async () => {
    const missing = new DockerClient(
      resolveDockerEndpoint({ DOCKER_HOST: `unix://${directory}/none.sock` }),
    );

    await expect(missing.version()).rejects.toThrow(/DOCKER_HOST/);
  });
});

describe("resolveDockerEndpoint", () => {
  test("defaults to the standard socket", () => {
    expect(resolveDockerEndpoint({})).toMatchObject({
      connect: { socketPath: "/var/run/docker.sock" },
    });
  });

  test.each([
    "ssh://me@host",
    "npipe:////./pipe/docker",
    "host:2375",
    "unix://",
  ])("refuses %s", (host) => {
    expect(() => resolveDockerEndpoint({ DOCKER_HOST: host })).toThrow(
      /DOCKER_HOST=.* is not supported/,
    );
  });

  test("reaches an engine over TCP, IPv6 included", async () => {
    const engine = http.createServer((_request, response) =>
      response.end('{"Version":"28","ApiVersion":"1.48"}'),
    );
    await new Promise<void>((resolve) => engine.listen(0, "::1", resolve));
    const { port } = engine.address() as AddressInfo;

    const version = await new DockerClient(
      resolveDockerEndpoint({ DOCKER_HOST: `tcp://[::1]:${port}` }),
    ).version();

    expect(version.ApiVersion).toBe("1.48");
    await new Promise((resolve) => engine.close(resolve));
  });

  test("checks a TLS engine's certificate against the address in DOCKER_HOST", async () => {
    const certs = fs.mkdtempSync(path.join(os.tmpdir(), "docker-certs-"));
    execFileSync(
      "openssl",
      [
        ...["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1"],
        ...["-subj", "/CN=engine", "-addext", "subjectAltName=IP:127.0.0.1"],
        ...["-keyout", path.join(certs, "key.pem")],
        ...["-out", path.join(certs, "cert.pem")],
      ],
      { stdio: "ignore" },
    );
    fs.copyFileSync(path.join(certs, "cert.pem"), path.join(certs, "ca.pem"));
    const engine = https.createServer(
      {
        key: fs.readFileSync(path.join(certs, "key.pem")),
        cert: fs.readFileSync(path.join(certs, "cert.pem")),
      },
      (_request, response) =>
        response.end('{"Version":"28","ApiVersion":"1.48"}'),
    );
    await new Promise<void>((resolve) =>
      engine.listen(0, "127.0.0.1", resolve),
    );
    const { port } = engine.address() as AddressInfo;
    const version = (host: string) =>
      new DockerClient(
        resolveDockerEndpoint({
          DOCKER_HOST: `tcp://${host}:${port}`,
          DOCKER_CERT_PATH: certs,
        }),
      ).version();

    await expect(version("127.0.0.1")).resolves.toMatchObject({
      ApiVersion: "1.48",
    });
    await expect(version("localhost")).rejects.toThrow(/altnames/);
    await new Promise((resolve) => engine.close(resolve));
    fs.rmSync(certs, { recursive: true });
  });

  test("TLS needs its certificates and never becomes plain TCP", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "docker-"));
    const env = {
      DOCKER_HOST: "tcp://127.0.0.1:1",
      DOCKER_TLS_VERIFY: "1",
      DOCKER_CERT_PATH: directory,
    };
    expect(() => resolveDockerEndpoint(env)).toThrow(/ca\.pem/);

    let plainRequests = 0;
    const engine = http.createServer((_request, response) => {
      plainRequests++;
      response.end("{}");
    });
    await new Promise<void>((resolve) =>
      engine.listen(0, "127.0.0.1", resolve),
    );
    const { port } = engine.address() as AddressInfo;
    const { address, connect } = resolveDockerEndpoint({
      DOCKER_HOST: `tcp://127.0.0.1:${port}`,
    });

    await expect(
      new DockerClient({ address, connect, tls: true }).version(),
    ).rejects.toThrow();
    expect(plainRequests).toBe(0);
    await new Promise((resolve) => engine.close(resolve));
    fs.rmSync(directory, { recursive: true, force: true });
  });
});

describe("DockerFrameReader", () => {
  test("splits output however the bytes were cut", () => {
    const bytes = Buffer.concat([
      frame(1, "out-1 "),
      frame(2, "err"),
      frame(1, ""),
      frame(1, "out-2"),
    ]);
    for (let size = 1; size <= bytes.length; size++) {
      const channels: Record<number, string> = {};
      const reader = new DockerFrameReader((channel, payload) => {
        channels[channel] = (channels[channel] ?? "") + payload;
      });
      for (let at = 0; at < bytes.length; at += size) {
        reader.append(bytes.subarray(at, at + size));
      }
      expect(channels).toEqual({ 1: "out-1 out-2", 2: "err" });
    }
  });
});

function frame(channel: number, text: string): Buffer {
  const payload = Buffer.from(text);
  const header = Buffer.alloc(8);
  header[0] = channel;
  header.writeUInt32BE(payload.length, 4);
  return Buffer.concat([header, payload]);
}
