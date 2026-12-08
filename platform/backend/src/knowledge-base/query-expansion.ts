import { generateText } from "ai";
import logger from "@/logging";
import {
  getProviderChatInteractionType,
  withKbObservability,
} from "./kb-interaction";
import { resolveRerankerConfig } from "./kb-llm-client";

// === Exports ===

interface ExpandedQuery {
  queryText: string;
  weight: number;
  type: "semantic" | "keyword";
}

interface QueryExpansion {
  queries: ExpandedQuery[];
  /**
   * The query asks for the single most recent item ("our last daily
   * meeting"). Retrieval then orders the best matches newest first. False
   * whenever expansion is skipped or the keyword call fails.
   */
  wantsLatest: boolean;
}

async function expandQuery(params: {
  queryText: string;
  organizationId: string;
  /** The one connector this query is scoped to, or null when it spans several. */
  connectorId?: string | null;
}): Promise<QueryExpansion> {
  const { queryText, organizationId, connectorId = null } = params;

  let rerankerConfig: Awaited<ReturnType<typeof resolveRerankerConfig>>;
  try {
    rerankerConfig = await resolveRerankerConfig(organizationId);
  } catch (error) {
    // Query expansion (which reuses the reranker model) is a non-fatal
    // enhancement. If the reranker config is unresolvable, degrade to the
    // original query rather than failing the search; the fault is surfaced at
    // save time.
    logger.warn(
      {
        organizationId,
        error: error instanceof Error ? error.message : String(error),
      },
      "[QueryExpansion] Reranker config unresolvable, skipping expansion",
    );
    return {
      queries: [{ queryText, weight: 1.0, type: "semantic" }],
      wantsLatest: false,
    };
  }
  if (!rerankerConfig) {
    logger.debug(
      { organizationId },
      "[QueryExpansion] No reranker config available, skipping expansion",
    );
    return {
      queries: [{ queryText, weight: 1.0, type: "semantic" }],
      wantsLatest: false,
    };
  }
  if (rerankerConfig.kind !== "llm") {
    // A dedicated rerank-API model (Cohere Rerank) can only score documents —
    // it cannot generate rephrasings, so expansion degrades like an
    // unconfigured reranker.
    logger.debug(
      { organizationId },
      "[QueryExpansion] Reranker is a native rerank model, skipping expansion",
    );
    return {
      queries: [{ queryText, weight: 1.0, type: "semantic" }],
      wantsLatest: false,
    };
  }

  const [semanticResult, keywordResult] = await Promise.allSettled([
    semanticRephrase({ queryText, rerankerConfig, connectorId }),
    keywordExpansion({ queryText, rerankerConfig, connectorId }),
  ]);

  const queries: ExpandedQuery[] = [
    { queryText, weight: ORIGINAL_QUERY_WEIGHT, type: "semantic" },
  ];

  if (semanticResult.status === "fulfilled" && semanticResult.value) {
    // Query text is user content — payloads only at debug.
    logger.debug(
      { type: "semantic", queryText: semanticResult.value },
      "[QueryExpansion] Generated semantic rephrase",
    );
    queries.push({
      queryText: semanticResult.value,
      weight: LLM_SEMANTIC_QUERY_WEIGHT,
      type: "semantic",
    });
  } else if (semanticResult.status === "rejected") {
    logger.warn(
      { error: semanticResult.reason },
      "[QueryExpansion] Semantic rephrase failed",
    );
  }

  if (
    keywordResult.status === "fulfilled" &&
    keywordResult.value.keywords.length > 0
  ) {
    for (const kw of keywordResult.value.keywords) {
      logger.debug(
        { type: "keyword", queryText: kw },
        "[QueryExpansion] Generated keyword query",
      );
      queries.push({
        queryText: kw,
        weight: LLM_KEYWORD_QUERY_WEIGHT,
        type: "keyword",
      });
    }
  } else if (keywordResult.status === "rejected") {
    logger.warn(
      { error: keywordResult.reason },
      "[QueryExpansion] Keyword expansion failed",
    );
  }

  const deduped = deduplicateQueries(queries);

  const wantsLatest =
    keywordResult.status === "fulfilled" && keywordResult.value.wantsLatest;

  logger.info(
    {
      expandedCount: deduped.length,
      queryTypes: deduped.map((q) => q.type),
      wantsLatest,
    },
    "[QueryExpansion] Expanded queries",
  );
  logger.debug(
    {
      originalQuery: queryText,
      queries: deduped.map((q) => ({
        text: q.queryText,
        weight: q.weight,
        type: q.type,
      })),
    },
    "[QueryExpansion] Expanded query texts",
  );

  return { queries: deduped, wantsLatest };
}

export { expandQuery };

// ===== Internal constants =====

const LLM_SEMANTIC_QUERY_WEIGHT = 1.3;
const LLM_KEYWORD_QUERY_WEIGHT = 1.0;
const ORIGINAL_QUERY_WEIGHT = 0.5;
const MAX_KEYWORD_QUERIES = 3;
/**
 * The line the keyword call adds when the query asks for the single most
 * recent item. Matched leniently (case, stray punctuation) because models
 * decorate lines.
 */
const LATEST_MARKER = /^[^a-z0-9]*latest[^a-z0-9]*$/i;

/** Full-text weight for keyword queries in inner hybrid RRF */
export const KEYWORD_QUERY_HYBRID_ALPHA_WEIGHT = 4.0;

// ===== Internal helpers =====

interface RerankerConfig {
  // oxlint-disable-next-line typescript/no-explicit-any -- LLM model type from Vercel AI SDK
  llmModel: any;
  modelName: string;
  provider: string;
}

function deduplicateQueries(queries: ExpandedQuery[]): ExpandedQuery[] {
  const seen = new Map<string, ExpandedQuery>();
  for (const q of queries) {
    const key = q.queryText.toLowerCase().trim();
    const existing = seen.get(key);
    if (existing) {
      existing.weight += q.weight;
    } else {
      seen.set(key, { ...q });
    }
  }
  return [...seen.values()];
}

async function semanticRephrase(params: {
  queryText: string;
  rerankerConfig: RerankerConfig;
  connectorId: string | null;
}): Promise<string | null> {
  const { queryText, rerankerConfig, connectorId } = params;
  const currentDate = new Date().toISOString().split("T")[0];

  const result = await withKbObservability({
    operationName: "chat",
    provider: rerankerConfig.provider as Parameters<
      typeof withKbObservability
    >[0]["provider"],
    model: rerankerConfig.modelName,
    source: "knowledge:query-expansion",
    connectorId,
    type: getProviderChatInteractionType(
      rerankerConfig.provider as Parameters<
        typeof getProviderChatInteractionType
      >[0],
    ),
    callback: () =>
      generateText({
        model: rerankerConfig.llmModel,
        system: SEMANTIC_QUERY_REPHRASE_SYSTEM_PROMPT.replace(
          "{current_date}",
          currentDate,
        ),
        prompt: SEMANTIC_QUERY_REPHRASE_USER_PROMPT.replace(
          "{user_query}",
          queryText,
        ),
      }),
    buildInteraction: (res) =>
      buildQueryExpansionInteraction(rerankerConfig, queryText, res),
  });

  const text = result.text?.trim();
  return text || null;
}

async function keywordExpansion(params: {
  queryText: string;
  rerankerConfig: RerankerConfig;
  connectorId: string | null;
}): Promise<{ keywords: string[]; wantsLatest: boolean }> {
  const { queryText, rerankerConfig, connectorId } = params;
  const now = new Date();

  const result = await withKbObservability({
    operationName: "chat",
    provider: rerankerConfig.provider as Parameters<
      typeof withKbObservability
    >[0]["provider"],
    model: rerankerConfig.modelName,
    source: "knowledge:query-expansion",
    connectorId,
    type: getProviderChatInteractionType(
      rerankerConfig.provider as Parameters<
        typeof getProviderChatInteractionType
      >[0],
    ),
    callback: () =>
      generateText({
        model: rerankerConfig.llmModel,
        system: fillPromptDates(KEYWORD_REPHRASE_SYSTEM_PROMPT, now),
        // Dates go in before the query, so a query that happens to contain
        // placeholder text reaches the model as written.
        prompt: fillPromptDates(KEYWORD_REPHRASE_USER_PROMPT, now).replace(
          "{user_query}",
          queryText,
        ),
      }),
    buildInteraction: (res) =>
      buildQueryExpansionInteraction(rerankerConfig, queryText, res),
  });

  const text = result.text?.trim();
  if (!text) return { keywords: [], wantsLatest: false };

  const lines = text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  // The marker is removed wherever it appears, before the cap, so it never
  // costs a keyword query its slot.
  return {
    keywords: lines
      .filter((line) => !LATEST_MARKER.test(line))
      .slice(0, MAX_KEYWORD_QUERIES),
    wantsLatest: lines.some((line) => LATEST_MARKER.test(line)),
  };
}

/**
 * Fills the date placeholders of a prompt from the real clock, in UTC like
 * `{current_date}` always was. The recency examples in the keyword prompt use
 * these, so the model never sees a stale example date it could copy.
 */
function fillPromptDates(template: string, now: Date): string {
  const isoDay = (date: Date) => date.toISOString().slice(0, 10);
  const yesterday = new Date(now);
  yesterday.setUTCDate(now.getUTCDate() - 1);
  const monthName = now.toLocaleString("en-US", {
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });
  return template
    .replaceAll("{current_date}", isoDay(now))
    .replaceAll("{yesterday}", isoDay(yesterday))
    .replaceAll("{this_month}", isoDay(now).slice(0, 7))
    .replaceAll("{this_month_name}", monthName);
}

function buildQueryExpansionInteraction(
  config: { modelName: string; provider: string },
  prompt: string,
  // oxlint-disable-next-line typescript/no-explicit-any -- Vercel AI SDK result type is complex
  result: any,
) {
  const usage = result.usage as
    | { promptTokens?: number; completionTokens?: number }
    | undefined;

  return {
    request: {
      model: config.modelName,
      messages: [{ role: "user" as const, content: prompt }],
    },
    response: {
      id: `query-expansion-${crypto.randomUUID()}`,
      object: "chat.completion" as const,
      created: Math.floor(Date.now() / 1000),
      model: config.modelName,
      choices: [
        {
          index: 0,
          message: {
            role: "assistant" as const,
            content: result.text ?? "",
            refusal: null,
          },
          finish_reason: "stop" as const,
          logprobs: null,
        },
      ],
      usage: {
        prompt_tokens: usage?.promptTokens ?? 0,
        completion_tokens: usage?.completionTokens ?? 0,
        total_tokens:
          (usage?.promptTokens ?? 0) + (usage?.completionTokens ?? 0),
      },
    },
    model: config.modelName,
    inputTokens: usage?.promptTokens ?? 0,
    outputTokens: usage?.completionTokens ?? 0,
  };
}

// ===== Prompts =====

const SEMANTIC_QUERY_REPHRASE_SYSTEM_PROMPT = `You convert a user's message into a single standalone search query optimized for semantic (embedding-based) retrieval. The output must be natural language that preserves the user's intent. Keep it as close to the original phrasing as possible — only modify when doing so clearly improves retrieval.

The current date is {current_date}.`;

const SEMANTIC_QUERY_REPHRASE_USER_PROMPT = `Rewrite the query below into a single self-contained search query. Most of the time the original wording is already good enough — return it as-is unless a change clearly helps retrieval.

When to modify:
1. Strip conversational framing that adds no search value:
"Could you pull up the runbook for the payment gateway?" -> "runbook for the payment gateway"
"Tell me everything we have about the Q4 forecast" -> "Q4 forecast"

2. Preserve identifiers, codes, and domain-specific terms exactly as written — never paraphrase them:
"What happened with INC40298173?" -> keep "INC40298173" verbatim

CRITICAL: Output ONLY the final query. No explanations, labels, or extra text.

User query:
{user_query}`;

const KEYWORD_REPHRASE_SYSTEM_PROMPT = `You generate keyword queries for a BM25 full-text search engine. Each query should be a short set of tokens designed to match document text. Output pure keywords — no filler words or natural language sentences.

The current date is {current_date}.`;

const KEYWORD_REPHRASE_USER_PROMPT = `Produce up to 3 keyword queries (one per line) to help a full-text search engine find documents relevant to the query below. Each query should use different terms to maximize recall.

Rules:
- Keywords only — no sentences, no filler words
- Keep each query as short as possible while capturing the intent
- Never paraphrase identifiers, ticket numbers, error codes, or domain-specific jargon — use them verbatim
- Vary the terms across queries; do not repeat the same keywords
- When the query contains a date or time period, expand it into the specific dates it covers. For example, for "september 2025" produce queries like "2025-09", "Sep 2025", "September 2025", "09/2025"
- When the query asks for the most recent item or for a period relative to now ("latest", "last", "most recent", "newest", "today", "yesterday", "this week"), resolve it against the current date ({current_date}). Put the topic keywords alone on the first line, with no date, so undated documents still match. Then add up to two lines that each pair the same topic keywords with one resolved date or month, written in a different date format on each line (repeating the topic keywords here is fine). For example, "notes from our latest standup" gives "standup notes", "standup notes {this_month}", "standup notes {this_month_name}"; "yesterday's incident report" gives "incident report", "incident report {yesterday}"
- "last" that means an order or a figure of speech rather than a time ("last resort", "the last step of the runbook") is not a date: give ordinary keywords and no dates
- When the query asks for the single most recent item ("latest", "last", "newest", "most recent", as in "our last daily meeting"), add one final line that is exactly LATEST. Do not add it for a period ("today", "yesterday", "this week"), for an explicit date, or for "last" as an order or figure of speech

CRITICAL: Output ONLY the keyword queries, one per line, plus the LATEST line when it applies. No numbering, bullets, or commentary.

User query:
{user_query}`;
