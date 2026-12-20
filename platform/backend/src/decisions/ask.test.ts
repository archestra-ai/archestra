import { afterEach, describe, expect, test } from "vitest";
import {
  type FakeDecisionReply,
  startFakeDecisionServer,
} from "@/test/fake-decision-server";
import { askDecisionQuestions } from "./ask";
import type { DecisionProvider } from "./providers";

const QUESTIONS = {
  friction: {
    type: "noul",
    instructions: "Did the user have to correct the agent?",
  },
  quality: {
    type: "score",
    instructions: "How reusable is this lesson?",
    criteria: ["Not reusable.", "Somewhat reusable.", "Broadly reusable."],
  },
} as const;

const STATE = { transcript: "user: no, run the tests first" };

// Answers in each wire's shape, as the providers answer them.
const SYSTEM_ONE_ANSWER = {
  model: "jev-1.16.0",
  answers: {
    friction: { type: "noul", noul: 0.8 },
    quality: {
      type: "score",
      score: 1.1,
      probabilities: { "0": 0.2, "1": 0.5, "2": 0.3 },
    },
  },
  usage: { input_tokens: 120, output_tokens: 0, cost: 0.000005 },
};
const OPENAI_ANSWER = {
  model: "gpt-6-luna",
  answers: [
    { type: "predicate", name: "friction", probability: 0.8 },
    {
      type: "score",
      name: "quality",
      probabilities: [
        { label: "0", probability: 0.2 },
        { label: "1", probability: 0.5 },
        { label: "2", probability: 0.3 },
      ],
    },
  ],
  usage: { input_tokens: 120, output_tokens: 0 },
};
const GEMINI_ANSWER = {
  answers: SYSTEM_ONE_ANSWER.answers,
  usage: { total_input_tokens: 120, total_output_tokens: 0 },
};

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
  extra?: { timeoutMs?: number; signal?: AbortSignal },
) {
  return askDecisionQuestions({
    caller: "dreamer",
    provider,
    model: "test-model",
    apiKey: "k",
    baseUrl,
    state: STATE,
    questions: QUESTIONS,
    timeoutMs: extra?.timeoutMs ?? 5_000,
    signal: extra?.signal,
  });
}

describe("askDecisionQuestions", () => {
  test.each([
    {
      provider: "jev" as const,
      base: "/v1/systemone",
      path: "/v1/systemone",
      answer: SYSTEM_ONE_ANSWER,
      request: { model: "test-model", state: STATE, questions: QUESTIONS },
    },
    {
      provider: "openai" as const,
      base: "/v1",
      path: "/v1/decisions",
      answer: OPENAI_ANSWER,
      request: {
        model: "test-model",
        input: [
          { role: "user", content: [{ type: "input_json", data: STATE }] },
        ],
        questions: [
          {
            type: "predicate",
            name: "friction",
            instructions: QUESTIONS.friction.instructions,
          },
          {
            type: "score",
            name: "quality",
            instructions: QUESTIONS.quality.instructions,
            levels: QUESTIONS.quality.criteria.map((description, level) => ({
              label: String(level),
              description,
            })),
          },
        ],
      },
    },
    {
      provider: "gemini" as const,
      base: "/v1beta",
      path: "/v1beta/decisions",
      answer: GEMINI_ANSWER,
      request: {
        model: "test-model",
        input: JSON.stringify(STATE),
        questions: QUESTIONS,
      },
    },
  ])(
    "$provider: asks in its wire format and answers typed probabilities",
    async ({ provider, base, path, answer, request }) => {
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
      expect(result.value.friction).toEqual({ type: "noul", probability: 0.8 });
      expect(result.value.quality.type).toBe("score");
      expect(result.value.quality.distribution).toHaveLength(3);
      result.value.quality.distribution.forEach((p, level) => {
        expect(p).toBeCloseTo([0.2, 0.5, 0.3][level]);
      });
      expect(result.usage).toEqual({ inputTokens: 120, outputTokens: 0 });
      expect(result.latencyMs).toBeGreaterThanOrEqual(0);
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

  test.each([
    {
      name: "a missing score level",
      answers: {
        ...SYSTEM_ONE_ANSWER.answers,
        quality: { type: "score", probabilities: { "0": 0.5, "1": 0.5 } },
      },
    },
    {
      name: "a missing question",
      answers: { friction: SYSTEM_ONE_ANSWER.answers.friction },
    },
    {
      name: "a probability out of range",
      answers: {
        ...SYSTEM_ONE_ANSWER.answers,
        friction: { type: "noul", noul: 1.5 },
      },
    },
    {
      name: "a refusal",
      answers: {
        ...SYSTEM_ONE_ANSWER.answers,
        friction: { type: "refusal", refusal: "no" },
      },
    },
  ])("fails as invalid_response on $name", async ({ answers }) => {
    const server = await serve(() => ({
      kind: "json",
      status: 200,
      body: { answers },
    }));

    const result = await ask("jev", server.origin);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failure.reason).toBe("invalid_response");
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
