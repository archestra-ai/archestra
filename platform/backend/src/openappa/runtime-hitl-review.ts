import { createHash } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import { TimeInMs } from "@archestra/shared";
import { type AllowedCacheKey, CacheKey, cacheManager } from "@/cache-manager";
import logger from "@/logging";
import AgentRunModel from "@/models/agent-run";
import type { AgentWorkspace } from "@/types/agent-workspace";
import {
  getHitlReview,
  peekHitlDecision,
  recordHitlRuling,
  renewHitlReview,
  sealHitlClosure,
} from "./hitl-review";
import { hitlInspectionDigest } from "./hitl-review-overview";
import {
  acceptedScope,
  displayedReview,
  reviewedCallArguments,
  reviewedToolLabel,
} from "./review-display";
import type { OpenAppaSession } from "./service";

/**
 * Reviews of calls an Agent Runtime run makes. The run's client shares its
 * container with the model's shell, so an answer that arrives through the
 * client proves no person gave it. These reviews are answered on the run page,
 * by a signed-in person, and the run only waits for the result.
 */

/** How long a run waits for its owner, the same as a client's own form. */
const RUNTIME_HITL_TTL_MS = 10 * TimeInMs.Minute;

/**
 * How long one tool call waits. MCP clients give up on a call after a minute
 * or more, so the agent calls again instead of holding one call open.
 */
const RUNTIME_HITL_WAIT_MS = 45 * TimeInMs.Second;
const RUNTIME_HITL_POLL_MS = TimeInMs.Second;

type RuntimeHitlReview = {
  offerId: string;
  session: OpenAppaSession;
  expiresAt: number;
};

/** What the run page shows for one pending review. */
type RuntimeHitlReviewView = {
  offerId: string;
  /** Binds the answer to the review as it was shown. */
  digest: string;
  text: string;
  tool: string | null;
  arguments: string | null;
  /** What approving also accepts. Null when unknown: `text` says it then. */
  coverage: string[] | null;
  expiresAt: Date;
};

/**
 * Puts a staged review on the run page and waits for its answer. `pending`
 * means nobody answered yet and the agent may ask again.
 */
export async function awaitRuntimeHitlReview(params: {
  workspace: AgentWorkspace;
  session: OpenAppaSession;
  offerId: string;
  signal?: AbortSignal;
  /** @internal shortened by tests */
  waitMs?: number;
}): Promise<"decided" | "pending"> {
  const { workspace, session, offerId, signal } = params;
  const expiresAt = await publishReview({ workspace, session, offerId });
  await showAttention(workspace, true);
  const waitMs = params.waitMs ?? RUNTIME_HITL_WAIT_MS;
  const waitUntil = Date.now() + waitMs;
  // While a call waits here it picks the answer up itself; without one, the
  // answer has to wake the run.
  const waiter = waiterKey(workspace, offerId);
  await cacheManager.set(waiter, true, waitMs + 5 * TimeInMs.Second);
  try {
    return await waitForRuling({
      workspace,
      session,
      offerId,
      expiresAt,
      waitUntil,
      signal,
    });
  } finally {
    await cacheManager.delete(waiter);
  }
}

async function waitForRuling(params: {
  workspace: AgentWorkspace;
  session: OpenAppaSession;
  offerId: string;
  expiresAt: number;
  waitUntil: number;
  signal?: AbortSignal;
}): Promise<"decided" | "pending"> {
  const { workspace, session, offerId, expiresAt, waitUntil, signal } = params;
  while (!signal?.aborted) {
    if (await peekHitlDecision({ session, offerId })) {
      await settleAttention(workspace);
      return "decided";
    }
    if (Date.now() >= expiresAt) {
      await sealHitlClosure({ session, offerId, closure: "unanswered" });
      await settleAttention(workspace);
      return "decided";
    }
    if (Date.now() >= waitUntil) return "pending";
    try {
      await setTimeout(RUNTIME_HITL_POLL_MS, undefined, { signal });
    } catch {
      return "pending";
    }
  }
  return "pending";
}

/** The oldest review the run still waits on. */
export async function readRuntimeHitlReview(
  workspace: Pick<AgentWorkspace, "id" | "organizationId">,
): Promise<RuntimeHitlReviewView | undefined> {
  for (const entry of await publishedReviews(workspace)) {
    const review = await pendingReview(entry);
    if (!review) continue;
    const shown = displayedReview(review);
    const args = reviewedCallArguments(shown);
    return {
      offerId: entry.offerId,
      digest: hitlInspectionDigest(review),
      text: shown.text,
      tool: shown.tool ? reviewedToolLabel(shown.tool) : null,
      arguments: args ? JSON.stringify(args) : (shown.arguments ?? null),
      coverage: acceptedScope(shown.scope ?? undefined) ?? null,
      expiresAt: new Date(entry.expiresAt),
    };
  }
  return undefined;
}

/** Records the answer of a person the caller has already authorized. */
export async function decideRuntimeHitlReview(params: {
  workspace: AgentWorkspace;
  offerId: string;
  digest: string;
  decision: "approve" | "deny";
}): Promise<
  { status: "recorded"; awaited: boolean } | { status: "not_pending" }
> {
  const { workspace, offerId } = params;
  const entry = (await publishedReviews(workspace)).find(
    (each) => each.offerId === offerId,
  );
  if (!entry || !(await pendingReview(entry))) return { status: "not_pending" };
  const recorded = await recordHitlRuling({
    session: entry.session,
    offerId,
    ruling: params.decision,
    answeredBy: "person",
    digest: params.digest,
  });
  if (!recorded) return { status: "not_pending" };
  await settleAttention(workspace);
  return {
    status: "recorded",
    awaited: Boolean(await cacheManager.get(waiterKey(workspace, offerId))),
  };
}

async function publishReview(params: {
  workspace: AgentWorkspace;
  session: OpenAppaSession;
  offerId: string;
}): Promise<number> {
  const { workspace, session, offerId } = params;
  const published = (await publishedReviews(workspace)).find(
    (entry) => entry.offerId === offerId,
  );
  // Asking again keeps the first deadline, so a run cannot wait forever.
  if (published) return published.expiresAt;
  const entry: RuntimeHitlReview = {
    offerId,
    session: {
      organization_id: session.organization_id,
      session_id: session.session_id,
      ...(session.caller_id ? { caller_id: session.caller_id } : {}),
      ...(session.parent_id ? { parent_id: session.parent_id } : {}),
    },
    expiresAt: Date.now() + RUNTIME_HITL_TTL_MS,
  };
  // The staged review must outlive the time the owner has to answer it.
  await renewHitlReview({ session, offerId });
  await cacheManager.appendToList({
    key: indexKey(workspace),
    value: entry,
    ttl: 2 * RUNTIME_HITL_TTL_MS,
  });
  return entry.expiresAt;
}

async function publishedReviews(
  workspace: Pick<AgentWorkspace, "id" | "organizationId">,
): Promise<RuntimeHitlReview[]> {
  const entries = await cacheManager.get<RuntimeHitlReview[]>(
    indexKey(workspace),
    { throwOnError: true },
  );
  return entries ?? [];
}

async function pendingReview(entry: RuntimeHitlReview) {
  if (Date.now() >= entry.expiresAt) return undefined;
  if (await peekHitlDecision(entry)) return undefined;
  return getHitlReview(entry);
}

async function settleAttention(workspace: AgentWorkspace): Promise<void> {
  if (await readRuntimeHitlReview(workspace)) return;
  await showAttention(workspace, false);
}

/** Marks the run as waiting for a person, which also notifies its thread. */
async function showAttention(
  workspace: AgentWorkspace,
  waiting: boolean,
): Promise<void> {
  if (!workspace.activeTaskId) return;
  try {
    await AgentRunModel.updateAttentionState({
      taskId: workspace.activeTaskId,
      attentionState: waiting ? "input_required" : null,
    });
  } catch (err) {
    // The review itself stands: only its notice is lost.
    logger.warn(
      { err, taskId: workspace.activeTaskId },
      "Could not update the attention state of a run with a pending review",
    );
  }
}

function waiterKey(
  workspace: Pick<AgentWorkspace, "id" | "organizationId">,
  offerId: string,
): AllowedCacheKey {
  return `${indexKey(workspace)}-${createHash("sha256").update(offerId).digest("base64url")}`;
}

function indexKey(
  workspace: Pick<AgentWorkspace, "id" | "organizationId">,
): AllowedCacheKey {
  const scope = createHash("sha256")
    .update(JSON.stringify([workspace.organizationId, workspace.id]))
    .digest("base64url");
  return `${CacheKey.OpenAppaRuntimeHitlReview}-${scope}`;
}
