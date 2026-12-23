import fastifyHttpProxy from "@fastify/http-proxy";
import { MockAgent, errors as undiciErrors } from "undici";
import { afterEach, describe, expect, test } from "vitest";
import { createFastifyInstance } from "@/fastify-instance";
import { classifyErrorForTracking } from "@/observability/error-tracking-policy";

const UPSTREAM = "https://upstream.example.com";

describe("passthrough routes whose upstream cannot be reached", () => {
  const closers: Array<() => Promise<unknown>> = [];

  afterEach(async () => {
    while (closers.length) await closers.pop()?.();
  });

  test.each([
    ["a socket that times out", socketError("read", "ETIMEDOUT"), "ETIMEDOUT"],
    ["a socket the peer closed", socketError("write", "EPIPE"), "EPIPE"],
    [
      "a host name that does not resolve",
      socketError("getaddrinfo", "ENOTFOUND", " upstream.example.com"),
      "ENOTFOUND",
    ],
    [
      "an upstream that never answers",
      new undiciErrors.HeadersTimeoutError(),
      "UND_ERR_HEADERS_TIMEOUT",
    ],
  ])(
    "%s is a retryable 503, not a server error",
    async (_, failure, errorCode) => {
      const { response, error } = await requestThroughPassthrough(failure);

      expect(response.statusCode, response.body).toBe(503);
      expect(response.json()).toEqual({
        error: {
          message: `Could not connect to an upstream service (${errorCode}). Check the service URL and network access, then retry.`,
          type: "api_service_unavailable_error",
        },
      });
      expect(classifyErrorForTracking(error)).toEqual({ report: false });
    },
  );

  test("a failure that is not a network one stays a reported server error", async () => {
    const { response, error } = await requestThroughPassthrough(
      new undiciErrors.InvalidArgumentError("invalid connection header"),
    );

    expect(response.statusCode).toBe(500);
    expect(classifyErrorForTracking(error).report).toBe(true);
  });

  /**
   * Sends a request through a proxy registered the way the passthrough routes
   * register theirs, whose upstream request fails with `failure`. The proxy
   * plugin and the error handler are real; only the network is faked.
   */
  async function requestThroughPassthrough(failure: Error) {
    const network = new MockAgent();
    network.disableNetConnect();
    network
      .get(UPSTREAM)
      .intercept({ path: "/search", method: "GET" })
      .replyWithError(failure);
    closers.push(() => network.close());

    const app = createFastifyInstance();
    let error: unknown;
    app.addHook("onError", async (_request, _reply, raised) => {
      error = raised;
    });
    await app.register(fastifyHttpProxy, {
      upstream: UPSTREAM,
      prefix: "/passthrough",
      rewritePrefix: "",
      undici: network,
    });
    closers.push(() => app.close());

    const response = await app.inject({
      method: "GET",
      url: "/passthrough/search",
    });
    return { response, error };
  }
});

// === Internal helpers ===

/** A failed syscall as Node raises it: `<syscall> <code>` and the same fields. */
function socketError(syscall: string, code: string, target = ""): Error {
  return Object.assign(new Error(`${syscall} ${code}${target}`), {
    code,
    syscall,
  });
}
