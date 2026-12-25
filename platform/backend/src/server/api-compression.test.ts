import { Readable } from "node:stream";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { afterEach, describe, expect, test } from "vitest";
import {
  createFastifyInstance,
  type FastifyInstanceWithZod,
} from "@/fastify-instance";
import { registerApiCompression } from "./api-compression";

const ROWS = Array.from({ length: 200 }, (_, index) => ({
  id: `row-${index}`,
  name: `Agent number ${index}`,
  description: "An agent that answers questions about the knowledge base.",
}));

let app: FastifyInstanceWithZod;

afterEach(async () => {
  await app?.close();
});

async function start(): Promise<FastifyInstanceWithZod> {
  app = createFastifyInstance();
  registerApiCompression(app);
  app.get("/api/rows", async () => ROWS);
  app.get("/api/small", async () => ({ ok: true }));
  app.get("/api/events", async (_request, reply) =>
    reply
      .type("text/event-stream")
      .send(Readable.from([`data: ${JSON.stringify(ROWS)}\n\n`])),
  );
  app.get("/api/encoded", async (_request, reply) =>
    reply
      .header("Content-Encoding", "identity")
      .type("application/json")
      .send(JSON.stringify(ROWS)),
  );
  // As the Better Auth relay answers: its own Content-Length, and `send`
  // called without returning the reply.
  app.get("/api/relayed", async (_request, reply) => {
    const body = JSON.stringify(ROWS);
    reply.header("content-type", "application/json");
    reply.header("content-length", String(Buffer.byteLength(body)));
    reply.send(body);
  });
  app.get("/api/huge", async (_request, reply) =>
    reply
      .type("application/json")
      .send(JSON.stringify("x".repeat(4 * 1024 * 1024 + 1))),
  );
  app.get("/v1/rows", async () => ROWS);
  await app.ready();
  return app;
}

function get(url: string, acceptEncoding?: string) {
  return app.inject({
    method: "GET",
    url,
    headers: acceptEncoding ? { "accept-encoding": acceptEncoding } : {},
  });
}

describe("API response compression", () => {
  test("a client that accepts Brotli gets the JSON compressed", async () => {
    await start();

    const response = await get("/api/rows", "gzip, deflate, br");

    expect(response.statusCode).toBe(200);
    expect(response.headers["content-encoding"]).toBe("br");
    expect(response.headers["content-type"]).toContain("application/json");
    expect(response.headers.vary).toBe("Accept-Encoding");
    expect(response.rawPayload.length).toBeLessThan(
      JSON.stringify(ROWS).length / 4,
    );
    expect(Number(response.headers["content-length"])).toBe(
      response.rawPayload.length,
    );
    expect(
      JSON.parse(brotliDecompressSync(response.rawPayload).toString()),
    ).toEqual(ROWS);
  });

  test("a client that accepts only gzip gets gzip", async () => {
    await start();

    const response = await get("/api/rows", "gzip");

    expect(response.headers["content-encoding"]).toBe("gzip");
    expect(JSON.parse(gunzipSync(response.rawPayload).toString())).toEqual(
      ROWS,
    );
  });

  test("a client that names no encoding gets the JSON as it is", async () => {
    await start();

    const response = await get("/api/rows");

    expect(response.headers["content-encoding"]).toBeUndefined();
    expect(response.headers.vary).toBe("Accept-Encoding");
    expect(response.json()).toEqual(ROWS);
  });

  test("a handler that sends without returning the reply is answered in full", async () => {
    await start();
    await app.listen({ port: 0 });
    const { port } = app.server.address() as { port: number };

    // Over a socket: the empty second response this guards against is written
    // to the connection, which `inject` does not show.
    const response = await fetch(`http://127.0.0.1:${port}/api/relayed`, {
      headers: { "accept-encoding": "br" },
    });

    expect(response.headers.get("content-encoding")).toBe("br");
    expect(await response.json()).toEqual(ROWS);
  });

  test("a body too large to compress in one tick is sent as it is", async () => {
    await start();

    const response = await get("/api/huge", "br");

    expect(response.headers["content-encoding"]).toBeUndefined();
    expect(response.json()).toHaveLength(4 * 1024 * 1024 + 1);
  });

  test("a small answer is not worth compressing", async () => {
    await start();

    const response = await get("/api/small", "br");

    expect(response.headers["content-encoding"]).toBeUndefined();
    expect(response.json()).toEqual({ ok: true });
  });

  test("a stream passes through untouched", async () => {
    await start();

    const response = await get("/api/events", "br");

    expect(response.headers["content-encoding"]).toBeUndefined();
    expect(response.body).toBe(`data: ${JSON.stringify(ROWS)}\n\n`);
  });

  test("an answer that already names its encoding is left alone", async () => {
    await start();

    const response = await get("/api/encoded", "br");

    expect(response.headers["content-encoding"]).toBe("identity");
    expect(response.json()).toEqual(ROWS);
  });

  test("the LLM proxy's and the gateway's answers are not compressed", async () => {
    await start();

    const response = await get("/v1/rows", "br");

    expect(response.headers["content-encoding"]).toBeUndefined();
    expect(response.json()).toEqual(ROWS);
  });
});
