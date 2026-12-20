import { z } from "zod";
import config from "@/config";
import {
  DEFAULT_DECISION_PROVIDER,
  type DecisionProvider,
  isDecisionProvider,
  isKeylessDecisionProvider,
} from "@/decisions/providers";
import {
  type AnswersParse,
  callDecisionModel,
  type DecisionCredential,
  type DecisionFailure,
} from "@/decisions/transport";
import LlmProviderApiKeyModel from "@/models/llm-provider-api-key";
import { ApiError } from "@/types";
import type { AutoRoutingScorerState } from "@/types/auto-routing-api";
import { resolveProviderApiKey } from "@/utils/llm-api-key-resolution";
import { JEV_SESSION_SPEC, type JevSessionSpec } from "./spec";
import {
  type PreRunInput,
  type PreRunSignalSource,
  type SignalSourceContext,
  SignalSourceError,
} from "./types";

export const JEV_SESSION_SOURCE_ID = "jev-session";

export interface JevSessionReading {
  /** Distribution of the weakest adequate tier: (fast, normal, smart), sums to 1. */
  tierNeeded: [number, number, number];
  /** Probability that the session's context grows past the long-context threshold. */
  pLong: number;
  /** Reported cost, or token-priced cost on the first-party endpoint; null if unknown. */
  costUsd: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
}

// State template v5: full sorted tool names, without descriptions or a first-N cutoff.
const PROMPT_HEAD = 3000;
const PROMPT_TAIL = 1000;
const SYSTEM_HEAD = 1500;
const SYSTEM_TAIL = 500;
const MAX_TOOL_NAMES_BYTES = 64 * 1024;
const CREDENTIAL =
  /(sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|xox[abp]-[A-Za-z0-9-]{10,}|[Bb][Ee][Aa][Rr][Ee][Rr]\s+[A-Za-z0-9._-]{20,})/g;
const SECRET = new RegExp(`${CREDENTIAL.source}|[A-Za-z0-9+/=_-]{40,}`, "g");
/** Jev's probabilities are rounded; anything further from 1 is a broken answer. */
const PROBABILITY_SUM_TOLERANCE = 0.01;

const SessionAnswersSchema = z.object({
  tier_needed: z.object({
    type: z.literal("score"),
    probabilities: z.record(z.string(), z.number().nonnegative()),
  }),
  long_context: z.object({
    type: z.literal("noul"),
    noul: z.number().min(0).max(1),
  }),
});

/** Whether sessions can be scored: the given key, else the organization's Jev key, resolves. */
export async function scorerState(
  organizationId: string,
  apiKeyId?: string | null,
): Promise<AutoRoutingScorerState> {
  const provider = await decisionKeyProvider(apiKeyId);
  const resolved = await resolveProviderApiKey({
    organizationId,
    provider,
    agentLlmApiKeyId: apiKeyId,
  });
  return resolved.apiKey || asksWithoutKey(provider, resolved)
    ? "ready"
    : "no_jev_key";
}

/** A key without a secret that its provider asks with the workload identity. */
function asksWithoutKey(
  provider: DecisionProvider,
  resolved: { apiKey: string | undefined; chatApiKeyId: string | undefined },
): boolean {
  return (
    !resolved.apiKey &&
    resolved.chatApiKeyId !== undefined &&
    isKeylessDecisionProvider(provider)
  );
}

/**
 * The provider a router's decision key belongs to. A router without a key of
 * its own asks with the organization's primary Jev key.
 */
async function decisionKeyProvider(
  apiKeyId: string | null | undefined,
): Promise<DecisionProvider> {
  if (!apiKeyId) return DEFAULT_DECISION_PROVIDER;
  const key = await LlmProviderApiKeyModel.findById(apiKeyId);
  return key && isDecisionProvider(key.provider)
    ? key.provider
    : DEFAULT_DECISION_PROVIDER;
}

/**
 * The organization-wide Jev key historical scoring pays with: the first, in
 * preference order, that resolves to a credential of its own; never a
 * personal key or the environment's. A run pins it, and its reads use that
 * key alone.
 */
export async function organizationScorerKey(
  organizationId: string,
): Promise<string | null> {
  for (const key of await payerCandidates(organizationId)) {
    if (await resolvesExactly(organizationId, key.id)) return key.id;
  }
  return null;
}

/** Whether the organization at large may still use `apiKeyId`, the key a run pinned. */
export async function isOrganizationScorerKey(
  organizationId: string,
  apiKeyId: string,
): Promise<boolean> {
  return (await payerCandidates(organizationId)).some(
    (key) => key.id === apiKeyId,
  );
}

/**
 * The organization-wide Jev keys, in preference order, that belong to no
 * one: a wildcard grant reaches a member's personal key too, which stays
 * theirs.
 */
async function payerCandidates(organizationId: string) {
  const keys = await LlmProviderApiKeyModel.findOrganizationWideKeys(
    organizationId,
    "jev",
  );
  return keys.filter((key) => key.userId === null);
}

/**
 * The lookup a pinned read makes: `apiKeyId` itself resolves, not a
 * fallback. A key whose Vault value is gone does not; Vault failing as a
 * whole still throws.
 */
async function resolvesExactly(
  organizationId: string,
  apiKeyId: string,
): Promise<boolean> {
  try {
    const { apiKey, chatApiKeyId } = await resolveProviderApiKey({
      organizationId,
      provider: "jev",
      agentLlmApiKeyId: apiKeyId,
    });
    return apiKey !== undefined && chatApiKeyId === apiKeyId;
  } catch (error) {
    if (isSecretValueMissing(error)) return false;
    throw error;
  }
}

const VaultNotFoundSchema = z.object({
  response: z.object({ statusCode: z.literal(404) }),
});

/** Vault answered that this one secret's path holds no value. */
function isSecretValueMissing(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    (error.statusCode === 404 ||
      VaultNotFoundSchema.safeParse(error.cause).success)
  );
}

export class JevSessionSource implements PreRunSignalSource<
  typeof JEV_SESSION_SOURCE_ID,
  JevSessionReading
> {
  readonly id = JEV_SESSION_SOURCE_ID;
  readonly spec: JevSessionSpec;

  constructor(spec: JevSessionSpec = JEV_SESSION_SPEC) {
    this.spec = spec;
  }

  async read(
    input: PreRunInput,
    ctx: SignalSourceContext,
  ): Promise<JevSessionReading> {
    const provider = await decisionKeyProvider(ctx.apiKeyId);
    const resolved = await resolveProviderApiKey({
      organizationId: ctx.organizationId,
      provider,
      agentLlmApiKeyId: ctx.apiKeyId,
    });
    const { apiKey, baseUrl, chatApiKeyId, source, azureIdentity } = resolved;
    const credential: DecisionCredential | null = asksWithoutKey(
      provider,
      resolved,
    )
      ? { kind: "entra_id", identity: azureIdentity }
      : apiKey
        ? { kind: "api_key", apiKey }
        : null;
    if (!credential) {
      throw new SignalSourceError(
        "no_credentials",
        `No ${provider} API key is configured for the decision model`,
      );
    }
    if (ctx.exactApiKey && chatApiKeyId !== ctx.apiKeyId) {
      throw new SignalSourceError(
        "no_credentials",
        "The decision-model API key this read must use is no longer usable",
      );
    }
    const result = await callDecisionModel({
      provider,
      model: this.spec.model,
      credential,
      baseUrl: baseUrl ?? null,
      questions: this.spec.questions,
      state: () => sessionState(input),
      parseAnswers: parseSessionAnswers,
      timeoutMs: ctx.timeoutMs ?? config.autoRouting.scorerTimeoutMs,
      breaker: ctx.useCircuitBreaker
        ? {
            caller: "auto-routing",
            scope: chatApiKeyId ? `key:${chatApiKeyId}` : `source:${source}`,
          }
        : null,
    });
    if (!result.ok) throw signalSourceError(result.failure);
    return {
      ...result.value,
      costUsd: result.costUsd,
      inputTokens: result.usage.inputTokens,
      outputTokens: result.usage.outputTokens,
    };
  }
}

// === Internal ===

function parseSessionAnswers(
  answers: Record<string, unknown>,
): AnswersParse<Pick<JevSessionReading, "tierNeeded" | "pLong">> {
  const parsed = SessionAnswersSchema.safeParse(answers);
  if (!parsed.success) {
    return {
      ok: false,
      message: "Decision model answers do not match",
      cause: parsed.error,
    };
  }
  const { tier_needed, long_context } = parsed.data;
  const tierNeeded = tierDistribution(tier_needed.probabilities);
  return tierNeeded
    ? { ok: true, value: { tierNeeded, pLong: long_context.noul } }
    : {
        ok: false,
        message:
          "Decision model tier_needed probabilities are not a distribution over three levels",
      };
}

function signalSourceError(failure: DecisionFailure): SignalSourceError {
  switch (failure.reason) {
    case "http":
      return new SignalSourceError("http", failure.message, {
        cause: failure.cause,
        status: failure.status ?? undefined,
        retryAfterMs: failure.retryAfterMs ?? undefined,
      });
    // Auto-routing passes no signal of its own, so only its deadline aborts.
    case "aborted":
    case "timeout":
      return new SignalSourceError("timeout", failure.message, {
        cause: failure.cause,
      });
    case "invalid_response":
    case "no_credentials":
    case "circuit_open":
      return new SignalSourceError(failure.reason, failure.message, {
        cause: failure.cause,
      });
  }
}

function tierDistribution(
  probabilities: Record<string, number>,
): [number, number, number] | null {
  const level = (key: string) => probabilities[key] ?? Number.NaN;
  const [fast, normal, smart] = [level("0"), level("1"), level("2")];
  const sum = fast + normal + smart;
  // NaN (a missing level) fails this comparison too.
  if (!(Math.abs(sum - 1) <= PROBABILITY_SUM_TOLERANCE)) return null;
  return [fast / sum, normal / sum, smart / sum];
}

function sessionState(input: PreRunInput): Record<string, string> {
  const state: Record<string, string> = {
    prompt: clip(redact(input.firstUserText), {
      head: PROMPT_HEAD,
      tail: PROMPT_TAIL,
    }),
  };
  if (input.systemPrompt?.trim()) {
    state.system_prompt = clip(redact(input.systemPrompt), {
      head: SYSTEM_HEAD,
      tail: SYSTEM_TAIL,
    });
  }
  if (input.tools?.length) {
    const names = input.tools
      .map((tool) => redactToolName(tool.name))
      .sort()
      .join("\n");
    // Reject pathological input rather than silently hide capabilities from the scorer.
    if (Buffer.byteLength(names, "utf8") > MAX_TOOL_NAMES_BYTES) {
      throw new SignalSourceError(
        "input_too_large",
        "Tool names exceed the scorer's 64 KiB context limit",
      );
    }
    state.tools = `Available tools: ${input.tools.length}\n${names}`;
  }
  return state;
}

function redact(text: string): string {
  return text.replace(SECRET, "<redacted>");
}

function redactToolName(name: string): string {
  // Recognized MCP identifiers often exceed 40 characters; opaque names still need redaction.
  return /^mcp__[A-Za-z0-9_-]+__[A-Za-z0-9_-]+$/.test(name)
    ? name.replace(CREDENTIAL, "<redacted>")
    : redact(name);
}

function clip(
  text: string,
  { head, tail }: { head: number; tail: number },
): string {
  const chars = Array.from(text);
  if (chars.length <= head + tail) return text;
  const omitted = chars.length - head - tail;
  return `${chars.slice(0, head).join("")}\n…[${omitted} chars omitted]…\n${tail ? chars.slice(-tail).join("") : ""}`;
}
