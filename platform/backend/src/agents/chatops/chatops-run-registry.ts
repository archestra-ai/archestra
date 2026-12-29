/**
 * In-memory registry of in-flight chatops agent runs, keyed by channel thread.
 *
 * ChatOps messages are processed fire-and-forget and fully concurrently: a user
 * can send several messages in a thread, each spinning up its own (potentially
 * long) agent turn, before deciding to mute the bot. Muting only dropped the
 * sticky auto-reply for FUTURE messages — the already-running turns kept going
 * and still posted their replies, so the user got answers after asking for
 * silence.
 *
 * This registry lets a mute abort those runs. Each turn registers an
 * AbortController for its thread; muting the thread aborts every controller
 * registered for it, so their model requests stop instead of running to
 * completion. The signal is threaded down into the agent run (see
 * `A2AManager.sendMessage` → `executeA2AMessage`), which passes it to the AI SDK
 * `streamText` call.
 *
 * Scope: this is a per-process registry, so it cancels the compute of runs
 * executing on the SAME pod that received the mute — the whole story for
 * single-pod deployments and for Slack socket-mode (one pod owns the socket, so
 * a thread's messages and its mute land together). For multi-pod webhook
 * deployments a mute may land on a different pod than a given run; the durable
 * cross-pod guarantee that no reply is posted after a mute is provided
 * separately by the distributed mute marker (see `channel-activation.ts`), which
 * every pod consults before replying. This registry is the compute-saving
 * fast-path; the marker is the correctness backstop.
 */

import logger from "@/logging";
import type { ChatOpsProviderType } from "@/types/chatops";

interface ChatOpsThreadKey {
  provider: ChatOpsProviderType;
  channelId: string;
  /**
   * Thread root identifier. Callers that lack one (direct messages, which can't
   * be muted anyway) pass the channel id, matching how runs are keyed — so a DM
   * run is registered under a key a mute can never target.
   */
  threadId: string;
  /**
   * The bot this run answers for, when several bots share a thread (Slack bots
   * pinned to an agent): stopping one bot leaves the others' runs alone.
   */
  scope?: string;
}

/**
 * Follow-up supersede marker: when a run registers with this option and
 * another run for the same thread AND sender is already in flight, the older
 * of the two (by `sequence`) is aborted. A user double-texting mid-generation
 * gets one reply — to their latest message, with the earlier message in
 * context — instead of a stale answer followed by a fresh one. This registry is
 * the compute-saving fast-path on one process; a follow-up another replica
 * handles, or one delivered out of order, is caught by the shared marker in
 * `follow-up-marker.ts`, which every run checks before it replies. Another
 * sender's run in the same thread is left alone: their message may be about
 * something else, and each person still gets an answer.
 *
 * `sequence` orders the sender's messages (Telegram message_id, or a
 * timestamp): registration order can invert message order when updates are
 * dispatched concurrently, so the comparison decides which run survives.
 */
interface ChatOpsRunSupersede {
  senderId: string;
  sequence: number;
}

/**
 * What a newer run learns about an older run of the same sender that it
 * superseded. `settled` resolves once the older run finished tearing down (its
 * partial reply removed, its typing indicator cleared). `toolNames` lists the
 * tools the older run had already started: they may have taken effect, so the
 * newer run is told rather than left to repeat them.
 */
export interface ChatOpsSupersededRun {
  settled: Promise<void>;
  toolNames: readonly string[];
}

interface ChatOpsRunEntry {
  controller: AbortController;
  supersede?: ChatOpsRunSupersede;
  toolNames: string[];
  settled: Promise<void>;
  markSettled: () => void;
  /** Older runs this one superseded, directly or through a chain of follow-ups. */
  predecessors: Set<ChatOpsRunEntry>;
}

/**
 * Whether a run was aborted because the sender's follow-up superseded it, as
 * opposed to the thread being stopped or muted. A superseded run's partial
 * output is noise; a stopped run's partial output is what the user chose to
 * keep.
 */
export function wasRunSuperseded(signal: AbortSignal): boolean {
  return signal.aborted && signal.reason instanceof RunSupersededError;
}

class ChatOpsRunRegistry {
  private readonly runs = new Map<string, Set<ChatOpsRunEntry>>();

  /**
   * Register an in-flight run for a thread. Returns the run's abort signal (to
   * thread into the agent run) and an `unregister` callback the caller
   * MUST invoke in a `finally` once the run settles, so the controller is not
   * retained after it completes.
   *
   * With `supersede` set, an older in-flight run for the same thread+sender is
   * aborted — or this run is aborted immediately when the in-flight one is
   * newer (a late-dispatched stale message: its turn still gets recorded, but
   * no reply is posted for it).
   */
  register(
    key: ChatOpsThreadKey,
    options?: { supersede?: ChatOpsRunSupersede },
  ): {
    signal: AbortSignal;
    unregister: () => void;
    /** Note a tool the run started, for the follow-up that may supersede it. */
    recordToolCall: (toolName: string) => void;
    /** Older runs of this sender that this registration superseded. */
    supersededRuns: ChatOpsSupersededRun[];
  } {
    const cacheKey = this.threadCacheKey(key);
    let markSettled = () => {};
    const entry: ChatOpsRunEntry = {
      controller: new AbortController(),
      supersede: options?.supersede,
      toolNames: [],
      settled: new Promise<void>((resolve) => {
        markSettled = resolve;
      }),
      markSettled: () => markSettled(),
      predecessors: new Set(),
    };

    let entries = this.runs.get(cacheKey);
    if (!entries) {
      entries = new Set();
      this.runs.set(cacheKey, entries);
    }

    if (entry.supersede) {
      for (const existing of entries) {
        if (
          !existing.supersede ||
          existing.supersede.senderId !== entry.supersede.senderId
        ) {
          continue;
        }
        if (existing.controller.signal.aborted) {
          // Superseded by a message between the two and possibly still
          // winding down: its tool calls matter to this run as well.
          if (wasRunSuperseded(existing.controller.signal)) {
            // A newer message than this one already ran: this late-delivered
            // one is stale and gets no reply.
            if (existing.supersede.sequence > entry.supersede.sequence) {
              entry.controller.abort(new RunSupersededError());
              continue;
            }
            entry.predecessors.add(existing);
            for (const earlier of existing.predecessors) {
              entry.predecessors.add(earlier);
            }
          }
          continue;
        }
        const loser =
          existing.supersede.sequence <= entry.supersede.sequence
            ? existing
            : entry;
        loser.controller.abort(new RunSupersededError());
        if (loser === existing) {
          entry.predecessors.add(existing);
          for (const earlier of existing.predecessors) {
            entry.predecessors.add(earlier);
          }
        }
        logger.info(
          {
            provider: key.provider,
            channelId: key.channelId,
            threadId: key.threadId,
            supersededSequence: loser.supersede?.sequence,
            bySequence: (loser === existing ? entry : existing).supersede
              ?.sequence,
          },
          "[ChatOps] Superseded in-flight run by the sender's follow-up message",
        );
      }
    }

    entries.add(entry);

    return {
      signal: entry.controller.signal,
      recordToolCall: (toolName) => {
        if (!entry.toolNames.includes(toolName)) {
          entry.toolNames.push(toolName);
        }
      },
      supersededRuns: [...entry.predecessors].map((predecessor) => ({
        settled: predecessor.settled,
        toolNames: predecessor.toolNames,
      })),
      unregister: () => {
        entry.markSettled();
        const set = this.runs.get(cacheKey);
        if (!set) {
          return;
        }
        set.delete(entry);
        if (set.size === 0) {
          this.runs.delete(cacheKey);
        }
      },
    };
  }

  /**
   * Abort every in-flight run registered for a thread on this process. Returns
   * how many runs were aborted (0 when none were running here). Safe to call for
   * a thread with no local runs.
   */
  cancelThread(key: ChatOpsThreadKey): number {
    const entries = this.runs.get(this.threadCacheKey(key));
    if (!entries || entries.size === 0) {
      return 0;
    }

    let aborted = 0;
    for (const entry of entries) {
      if (!entry.controller.signal.aborted) {
        entry.controller.abort();
        aborted += 1;
      }
    }

    if (aborted > 0) {
      logger.info(
        {
          provider: key.provider,
          channelId: key.channelId,
          threadId: key.threadId,
          aborted,
        },
        "[ChatOps] Cancelled in-flight runs after thread was stopped or muted",
      );
    }

    return aborted;
  }

  private threadCacheKey(key: ChatOpsThreadKey): string {
    return `${key.provider}::${key.channelId}::${key.threadId}::${key.scope ?? ""}`;
  }
}

export const chatOpsRunRegistry = new ChatOpsRunRegistry();

/**
 * Why a superseded run was aborted. An abort's reason is what the run's
 * in-flight model call rejects with, and every layer above it, the AI SDK
 * included, knows a cancellation by the name `AbortError`. Any other reason
 * reads as the provider having failed.
 */
class RunSupersededError extends Error {
  constructor() {
    super("Superseded by the sender's follow-up message");
    this.name = "AbortError";
  }
}
