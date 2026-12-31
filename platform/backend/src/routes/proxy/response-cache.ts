import { createHash, scryptSync } from "node:crypto";
import {
  RESPONSE_CACHE_TTL_HEADER,
  type SupportedProvider,
} from "@archestra/shared";
import { type AllowedCacheKey, CacheKey, cacheManager } from "@/cache-manager";
import config from "@/config";
import logger from "@/logging";
import { ApiError } from "@/types";
import type { UsageView } from "@/types/llm-provider";
import type { MemberTransport } from "./model-pool-transport";

/** The longest a caller may ask for a response to be kept: seven days. */
const MAX_TTL_SECONDS = 7 * 24 * 60 * 60;
/** A larger response is served but not kept. */
const MAX_ENTRY_BYTES = 1024 * 1024;
/**
 * The APIs whose answers are text a repeat of the request can be given again.
 * Media, audio, realtime and decision APIs are left out.
 */
const CACHEABLE_API =
  /:(chatCompletions|messages|responses|generateContent|converse|chat|embeddings)$/;

type Answer =
  | { kind: "response"; value: unknown }
  | { kind: "stream"; chunks: unknown[] };
/** A kept answer and when the provider gave it, in milliseconds. */
type Entry = Answer & { storedAt: number };

/** A response served from the cache used no tokens and cost nothing. */
const NO_USAGE: UsageView = { inputTokens: 0, outputTokens: 0 };

/**
 * One request's use of the response cache: an exact repeat of a request is
 * answered with the provider's earlier response, and the provider is not
 * called.
 *
 * It wraps the provider transport, the last step before the provider. Every
 * check that comes before it (authentication, model access, limits, guardrails)
 * and every one that reads the response after it (tool-call rulings) runs the
 * same for a stored response as for a fresh one.
 */
export interface ResponseCache {
  /** True once this request was answered from the cache. */
  readonly hit: boolean;
  /** The transport that answers from the cache, or calls `inner` and remembers its answer. */
  wrap(inner: MemberTransport): MemberTransport;
  /**
   * Keep the provider's answer. The caller decides when: only a complete
   * response it would also record as successful is worth giving again.
   */
  commit(): Promise<void>;
}

/**
 * Plan the response cache for a request, or return undefined when the request
 * does not use it: the caller did not ask for it, or the request is of a kind
 * that is never cached.
 *
 * Entries are shared by the callers of one provider connection in one
 * organization. The key covers everything that decides the answer: the
 * provider and its API, all the provider client is built from (endpoint,
 * credential, identity, forwarded headers), the request as it is sent after
 * every rewrite, and whether it streams.
 *
 * @throws ApiError 400 when the caller's time-to-live is not a whole number of
 *   seconds between 1 and seven days
 */
export function planResponseCache(params: {
  requestHeaders: Record<string, string | string[] | undefined>;
  /** False for a request whose content must not be kept, or that has no single upstream. */
  eligible: boolean;
  organizationId: string;
  provider: SupportedProvider;
  interactionType: string;
  /** The secret the provider is called with, when there is one. Never stored. */
  credential: string | undefined;
  /** Everything else the provider client is built from. */
  upstream: unknown;
  streaming: boolean;
  /** The request as the provider would receive it. */
  request: unknown;
  /** Told once whether the request was a hit, before the response starts. */
  onOutcome: (outcome: "hit" | "miss") => void;
}): ResponseCache | undefined {
  const asked = params.requestHeaders[RESPONSE_CACHE_TTL_HEADER];
  if (asked === undefined) return undefined;
  const ttlSeconds = Number(Array.isArray(asked) ? asked[0] : asked);
  if (
    !Number.isInteger(ttlSeconds) ||
    ttlSeconds < 1 ||
    ttlSeconds > MAX_TTL_SECONDS
  )
    throw new ApiError(
      400,
      `${RESPONSE_CACHE_TTL_HEADER} must be a whole number of seconds between 1 and ${MAX_TTL_SECONDS}.`,
    );
  if (!params.eligible || !CACHEABLE_API.test(params.interactionType))
    return undefined;

  const key = entryKey(params);
  let hit = false;
  let pending: Answer | undefined;
  let reported = false;
  const report = (outcome: "hit" | "miss") => {
    if (reported) return;
    reported = true;
    params.onOutcome(outcome);
  };
  const read = async (kind: Answer["kind"]): Promise<Answer | undefined> => {
    // A cache that cannot be read is a miss: the provider still answers.
    const entry = await cacheManager.get<Entry>(key);
    if (entry?.kind !== kind) return undefined;
    // An answer kept for longer by another caller is still too old for one
    // that asked for less.
    if (Date.now() - entry.storedAt > ttlSeconds * 1000) return undefined;
    return withBytes(entry, "decode") as Answer;
  };

  return {
    get hit() {
      return hit;
    },
    wrap(inner) {
      return {
        getUsage: () => (hit ? NO_USAGE : (inner.getUsage?.() ?? null)),
        getStreamUsage: () =>
          hit ? NO_USAGE : (inner.getStreamUsage?.() ?? null),
        stoppedOnSequence: inner.stoppedOnSequence
          ? () => inner.stoppedOnSequence?.() ?? false
          : undefined,
        async execute(request) {
          const entry = await read("response");
          if (entry?.kind === "response") {
            hit = true;
            report("hit");
            return entry.value;
          }
          report("miss");
          const value = await inner.execute(request);
          pending = { kind: "response", value };
          return value;
        },
        async executeStream(request, onAccepted) {
          const entry = await read("stream");
          if (entry?.kind === "stream") {
            hit = true;
            report("hit");
            onAccepted?.();
            return replay(entry.chunks);
          }
          report("miss");
          const stream = await inner.executeStream(request, onAccepted);
          const answer: Answer = { kind: "stream", chunks: [] };
          pending = answer;
          let bytes = 0;
          return (async function* () {
            // The caller may stop reading at the provider's last event, so
            // whether the stream is whole is its call: see `commit`.
            for await (const chunk of stream) {
              // A stream too large to keep is not held in memory either.
              if (pending === answer) {
                bytes += roughSize(chunk);
                if (bytes > MAX_ENTRY_BYTES) pending = undefined;
                else answer.chunks.push(chunk);
              }
              yield chunk;
            }
          })();
        },
      };
    },
    async commit() {
      if (hit || !pending) return;
      // The stored copy is what a later request gets, so it must read back
      // as the same data. Bytes (a Bedrock stream event carries them) do not
      // survive JSON as they are.
      const answer = pending;
      pending = undefined;
      try {
        const entry = withBytes({ ...answer, storedAt: Date.now() }, "encode");
        const size = Buffer.byteLength(JSON.stringify(entry));
        if (size > MAX_ENTRY_BYTES) return;
        await cacheManager.set(key, entry, ttlSeconds * 1000);
      } catch (error) {
        // The caller already has its answer; failing to keep it costs a later
        // request a provider call, nothing more.
        logger.warn(
          { err: error, provider: params.provider },
          "Unable to store an LLM response in the response cache",
        );
      }
    },
  };
}

const BYTES = "$archestraBytes";

/** Copy a value, turning bytes into base64 text for storage or back again. */
function withBytes(value: unknown, direction: "encode" | "decode"): unknown {
  if (value instanceof Uint8Array)
    return { [BYTES]: Buffer.from(value).toString("base64") };
  if (Array.isArray(value))
    return value.map((item) => withBytes(item, direction));
  if (!value || typeof value !== "object") return value;
  const record = value as Record<string, unknown>;
  const bytes = record[BYTES];
  if (direction === "decode" && typeof bytes === "string")
    return Buffer.from(bytes, "base64");
  return Object.fromEntries(
    Object.entries(record).map(([name, item]) => [
      name,
      withBytes(item, direction),
    ]),
  );
}

/** About how many bytes a stream chunk takes once stored. */
function roughSize(chunk: unknown): number {
  let bytes = 0;
  const text = JSON.stringify(chunk, (_key, item) => {
    if (!(item instanceof Uint8Array)) return item;
    bytes += item.byteLength;
    return null;
  });
  return bytes + (text?.length ?? 0);
}

async function* replay(chunks: unknown[]): AsyncGenerator<unknown> {
  for (const chunk of chunks) yield chunk;
}

function entryKey(params: {
  organizationId: string;
  provider: SupportedProvider;
  interactionType: string;
  credential: string | undefined;
  upstream: unknown;
  streaming: boolean;
  request: unknown;
}): AllowedCacheKey {
  const digest = createHash("sha256")
    .update(
      canonicalJson([
        // A stored answer is the provider SDK's own data, read back by the
        // code of the release that stored it and no other.
        config.api.version,
        params.organizationId,
        params.provider,
        params.interactionType,
        params.credential ? fingerprintCredential(params.credential) : "",
        params.upstream,
        params.streaming,
        params.request,
      ]),
    )
    .digest("hex");
  return `${CacheKey.LlmResponse}-${digest}`;
}

const CREDENTIAL_SALT = "archestra-llm-response-cache";

/**
 * Stand-in for a provider secret in a cache key. The key names a row in the
 * database, so the secret goes through a password hash, not a plain digest.
 * The cost is kept low: a provider key is long and random, and this runs on
 * every request that uses the cache.
 */
function fingerprintCredential(secret: string): string {
  return scryptSync(secret, CREDENTIAL_SALT, 16, { N: 1024 }).toString("hex");
}

/** JSON with object keys in order, so the same request always reads the same. */
function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, item) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(
          Object.entries(item as Record<string, unknown>).sort(([a], [b]) =>
            a < b ? -1 : a > b ? 1 : 0,
          ),
        )
      : item,
  );
}
