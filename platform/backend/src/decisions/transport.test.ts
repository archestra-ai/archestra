import { afterEach, describe, expect, test } from "vitest";
import {
  type FakeDecisionReply,
  startFakeDecisionServer,
} from "@/test/fake-decision-server";
import type { DecisionCaller } from "./circuit-breaker";
import { decisionEndpoint } from "./providers";
import { callDecisionModel, decisionCostUsd } from "./transport";

const TYPESAFE_ENDPOINT = "https://api.typesafe.ai/v1/systemone";

describe("decisionCostUsd", () => {
  test.each(["jev-1.13.0", "jev-1.16.0"])(
    "%s on TypeSafe's endpoint falls back to $0.042 per million input tokens",
    (model) => {
      const { url, inputPricePerMillion } = decisionEndpoint({
        provider: "jev",
        apiKey: "k",
        baseUrl: null,
        model,
      });

      expect(url).toBe(TYPESAFE_ENDPOINT);
      expect(
        decisionCostUsd({ input_tokens: 1_000_000 }, inputPricePerMillion),
      ).toBeCloseTo(0.042, 10);
    },
  );

  test.each(["jev-1.13.0", "jev-1.16.0"])(
    "%s: a reported cost wins over the published rate, even 0",
    (model) => {
      const { inputPricePerMillion } = decisionEndpoint({
        provider: "jev",
        apiKey: "k",
        baseUrl: null,
        model,
      });

      expect(
        decisionCostUsd(
          { input_tokens: 1_000_000, cost: 0 },
          inputPricePerMillion,
        ),
      ).toBe(0);
      expect(
        decisionCostUsd(
          { input_tokens: 1_000_000, cost: 0.5 },
          inputPricePerMillion,
        ),
      ).toBe(0.5);
    },
  );

  test("a Jev model without a checked rate, or a custom endpoint, has no fallback", () => {
    const unpriced = decisionEndpoint({
      provider: "jev",
      apiKey: "k",
      baseUrl: null,
      model: "jev-1.14.0",
    });
    const custom = decisionEndpoint({
      provider: "jev",
      apiKey: "k",
      baseUrl: "https://openrouter.ai/api/alpha/decisions",
      model: "jev-1.16.0",
    });

    expect(unpriced.inputPricePerMillion).toBeNull();
    expect(custom.inputPricePerMillion).toBeNull();
    expect(decisionCostUsd({ input_tokens: 1_000 }, null)).toBeNull();
    expect(decisionCostUsd(undefined, 0.042)).toBeNull();
  });
});

describe("callDecisionModel", () => {
  let close: (() => Promise<void>) | null = null;
  afterEach(async () => {
    await close?.();
    close = null;
  });

  async function serve(reply: () => FakeDecisionReply) {
    const server = await startFakeDecisionServer(reply);
    close = server.close;
    return server;
  }

  function call(caller: DecisionCaller, origin: string) {
    return callDecisionModel({
      provider: "jev",
      model: "jev-1.16.0",
      credential: { kind: "api_key", apiKey: "k" },
      baseUrl: origin,
      questions: { yes: { type: "noul", instructions: "Is it?" } },
      state: () => ({ text: "x" }),
      parseAnswers: (answers) => ({ ok: true, value: answers }),
      timeoutMs: 5_000,
      // The same scope for both callers: only the caller tells them apart.
      breaker: { caller, scope: "key:shared" },
    });
  }

  test("reports the provider's cost, even 0, over no published rate", async () => {
    const server = await serve(() => ({
      kind: "json",
      status: 200,
      body: {
        model: "jev-1.16.0",
        answers: { yes: { type: "noul", noul: 0.5 } },
        usage: { input_tokens: 10, output_tokens: 0, cost: 0 },
      },
    }));

    const result = await call("nocturne", server.origin);

    expect(result).toMatchObject({
      ok: true,
      answeredModel: "jev-1.16.0",
      usage: { inputTokens: 10, outputTokens: 0 },
      costUsd: 0,
    });
  });

  test("a caller's open circuit never fails another caller's calls to the same endpoint and key", async () => {
    let failing = true;
    const server = await serve(() =>
      failing
        ? { kind: "json", status: 503, body: {} }
        : {
            kind: "json",
            status: 200,
            body: { answers: { yes: { type: "noul", noul: 0.5 } } },
          },
    );

    for (let attempt = 0; attempt < 3; attempt++) {
      expect(await call("nocturne", server.origin)).toMatchObject({
        ok: false,
        failure: { reason: "http", status: 503 },
      });
    }
    const asked = server.requests.length;
    expect(await call("nocturne", server.origin)).toMatchObject({
      ok: false,
      failure: { reason: "circuit_open" },
    });
    expect(server.requests).toHaveLength(asked);

    failing = false;
    expect(await call("auto-routing", server.origin)).toMatchObject({
      ok: true,
    });
    // Nocturne's circuit stays open: the other caller's success is not its probe.
    expect(await call("nocturne", server.origin)).toMatchObject({
      ok: false,
      failure: { reason: "circuit_open" },
    });
  });

  test("a cancelled call does not count against the circuit", async () => {
    let controller = new AbortController();
    // Cancel once the request has reached the endpoint.
    const server = await serve(() => {
      controller.abort();
      return { kind: "hang" };
    });
    const ask = (signal: AbortSignal) =>
      callDecisionModel({
        provider: "jev",
        model: "jev-1.16.0",
        credential: { kind: "api_key", apiKey: "k" },
        baseUrl: server.origin,
        questions: { yes: { type: "noul", instructions: "Is it?" } },
        state: () => ({ text: "x" }),
        parseAnswers: (answers) => ({ ok: true, value: answers }),
        timeoutMs: 5_000,
        signal,
        breaker: { caller: "nocturne", scope: "key:cancel" },
      });

    for (let attempt = 0; attempt < 4; attempt++) {
      controller = new AbortController();
      expect(await ask(controller.signal)).toMatchObject({
        ok: false,
        failure: { reason: "aborted" },
      });
    }
    expect(server.requests).toHaveLength(4);
  });
});
