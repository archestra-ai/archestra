/**
 * One call to a decision model: auth, the provider's wire format, timeout and
 * cancellation, the caller's circuit breaker, and usage and cost. Provider
 * failures come back as a typed result, never as an exception; what the
 * caller's own `state` and `parseAnswers` throw propagates.
 */
import { randomBytes, scrypt } from "node:crypto";
import { z } from "zod";
import { getAzureCognitiveServicesBearerTokenProvider } from "@/clients/azure-openai-credentials";
import type { AzureIdentity } from "@/types";
import { DecisionsResponseSchema } from "@/types/llm-providers/jev/api";
import {
  type CircuitPermit,
  type DecisionCaller,
  decisionCircuitBreaker,
  type ScorerCircuitBreaker,
} from "./circuit-breaker";
import {
  type DecisionEndpoint,
  type DecisionProvider,
  decisionEndpoint,
  decisionRequestBody,
  normalizeDecisionResponse,
} from "./providers";
import type { DecisionQuestions, DecisionState } from "./questions";

export type DecisionCredential =
  | { kind: "api_key"; apiKey: string }
  /** Azure Foundry with the deployment's Microsoft Entra ID workload identity. */
  | { kind: "entra_id"; identity: AzureIdentity | null | undefined };

export interface DecisionBreakerScope {
  caller: DecisionCaller;
  /** Which credential asks, e.g. `key:<id>`; never the secret itself. */
  scope: string;
}

export type DecisionFailure =
  | {
      reason: "http";
      message: string;
      /** Null when no response came back. */
      status: number | null;
      /**
       * The provider's own error message, sanitized (`sanitizedDetail`): it
       * names an endpoint or schema mismatch without the request or the key.
       */
      detail?: string;
      retryAfterMs: number | null;
      cause?: unknown;
    }
  | {
      /** `timeout` is the call's own deadline; `aborted` is the caller's signal. */
      reason:
        | "timeout"
        | "aborted"
        | "invalid_response"
        | "no_credentials"
        | "circuit_open";
      message: string;
      cause?: unknown;
    };

export interface DecisionUsage {
  inputTokens: number | null;
  outputTokens: number | null;
}

export type DecisionCallResult<T> =
  | {
      ok: true;
      value: T;
      /** The model that answered, which may differ from an alias asked. */
      answeredModel: string | null;
      usage: DecisionUsage;
      /** Reported cost, else token-priced on a first-party endpoint; null if unknown. */
      costUsd: number | null;
      latencyMs: number;
    }
  | { ok: false; failure: DecisionFailure; latencyMs: number };

export type AnswersParse<T> =
  | { ok: true; value: T }
  | { ok: false; message: string; cause?: unknown };

export interface DecisionCall<T> {
  provider: DecisionProvider;
  model: string;
  credential: DecisionCredential;
  /** The key's own endpoint; the provider's configured one when null. */
  baseUrl: string | null;
  questions: DecisionQuestions;
  /** Built once the breaker admits the call, so an open circuit fails fast whatever the input. */
  state: () => DecisionState;
  /** Validates the answers; the breaker records a success only for answers this accepts. */
  parseAnswers: (answers: Record<string, unknown>) => AnswersParse<T>;
  timeoutMs: number;
  signal?: AbortSignal;
  /** The caller's breaker to consult and settle; null asks without one. */
  breaker: DecisionBreakerScope | null;
}

export async function callDecisionModel<T>(
  call: DecisionCall<T>,
): Promise<DecisionCallResult<T>> {
  const started = performance.now();
  const failed = (failure: DecisionFailure): DecisionCallResult<T> => ({
    ok: false,
    failure,
    latencyMs: performance.now() - started,
  });
  if (call.signal?.aborted) {
    return failed({ reason: "aborted", message: "The caller cancelled" });
  }

  // Without a key, the breaker keys on the scope alone: tokens rotate.
  const apiKey =
    call.credential.kind === "api_key"
      ? call.credential.apiKey.replace(/^Bearer\s+/i, "")
      : "";
  const endpointFor = (credential: string): DecisionEndpoint =>
    decisionEndpoint({
      provider: call.provider,
      apiKey: credential,
      entraId: call.credential.kind === "entra_id",
      baseUrl: call.baseUrl,
      model: call.model,
    });
  let endpoint: DecisionEndpoint;
  try {
    endpoint = endpointFor(apiKey);
  } catch (error) {
    return failed(invalidEndpoint(error));
  }
  if (!isHttpUrl(endpoint.url)) return failed(invalidEndpoint());

  let admitted: {
    breaker: ScorerCircuitBreaker;
    permit: CircuitPermit;
  } | null = null;
  if (call.breaker) {
    const breaker = decisionCircuitBreaker(call.breaker.caller);
    const permit = breaker.acquire(
      await hashBreakerKey({
        scope: call.breaker.scope,
        apiKey,
        url: endpoint.url,
        model: call.model,
      }),
    );
    if (!permit) {
      return failed({
        reason: "circuit_open",
        message: "Decision model circuit breaker is open",
      });
    }
    admitted = { breaker, permit };
  }

  let result: DecisionCallResult<T>;
  try {
    const request = decisionRequestBody({
      wire: endpoint.wire,
      model: call.model,
      state: call.state(),
      questions: call.questions,
    });
    if (call.credential.kind === "entra_id") {
      // A process's first token can take most of a call's time, so it gets
      // its own; the token is then cached until shortly before it expires.
      const token = await entraIdToken(
        deadline(call),
        call.signal,
        call.credential.identity,
      );
      if (!token.ok) {
        result = failed(token.failure);
        settle(admitted, result);
        return result;
      }
      endpoint = endpointFor(token.token);
    }
    result = await exchange(call, endpoint, request, started, apiKey);
  } catch (error) {
    admitted?.breaker.release(admitted.permit);
    throw error;
  }
  settle(admitted, result);
  return result;
}

/**
 * @internal exported for tests
 * USD for one answer: the provider's reported cost wins, even 0; else input
 * tokens at the endpoint's published rate.
 */
export function decisionCostUsd(
  usage: { input_tokens?: number; cost?: number } | undefined,
  inputPricePerMillion: number | null,
): number | null {
  const inputTokens = usage?.input_tokens;
  const calculated =
    inputTokens !== undefined && inputPricePerMillion !== null
      ? (inputTokens * inputPricePerMillion) / 1_000_000
      : null;
  return usage?.cost ?? calculated;
}

// === Internal ===

const BREAKER_KEY_SALT = randomBytes(32);
const MAX_RETRY_AFTER_MS = 30_000;

async function exchange<T>(
  call: DecisionCall<T>,
  endpoint: DecisionEndpoint,
  request: Record<string, unknown>,
  started: number,
  apiKey: string,
): Promise<DecisionCallResult<T>> {
  const failed = (failure: DecisionFailure): DecisionCallResult<T> => ({
    ok: false,
    failure,
    latencyMs: performance.now() - started,
  });
  const signal = deadline(call);
  let body: unknown;
  try {
    const response = await fetch(endpoint.url, {
      method: "POST",
      headers: { ...endpoint.headers, "content-type": "application/json" },
      body: JSON.stringify(request),
      signal,
    });
    if (!response.ok) {
      const detail = await errorDetail(response, apiKey);
      return failed({
        reason: "http",
        message: `Decision model answered HTTP ${response.status}`,
        status: response.status,
        ...(detail !== undefined && { detail }),
        retryAfterMs:
          response.status === 429
            ? parseRetryAfterMs(response.headers.get("retry-after"))
            : null,
      });
    }
    body = await response.json();
  } catch (error) {
    return failed(transportFailure(error, signal, call.signal));
  }

  const envelope = DecisionsResponseSchema.safeParse(
    normalizeDecisionResponse(endpoint.wire, body),
  );
  if (!envelope.success) {
    return failed({
      reason: "invalid_response",
      message: "Decision model answers do not match",
      cause: envelope.error,
    });
  }
  const parsed = call.parseAnswers(envelope.data.answers);
  if (!parsed.ok) {
    return failed({
      reason: "invalid_response",
      message: parsed.message,
      cause: parsed.cause,
    });
  }
  const { usage } = envelope.data;
  return {
    ok: true,
    value: parsed.value,
    answeredModel: envelope.data.model ?? null,
    usage: {
      inputTokens: usage?.input_tokens ?? null,
      outputTokens: usage?.output_tokens ?? null,
    },
    // A custom endpoint may charge a different rate, so only a first-party
    // endpoint has a published one. Keep these rates out of endpoint-agnostic
    // model sync.
    costUsd: decisionCostUsd(usage, endpoint.inputPricePerMillion),
    latencyMs: performance.now() - started,
  };
}

const DETAIL_MAX_CHARS = 200;
/** A key shorter than this is not searched for verbatim: it would redact ordinary words. */
const LITERAL_KEY_MIN_CHARS = 8;
const REDACTED = "[redacted]";

/** Nothing else of an error body is kept: some echo the request back. */
const ErrorBodySchema = z.object({ error: z.object({ message: z.string() }) });

/** An unreadable error body still fails as HTTP: only its detail is lost. */
async function errorDetail(
  response: Response,
  apiKey: string,
): Promise<string | undefined> {
  let body: unknown;
  try {
    body = JSON.parse(await response.text());
  } catch {
    return undefined;
  }
  const parsed = ErrorBodySchema.safeParse(body);
  return parsed.success
    ? sanitizedDetail(parsed.data.error.message, apiKey)
    : undefined;
}

/**
 * An error message safe to log and keep: the key and anything shaped like a
 * credential redacted, whitespace collapsed, then cut to `DETAIL_MAX_CHARS`
 * characters (redacting first, so a cut never leaves part of a secret). The
 * local app's decision client does the same, on the same fixture vectors.
 */
function sanitizedDetail(message: string, apiKey: string): string | undefined {
  const unkeyed =
    [...apiKey].length >= LITERAL_KEY_MIN_CHARS
      ? message.split(apiKey).join(REDACTED)
      : message;
  // Each word (ASCII letters, digits, `-`, `_`) that reads as a credential:
  // the word after `Bearer`, one starting `sk-`, or one with a long run mixing
  // letters and digits between its `-` and `_` (a token; a dated model id has
  // only short ones).
  let afterBearer = false;
  const redacted = unkeyed.replace(
    /([^A-Za-z0-9_-]*)([A-Za-z0-9_-]+)/g,
    (_, gap: string, word: string) => {
      const bearerToken = afterBearer && /^\s+$/.test(gap);
      afterBearer = word.toLowerCase() === "bearer";
      return gap + (bearerToken || looksLikeCredential(word) ? REDACTED : word);
    },
  );
  const collapsed = redacted
    .split(/[\s\p{Cc}]+/u)
    .filter((word) => word.length > 0)
    .join(" ");
  if (collapsed.length === 0) return undefined;
  const chars = [...collapsed];
  return chars.length > DETAIL_MAX_CHARS
    ? `${chars.slice(0, DETAIL_MAX_CHARS).join("")}…`
    : collapsed;
}

function looksLikeCredential(word: string): boolean {
  return (
    (word.startsWith("sk-") && word.length >= 12) ||
    word
      .split(/[-_]/)
      .some(
        (part) => part.length >= 24 && /\d/.test(part) && /[A-Za-z]/.test(part),
      )
  );
}

function settle<T>(
  admitted: { breaker: ScorerCircuitBreaker; permit: CircuitPermit } | null,
  result: DecisionCallResult<T>,
): void {
  if (!admitted) return;
  const { breaker, permit } = admitted;
  if (result.ok) {
    breaker.recordSuccess(permit);
    return;
  }
  const { failure } = result;
  switch (failure.reason) {
    case "timeout":
      breaker.recordTransientFailure(permit);
      return;
    case "http":
      if (
        failure.status === null ||
        failure.status === 429 ||
        failure.status >= 500
      ) {
        breaker.recordTransientFailure(
          permit,
          failure.retryAfterMs !== null
            ? { cooldownMs: failure.retryAfterMs }
            : undefined,
        );
      } else {
        breaker.recordNeutral(permit);
      }
      return;
    case "aborted":
      // The caller gave up; that says nothing about the endpoint.
      breaker.release(permit);
      return;
    case "invalid_response":
    case "no_credentials":
    case "circuit_open":
      // A 4xx or a malformed 2xx proves neither an outage nor a recovery.
      breaker.recordNeutral(permit);
      return;
  }
}

/** A fresh deadline for one step of the call, cut short by the caller's signal. */
function deadline(call: { timeoutMs: number; signal?: AbortSignal }) {
  const timeout = AbortSignal.timeout(call.timeoutMs);
  return call.signal ? AbortSignal.any([timeout, call.signal]) : timeout;
}

/** A Microsoft Entra ID token for Foundry's decision models, within the call's time. */
async function entraIdToken(
  signal: AbortSignal,
  callerSignal: AbortSignal | undefined,
  identity: AzureIdentity | null | undefined,
): Promise<
  { ok: true; token: string } | { ok: false; failure: DecisionFailure }
> {
  try {
    const token = await Promise.race([
      getAzureCognitiveServicesBearerTokenProvider(identity)(),
      new Promise<never>((_, reject) => {
        if (signal.aborted) reject(signal.reason);
        signal.addEventListener("abort", () => reject(signal.reason), {
          once: true,
        });
      }),
    ]);
    return { ok: true, token };
  } catch (error) {
    if (callerSignal?.aborted) {
      return {
        ok: false,
        failure: {
          reason: "aborted",
          message: "The caller cancelled",
          cause: error,
        },
      };
    }
    return {
      ok: false,
      failure: signal.aborted
        ? {
            reason: "timeout",
            message: "Microsoft Entra ID did not issue a token in time",
            cause: error,
          }
        : {
            reason: "no_credentials",
            message:
              "Could not get a Microsoft Entra ID token for the decision model",
            cause: error,
          },
    };
  }
}

function transportFailure(
  error: unknown,
  signal: AbortSignal,
  callerSignal: AbortSignal | undefined,
): DecisionFailure {
  switch (true) {
    case callerSignal?.aborted === true:
      return {
        reason: "aborted",
        message: "The caller cancelled",
        cause: error,
      };
    case signal.aborted:
      return {
        reason: "timeout",
        message: "Decision model did not answer in time",
        cause: error,
      };
    case error instanceof SyntaxError:
      return {
        reason: "invalid_response",
        message: "Decision model answered non-JSON",
        cause: error,
      };
    default:
      return {
        reason: "http",
        message: "Decision model request failed",
        status: null,
        retryAfterMs: null,
        cause: error,
      };
  }
}

function invalidEndpoint(cause?: unknown): DecisionFailure {
  return {
    reason: "http",
    message: "Decision model endpoint URL is invalid",
    status: null,
    retryAfterMs: null,
    cause,
  };
}

function isHttpUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  return (
    (parsed.protocol === "http:" || parsed.protocol === "https:") &&
    parsed.username.length === 0 &&
    parsed.password.length === 0
  );
}

function parseRetryAfterMs(header: string | null): number | null {
  const trimmed = header?.trim();
  if (!trimmed) return null;
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds)) return null;
    return Math.max(0, Math.min(seconds * 1_000, MAX_RETRY_AFTER_MS));
  }
  const timestamp = Date.parse(trimmed);
  if (!Number.isFinite(timestamp)) return null;
  return Math.max(0, Math.min(timestamp - Date.now(), MAX_RETRY_AFTER_MS));
}

function hashBreakerKey(params: {
  scope: string;
  apiKey: string;
  url: string;
  model: string;
}): Promise<string> {
  const payload = `${params.scope}\u0000${params.apiKey}\u0000${params.url}\u0000${params.model}`;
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
