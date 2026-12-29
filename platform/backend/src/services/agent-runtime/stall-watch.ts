import logger from "@/logging";

/**
 * Stops a turn whose agent has gone quiet.
 *
 * A turn ends when the agent writes its result. An agent that hangs (a tool
 * call that never returns, a client waiting on a dead connection) writes none,
 * and its pod stays healthy, so nothing else notices: the run stays "working"
 * and holds its pod until the run's maximum duration.
 *
 * The watch reads when the run last reached a model. An agent at work keeps
 * calling its model, also while it waits on a long command, so a run that has
 * called none for the whole timeout is treated as stalled. A person typing in
 * the run's terminal counts as activity too.
 *
 * A run that has not reached a model through the platform is left alone: its
 * model traffic does not pass here (an image with its own provider access), so
 * its silence says nothing.
 */
interface StalledTurnWatch {
  /** Aborts when the turn is found stalled. Never aborts otherwise. */
  readonly signal: AbortSignal;
  /** Whole minutes without activity when the watch stopped the turn, else null. */
  stalledMinutes(): number | null;
  stop(): void;
}

const DEFAULT_POLL_MS = 60_000;

export function watchForStalledTurn(params: {
  taskId: string;
  /** Minutes without activity that count as a stall; 0 turns the watch off. */
  timeoutMinutes: number;
  /** When the run last reached a model through the platform; null if never. */
  lastModelActivityAt: () => Promise<Date | null>;
  /** When a person last used the run's terminal; null if never. */
  lastTerminalActivityAt: () => Promise<Date | null>;
  pollMs?: number;
}): StalledTurnWatch {
  const controller = new AbortController();
  let stalledMinutes: number | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  let checking = false;

  const stop = () => {
    if (!timer) return;
    clearInterval(timer);
    timer = null;
  };

  const check = async () => {
    if (checking || controller.signal.aborted) return;
    checking = true;
    try {
      const limitMs = params.timeoutMinutes * 60_000;
      const modelAt = await params.lastModelActivityAt();
      if (!modelAt) return;
      if (Date.now() - modelAt.getTime() < limitMs) return;
      // Asked only once the model has been quiet for the whole timeout: this
      // read runs a command in the pod.
      const terminalAt = await params.lastTerminalActivityAt();
      if (terminalAt && Date.now() - terminalAt.getTime() < limitMs) return;
      // The watch was stopped while it read: the turn ended on its own.
      if (!timer) return;
      const lastAt = Math.max(modelAt.getTime(), terminalAt?.getTime() ?? 0);
      stalledMinutes = Math.floor((Date.now() - lastAt) / 60_000);
      stop();
      controller.abort();
    } catch (error) {
      // An unreadable signal is not a stall. The next check asks again.
      logger.debug(
        { error, taskId: params.taskId },
        "Could not check the Agent Runtime turn for a stall; will retry",
      );
    } finally {
      checking = false;
    }
  };

  if (params.timeoutMinutes > 0) {
    timer = setInterval(() => void check(), params.pollMs ?? DEFAULT_POLL_MS);
    timer.unref?.();
  }

  return {
    signal: controller.signal,
    stalledMinutes: () => stalledMinutes,
    stop,
  };
}

/** The status reason of a turn the watch stopped. */
export function stalledTurnReason(minutes: number): string {
  return `The agent made no model request for ${minutes} minutes, so the turn was stopped. Its files are kept: continue the run to pick up where it stopped.`;
}
