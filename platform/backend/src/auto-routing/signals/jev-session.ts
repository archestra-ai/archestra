import { randomBytes, scrypt } from "node:crypto";
import { z } from "zod";
import { getAzureCognitiveServicesBearerTokenProvider } from "@/clients/azure-openai-credentials";
import config from "@/config";
import LlmProviderApiKeyModel from "@/models/llm-provider-api-key";
import { registerProcessLocalCache } from "@/process-local-cache-registry";
import { ApiError, type AzureIdentity } from "@/types";
import type { AutoRoutingScorerState } from "@/types/auto-routing-api";
import { DecisionsResponseSchema } from "@/types/llm-providers/jev/api";
import { resolveProviderApiKey } from "@/utils/llm-api-key-resolution";
import { type CircuitPermit, ScorerCircuitBreaker } from "./circuit-breaker";
import {
  DEFAULT_DECISION_PROVIDER,
  type DecisionProvider,
  decisionEndpoint,
  type DecisionEndpoint,
  decisionRequestBody,
  isDecisionProvider,
  isKeylessDecisionProvider,
  normalizeDecisionResponse,
} from "./decision-providers";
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

const SessionAnswersSchema = DecisionsResponseSchema.extend({
  answers: z.object({
    tier_needed: z.object({
      type: z.literal("score"),
      probabilities: z.record(z.string(), z.number().nonnegative()),
    }),
    long_context: z.object({
      type: z.literal("noul"),
      noul: z.number().min(0).max(1),
    }),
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
    const entraId = asksWithoutKey(provider, resolved);
    if (!apiKey && !entraId) {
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
    const timeoutMs = ctx.timeoutMs ?? config.autoRouting.scorerTimeoutMs;
    // Without a key, the breaker keys on the key's id alone: tokens rotate.
    const normalizedApiKey = apiKey?.replace(/^Bearer\s+/i, "") ?? "";
    const endpointFor = (credential: string): DecisionEndpoint => {
      try {
        return decisionEndpoint({
          provider,
          apiKey: credential,
          entraId,
          baseUrl: baseUrl ?? null,
          model: this.spec.model,
        });
      } catch (error) {
        throw new SignalSourceError(
          "http",
          "Decision model endpoint URL is invalid",
          {
            cause: error,
          },
        );
      }
    };
    // A keyless key's token is fetched once the breaker lets the read through.
    let endpoint = endpointFor(normalizedApiKey);
    const { url } = endpoint;
    assertHttpUrl(url);
    let permit: CircuitPermit | null = null;
    if (ctx.useCircuitBreaker) {
      const breakerKey = await hashBreakerKey({
        credentialScope: chatApiKeyId
          ? `key:${chatApiKeyId}`
          : `source:${source}`,
        apiKey: normalizedApiKey,
        url,
        model: this.spec.model,
      });
      permit = jevCircuitBreaker.acquire(breakerKey);
      if (!permit) {
        throw new SignalSourceError(
          "circuit_open",
          "Decision model circuit breaker is open",
        );
      }
    }
    let request: Record<string, unknown>;
    try {
      request = decisionRequestBody({
        wire: endpoint.wire,
        model: this.spec.model,
        state: sessionState(input),
        questions: this.spec.questions,
      });
    } catch (error) {
      if (permit) jevCircuitBreaker.release(permit);
      throw error;
    }
    try {
      if (entraId) {
        // A process's first token can take most of a read's time, so it gets
        // its own; the token is then cached until shortly before it expires.
        endpoint = endpointFor(
          await entraIdToken(AbortSignal.timeout(timeoutMs), azureIdentity),
        );
      }
      const timeout = AbortSignal.timeout(timeoutMs);
      const body = await postDecisions({
        url,
        headers: endpoint.headers,
        request,
        signal: timeout,
      }).catch((error: unknown) => {
        throw transportFailure(error, timeout);
      });
      const parsed = SessionAnswersSchema.safeParse(
        normalizeDecisionResponse(endpoint.wire, body),
      );
      if (!parsed.success) {
        throw new SignalSourceError(
          "invalid_response",
          "Decision model answers do not match",
          {
            cause: parsed.error,
          },
        );
      }
      const { tier_needed, long_context } = parsed.data.answers;
      const inputTokens = parsed.data.usage?.input_tokens ?? null;
      const outputTokens = parsed.data.usage?.output_tokens ?? null;
      // A custom endpoint may charge a different rate. Only a first-party
      // endpoint uses its published rate when no cost is reported. Output
      // tokens are free. Keep these rates out of endpoint-agnostic model sync.
      const { inputPricePerMillion } = endpoint;
      const calculatedCost =
        inputTokens !== null && inputPricePerMillion !== null
          ? (inputTokens * inputPricePerMillion) / 1_000_000
          : null;
      const reading: JevSessionReading = {
        tierNeeded: tierDistribution(tier_needed.probabilities),
        pLong: long_context.noul,
        costUsd: parsed.data.usage?.cost ?? calculatedCost,
        inputTokens,
        outputTokens,
      };
      if (permit) jevCircuitBreaker.recordSuccess(permit);
      return reading;
    } catch (error) {
      if (permit) {
        if (error instanceof SignalSourceError) {
          if (isTransientScorerError(error)) {
            jevCircuitBreaker.recordTransientFailure(
              permit,
              error.retryAfterMs !== undefined
                ? { cooldownMs: error.retryAfterMs }
                : undefined,
            );
          } else {
            jevCircuitBreaker.recordNeutral(permit);
          }
        } else {
          jevCircuitBreaker.release(permit);
        }
      }
      throw error;
    }
  }
}

// === Internal ===

const BREAKER_KEY_SALT = randomBytes(32);
const MAX_RETRY_AFTER_MS = 30_000;
const jevCircuitBreaker = registerProcessLocalCache(new ScorerCircuitBreaker());

/** A Microsoft Entra ID token for Foundry's decision models, within the read's time. */
async function entraIdToken(
  timeout: AbortSignal,
  identity: AzureIdentity | null | undefined,
): Promise<string> {
  try {
    return await Promise.race([
      getAzureCognitiveServicesBearerTokenProvider(identity)(),
      new Promise<never>((_, reject) =>
        timeout.addEventListener("abort", () => reject(timeout.reason), {
          once: true,
        }),
      ),
    ]);
  } catch (error) {
    throw timeout.aborted
      ? new SignalSourceError(
          "timeout",
          "Microsoft Entra ID did not issue a token in time",
          { cause: error },
        )
      : new SignalSourceError(
          "no_credentials",
          "Could not get a Microsoft Entra ID token for the decision model",
          { cause: error },
        );
  }
}

function assertHttpUrl(url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch (error) {
    throw new SignalSourceError(
      "http",
      "Decision model endpoint URL is invalid",
      {
        cause: error,
      },
    );
  }
  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.username.length > 0 ||
    parsed.password.length > 0
  ) {
    throw new SignalSourceError(
      "http",
      "Decision model endpoint URL is invalid",
    );
  }
}

function parseRetryAfterMs(header: string | null): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  if (trimmed.length === 0) return undefined;
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds)) return undefined;
    return Math.max(0, Math.min(seconds * 1_000, MAX_RETRY_AFTER_MS));
  }
  const timestamp = Date.parse(trimmed);
  if (!Number.isFinite(timestamp)) return undefined;
  return Math.max(0, Math.min(timestamp - Date.now(), MAX_RETRY_AFTER_MS));
}

function hashBreakerKey(params: {
  credentialScope: string;
  apiKey: string;
  url: string;
  model: string;
}): Promise<string> {
  const payload = `${params.credentialScope}\u0000${params.apiKey}\u0000${params.url}\u0000${params.model}`;
  return new Promise((resolve, reject) => {
    scrypt(payload, BREAKER_KEY_SALT, 16, (error, derived) => {
      if (error) {
        reject(error);
        return;
      }
      resolve(derived.toString("hex"));
    });
  });
}

function isTransientScorerError(error: SignalSourceError): boolean {
  return (
    error.reason === "timeout" ||
    (error.reason === "http" &&
      (error.status === undefined ||
        error.status === 429 ||
        error.status >= 500))
  );
}

async function postDecisions(params: {
  url: string;
  headers: Record<string, string>;
  request: Record<string, unknown>;
  signal: AbortSignal;
}): Promise<unknown> {
  const response = await fetch(params.url, {
    method: "POST",
    headers: {
      ...params.headers,
      "content-type": "application/json",
    },
    body: JSON.stringify(params.request),
    signal: params.signal,
  });
  if (!response.ok) {
    const retryAfterMs =
      response.status === 429
        ? parseRetryAfterMs(response.headers.get("retry-after"))
        : undefined;
    throw new SignalSourceError(
      "http",
      `Decision model answered HTTP ${response.status}`,
      {
        status: response.status,
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      },
    );
  }
  return response.json();
}

function transportFailure(error: unknown, timeout: AbortSignal): unknown {
  switch (true) {
    case error instanceof SignalSourceError:
      return error;
    case timeout.aborted:
      return new SignalSourceError(
        "timeout",
        "Decision model did not answer in time",
        {
          cause: error,
        },
      );
    case error instanceof SyntaxError:
      return new SignalSourceError(
        "invalid_response",
        "Decision model answered non-JSON",
        {
          cause: error,
        },
      );
    default:
      return new SignalSourceError("http", "Decision model request failed", {
        cause: error,
      });
  }
}

function tierDistribution(
  probabilities: Record<string, number>,
): [number, number, number] {
  const level = (key: string) => probabilities[key] ?? Number.NaN;
  const [fast, normal, smart] = [level("0"), level("1"), level("2")];
  const sum = fast + normal + smart;
  // NaN (a missing level) fails this comparison too.
  if (!(Math.abs(sum - 1) <= PROBABILITY_SUM_TOLERANCE)) {
    throw new SignalSourceError(
      "invalid_response",
      "Decision model tier_needed probabilities are not a distribution over three levels",
    );
  }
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
