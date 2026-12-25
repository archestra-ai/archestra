/**
 * Shared "latest message" marker for a sender's follow-ups in a chat thread.
 *
 * The in-process run registry (see chatops-run-registry.ts) cancels a sender's
 * still-running turn when a follow-up arrives on the same process. This marker
 * is the correctness backstop for what a process cannot see: a follow-up
 * handled by another replica, and a message delivered out of order after a
 * newer one already finished. It follows the mute marker's pattern (see
 * getThreadMuteMarker): state lives in the distributed cache, every run
 * records its message, and checks the marker right before it posts.
 *
 * The marker holds the highest message sequence seen for one bot, thread and
 * sender. A run whose own sequence is lower has been overtaken by a newer
 * message and must not reply. The sequence is the platform's own message order
 * (a Slack ts, a Telegram message id), never a local clock, so replicas agree
 * without clock-skew assumptions. A failed or lapsed read counts as "not
 * overtaken", so a cache outage can never silence a reply.
 */

import { TimeInMs } from "@archestra/shared";
import { type AllowedCacheKey, CacheKey, cacheManager } from "@/cache-manager";
import logger from "@/logging";
import type { ChatOpsProviderType } from "@/types/chatops";
import { errorMessage } from "./utils";

interface FollowUpMarkerKey {
  provider: ChatOpsProviderType;
  channelId: string;
  threadId: string;
  scope?: string;
  senderId: string;
}

/**
 * Record a message as the sender's latest in the thread, keeping the highest
 * sequence when two replicas record at once. Never throws: a message that
 * cannot be recorded is still answered.
 */
export async function recordFollowUpSequence(
  params: FollowUpMarkerKey & { sequence: number },
): Promise<void> {
  const key = followUpMarkerKey(params);
  try {
    await cacheManager.withLock(key, async (cache) => {
      const current = await cache.get<number>(key);
      if (current === undefined || current < params.sequence) {
        await cache.set(key, params.sequence, FOLLOW_UP_MARKER_TTL_MS);
      }
    });
  } catch (error) {
    logger.warn(
      { error: errorMessage(error), channelId: params.channelId },
      "[ChatOps] Failed to record the latest follow-up message",
    );
  }
}

/** Whether the sender has sent a newer message in the thread than `sequence`. */
export async function isOvertakenByFollowUp(
  params: FollowUpMarkerKey & { sequence: number },
): Promise<boolean> {
  const latest = await cacheManager.get<number>(followUpMarkerKey(params));
  return typeof latest === "number" && latest > params.sequence;
}

// ===== Internal helpers =====

/**
 * Longer than any turn lives, so an answer that finishes long after its
 * follow-up still finds the marker. A later message always carries a higher
 * sequence, so a long-lived marker never blocks a genuine follow-up.
 */
const FOLLOW_UP_MARKER_TTL_MS = TimeInMs.Day;

function followUpMarkerKey(params: FollowUpMarkerKey): AllowedCacheKey {
  const scope = params.scope ? `::${params.scope}` : "";
  return `${CacheKey.ChatOpsFollowUpMarker}-${params.provider}::${params.channelId}::${params.threadId}${scope}::${params.senderId}`;
}
