import net from "node:net";
import fastifyHttpProxy from "@fastify/http-proxy";
import Fastify from "fastify";
import { afterEach, describe, expect, test } from "vitest";
import { createFastifyInstance } from "@/fastify-instance";

describe("absolute-form request targets", () => {
  const closers: Array<() => Promise<unknown>> = [];

  afterEach(async () => {
    while (closers.length) await closers.pop()?.();
  });

  test("a passthrough proxy forwards an absolute-form target by its path", async () => {
    const upstream = Fastify();
    upstream.all("/*", async (request) => ({ forwardedPath: request.url }));
    await upstream.listen({ port: 0, host: "127.0.0.1" });
    closers.push(() => upstream.close());

    // Registered the way the provider passthrough routes register theirs.
    const app = createFastifyInstance();
    await app.register(fastifyHttpProxy, {
      upstream: `http://127.0.0.1:${portOf(upstream.server)}`,
      prefix: "/v1/provider/v1beta",
      rewritePrefix: "/v1beta",
    });
    await app.listen({ port: 0, host: "127.0.0.1" });
    closers.push(() => app.close());
    const port = portOf(app.server);

    const response = await sendRaw(
      port,
      `GET http://127.0.0.1:${port}/v1/provider/v1beta/models/x?alt=json HTTP/1.1`,
    );

    expect(response.status).toBe(200);
    expect(JSON.parse(response.body)).toEqual({
      forwardedPath: "/v1beta/models/x?alt=json",
    });
  });

  test("a route matched by an absolute-form target sees its origin-form URL", async () => {
    const app = createFastifyInstance();
    app.get("/test-absolute-form", async (request) => ({ url: request.url }));
    await app.listen({ port: 0, host: "127.0.0.1" });
    closers.push(() => app.close());
    const port = portOf(app.server);

    const response = await sendRaw(
      port,
      `GET http://127.0.0.1:${port}/test-absolute-form?a=1 HTTP/1.1`,
    );

    expect(response.status).toBe(200);
    expect(JSON.parse(response.body)).toEqual({
      url: "/test-absolute-form?a=1",
    });
  });
});

// === Internal helpers ===

function portOf(server: net.Server): number {
  return (server.address() as net.AddressInfo).port;
}

/**
 * Sends one request line as written. HTTP clients (and `inject`) always send
 * origin form, so an absolute-form target needs a raw socket.
 */
function sendRaw(
  port: number,
  requestLine: string,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    let data = "";
    const socket = net.connect(port, "127.0.0.1", () => {
      socket.write(
        `${requestLine}\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`,
      );
    });
    socket.setEncoding("utf8");
    socket.on("error", reject);
    // The proxied reply carries the upstream's keep-alive, so the response is
    // complete once Content-Length bytes of body arrived, not at socket end.
    socket.on("data", (chunk) => {
      data += chunk;
      const headEnd = data.indexOf("\r\n\r\n");
      if (headEnd < 0) return;
      const head = data.slice(0, headEnd);
      const body = data.slice(headEnd + 4);
      const length = Number(/^content-length:\s*(\d+)/im.exec(head)?.[1]);
      if (Buffer.byteLength(body) < length) return;
      socket.destroy();
      resolve({ status: Number(head.split(" ")[1]), body });
    });
  });
}
