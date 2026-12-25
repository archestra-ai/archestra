import { createHash } from "node:crypto";
import { z } from "zod";
import { openRouterAttributionHeaders } from "@/clients/openrouter-attribution";
import { joinBaseUrl } from "@/utils/base-url";

/**
 * OpenRouter's Batch API (https://openrouter.ai/docs/batch-quickstart), as
 * far as the nocturne's Miner uses it: create a batch of chat completions,
 * read it, list recent ones, page its results, delete it once they are kept.
 * Bodies and errors are never logged: they hold what people did in their
 * sessions.
 */
export class OpenRouterBatchClient {
  constructor(private readonly key: { baseUrl: string; apiKey: string }) {}

  /**
   * The account the client reaches, as a hash of its base URL and key: a
   * batch is only known to its own account, which answers 404 for others.
   */
  get account(): string {
    return createHash("sha256")
      .update(JSON.stringify([this.key.baseUrl, this.key.apiKey]))
      .digest("hex");
  }

  /**
   * The model's batch variant (`<model>:batch` in the model list) with its
   * per-token prices and the names a batch of it may report; null when the
   * model has none.
   */
  async batchVariant(modelName: string): Promise<BatchVariant | null> {
    const response = await this.call("GET", "/models");
    if (!response.ok) throw new OpenRouterBatchError(response.status);
    const { data } = ModelsSchema.parse(await response.json());
    const variant = data.find(({ id }) => id === `${modelName}:batch`);
    if (!variant) return null;
    return {
      price: {
        prompt: Number(variant.pricing?.prompt ?? 0),
        completion: Number(variant.pricing?.completion ?? 0),
      },
      names: [...new Set([modelName, variant.canonical_slug].filter(isString))],
    };
  }

  /**
   * Submit a batch. `rejected` means OpenRouter did not store it (a 4xx
   * answer); `unknown`, that it may have (no answer, a timeout or rate limit
   * that may have come after the upload, a 5xx, or a success whose body
   * cannot be read): only the list of batches can tell.
   */
  async create(params: {
    model: string;
    requests: Array<{ custom_id: string; body: unknown }>;
  }): Promise<
    | { outcome: "created"; batch: Batch }
    | { outcome: "rejected"; status: number }
    | { outcome: "unknown" }
  > {
    try {
      const response = await this.call("POST", "/batches", {
        // `requests` last: the API refuses a body that starts with it.
        body: {
          endpoint: "/v1/chat/completions",
          model: params.model,
          completion_window: "24h",
          requests: params.requests,
        },
        timeoutMs: CREATE_TIMEOUT_MS,
      });
      if (response.ok) {
        return {
          outcome: "created",
          batch: BatchSchema.parse(await response.json()),
        };
      }
      if (
        response.status >= 400 &&
        response.status < 500 &&
        !UNKNOWN_OUTCOME.has(response.status)
      ) {
        return { outcome: "rejected", status: response.status };
      }
      return { outcome: "unknown" };
    } catch {
      return { outcome: "unknown" };
    }
  }

  /** The batch; `gone` when OpenRouter no longer has it (deleted, past retention). */
  async get(id: string): Promise<Batch | "gone"> {
    const response = await this.call("GET", `/batches/${enc(id)}`);
    if (response.status === 404 || response.status === 410) return "gone";
    if (!response.ok) throw new OpenRouterBatchError(response.status);
    return BatchSchema.parse(await response.json());
  }

  /**
   * Batches created since `createdAfter`, the newest first. `truncated` when
   * the pages read end before the list does: a batch absent from them may
   * still exist.
   */
  async listSince(
    createdAfter: Date,
  ): Promise<{ batches: Batch[]; coverage: "complete" | "truncated" }> {
    const batches: Batch[] = [];
    let after: string | null = null;
    for (let page = 0; page < MAX_LIST_PAGES; page++) {
      const query = new URLSearchParams({
        limit: "100",
        created_after: String(Math.floor(createdAfter.getTime() / 1000)),
        ...(after ? { after } : {}),
      });
      const response = await this.call("GET", `/batches?${query}`);
      if (!response.ok) throw new OpenRouterBatchError(response.status);
      const list = ListSchema.parse(await response.json());
      batches.push(...list.data);
      if (!list.has_more) return { batches, coverage: "complete" };
      if (!list.last_id) break;
      after = list.last_id;
    }
    return { batches, coverage: "truncated" };
  }

  /**
   * Every result of a finished batch; `not_ready` while it settles. Throws
   * `BatchResultsIncompleteError` when the pages cannot be read to their end.
   */
  async results(id: string): Promise<BatchResult[] | "not_ready" | "gone"> {
    const results: BatchResult[] = [];
    const cursors = new Set<string>();
    let cursor: string | null = null;
    for (;;) {
      const query = new URLSearchParams({
        limit: "500",
        ...(cursor ? { cursor } : {}),
      });
      const response = await this.call(
        "GET",
        `/batches/${enc(id)}/results?${query}`,
      );
      if (response.status === 409 || response.status === 503) {
        return "not_ready";
      }
      if (response.status === 404 || response.status === 410) return "gone";
      if (!response.ok) throw new OpenRouterBatchError(response.status);
      const page = ResultsSchema.parse(await response.json());
      results.push(...page.data);
      if (!page.has_more) return results;
      // Ending here would make the requests of later pages look unanswered
      // (and sent again); following a repeated cursor would never end.
      if (!page.next_cursor || cursors.has(page.next_cursor)) {
        throw new BatchResultsIncompleteError();
      }
      cursors.add(page.next_cursor);
      cursor = page.next_cursor;
    }
  }

  /**
   * Delete a finished batch; `conflict` while it still runs. One the account
   * does not have (any more) counts as deleted: ask only the account that
   * sent it (`account`).
   */
  async delete(id: string): Promise<"deleted" | "conflict"> {
    const response = await this.call("DELETE", `/batches/${enc(id)}`);
    if (response.ok || response.status === 404 || response.status === 410) {
      return "deleted";
    }
    if (response.status === 409) return "conflict";
    throw new OpenRouterBatchError(response.status);
  }

  /**
   * Ask a running batch to stop, so it can be deleted sooner. OpenRouter
   * refuses it (403) where cancelling is not enabled: false, and the batch
   * is deleted once it ends on its own.
   */
  async cancel(id: string): Promise<boolean> {
    const response = await this.call("POST", `/batches/${enc(id)}/cancel`);
    return response.ok;
  }

  private call(
    method: "GET" | "POST" | "DELETE",
    path: string,
    options: { body?: unknown; timeoutMs?: number } = {},
  ): Promise<Response> {
    return fetch(joinBaseUrl(this.key.baseUrl, path), {
      method,
      headers: openRouterAttributionHeaders({
        Authorization: `Bearer ${this.key.apiKey}`,
        ...(options.body === undefined
          ? {}
          : { "Content-Type": "application/json" }),
      }),
      body:
        options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: AbortSignal.timeout(options.timeoutMs ?? CALL_TIMEOUT_MS),
    });
  }
}

export type BatchVariant = {
  /** USD per token. */
  price: { prompt: number; completion: number };
  /** The model as a batch of it may name it. */
  names: string[];
};

/** The HTTP status of an answer the Batch API gave in error; null for any other error. */
export function batchErrorStatus(error: unknown): number | null {
  return error instanceof OpenRouterBatchError ? error.status : null;
}

/**
 * A batch's results whose pages claim more but give no new cursor: a read
 * to try again later, never an answer that some requests have no result.
 */
export class BatchResultsIncompleteError extends Error {
  constructor() {
    super(
      "The OpenRouter Batch API's result pages could not be read to their end",
    );
    this.name = "BatchResultsIncompleteError";
  }
}

/** An answer the Batch API gave with a status it should not have. */
class OpenRouterBatchError extends Error {
  constructor(readonly status: number) {
    super(`The OpenRouter Batch API answered with HTTP ${status}`);
    this.name = "OpenRouterBatchError";
  }
}

const BatchSchema = z.object({
  id: z.string(),
  status: z.string(),
  endpoint: z.string().optional(),
  model: z.string(),
  created_at: z.number(),
  /** Unix seconds; null when the provider has no deadline. */
  expires_at: z.number().nullable().optional(),
  request_counts: z
    .object({ total: z.number() })
    .partial()
    .nullable()
    .optional(),
  /** The batch's whole, once it is finished. */
  usage: z
    .object({
      prompt_tokens: z.number(),
      completion_tokens: z.number(),
      cost: z.number(),
    })
    .partial()
    .nullable()
    .optional()
    .transform((usage) => usage ?? null),
});
export type Batch = z.infer<typeof BatchSchema>;

const ResultSchema = z.object({
  custom_id: z.string(),
  response: z
    .object({ status_code: z.number(), body: z.unknown() })
    .nullable()
    .optional(),
  error: z
    .object({ type: z.string().nullable().optional() })
    .passthrough()
    .nullable()
    .optional(),
});
export type BatchResult = z.infer<typeof ResultSchema>;

const ListSchema = z.object({
  data: z.array(BatchSchema),
  has_more: z.boolean().optional(),
  last_id: z.string().nullable().optional(),
});

const ResultsSchema = z.object({
  data: z.array(ResultSchema),
  has_more: z.boolean().optional(),
  next_cursor: z.string().nullable().optional(),
});

const ModelsSchema = z.object({
  data: z.array(
    z.object({
      id: z.string(),
      canonical_slug: z.string().nullable().optional(),
      pricing: z
        .object({ prompt: z.string(), completion: z.string() })
        .partial()
        .optional(),
    }),
  ),
});

/** A batch's body is up to 200 MB: its upload may take a while. */
const CREATE_TIMEOUT_MS = 5 * 60_000;
const CALL_TIMEOUT_MS = 60_000;
/**
 * 4xx statuses on create that do not show the batch was not stored: a
 * timeout or a rate limit, which a gateway may answer after the upload.
 */
const UNKNOWN_OUTCOME = new Set([408, 429]);
/** Pages of 100 batches read to find one just created. */
const MAX_LIST_PAGES = 10;

function enc(id: string): string {
  return encodeURIComponent(id);
}

function isString(value: string | null | undefined): value is string {
  return typeof value === "string" && value.length > 0;
}
