import { describe, expect, test } from "vitest";
import { JEV_SESSION_SPEC } from "@/auto-routing/signals/spec";
import {
  decisionEndpoint,
  decisionRequestBody,
  normalizeDecisionResponse,
} from "./providers";

const STATE = { prompt: "Refactor the billing module", tools: "bash\nedit" };

describe("decisionEndpoint", () => {
  test.each([
    {
      provider: "jev" as const,
      baseUrl: null,
      model: "jev-1.13.0",
      url: "https://api.typesafe.ai/v1/systemone",
      header: ["authorization", "Bearer k"],
      price: 0.042,
    },
    {
      provider: "openrouter" as const,
      baseUrl: null,
      model: "typesafe/jev-1.14",
      url: "https://openrouter.ai/api/v1/decisions",
      header: ["authorization", "Bearer k"],
      price: null,
    },
    {
      provider: "openrouter" as const,
      baseUrl: "https://eu.openrouter.ai/api/v1/",
      model: "openai/gpt-6-luna-decisions",
      url: "https://eu.openrouter.ai/api/v1/decisions",
      header: ["authorization", "Bearer k"],
      price: null,
    },
    {
      provider: "openrouter" as const,
      baseUrl: "https://openrouter.ai/api",
      model: "openai/gpt-6-luna-decisions",
      url: "https://openrouter.ai/api/v1/decisions",
      header: ["authorization", "Bearer k"],
      price: null,
    },
    {
      provider: "azure" as const,
      baseUrl: "https://res.cognitiveservices.azure.com/openai/v1",
      model: "decision-1-1",
      url: "https://res.cognitiveservices.azure.com/providers/microsoft/v1/systemone",
      header: ["api-key", "k"],
      price: null,
    },
    {
      provider: "openai" as const,
      baseUrl: null,
      model: "gpt-6-luna",
      url: "https://api.openai.com/v1/decisions",
      header: ["authorization", "Bearer k"],
      price: 0.1,
    },
    {
      provider: "gemini" as const,
      baseUrl: null,
      model: "gemini-decision-1",
      url: "https://generativelanguage.googleapis.com/v1beta/decisions",
      header: ["x-goog-api-key", "k"],
      price: 0.1,
    },
  ])(
    "$provider asks $url",
    ({ provider, baseUrl, model, url, header, price }) => {
      const endpoint = decisionEndpoint({
        provider,
        apiKey: "k",
        baseUrl,
        model,
      });
      expect(endpoint.url).toBe(url);
      expect(endpoint.headers[header[0]]).toBe(header[1]);
      expect(endpoint.inputPricePerMillion).toBe(price);
    },
  );

  test("Azure asks with a Microsoft Entra ID token instead of a key", () => {
    const endpoint = decisionEndpoint({
      provider: "azure",
      apiKey: "entra-token",
      entraId: true,
      baseUrl: "https://res.cognitiveservices.azure.com/openai/v1",
      model: "Microsoft-Decision-1.1",
    });
    expect(endpoint.headers).toEqual({ authorization: "Bearer entra-token" });
  });

  test("a custom endpoint gets no published rate", () => {
    expect(
      decisionEndpoint({
        provider: "openai",
        apiKey: "k",
        baseUrl: "https://proxy.example.com/v1/",
        model: "gpt-6-luna",
      }),
    ).toMatchObject({
      url: "https://proxy.example.com/v1/decisions",
      inputPricePerMillion: null,
    });
  });

  test("a Gemini base URL with a version keeps one v1beta", () => {
    for (const baseUrl of [
      "https://generativelanguage.googleapis.com/v1beta",
      "https://generativelanguage.googleapis.com/v1",
    ]) {
      expect(
        decisionEndpoint({
          provider: "gemini",
          apiKey: "k",
          baseUrl,
          model: "gemini-decision-1",
        }).url,
      ).toBe("https://generativelanguage.googleapis.com/v1beta/decisions");
    }
  });
});

describe("decisionRequestBody", () => {
  const questions = JEV_SESSION_SPEC.questions;

  test("System One takes the spec as is", () => {
    expect(
      decisionRequestBody({
        wire: "system-one",
        model: "m",
        state: STATE,
        questions,
      }),
    ).toEqual({ model: "m", state: STATE, questions });
  });

  test("Gemini takes the state as JSON text in input", () => {
    expect(
      decisionRequestBody({
        wire: "gemini",
        model: "m",
        state: STATE,
        questions,
      }),
    ).toEqual({ model: "m", input: JSON.stringify(STATE), questions });
  });

  test("OpenAI takes named predicate and score questions over JSON input", () => {
    const body = decisionRequestBody({
      wire: "openai",
      model: "gpt-6-luna",
      state: STATE,
      questions,
    });
    expect(body.input).toEqual([
      { role: "user", content: [{ type: "input_json", data: STATE }] },
    ]);
    expect(body.questions).toEqual([
      {
        type: "score",
        name: "tier_needed",
        instructions: questions.tier_needed.instructions,
        levels: questions.tier_needed.criteria.map((description, level) => ({
          label: String(level),
          description,
        })),
      },
      {
        type: "predicate",
        name: "long_context",
        instructions: questions.long_context.instructions,
      },
    ]);
  });
});

describe("normalizeDecisionResponse", () => {
  test("maps OpenAI's answer list onto named System One answers", () => {
    // Shape answered by gpt-6-luna at /openai/v1/decisions.
    const body = {
      model: "gpt-6-luna",
      answers: [
        {
          type: "score",
          name: "tier_needed",
          score: 1.02,
          probabilities: [
            { value: 0, label: "0", probability: 0.09 },
            { value: 1, label: "1", probability: 0.8 },
            { value: 2, label: "2", probability: 0.11 },
          ],
          confidence: 0.7,
        },
        { type: "predicate", name: "long_context", probability: 0.25 },
      ],
      usage: { input_tokens: 345, output_tokens: 0, total_tokens: 345 },
    };
    expect(normalizeDecisionResponse("openai", body)).toMatchObject({
      answers: {
        tier_needed: {
          type: "score",
          probabilities: { "0": 0.09, "1": 0.8, "2": 0.11 },
        },
        long_context: { type: "noul", noul: 0.25 },
      },
      usage: { input_tokens: 345, output_tokens: 0 },
    });
  });

  test("reads Gemini's total token counts as usage", () => {
    // Shape answered by gemini-decision-1 at /v1beta/decisions.
    const body = {
      answers: {
        long_context: { type: "noul", noul: 0.77, confidence: 0.77 },
        tier_needed: {
          type: "score",
          score: 1.34,
          probabilities: { "0": 0.09, "1": 0.47, "2": 0.44 },
        },
      },
      usage: { total_input_tokens: 305, total_output_tokens: 0 },
    };
    expect(normalizeDecisionResponse("gemini", body)).toMatchObject({
      answers: body.answers,
      usage: { input_tokens: 305, output_tokens: 0 },
    });
  });

  test("passes a refusal through for the scorer to reject", () => {
    const body = {
      answers: [{ type: "refusal", name: "tier_needed", refusal: "no" }],
    };
    expect(normalizeDecisionResponse("openai", body)).toEqual({
      answers: {
        tier_needed: { type: "refusal", name: "tier_needed", refusal: "no" },
      },
    });
  });
});
