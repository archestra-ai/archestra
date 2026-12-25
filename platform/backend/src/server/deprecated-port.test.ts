import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import config from "@/config";
import { deprecatedPortListeners } from "./deprecated-port";

const original = { ...config.api };
let app: FastifyInstance;

/** A port nothing listens on, found by binding one and closing it. */
async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

beforeEach(() => {
  app = Fastify();
  app.addHook("onRequest", async (_request, reply) => {
    reply.header("x-hook", "ran");
  });
  app.get("/thing", async () => ({ ok: true }));
});

afterEach(async () => {
  await app.close();
  Object.assign(config.api, original);
});

describe("deprecatedPortListeners", () => {
  test("the same server answers on the deprecated port, hooks included", async () => {
    const [port, deprecatedPort] = [await freePort(), await freePort()];
    Object.assign(config.api, {
      port,
      host: "127.0.0.1",
      deprecatedPorts: [deprecatedPort],
    });
    const listeners = deprecatedPortListeners(app);
    await app.listen({ port, host: "127.0.0.1" });

    const servers = await listeners.listen();

    expect(servers).toHaveLength(1);
    for (const each of [port, deprecatedPort]) {
      const response = await fetch(`http://127.0.0.1:${each}/thing`);
      expect(response.status).toBe(200);
      expect(response.headers.get("x-hook")).toBe("ran");
      expect(await response.json()).toEqual({ ok: true });
    }
    const missing = await fetch(`http://127.0.0.1:${deprecatedPort}/nothing`);
    expect(missing.status).toBe(404);
  });

  test("closing the server closes the deprecated port", async () => {
    const [port, deprecatedPort] = [await freePort(), await freePort()];
    Object.assign(config.api, {
      port,
      host: "127.0.0.1",
      deprecatedPorts: [deprecatedPort],
    });
    const listeners = deprecatedPortListeners(app);
    await app.listen({ port, host: "127.0.0.1" });
    await listeners.listen();

    await app.close();

    await expect(
      fetch(`http://127.0.0.1:${deprecatedPort}/thing`),
    ).rejects.toThrow();
  });

  test("without deprecated ports nothing more is opened", async () => {
    const port = await freePort();
    Object.assign(config.api, { port, host: "127.0.0.1", deprecatedPorts: [] });
    const listeners = deprecatedPortListeners(app);
    await app.listen({ port, host: "127.0.0.1" });

    expect(await listeners.listen()).toEqual([]);
  });

  test("a deprecated port that is taken fails the start", async () => {
    const [port, deprecatedPort] = [await freePort(), await freePort()];
    const squatter = createServer();
    await new Promise<void>((resolve) =>
      squatter.listen(deprecatedPort, "127.0.0.1", resolve),
    );
    Object.assign(config.api, {
      port,
      host: "127.0.0.1",
      deprecatedPorts: [deprecatedPort],
    });
    const listeners = deprecatedPortListeners(app);
    await app.listen({ port, host: "127.0.0.1" });

    await expect(listeners.listen()).rejects.toThrow(/EADDRINUSE/);
    await new Promise((resolve) => squatter.close(resolve));
  });
});
