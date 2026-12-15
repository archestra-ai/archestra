import { execFile } from "node:child_process";
import { promisify } from "node:util";

/**
 * Development only. A frontend dev server that is started when a page is
 * first asked for, instead of with the backend: on a machine that runs many
 * dev stacks, the dev server of a stack nobody looks at is not running.
 *
 * `startCommand` (ARCHESTRA_FRONTEND_DEV_SERVER_START_COMMAND) is a shell
 * command that starts the dev server and returns; it is run when the dev
 * server refuses the connection. Requests that arrive while it starts wait
 * for the same start.
 */
export function startingDevServerOnDemand(params: {
  devServerUrl: string;
  startCommand: string;
  /** How long the dev server may take to answer after the command returns. */
  readyTimeoutMs?: number;
}): DevServerFetch {
  const { devServerUrl, startCommand } = params;
  const readyTimeoutMs = params.readyTimeoutMs ?? READY_TIMEOUT_MS;
  let starting: Promise<void> | undefined;

  const start = async () => {
    await promisify(execFile)("sh", ["-c", startCommand], {
      timeout: START_COMMAND_TIMEOUT_MS,
    }).catch((error: Error & { stderr?: string }) => {
      throw new Error(
        `The frontend dev server's start command failed (${startCommand}): ${error.stderr?.trim() || error.message}`,
      );
    });
    const deadline = Date.now() + readyTimeoutMs;
    for (;;) {
      try {
        const response = await fetch(new URL("/index.html", devServerUrl), {
          signal: AbortSignal.timeout(READY_PROBE_TIMEOUT_MS),
        });
        await response.body?.cancel();
        return;
      } catch (error) {
        if (Date.now() >= deadline) {
          throw new Error(
            `The frontend dev server at ${devServerUrl} did not answer within ${readyTimeoutMs / 1000}s of its start command (${startCommand})`,
            { cause: error },
          );
        }
        await new Promise((resolve) => setTimeout(resolve, READY_POLL_MS));
      }
    }
  };

  return async (path, init) => {
    const target = new URL(path, devServerUrl);
    try {
      return await fetch(target, init?.());
    } catch (error) {
      if (!isConnectionRefused(error)) throw error;
    }
    starting ??= start().finally(() => {
      starting = undefined;
    });
    await starting;
    return fetch(target, init?.());
  };
}

/**
 * Fetches a path of the dev server. `init` is called for each attempt, so a
 * time limit in it is one attempt's, not also the start's.
 */
export type DevServerFetch = (
  path: string,
  init?: () => RequestInit,
) => Promise<Response>;

/** A dev server that runs beside the backend: asked as it is. */
export function fetchingDevServer(devServerUrl: string): DevServerFetch {
  return (path, init) => fetch(new URL(path, devServerUrl), init?.());
}

// === Internal helpers

const READY_TIMEOUT_MS = 90_000;
/** The command starts the dev server and returns; it does not run it. */
const START_COMMAND_TIMEOUT_MS = 120_000;
const READY_POLL_MS = 250;
/** A dev server that accepts the connection and then says nothing. */
const READY_PROBE_TIMEOUT_MS = 5_000;

/** `fetch` reports a refused connection as a TypeError with this cause. */
function isConnectionRefused(error: unknown): boolean {
  const cause = (error as { cause?: { code?: string } } | undefined)?.cause;
  return cause?.code === "ECONNREFUSED";
}
