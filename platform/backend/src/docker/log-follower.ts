import { Writable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import logger from "@/logging";
import {
  type DockerClient,
  type DockerContainer,
  isDockerNotFoundError,
} from "./docker-client";

/**
 * Sends a server's logs to `output` until the reader leaves. A crashed or
 * replaced container ends its log, so this waits for the next start and goes
 * on from there. Returns at once.
 */
export function followContainerLogs(params: {
  client: DockerClient;
  find: () => Promise<DockerContainer | undefined>;
  output: NodeJS.WritableStream;
  lines: number;
  signal: AbortSignal | undefined;
}): void {
  const { output, signal } = params;
  const stop = new AbortController();
  output.on("close", () => stop.abort());
  // The reader may leave with an error, which is not this stream's to report.
  output.on("error", () => stop.abort());
  if (signal?.aborted) stop.abort();
  signal?.addEventListener("abort", () => stop.abort(), { once: true });

  follow({ ...params, signal: stop.signal }).then(
    () => output.end(),
    (error) => {
      if (stop.signal.aborted) return;
      logger.warn({ err: error }, "Following MCP server logs failed");
      output.end(`\n--- Could not read the logs: ${error.message} ---\n`);
    },
  );
}

// =============================================================================
// Internal helpers
// =============================================================================

const POLL_MS = 2_000;

async function follow({
  client,
  find,
  output,
  lines,
  signal,
}: {
  client: DockerClient;
  find: () => Promise<DockerContainer | undefined>;
  output: NodeJS.WritableStream;
  lines: number;
  signal: AbortSignal;
}): Promise<void> {
  const sink = new Writable({
    write: (chunk, _encoding, done) => {
      if (output.write(chunk)) done();
      else output.once("drain", done);
    },
  });
  let seen: { id: string; startedAt: string; endedAt?: string } | undefined;
  let isWaiting = false;
  while (!signal.aborted) {
    const container = await find();
    const isNew = container?.Id !== seen?.id;
    if (!container || container.State.StartedAt === seen?.startedAt) {
      if (!isWaiting) {
        output.write("\n--- Waiting for the container to start ---\n");
      }
      isWaiting = true;
      await sleep(POLL_MS, undefined, { signal }).catch(() => {});
      continue;
    }
    isWaiting = false;
    const { Id: id } = container;
    const { StartedAt: startedAt } = container.State;
    try {
      await client.streamLogs(id, {
        ...(isNew ? { lines } : { since: seen?.endedAt }),
        follow: true,
        output: sink,
        signal,
      });
    } catch (error) {
      // Replaced between the two calls: the next round finds the new one.
      if (!isDockerNotFoundError(error)) throw error;
    }
    const ended = await client.inspectContainer(id);
    seen = {
      id,
      startedAt,
      // When it ran again meanwhile, rather repeat lines than lose that run's.
      endedAt:
        ended?.State.StartedAt === startedAt
          ? ended.State.FinishedAt
          : startedAt,
    };
  }
}
