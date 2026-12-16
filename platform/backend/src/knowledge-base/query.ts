import {
  addNomicTaskPrefix,
  buildChunkRef,
  type TextSearchLanguage,
} from "@archestra/shared";
import config from "@/config";
import logger from "@/logging";
import { KbChunkModel, OrganizationModel } from "@/models";
import type { Bm25Tuning, VectorSearchResult } from "@/models/kb-chunk";
import KbDocumentAccessModel from "@/models/kb-document-access";
import type { GrantPrincipal } from "@/models/resource-permission-subject";
import * as metrics from "@/observability/metrics";
import type { AclEntry, KbDocumentMetadataFilter } from "@/types";
import { expandChunkContext } from "./context-expansion";
import { callEmbedding, getEmbeddingDiscriminator } from "./embedding-clients";
import {
  EmbeddingDimensionMismatchError,
  KnowledgeBaseSearchTimeoutError,
  normalizeEmbeddingError,
} from "./errors";
import {
  buildEmbeddingInteraction,
  withKbObservability,
} from "./kb-interaction";
import { type EmbeddingConfig, resolveEmbeddingConfig } from "./kb-llm-client";
import { isMediaChunkContent, parseImageDataUrl } from "./media-chunk";
import {
  collapseParentSiblings,
  resolveParentPassages,
} from "./parent-passage";
import {
  expandQuery,
  KEYWORD_QUERY_HYBRID_ALPHA_WEIGHT,
} from "./query-expansion";
import rerank from "./reranker";
import type { KnowledgeRetrievalBackend } from "./retrieval-backend";
import { knowledgeRetrievalBackend } from "./retrieval-backends/registry";
import { verifyExternalRetrievalResults } from "./retrieval-result-verifier";
import reciprocalRankFusion from "./rrf";

interface ChunkResult {
  /**
   * What the model reads. For a media chunk this is a short descriptor, never
   * the payload: the stored content is a base64 data URL (a 180KB image is
   * ~45-60k tokens of unreadable text), and the bytes travel out-of-band via
   * `media` instead.
   */
  content: string;
  score: number;
  chunkIndex: number;
  metadata: Record<string, unknown> | null;
  /**
   * Stable, model-visible citation anchor (`documentId#chunkIndex`). The model
   * is asked to tag verbatim quotes with it, and quote verification matches a
   * quote back against the chunk it names. Derived, not stored — no schema
   * change.
   */
  ref: string;
  /**
   * Present only for a media chunk: the payload the caller may deliver to a
   * vision-capable model as an image part, plus its type. Text chunks omit it.
   */
  media?: { kind: "image"; mimeType: string; data: string };
  citation: {
    title: string;
    sourceUrl: string | null;
    documentId: string;
    sourceId: string | null;
    connectorType: string | null;
  };
}

/** How many times the usual candidate window a latest-item query searches. */
const LATEST_QUERY_WINDOW_MULTIPLIER = 2;

/** @public — extension point for alternate knowledge retrieval backends. */
export class QueryService {
  constructor(
    private readonly retrievalBackend: KnowledgeRetrievalBackend = knowledgeRetrievalBackend,
  ) {}

  async query(params: {
    connectorIds: string[];
    organizationId: string;
    queryText: string;
    userAcl: AclEntry[];
    bypassAcl?: boolean;
    /**
     * Defense-in-depth environment isolation. When provided (incl. `null` =
     * Default), the chunk search also requires the chunk's connector to be in
     * this environment, so a stray cross-env connectorId cannot leak results.
     */
    environmentId?: string | null;
    /**
     * Narrows the search to documents whose connector-supplied `metadata`
     * satisfies this predicate — the "which subset of this connector" control,
     * kept separate from `userAcl`, which decides what the caller may read.
     * Composed as an additional AND, so it can only ever shrink the result.
     */
    metadataFilter?: KbDocumentMetadataFilter;
    limit?: number;
  }): Promise<ChunkResult[]> {
    const {
      connectorIds,
      organizationId,
      queryText,
      bypassAcl = false,
      environmentId,
      metadataFilter,
      limit = 10,
    } = params;
    if (connectorIds.length === 0) return [];
    if (!bypassAcl && params.userAcl.length === 0) return [];
    // Every retrieval stage below checks the same caller's grants.
    const grantPrincipals = bypassAcl
      ? null
      : await KbDocumentAccessModel.resolvePrincipals({
          userAcl: params.userAcl,
          organizationId,
        });

    const queryStartTime = Date.now();
    const hybridEnabled = config.kb.hybridSearchEnabled;
    const overFetchLimit = hybridEnabled ? limit * 2 : limit;

    const embeddingConfig = await resolveEmbeddingConfig(organizationId);
    if (!embeddingConfig) {
      logger.warn(
        { organizationId, connectorIds },
        "[QueryService] No embedding API key configured, cannot query",
      );
      return [];
    }

    // A query scoped to one connector attributes its LLM calls to it; a fan-out
    // across several has no single connector to name.
    const connectorId = connectorIds.length === 1 ? connectorIds[0] : null;

    // Resolved once and passed down: the keyword search needs the languages as
    // bound parameters to keep its tsquery index-eligible (see fullTextSearch).
    const [{ queries: expandedQueries, wantsLatest }, searchLanguages] =
      await Promise.all([
        expandQuery({ queryText, organizationId, connectorId }),
        hybridEnabled
          ? this.retrievalBackend.getTextSearchLanguages(connectorIds)
          : Promise.resolve([]),
      ]);

    // A query for the latest item ("our last daily meeting") is ordered by
    // document date after reranking, but only among the candidates that reach
    // the reranker. The newest document is often not the best text match, so
    // these queries reach further down each lane's ranking. Other queries keep
    // the usual window, and so the usual rerank cost.
    const candidateLimit = wantsLatest
      ? overFetchLimit * LATEST_QUERY_WINDOW_MULTIPLIER
      : overFetchLimit;

    const bm25 = hybridEnabled
      ? await this.resolveBm25(organizationId, searchLanguages, connectorIds)
      : undefined;

    // A latest-item query also fetches the newest documents matching its topic
    // (the undated first keyword query), alongside the ranked lanes. In a long
    // series of near-identical documents the newest is often not among the
    // best text matches, so neither lane would ever surface it.
    const recentTopic =
      wantsLatest && hybridEnabled
        ? expandedQueries.find((eq) => eq.type === "keyword")?.queryText
        : undefined;
    const recentMatchesPromise = recentTopic
      ? this.findRecentMatches({
          connectorIds,
          queryText: recentTopic,
          languages: searchLanguages,
          userAcl: params.userAcl,
          grantPrincipals,
          bypassAcl,
          environmentId,
          metadataFilter,
          limit,
        })
      : Promise.resolve([]);

    const perQueryResults = await Promise.all(
      expandedQueries.map((eq) =>
        this.searchSingleQuery({
          queryText: eq.queryText,
          embeddingConfig,
          connectorIds,
          connectorId,
          limit: candidateLimit,
          userAcl: params.userAcl,
          grantPrincipals,
          bypassAcl,
          environmentId,
          metadataFilter,
          type: eq.type,
          hybridEnabled,
          searchLanguages,
          bm25,
        }),
      ),
    );

    // Search-lane degradation: a lane cut by the statement timeout was dropped
    // (logged + metered in searchSingleQuery) and the rest merged. Only when
    // EVERY lane of every expanded query timed out is there genuinely nothing
    // to serve — surface that as an actionable error rather than an empty
    // result a caller would read as "no matching documents".
    const lanesAttempted = perQueryResults.reduce(
      (n, r) => n + r.lanesAttempted,
      0,
    );
    const lanesTimedOut = perQueryResults.reduce(
      (n, r) => n + r.lanesTimedOut,
      0,
    );
    if (lanesAttempted > 0 && lanesTimedOut === lanesAttempted) {
      throw new KnowledgeBaseSearchTimeoutError(
        config.kb.searchStatementTimeoutMillis ||
          config.database.statementTimeoutMillis,
      );
    }

    const weights = expandedQueries.map((eq) => eq.weight);

    const merged = reciprocalRankFusion<VectorSearchResult>({
      rankings: perQueryResults.map((r) => r.rows),
      idExtractor: (row) => row.id,
      weights,
      k: 50,
    });

    // Empty results can mean "no matching documents" (normal) OR that the
    // documents were ingested at a different embedding dimension than the one now
    // configured — in which case the search targeted an empty per-dimension column
    // and silently found nothing. Distinguish them so the latter surfaces as an
    // actionable error instead of a puzzling empty result.
    if (merged.length === 0) {
      const populated =
        await this.retrievalBackend.getPopulatedEmbeddingDimensions(
          connectorIds,
        );
      const mismatch = findEmbeddingDimensionMismatch(
        populated,
        embeddingConfig.dimensions,
      );
      if (mismatch) {
        throw new EmbeddingDimensionMismatchError(
          embeddingConfig.model,
          embeddingConfig.dimensions,
          mismatch,
        );
      }
    }

    // Under parent/child indexing, small chunks make near-duplicate hits
    // likely: several children of one passage match, and each would resolve to
    // that same passage below. Collapse to the best-ranked child of each
    // passage here — on the full fused list, before ANY truncation — so both
    // the rerank and the final result set are spent on distinct passages
    // rather than on the same text repeated.
    //
    // Doing it here rather than after the rerank is what keeps the pattern
    // affordable. Collapsing later would leave the over-fetch window filled
    // with duplicates and force it wider to compensate, which costs a bigger
    // rerank on every query. The price is that a passage is represented by its
    // fusion-best child rather than its rerank-best one — and since every
    // sibling resolves to the very same passage text, that choice only decides
    // which chunk the citation names.
    const preCollapseCount = merged.length;
    const deduped = collapseParentSiblings(merged);
    const collapsedCount = preCollapseCount - deduped.length;

    let topResults = deduped.slice(0, candidateLimit);

    // The newest matching documents join the candidates the reranker scores,
    // once per document, so ordering by date can pick the latest of them.
    const seenDocuments = new Set(topResults.map((row) => row.documentId));
    for (const row of await recentMatchesPromise) {
      if (seenDocuments.has(row.documentId)) continue;
      seenDocuments.add(row.documentId);
      topResults.push(row);
    }

    const preRerankCount = topResults.length;
    topResults = await rerank({
      queryText,
      chunks: topResults,
      organizationId,
      connectorId,
      orderByRecency: wantsLatest,
    });
    topResults = topResults.slice(0, limit);

    // Widen each surviving hit into the passage the model should read, by
    // whichever of the two mechanisms applies to it: a child chunk is resolved
    // to its parent passage, and a chunk that IS a passage is widened by its
    // neighbours. Never both on one hit — see parent-passage.ts.
    //
    // Deliberately after the rerank and the slice: widening must not change
    // what ranks or how many results come back, and widening chunks the rerank
    // was about to drop would be wasted queries.
    //
    // Both are strictly enhancements, so they degrade rather than fail: a user
    // asking a question is far better served by the ranked chunks than by an
    // error because a widening query failed.
    try {
      topResults = await resolveParentPassages({
        results: topResults,
        userAcl: params.userAcl,
        grantPrincipals,
        bypassAcl,
        environmentId,
        retrievalBackend: this.retrievalBackend,
      });
    } catch (error) {
      logger.warn(
        { error: error instanceof Error ? error.message : String(error) },
        "[QueryService] Parent passage resolution failed, returning child chunks",
      );
    }

    try {
      topResults = await expandChunkContext({
        results: topResults,
        radius: config.kb.contextExpansionRadius,
        userAcl: params.userAcl,
        grantPrincipals,
        bypassAcl,
        environmentId,
        retrievalBackend: this.retrievalBackend,
      });
    } catch (error) {
      logger.warn(
        { error: error instanceof Error ? error.message : String(error) },
        "[QueryService] Context expansion failed, returning unexpanded results",
      );
    }

    logger.info(
      {
        preRerankCount,
        postRerankCount: topResults.length,
        siblingHitsCollapsed: collapsedCount,
        expandedQueryCount: expandedQueries.length,
        contextExpansionRadius: config.kb.contextExpansionRadius,
        resultIds: topResults.map((r) => r.id),
      },
      "[QueryService] Final results (after rerank)",
    );
    // Titles and content previews are indexed corpus content — debug only.
    logger.debug(
      {
        results: topResults.map((r) => ({
          id: r.id,
          score: r.score,
          title: r.title,
          contentPreview: r.content.slice(0, 80),
        })),
      },
      "[QueryService] Final result previews (after rerank)",
    );

    const searchType = hybridEnabled ? "hybrid" : "vector";
    metrics.rag.reportQuery({
      searchType,
      durationSeconds: (Date.now() - queryStartTime) / 1000,
      resultCount: topResults.length,
    });

    return this.mapResults(topResults);
  }

  /**
   * The newest documents matching a latest-item query's topic. Reads
   * PostgreSQL directly, which holds the canonical chunks, ACLs and metadata
   * whatever retrieval backend is configured, so its rows need no external
   * verification. Strictly an enhancement: a failure or timeout leaves the
   * ranked lanes to answer alone.
   */
  private async findRecentMatches(
    params: Parameters<typeof KbChunkModel.findRecentMatches>[0],
  ): Promise<VectorSearchResult[]> {
    try {
      return await KbChunkModel.findRecentMatches(params);
    } catch (error) {
      logger.warn(
        { error: error instanceof Error ? error.message : String(error) },
        "[QueryService] Recent documents search failed, continuing without it",
      );
      return [];
    }
  }

  private async searchSingleQuery(params: {
    queryText: string;
    embeddingConfig: EmbeddingConfig;
    connectorIds: string[];
    /** The one connector this query is scoped to, or null when it spans several. */
    connectorId: string | null;
    limit: number;
    userAcl: AclEntry[];
    grantPrincipals?: GrantPrincipal[] | null;
    bypassAcl: boolean;
    environmentId?: string | null;
    metadataFilter?: KbDocumentMetadataFilter;
    type: "semantic" | "keyword";
    hybridEnabled: boolean;
    searchLanguages: TextSearchLanguage[];
    /** BM25 constants for the keyword lane; unset ranks it with ts_rank. */
    bm25: Bm25Tuning | undefined;
  }): Promise<SingleQuerySearchResult> {
    const {
      queryText,
      embeddingConfig,
      connectorIds,
      connectorId,
      limit,
      userAcl,
      grantPrincipals,
      bypassAcl,
      environmentId,
      metadataFilter,
      type,
      hybridEnabled,
      bm25,
      searchLanguages,
    } = params;

    // queryText is user content — payloads only at debug.
    logger.debug(
      { queryText, type, hybridEnabled },
      "[QueryService] Searching expanded query",
    );

    let embeddingResponse: Awaited<ReturnType<typeof callEmbedding>>;
    try {
      embeddingResponse = await withKbObservability({
        operationName: "embedding",
        provider: embeddingConfig.provider,
        model: embeddingConfig.model,
        source: "knowledge:embedding",
        connectorId,
        type: getEmbeddingDiscriminator(embeddingConfig.provider),
        callback: () =>
          callEmbedding({
            inputs: [
              addNomicTaskPrefix(
                embeddingConfig.model,
                queryText,
                "search_query",
              ),
            ],
            model: embeddingConfig.model,
            apiKey: embeddingConfig.apiKey,
            baseUrl: embeddingConfig.baseUrl,
            azureIdentity: embeddingConfig.azureIdentity,
            vertexAiSettings: embeddingConfig.vertexAiSettings,
            dimensions: embeddingConfig.dimensions,
            provider: embeddingConfig.provider,
            purpose: "search_query",
          }),
        buildInteraction: (
          response: Parameters<typeof buildEmbeddingInteraction>[0]["response"],
        ) =>
          buildEmbeddingInteraction({
            model: embeddingConfig.model,
            input: queryText,
            dimensions: embeddingConfig.dimensions,
            response,
          }),
      });
    } catch (error) {
      // Map the raw provider/network failure into a typed KB error naming the
      // provider/model, so the query handler can present an actionable message.
      throw normalizeEmbeddingError(error, {
        provider: embeddingConfig.provider,
        model: embeddingConfig.model,
      });
    }

    if (!embeddingResponse.data[0]?.embedding) {
      logger.warn(
        { queryLength: queryText.length },
        "[QueryService] Embedding API returned no embedding for query",
      );
      return { rows: [], lanesAttempted: 0, lanesTimedOut: 0 };
    }
    const queryEmbedding = embeddingResponse.data[0].embedding;

    // Each lane is cut individually by the search statement timeout (`null` =
    // timed out): dropping one lane degrades the merge instead of failing the
    // whole query, and the caller escalates only when every lane is gone.
    const [unverifiedVectorRows, unverifiedFullTextRows] = await Promise.all([
      runSearchLane("vector", this.retrievalBackend, () =>
        this.retrievalBackend.vectorSearch({
          connectorIds,
          queryEmbedding,
          dimensions: embeddingConfig.dimensions,
          limit,
          userAcl,
          grantPrincipals,
          bypassAcl,
          environmentId,
          metadataFilter,
        }),
      ),
      hybridEnabled
        ? runSearchLane("keyword", this.retrievalBackend, () =>
            this.retrievalBackend.keywordSearch({
              connectorIds,
              queryText,
              languages: searchLanguages,
              bm25,
              limit,
              userAcl,
              grantPrincipals,
              bypassAcl,
              environmentId,
              metadataFilter,
            }),
          )
        : Promise.resolve<VectorSearchResult[] | null>([]),
    ]);

    const [vectorRows, fullTextRows] = await Promise.all([
      this.verifyResults({
        candidates: unverifiedVectorRows,
        connectorIds,
        userAcl,
        grantPrincipals,
        bypassAcl,
        environmentId,
        metadataFilter,
      }),
      this.verifyResults({
        candidates: unverifiedFullTextRows,
        connectorIds,
        userAcl,
        grantPrincipals,
        bypassAcl,
        environmentId,
        metadataFilter,
      }),
    ]);

    const lanesAttempted = hybridEnabled ? 2 : 1;
    const lanesTimedOut =
      (vectorRows === null ? 1 : 0) +
      (hybridEnabled && fullTextRows === null ? 1 : 0);

    logger.info(
      {
        type,
        vectorCount: vectorRows?.length ?? "timed_out",
        fullTextCount: fullTextRows?.length ?? "timed_out",
      },
      "[QueryService] Expanded query search results",
    );

    if (!hybridEnabled) {
      return { rows: vectorRows ?? [], lanesAttempted, lanesTimedOut };
    }

    // Inner RRF: for keyword queries, favor BM25 (full-text)
    const innerWeights =
      type === "keyword" ? [1.0, KEYWORD_QUERY_HYBRID_ALPHA_WEIGHT] : undefined;

    const fused = reciprocalRankFusion<VectorSearchResult>({
      rankings: [vectorRows ?? [], fullTextRows ?? []],
      idExtractor: (row) => row.id,
      k: 60,
      weights: innerWeights,
      // Lane 1 is the keyword lane, which matches words: a media chunk stores a
      // base64 data URL and can never appear there. Without this the best
      // possible image — vector rank 1 — scores below any text chunk that
      // merely placed in both lanes, and the post-fusion slice drops it.
      isEligible: (row, laneIndex) =>
        laneIndex !== KEYWORD_LANE_INDEX || !isMediaChunkContent(row.content),
    });

    return { rows: fused.slice(0, limit), lanesAttempted, lanesTimedOut };
  }

  /**
   * The BM25 constants the keyword lane scores with, or `undefined` while it
   * must rank with `ts_rank` instead.
   *
   * BM25 scores by joining the corpus-statistics tables, so a text-search
   * configuration with indexed chunks but no statistics contributes no rows at
   * all — an empty keyword lane that reads like an empty corpus. The
   * statistics are rebuilt on a schedule (`kb_bm25_stats_refresh`), so they
   * can be missing right after the upgrade that introduced them, or for a
   * language first indexed since the last rebuild. Until they exist, `ts_rank`
   * ranks instead. A language with nothing indexed never triggers this (see
   * the retrieval backend's keyword-statistics check).
   *
   * The constants are an organization's Knowledge-settings override where set,
   * else the deployment default — resolved per query so a change saved in the
   * settings tab applies to the very next search (scores are computed at query
   * time from stored statistics, so nothing needs rebuilding).
   */
  private async resolveBm25(
    organizationId: string,
    searchLanguages: TextSearchLanguage[],
    connectorIds: string[],
  ): Promise<Bm25Tuning | undefined> {
    const [statsReady, org] = await Promise.all([
      this.retrievalBackend.hasKeywordStatistics(searchLanguages, connectorIds),
      OrganizationModel.getById(organizationId),
    ]);
    if (!statsReady) {
      logger.warn(
        { organizationId, searchLanguages },
        "[QueryService] BM25 corpus statistics are missing for a text-search configuration in this query; keyword search ranks with ts_rank until the kb_bm25_stats_refresh task has built them",
      );
      return undefined;
    }
    return {
      k1: org?.kbBm25K1 ?? config.kb.bm25K1,
      b: org?.kbBm25B ?? config.kb.bm25B,
    };
  }

  private async verifyResults(params: {
    candidates: VectorSearchResult[] | null;
    connectorIds: string[];
    userAcl: AclEntry[];
    grantPrincipals?: GrantPrincipal[] | null;
    bypassAcl: boolean;
    environmentId?: string | null;
    metadataFilter?: KbDocumentMetadataFilter;
  }): Promise<VectorSearchResult[] | null> {
    if (
      params.candidates === null ||
      !this.retrievalBackend.requiresResultVerification
    ) {
      return params.candidates;
    }
    return verifyExternalRetrievalResults({
      ...params,
      candidates: params.candidates,
    });
  }

  private mapResults(rows: VectorSearchResult[]): ChunkResult[] {
    return rows.map((row) => ({
      ...describeChunkContent(row),
      score: row.score,
      chunkIndex: row.chunkIndex,
      metadata: row.metadata,
      ref: buildChunkRef(row.documentId, row.chunkIndex),
      citation: {
        title: row.title,
        sourceUrl: row.sourceUrl,
        documentId: row.documentId,
        sourceId: row.sourceId ?? null,
        connectorType: row.connectorType,
      },
    }));
  }
}

export const queryService = new QueryService();

interface SingleQuerySearchResult {
  rows: VectorSearchResult[];
  /** Search statements actually issued: vector always, keyword when hybrid. */
  lanesAttempted: number;
  /** Of those, how many the database statement timeout cut. */
  lanesTimedOut: number;
}

/**
 * Run one search lane, absorbing a statement-timeout cancellation into `null`
 * (logged + metered) so the caller can merge the surviving lanes. Every other
 * failure still throws — only the timeout is a planned degradation.
 */
async function runSearchLane(
  lane: "vector" | "keyword",
  retrievalBackend: KnowledgeRetrievalBackend,
  run: () => Promise<VectorSearchResult[]>,
): Promise<VectorSearchResult[] | null> {
  try {
    return await run();
  } catch (error) {
    if (!retrievalBackend.isSearchTimeout(error)) throw error;
    metrics.rag.reportSearchLaneTimeout(lane);
    logger.warn(
      { lane },
      "[QueryService] Search lane hit the statement timeout; dropping it and merging the remaining lanes",
    );
    return null;
  }
}

/**
 * Decide whether an empty search result reflects a dimension mismatch rather than
 * a genuine no-match. Returns the ingested dimensions when NONE match the
 * configured one, or `null` when there is no conflict — either because no
 * documents are ingested (a legitimate empty result) or because documents exist
 * at the configured dimension (also a legitimate no-match).
 *
 * This runs only when the search returned nothing, so it catches the whole-corpus
 * mismatch (everything ingested at another dimension). A mixed corpus where some
 * connectors match the configured dimension and others don't is NOT fully covered
 * — those results suppress this check — but that requires connectors ingested at
 * different dimensions, which the embedding-config lock normally prevents.
 *
 * @public — pure decision helper extracted for unit testing (pgvector column
 * behavior is not exercisable in the PGlite test DB); called within this module.
 */
export function findEmbeddingDimensionMismatch(
  populatedDimensions: Set<number>,
  configuredDimension: number,
): number[] | null {
  if (populatedDimensions.size === 0) return null;
  if (populatedDimensions.has(configuredDimension)) return null;
  return [...populatedDimensions];
}

/**
 * What a caller should read for a chunk, and — for a media chunk — the payload
 * to deliver out-of-band. Text is passed through untouched.
 */
function describeChunkContent(row: VectorSearchResult): {
  content: string;
  media?: { kind: "image"; mimeType: string; data: string };
} {
  const image = parseImageDataUrl(row.content);
  if (!image) {
    return { content: row.content };
  }
  return {
    content: `[image: ${row.title} (${image.mimeType})]`,
    media: { kind: "image", mimeType: image.mimeType, data: image.data },
  };
}

/** Index of the keyword lane in the inner hybrid fusion. */
const KEYWORD_LANE_INDEX = 1;
