/**
 * Sends an upstream model call again when its connection failed before the
 * provider answered.
 *
 * The proxy otherwise relays provider failures instead of retrying them (see
 * adapters/sdk-retry-policy.ts). A connection that fails before the first
 * chunk is different: no answer has reached the client, so a second attempt
 * cannot duplicate client output. This does not guarantee that the provider
 * did no work or incurred no cost on the failed attempt. Once a chunk has
 * arrived, a failure still goes to the client, because it cannot accept a
 * second answer in its place.
 */
export async function openUpstreamWithRetry<T>(params: {
  /** Opens the upstream call. Called once per attempt. */
  open: () => Promise<T>;
  /** Whether a failure is safe to send again. */
  isRetryable: (error: unknown) => boolean;
  /** False once nobody waits for the answer, for example after the client left. */
  shouldContinue: () => boolean;
  onRetry?: (event: {
    attempt: number;
    delayMs: number;
    error: unknown;
  }) => void;
  /** Wait before each retry. Its length is the number of retries. */
  delaysMs?: readonly number[];
}): Promise<T> {
  if (!params.shouldContinue()) {
    throw new DOMException("The proxy client disconnected", "AbortError");
  }
  const delaysMs = params.delaysMs ?? UPSTREAM_RETRY_DELAYS_MS;
  for (let attempt = 1; ; attempt++) {
    try {
      return await params.open();
    } catch (error) {
      const delayMs = delaysMs[attempt - 1];
      if (
        delayMs === undefined ||
        !params.isRetryable(error) ||
        !params.shouldContinue()
      ) {
        throw error;
      }
      params.onRetry?.({ attempt, delayMs, error });
      await sleep(delayMs);
      if (!params.shouldContinue()) {
        throw error;
      }
    }
  }
}

/**
 * Reads the first chunk of a stream now, so a connection that fails before
 * the provider answers fails inside {@link openUpstreamWithRetry} and not in
 * the caller's loop. The returned stream yields that chunk first. If the
 * caller stops early, the upstream stream is closed, as `for await` would.
 */
export function withFirstChunk<T>(
  stream: AsyncIterable<T>,
): Promise<AsyncIterable<T>> {
  return withFirstOutput(stream, { isPreamble: () => false });
}

/**
 * Reads a stream up to its first chunk of output now, so a failure the
 * provider reports before it wrote anything fails here, where another attempt
 * can still take its place. The chunks before the output (`isPreamble`) are
 * kept and yielded first by the returned stream; a failed attempt's are
 * dropped with it.
 *
 * `holdMs` bounds the wait after the first chunk: a provider that sends its
 * preamble and then thinks for a long time is released with what it sent, and
 * its later failure goes to the caller's loop as before.
 */
export async function withFirstOutput<T>(
  stream: AsyncIterable<T>,
  options: {
    isPreamble: (chunk: T) => boolean;
    holdMs?: number;
    /** The provider started answering: called once, with the first chunk. */
    onFirstChunk?: () => void;
  },
): Promise<AsyncIterable<T>> {
  const iterator = stream[Symbol.asyncIterator]();
  const held: T[] = [];
  let pending = iterator.next();
  let timer: NodeJS.Timeout | undefined;
  let released: Promise<"released"> | undefined;
  let answering = false;
  try {
    for (;;) {
      const next = released
        ? await Promise.race([pending, released])
        : await pending;
      if (next === "released") {
        // Whoever reads the returned stream takes the failure, if one comes.
        pending.catch(() => {});
        break;
      }
      if (next.done) break;
      if (!answering) {
        answering = true;
        options.onFirstChunk?.();
      }
      if (!options.isPreamble(next.value)) break;
      const { holdMs } = options;
      if (!released && holdMs !== undefined)
        released = new Promise((resolve) => {
          timer = setTimeout(() => resolve("released"), holdMs);
        });
      held.push(next.value);
      pending = iterator.next();
    }
  } catch (error) {
    // Release a failed attempt before opening another, preserving its cause.
    try {
      await iterator.return?.();
    } catch {
      // Cleanup must not replace the transport error used to classify retries.
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
  let consumed = false;
  return {
    [Symbol.asyncIterator]() {
      if (consumed) {
        throw new Error("This upstream stream can be read only once");
      }
      consumed = true;
      return replay(held, pending, iterator);
    },
  };
}

// === Internal helpers ===

/** Waits before the second and the third attempt. */
const UPSTREAM_RETRY_DELAYS_MS: readonly number[] = [250, 1_000];

async function* replay<T>(
  held: T[],
  pending: Promise<IteratorResult<T>>,
  iterator: AsyncIterator<T>,
): AsyncGenerator<T> {
  // True once the upstream iterator has ended or failed by itself. Only a
  // caller that stops early leaves it open, and only then is it closed here.
  let upstreamEnded = false;
  try {
    yield* held;
    for (let next = pending; ; next = iterator.next()) {
      let result: IteratorResult<T>;
      try {
        result = await next;
      } catch (error) {
        upstreamEnded = true;
        throw error;
      }
      if (result.done) {
        upstreamEnded = true;
        return;
      }
      yield result.value;
    }
  } finally {
    if (!upstreamEnded) {
      await iterator.return?.();
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
