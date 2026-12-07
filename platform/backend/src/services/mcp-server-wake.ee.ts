// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.

import {
  McpServerDeploymentFailedError,
  McpServerRuntimeManager,
  McpServerWakeError,
  McpServerWakePendingError,
  wakeResponseBudgetMs,
  withDeadline,
} from "@/k8s/mcp-server-runtime";
import logger from "@/logging";
import { mcpActiveUseTracker } from "@/services/mcp-active-use.ee";

// The wake that stands behind an MCP server's demand paths: a tool call, and
// opening a shell in its pod. Both hold the server's demand, then wait here
// for its pod to scale back up from idle hibernation.

/**
 * Wake the MCP server from idle hibernation and wait for its pod, holding
 * demand on it for the duration so a sweep cannot put it back to sleep
 * mid-wake. Finishing the wake stamps the server as freshly used, which gives
 * the caller a full idle window to connect. A server whose environment carries
 * a renewable credential also refreshes it around the wake, as a tool call
 * does. Returns at once for a server that is awake.
 */
export async function wakeMcpServerForDemand(
  params: WakeForDemandParams,
): Promise<void> {
  await runWhileAwake({ ...params, run: async () => {} });
}

/**
 * {@link wakeMcpServerForDemand}, then `run` inside the same demand (and
 * credential) scope, so the server cannot be put back to sleep or have its
 * credentials rotated between the wake and the work that needed it. Only the
 * wake is bounded by the budget; `run` keeps its own timeouts and is expected
 * to check the abort signal before it sends anything.
 */
export async function runWhileAwake<T>(
  params: WakeForDemandParams & { run: () => Promise<T> },
): Promise<T> {
  throwIfAborted(params.abortSignal);
  const budgetMs = params.budgetMs ?? wakeResponseBudgetMs();
  const deadlineAt = Date.now() + budgetMs;
  const remaining = () => Math.max(1, deadlineAt - Date.now());
  const wakeThenRun = async () => {
    await waitForMcpServerWake({ ...params, budgetMs: remaining() });
    throwIfAborted(params.abortSignal);
    return params.run();
  };

  if (!params.hasCredentialEnvironment) {
    return mcpActiveUseTracker.trackActiveUse(params.mcpServerId, wakeThenRun);
  }

  // The credential path refreshes and wakes before it runs its callback, so
  // that first wake sits outside waitForMcpServerWake's retry, budget and
  // abort. Bound it by the same budget and abort, and re-enter it while the
  // budget lasts, as the loop does; a verdict about the cluster is kept
  // (re-addressed to this install) so the budget can expire into it.
  let verdict: McpServerWakeError | null = null;
  for (;;) {
    let entered = false;
    let deadlineTimer: NodeJS.Timeout | undefined;
    const prefixDeadline = new Promise<never>((_, reject) => {
      deadlineTimer = setTimeout(() => {
        if (!entered) {
          reject(
            verdict ??
              new McpServerWakePendingError(params.mcpServerName, budgetMs),
          );
        }
      }, remaining());
      deadlineTimer.unref?.();
    });
    const attempt = McpServerRuntimeManager.withFreshCredentials(
      params.mcpServerId,
      () => {
        entered = true;
        clearTimeout(deadlineTimer);
        return wakeThenRun();
      },
    );
    try {
      return await raceWithAbort(
        Promise.race([attempt, prefixDeadline]),
        params.abortSignal,
      );
    } catch (error) {
      if (params.abortSignal?.aborted) throw error;
      // The budget ran out inside the loop: answer with the cluster's
      // verdict from an earlier attempt rather than a generic "still starting".
      if (error instanceof McpServerWakePendingError) throw verdict ?? error;
      if (!(error instanceof McpServerWakeError)) throw error;
      const forCaller = readdressWakeError(error, params.mcpServerName);
      if (error.concluded) verdict = forCaller;
      if (deadlineAt - Date.now() <= WAKE_RETRY_DELAY_MS) throw forCaller;
      await raceWithAbort(
        new Promise((resolve) => setTimeout(resolve, WAKE_RETRY_DELAY_MS)),
        params.abortSignal,
      );
    } finally {
      clearTimeout(deadlineTimer);
    }
  }
}

/**
 * Why a wake failed, worded for the agent that made the tool call.
 * `unexpected` marks a failure that is the platform's, not the cluster's.
 */
export function describeWakeFailure(
  error: unknown,
  mcpServerName: string,
): { agentMessage: string; unexpected: boolean } {
  if (error instanceof McpServerWakeError) {
    return { agentMessage: error.message, unexpected: false };
  }
  if (error instanceof McpServerDeploymentFailedError) {
    return {
      agentMessage: `MCP server ${mcpServerName} cannot start, and retrying will not help until its image or configuration is fixed - edit or reinstall it from the registry. ${deploymentFailureCause(error.message)}`,
      unexpected: false,
    };
  }
  return {
    agentMessage: `MCP server ${mcpServerName} could not be woken from idle hibernation: the platform failed to complete the wake. This is not a problem with the tool call - retrying may work, and an administrator can see the full failure in the platform logs.`,
    unexpected: true,
  };
}

/**
 * How long the MCP registry console (a Shell or Inspector tab) waits for a
 * hibernated server's pod to come back. The wake itself can take about a
 * minute on a cold node (image pull, scheduling).
 */
export const CONSOLE_WAKE_BUDGET_MS = 90_000;

/**
 * Why a wake failed, worded for the person opening a Shell or Inspector tab
 * in the MCP registry console.
 */
export function describeConsoleWakeFailure(
  error: unknown,
  mcpServerName: string,
): { message: string; unexpected: boolean } {
  if (error instanceof McpServerWakePendingError) {
    return {
      message: `${mcpServerName} is still starting and was not ready in time. It keeps starting in the background, so try again in a moment.`,
      unexpected: false,
    };
  }
  if (error instanceof McpServerWakeError) {
    // A shared deployment's wake names whichever install loaded it.
    return {
      message: readdressWakeError(error, mcpServerName).message,
      unexpected: false,
    };
  }
  if (error instanceof McpServerDeploymentFailedError) {
    return {
      message: `${mcpServerName} cannot start until its image or configuration is fixed. ${deploymentFailureCause(error.message)}`,
      unexpected: false,
    };
  }
  return {
    message: `${mcpServerName} could not be woken from idle. Try again; an administrator can see the full failure in the platform logs.`,
    unexpected: true,
  };
}

/**
 * Hold the tool call while the MCP server behind it wakes, up to the reply
 * budget ({@link wakeResponseBudgetMs}).
 *
 * A single `ensureAwake` can lose a race it is allowed to lose — its
 * completeWake superseded by a concurrent transition, a hibernating sweep
 * still holding the transition gate — and reports that as a retryable
 * `McpServerWakeError`. Those races settle in seconds. Handing them straight
 * to the caller as "retry shortly" answers turned an in-progress hibernation
 * into a failed tool call for any client that does not retry, so this loop IS
 * that retry: it re-enters the wake until the server is up or the budget is
 * spent, and only then answers. What still surfaces immediately: an abort,
 * and failures a retry cannot help (a deployment that cannot start). A wake
 * that ran to a verdict — no capacity, a pull that has not succeeded — keeps
 * its budget too, because those conditions clear; the verdict is remembered
 * so the budget expires into that reason instead of a generic "still
 * starting up".
 */
export async function waitForMcpServerWake(params: {
  mcpServerId: string;
  mcpServerName: string;
  abortSignal?: AbortSignal;
  budgetMs?: number;
}): Promise<void> {
  const { abortSignal } = params;
  if (abortSignal?.aborted) {
    throw abortSignal.reason instanceof Error
      ? abortSignal.reason
      : new Error("The wake was aborted before it started");
  }
  const budgetMs = params.budgetMs ?? wakeResponseBudgetMs();
  const deadlineAt = Date.now() + budgetMs;
  // The most recent reason a wake came back with, kept so the wait can end in
  // that reason rather than the generic "still starting up". Held as the
  // REASON, not the wake's own error: a wake is single-flighted per physical
  // deployment, so its error names whichever install loaded that deployment,
  // which for a multitenant sibling is someone else. Re-addressing it here
  // keeps one install's name out of another install's answer.
  let verdict: {
    detail: string | undefined;
    suffix: string | undefined;
  } | null = null;
  const verdictForCaller = () =>
    verdict === null
      ? null
      : new McpServerWakeError(params.mcpServerName, {
          concluded: true,
          detail: verdict.detail,
          suffix: verdict.suffix,
        });

  for (;;) {
    const attempt = withDeadline(
      McpServerRuntimeManager.ensureAwake(params.mcpServerId),
      Math.max(1, deadlineAt - Date.now()),
      () =>
        verdictForCaller() ??
        new McpServerWakePendingError(params.mcpServerName, budgetMs),
    );
    try {
      await raceWithAbort(attempt, abortSignal);
      return;
    } catch (error) {
      // McpServerWakePendingError is the budget itself running out — it is a
      // McpServerWakeError subclass, so it must be excluded before the
      // retryable check or exhaustion would loop one extra beat.
      if (
        abortSignal?.aborted ||
        error instanceof McpServerWakePendingError ||
        !(error instanceof McpServerWakeError)
      ) {
        throw error;
      }
      // The wake did not lose a race — it ran to the end of its readiness
      // budget and came back with a verdict about the cluster (no capacity to
      // place the pod, an image that has not pulled). Keep it: whichever way
      // this call ends, the answer should name that reason rather than the
      // generic "still starting up", which is how a full cluster reached
      // callers with nothing they could act on.
      //
      // Keeping it is all we do. A verdict describes a condition that can
      // clear — capacity frees, a pull succeeds — so the caller's remaining
      // budget is still worth spending on another attempt that might return
      // a woken server instead of any error at all. Only the budget itself
      // ends the wait, and by then `lastVerdict` is what it expires into.
      if (error.concluded) {
        verdict = { detail: error.detail, suffix: error.suffix };
      }
      // Too little budget left for another attempt to observe anything new:
      // answer with this attempt's own reason, which is already
      // retryable-shaped and names more than a generic "still pending" would.
      //
      // Deliberately NOT the remembered verdict, even though it often reads
      // better. This error is what the cluster just said; the verdict is what
      // it said on an earlier attempt, and the two disagree exactly when the
      // condition has moved on — capacity freed and the wake then lost a
      // transition race. Answering "no free capacity" there would describe a
      // cluster state that has demonstrably cleared. The verdict is for the
      // case with no fresher answer to give: the budget running out below.
      if (deadlineAt - Date.now() <= WAKE_RETRY_DELAY_MS) {
        throw error;
      }
      logger.debug(
        { err: error, mcpServerId: params.mcpServerId },
        "MCP server wake attempt lost a retryable race; re-entering the wake within the reply budget",
      );
      await raceWithAbort(
        new Promise((resolve) => setTimeout(resolve, WAKE_RETRY_DELAY_MS)),
        abortSignal,
      );
    }
  }
}

type WakeForDemandParams = {
  mcpServerId: string;
  mcpServerName: string;
  hasCredentialEnvironment: boolean;
  abortSignal?: AbortSignal;
  budgetMs?: number;
};

function throwIfAborted(abortSignal: AbortSignal | undefined): void {
  if (!abortSignal?.aborted) return;
  throw abortSignal.reason instanceof Error
    ? abortSignal.reason
    : new Error("The wake was aborted");
}

/**
 * Pause between wake attempts. The wake's own readiness polls run on a 2 s
 * cadence, so a shorter beat here only re-reads cluster truth and the lease
 * table; 1 s keeps a raced attempt from spinning while still resolving the
 * common "the other transition just finished" case on the next beat.
 */
const WAKE_RETRY_DELAY_MS = 1_000;

/** Race `work` against the tool call's abort signal, if there is one. */
async function raceWithAbort<T>(
  work: Promise<T>,
  abortSignal: AbortSignal | undefined,
): Promise<T> {
  if (!abortSignal) return work;

  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => {
      reject(
        abortSignal.reason instanceof Error
          ? abortSignal.reason
          : new Error("The wake was aborted while waiting"),
      );
    };
    if (abortSignal.aborted) {
      onAbort();
      return;
    }
    abortSignal.addEventListener("abort", onAbort, { once: true });
  });

  try {
    return await Promise.race([work, aborted]);
  } finally {
    if (onAbort) abortSignal.removeEventListener("abort", onAbort);
  }
}

/**
 * The same wake error, naming this install. A wake is single-flighted per
 * physical deployment, so its error names whichever install loaded it.
 */
function readdressWakeError(
  error: McpServerWakeError,
  mcpServerName: string,
): McpServerWakeError {
  return new McpServerWakeError(mcpServerName, {
    concluded: error.concluded,
    detail: error.detail,
    suffix: error.suffix,
  });
}

function deploymentFailureCause(message: string): string {
  return message.replace(/^Deployment \S+ failed: /, "");
}
