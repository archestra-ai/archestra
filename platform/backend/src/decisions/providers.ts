/**
 * The providers whose decision models can score sessions, and how each one is
 * asked. A decision model answers typed questions about a piece of state with
 * probabilities instead of generating text. Three wire formats exist:
 *
 * - System One (TypeSafe's format): Jev at TypeSafe, any decision model at
 *   OpenRouter's `/api/v1/decisions`, and Microsoft-Decision on Azure Foundry take `{model, state, questions}` and
 *   answer `{answers: {<name>: ...}}` unchanged.
 * - Gemini: the same questions and answers, but the state goes in `input`.
 * - OpenAI: questions and answers are arrays of named items, yes/no questions
 *   are `predicate`s and score levels are `{label, description}` objects.
 *
 * Questions stay in the System One format; requests and answers are
 * translated at this edge, so a reading means the same thing on every
 * provider.
 */
import type { JevModelId, SupportedProvider } from "@archestra/shared";
import { isAzureOpenAiEntraIdEnabled } from "@/clients/azure-openai-credentials";
import {
  buildAzureDecisionsUrl,
  normalizeAzureApiKey,
} from "@/clients/azure-url";
import config from "@/config";
import type { DecisionQuestions, DecisionState } from "./questions";

export const DECISION_PROVIDERS = [
  "jev",
  "openrouter",
  "azure",
  "openai",
  "gemini",
] as const satisfies ReadonlyArray<SupportedProvider>;
export type DecisionProvider = (typeof DECISION_PROVIDERS)[number];

/** The provider a router's decision key-less setting asks: its organization's primary key. */
export const DEFAULT_DECISION_PROVIDER: DecisionProvider = "jev";

export function isDecisionProvider(
  provider: string,
): provider is DecisionProvider {
  return (DECISION_PROVIDERS as readonly string[]).includes(provider);
}

/**
 * Whether `provider` asks without a key when its key holds none: Azure Foundry
 * with the deployment's Microsoft Entra ID workload identity.
 */
export function isKeylessDecisionProvider(provider: DecisionProvider): boolean {
  return provider === "azure" && isAzureOpenAiEntraIdEnabled();
}

export type DecisionWire = "system-one" | "gemini" | "openai";

export interface DecisionEndpoint {
  url: string;
  wire: DecisionWire;
  headers: Record<string, string>;
  /** Published USD per million input tokens for `model` here, when the answer reports no cost; output is free everywhere. */
  inputPricePerMillion: number | null;
}

/**
 * Where and how `provider` is asked with a key: the key's own endpoint when it
 * has one, else the provider's configured one. With `entraId`, `apiKey` is a
 * Microsoft Entra ID token instead of an Azure key.
 */
export function decisionEndpoint(params: {
  provider: DecisionProvider;
  apiKey: string;
  entraId?: boolean;
  baseUrl: string | null;
  model: string;
}): DecisionEndpoint {
  const { provider, apiKey, model } = params;
  const bearer = { authorization: `Bearer ${apiKey}` };
  switch (provider) {
    case "jev": {
      // A Jev key stores the whole decisions URL: TypeSafe and OpenRouter
      // serve the format at different paths.
      const url = params.baseUrl ?? config.llm.jev.baseUrl;
      return {
        url,
        wire: "system-one",
        headers: bearer,
        // https://help.typesafe.ai/articles/5187202169-how-much-does-jev-cost
        inputPricePerMillion:
          url === TYPESAFE_ENDPOINT && isListPricedJevModel(model)
            ? 0.042
            : null,
      };
    }
    case "openrouter":
      return {
        // https://openrouter.ai/api and https://openrouter.ai/api/v1 (a key's
        // base) both -> https://openrouter.ai/api/v1/decisions
        url: `${trimSlash(params.baseUrl ?? config.llm.openrouter.baseUrl).replace(/\/v1$/, "")}/v1/decisions`,
        wire: "system-one",
        headers: bearer,
        // OpenRouter reports the cost of each answer.
        inputPricePerMillion: null,
      };
    case "azure":
      // Foundry serves Microsoft's decision models on the resource itself,
      // whatever deployment path the key's chat base URL names.
      return {
        url: buildAzureDecisionsUrl(params.baseUrl ?? config.llm.azure.baseUrl),
        wire: "system-one",
        // https://learn.microsoft.com/azure/foundry/foundry-models/how-to/use-foundry-models-microsoft-decision#call-the-decision-api
        headers: params.entraId
          ? bearer
          : { "api-key": normalizeAzureApiKey(apiKey) ?? apiKey },
        // The rate depends on the deployment's SKU and region.
        inputPricePerMillion: null,
      };
    case "openai": {
      const url = `${trimSlash(params.baseUrl ?? config.llm.openai.baseUrl)}/decisions`;
      return {
        url,
        wire: "openai",
        headers: bearer,
        // https://developers.openai.com/api/docs/guides/decisions
        inputPricePerMillion: url === `${OPENAI_API}/decisions` ? 0.1 : null,
      };
    }
    case "gemini": {
      const base = trimSlash(params.baseUrl ?? config.llm.gemini.baseUrl);
      const url = `${/\/v1(beta)?$/.test(base) ? base.replace(/\/v1$/, "/v1beta") : `${base}/v1beta`}/decisions`;
      return {
        url,
        wire: "gemini",
        headers: { "x-goog-api-key": apiKey },
        // https://aistudio.google.com/docs/decisions-api
        inputPricePerMillion: url.startsWith(GEMINI_API) ? 0.1 : null,
      };
    }
  }
}

/** The request body a provider takes for the spec's questions about `state`. */
export function decisionRequestBody(params: {
  wire: DecisionWire;
  model: string;
  state: DecisionState;
  questions: DecisionQuestions;
}): Record<string, unknown> {
  const { wire, model, state, questions } = params;
  switch (wire) {
    case "system-one":
      return { model, state, questions };
    case "gemini":
      // Gemini takes the state as text; the same JSON the others read.
      return { model, input: JSON.stringify(state), questions };
    case "openai":
      return {
        model,
        input: [
          { role: "user", content: [{ type: "input_json", data: state }] },
        ],
        questions: Object.entries(questions).map(([name, question]) =>
          question.type === "score"
            ? {
                type: "score",
                name,
                instructions: question.instructions,
                levels: question.criteria.map((description, level) => ({
                  label: String(level),
                  description,
                })),
              }
            : { type: "predicate", name, instructions: question.instructions },
        ),
      };
  }
}

/**
 * A provider's answer in the System One shape the scorer parses: answers keyed
 * by question name, yes/no as `noul`, score levels keyed by index, and usage
 * as `input_tokens`/`output_tokens`. Anything unrecognised is passed through
 * for the scorer's schema to reject.
 */
export function normalizeDecisionResponse(
  wire: DecisionWire,
  body: unknown,
): unknown {
  if (!isRecord(body)) return body;
  const usage = isRecord(body.usage) ? body.usage : undefined;
  switch (wire) {
    case "system-one":
      return body;
    case "gemini":
      return {
        ...body,
        usage: usage && {
          ...usage,
          input_tokens: usage.input_tokens ?? usage.total_input_tokens,
          output_tokens: usage.output_tokens ?? usage.total_output_tokens,
        },
      };
    case "openai": {
      if (!Array.isArray(body.answers)) return body;
      const answers: Record<string, unknown> = {};
      for (const answer of body.answers) {
        if (!isRecord(answer) || typeof answer.name !== "string") continue;
        // Two answers to one question contradict each other: the list is
        // passed through as it came, for the scorer's schema to reject.
        if (Object.hasOwn(answers, answer.name)) return body;
        answers[answer.name] = openAiAnswer(answer);
      }
      return { ...body, answers };
    }
  }
}

// === Internal ===

const TYPESAFE_ENDPOINT = "https://api.typesafe.ai/v1/systemone";
const OPENAI_API = "https://api.openai.com/v1";
const GEMINI_API = "https://generativelanguage.googleapis.com/";

function openAiAnswer(answer: Record<string, unknown>): unknown {
  if (answer.type === "predicate") {
    return { ...answer, type: "noul", noul: answer.probability };
  }
  if (answer.type === "score" && Array.isArray(answer.probabilities)) {
    const probabilities: Record<string, unknown> = {};
    for (const level of answer.probabilities) {
      if (isRecord(level) && typeof level.label === "string") {
        // As a repeated question: left as a list, which no score parses.
        if (Object.hasOwn(probabilities, level.label)) return answer;
        probabilities[level.label] = level.probability;
      }
    }
    return { ...answer, probabilities };
  }
  return answer;
}

/** Jev models TypeSafe bills at its standard input rate; a new version is added once its rate is checked. */
const LIST_PRICED_JEV_MODELS: ReadonlySet<string> = new Set<JevModelId>([
  "jev-1.13.0",
  "jev-1.16.0",
]);

function isListPricedJevModel(model: string): boolean {
  return LIST_PRICED_JEV_MODELS.has(model);
}

function trimSlash(url: string): string {
  return url.replace(/\/+$/, "");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
