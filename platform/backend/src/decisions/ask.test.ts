import { readFileSync } from "node:fs";
import { afterEach, describe, expect, test } from "vitest";
import {
  type FakeDecisionReply,
  startFakeDecisionServer,
} from "@/test/fake-decision-server";
import { askDecisionQuestions } from "./ask";
import type { DecisionProvider } from "./providers";
import type { NoulQuestion, ScoreQuestion } from "./questions";

/**
 * Requests and answers in each wire's shape, shared with the local app's
 * decision client (`archestra-rs/dreamer-local`), so both speak one format.
 */
const WIRE: {
  questions: { friction: NoulQuestion; quality: ScoreQuestion };
  state: { transcript: string };
  expected: {
    friction: number;
    quality: number[];
    usage: { inputTokens: number; outputTokens: number };
  };
  wires: Array<{
    provider: DecisionProvider;
    base: string;
    path: string;
    request: unknown;
    answer: Record<string, unknown>;
    costUsd: number | null;
  }>;
  malformed: Array<{ name: string; answers: Record<string, unknown> }>;
  /** A failed status as the provider sends it, and the detail kept of it. */
  errors: Array<{
    name: string;
    status: number;
    key?: string;
    body?: unknown;
    text?: string;
    detail: string | null;
  }>;
} = JSON.parse(
  readFileSync(
    new URL(
      "../../../archestra-rs/dreamer-local/tests/fixtures/decisions/wire.json",
      import.meta.url,
    ),
    "utf8",
  ),
);

const QUESTIONS = WIRE.questions;
const STATE = WIRE.state;
const SYSTEM_ONE_ANSWER = wireOf("jev").answer as {
  answers: Record<string, unknown>;
};

function wireOf(provider: DecisionProvider) {
  const found = WIRE.wires.find((wire) => wire.provider === provider);
  if (!found) throw new Error(`no ${provider} wire in the fixture`);
  return found;
}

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

function ask(
  provider: DecisionProvider,
  baseUrl: string,
  extra?: { timeoutMs?: number; signal?: AbortSignal; apiKey?: string },
) {
  return askDecisionQuestions({
    caller: "dreamer",
    provider,
    model: "test-model",
    apiKey: extra?.apiKey ?? "k",
    baseUrl,
    state: STATE,
    questions: QUESTIONS,
    timeoutMs: extra?.timeoutMs ?? 5_000,
    signal: extra?.signal,
  });
}

describe("askDecisionQuestions", () => {
  test.each(WIRE.wires)(
    "$provider: asks in its wire format and answers typed probabilities",
    async ({ provider, base, path, answer, request, costUsd }) => {
      const server = await serve(() => ({
        kind: "json",
        status: 200,
        body: answer,
      }));

      const result = await ask(provider, `${server.origin}${base}`);

      expect(server.requests).toHaveLength(1);
      expect(server.requests[0].path).toBe(path);
      expect(server.requests[0].body).toEqual(request);
      if (!result.ok) throw new Error(result.failure.reason);
      expect(result.value.friction).toEqual({
        type: "noul",
        probability: WIRE.expected.friction,
      });
      expect(result.value.quality.type).toBe("score");
      expect(result.value.quality.distribution).toHaveLength(3);
      result.value.quality.distribution.forEach((p, level) => {
        expect(p).toBeCloseTo(WIRE.expected.quality[level]);
      });
      expect(result.usage).toEqual(WIRE.expected.usage);
      expect(result.costUsd).toBe(costUsd);
      expect(result.latencyMs).toBeGreaterThanOrEqual(0);
    },
  );

  test.each(WIRE.errors)(
    "keeps the provider's message, sanitized, on $name",
    async ({ status, key, body, text, detail }) => {
      const server = await serve(() =>
        text === undefined
          ? { kind: "json", status, body }
          : { kind: "raw", status, text },
      );

      const result = await ask("openrouter", server.origin, { apiKey: key });

      if (result.ok) throw new Error("answered");
      expect(result.failure).toMatchObject({ reason: "http", status });
      expect(
        result.failure.reason === "http" ? result.failure.detail : undefined,
      ).toBe(detail ?? undefined);
    },
  );

  test("normalizes a rounded score distribution to sum to 1", async () => {
    const server = await serve(() => ({
      kind: "json",
      status: 200,
      body: {
        ...SYSTEM_ONE_ANSWER,
        answers: {
          ...SYSTEM_ONE_ANSWER.answers,
          quality: {
            type: "score",
            probabilities: { "0": 0.2, "1": 0.5, "2": 0.305 },
          },
        },
      },
    }));

    const result = await ask("jev", server.origin);

    if (!result.ok) throw new Error(result.failure.reason);
    const sum = result.value.quality.distribution.reduce((a, b) => a + b, 0);
    expect(sum).toBeCloseTo(1, 10);
  });

  test.each(WIRE.malformed)(
    "fails as invalid_response on $name",
    async ({ answers }) => {
      const server = await serve(() => ({
        kind: "json",
        status: 200,
        body: { answers },
      }));

      const result = await ask("jev", server.origin);

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.failure.reason).toBe("invalid_response");
    },
  );

  test("fails as invalid_response on an OpenRouter refusal", async () => {
    const refusal = WIRE.malformed.find(({ name }) => name === "a refusal");
    const server = await serve(() => ({
      kind: "json",
      status: 200,
      body: { ...wireOf("openrouter").answer, answers: refusal?.answers },
    }));

    const result = await ask("openrouter", `${server.origin}/api/v1`);

    expect(server.requests[0].path).toBe("/api/v1/decisions");
    expect(result).toMatchObject({
      ok: false,
      failure: { reason: "invalid_response" },
    });
  });

  test.each([
    {
      name: "an extra level",
      probabilities: { "0": 0.2, "1": 0.5, "2": 0.3, "3": 0 },
    },
    {
      name: "a sum just under the tolerance",
      probabilities: { "0": 0.33, "1": 0.33, "2": 0.32 },
    },
    {
      name: "a sum just over the tolerance",
      probabilities: { "0": 0.34, "1": 0.34, "2": 0.34 },
    },
  ])("refuses a score with $name", async ({ probabilities }) => {
    const server = await serve(() => ({
      kind: "json",
      status: 200,
      body: {
        answers: {
          ...SYSTEM_ONE_ANSWER.answers,
          quality: { type: "score", probabilities },
        },
      },
    }));

    const result = await ask("jev", server.origin);

    expect(result).toMatchObject({
      ok: false,
      failure: { reason: "invalid_response" },
    });
  });

  test.each([
    { name: "0.99", probabilities: { "0": 0.33, "1": 0.33, "2": 0.33 } },
    { name: "1.01", probabilities: { "0": 0.34, "1": 0.34, "2": 0.33 } },
  ])(
    "takes a score summing to exactly $name, the tolerance's edge",
    async ({ probabilities }) => {
      const server = await serve(() => ({
        kind: "json",
        status: 200,
        body: {
          answers: {
            ...SYSTEM_ONE_ANSWER.answers,
            quality: { type: "score", probabilities },
          },
        },
      }));

      const result = await ask("jev", server.origin);

      if (!result.ok) throw new Error(result.failure.reason);
      const sum = result.value.quality.distribution.reduce((a, b) => a + b, 0);
      expect(sum).toBeCloseTo(1, 10);
    },
  );

  test("refuses an OpenAI answer list that answers one question twice", async () => {
    const answer = wireOf("openai").answer as { answers: unknown[] };
    const server = await serve(() => ({
      kind: "json",
      status: 200,
      body: {
        ...answer,
        answers: [
          ...answer.answers,
          { type: "predicate", name: "friction", probability: 0.1 },
        ],
      },
    }));

    const result = await ask(
      "openai",
      `${server.origin}${wireOf("openai").base}`,
    );

    expect(result).toMatchObject({
      ok: false,
      failure: { reason: "invalid_response" },
    });
  });

  test("refuses an OpenAI score that lists one level twice", async () => {
    const server = await serve(() => ({
      kind: "json",
      status: 200,
      body: {
        answers: [
          { type: "predicate", name: "friction", probability: 0.8 },
          {
            type: "score",
            name: "quality",
            probabilities: [
              { label: "0", probability: 0.9 },
              { label: "0", probability: 0.2 },
              { label: "1", probability: 0.5 },
              { label: "2", probability: 0.3 },
            ],
          },
        ],
      },
    }));

    const result = await ask(
      "openai",
      `${server.origin}${wireOf("openai").base}`,
    );

    expect(result).toMatchObject({
      ok: false,
      failure: { reason: "invalid_response" },
    });
  });

  test("returns HTTP failures with their status and Retry-After instead of throwing", async () => {
    const server = await serve(() => ({
      kind: "json",
      status: 429,
      body: { error: "slow down" },
      headers: { "retry-after": "2" },
    }));

    const result = await ask("jev", server.origin);

    expect(result).toMatchObject({
      ok: false,
      failure: { reason: "http", status: 429, retryAfterMs: 2_000 },
    });
  });

  test("fails as invalid_response on a non-JSON answer", async () => {
    const server = await serve(() => ({
      kind: "raw",
      status: 200,
      text: "<html>",
    }));

    const result = await ask("jev", server.origin);

    expect(result).toMatchObject({
      ok: false,
      failure: { reason: "invalid_response" },
    });
  });

  test("fails as timeout when the model does not answer in time", async () => {
    const server = await serve(() => ({ kind: "hang" }));

    const result = await ask("jev", server.origin, { timeoutMs: 50 });

    expect(result).toMatchObject({ ok: false, failure: { reason: "timeout" } });
  });

  test("fails as aborted when the caller cancels", async () => {
    const server = await serve(() => ({ kind: "hang" }));
    const controller = new AbortController();

    const pending = ask("jev", server.origin, { signal: controller.signal });
    setTimeout(() => controller.abort(), 20);

    expect(await pending).toMatchObject({
      ok: false,
      failure: { reason: "aborted" },
    });
  });

  test("an already-cancelled call asks nothing", async () => {
    const server = await serve(() => ({
      kind: "json",
      status: 200,
      body: SYSTEM_ONE_ANSWER,
    }));

    const result = await ask("jev", server.origin, {
      signal: AbortSignal.abort(),
    });

    expect(result).toMatchObject({ ok: false, failure: { reason: "aborted" } });
    expect(server.requests).toHaveLength(0);
  });

  test("fails without asking when the endpoint URL carries credentials", async () => {
    const result = await ask("jev", "http://user:pass@127.0.0.1:1/");

    expect(result).toMatchObject({ ok: false, failure: { reason: "http" } });
  });
});
