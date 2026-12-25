import Fastify from "fastify";
import { describe, expect, test } from "vitest";
import {
  countUnauthenticatedResponse,
  refuseRepeatedAuthFailures,
} from "./auth-failure-rate-limit";

/** A route that answers 401, behind the hooks, at one client address. */
async function app(ip: string) {
  const fastify = Fastify({ trustProxy: true });
  fastify.addHook("onRequest", refuseRepeatedAuthFailures);
  fastify.addHook("onResponse", countUnauthenticatedResponse);
  fastify.get("/fails", (_request, reply) => reply.code(401).send());
  fastify.get("/works", () => "ok");
  await fastify.ready();
  const get = (url: string) =>
    fastify.inject({ url, headers: { "x-forwarded-for": ip } });
  return { get };
}

describe("refuseRepeatedAuthFailures", () => {
  test("an address is refused after its failed sign-ins, and another is not", async () => {
    const { get } = await app("203.0.113.7");
    expect((await get("/works")).statusCode).toBe(200);
    for (let i = 0; i < 300; i++) {
      expect((await get("/fails")).statusCode).toBe(401);
    }
    // The budget is spent, not passed: the next failure still gets its 401.
    expect((await get("/fails")).statusCode).toBe(401);
    const refused = await get("/works");
    expect(refused.statusCode).toBe(429);
    expect(Number(refused.headers["retry-after"])).toBeGreaterThan(0);

    const other = await app("203.0.113.8");
    expect((await other.get("/works")).statusCode).toBe(200);
  });
});
