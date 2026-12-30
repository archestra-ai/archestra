import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  openUpstreamWithRetry,
  withFirstChunk,
  withFirstOutput,
} from "./upstream-connection-retry";

describe("openUpstreamWithRetry", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test("returns a successful initial response without scheduling retries", async () => {
    const response = { content: "answer" };
    const open = vi.fn().mockResolvedValue(response);
    const onRetry = vi.fn();

    await expect(
      openUpstreamWithRetry({
        open,
        isRetryable: () => true,
        shouldContinue: () => true,
        onRetry,
      }),
    ).resolves.toBe(response);
    expect(open).toHaveBeenCalledTimes(1);
    expect(onRetry).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  test("waits 250ms then 1000ms before returning the third attempt's response", async () => {
    const firstError = new Error("connection reset");
    const secondError = new Error("connection refused");
    const response = { content: "recovered" };
    const open = vi
      .fn()
      .mockRejectedValueOnce(firstError)
      .mockRejectedValueOnce(secondError)
      .mockResolvedValue(response);
    const onRetry = vi.fn();
    const result = openUpstreamWithRetry({
      open,
      isRetryable: () => true,
      shouldContinue: () => true,
      onRetry,
    });

    await vi.advanceTimersByTimeAsync(249);
    expect(open).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(open).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(999);
    expect(open).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);

    await expect(result).resolves.toBe(response);
    expect(open).toHaveBeenCalledTimes(3);
    expect(onRetry.mock.calls).toEqual([
      [{ attempt: 1, delayMs: 250, error: firstError }],
      [{ attempt: 2, delayMs: 1000, error: secondError }],
    ]);
    expect(vi.getTimerCount()).toBe(0);
  });

  test("exhausts two retries and preserves the final transport error", async () => {
    const finalError = new Error("last connection reset");
    const open = vi
      .fn()
      .mockRejectedValueOnce(new Error("first connection reset"))
      .mockRejectedValueOnce(new Error("second connection reset"))
      .mockRejectedValue(finalError);
    const onRetry = vi.fn();
    const result = openUpstreamWithRetry({
      open,
      isRetryable: () => true,
      shouldContinue: () => true,
      onRetry,
    });
    const rejected = expect(result).rejects.toBe(finalError);

    await vi.runAllTimersAsync();
    await rejected;
    expect(open).toHaveBeenCalledTimes(3);
    expect(onRetry).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  test("does not retry a nonretryable error after a transport retry", async () => {
    const providerError = new Error("provider rejected the request");
    const transportError = new Error("connection reset");
    const open = vi
      .fn()
      .mockRejectedValueOnce(transportError)
      .mockRejectedValue(providerError);
    const isRetryable = (error: unknown) => error === transportError;
    const onRetry = vi.fn();
    const result = openUpstreamWithRetry({
      open,
      isRetryable,
      shouldContinue: () => true,
      onRetry,
    });
    const rejected = expect(result).rejects.toBe(providerError);

    await vi.runAllTimersAsync();
    await rejected;
    expect(open).toHaveBeenCalledTimes(2);
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  test("propagates a nonretryable initial error without backoff", async () => {
    const error = new Error("invalid request");
    const open = vi.fn().mockRejectedValue(error);
    const onRetry = vi.fn();

    await expect(
      openUpstreamWithRetry({
        open,
        isRetryable: () => false,
        shouldContinue: () => true,
        onRetry,
      }),
    ).rejects.toBe(error);
    expect(open).toHaveBeenCalledTimes(1);
    expect(onRetry).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  test("does not open an upstream call for an already disconnected client", async () => {
    const open = vi.fn().mockResolvedValue("unwanted response");

    await expect(
      openUpstreamWithRetry({
        open,
        isRetryable: () => true,
        shouldContinue: () => false,
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(open).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  test("does not schedule a retry when the client disconnects during the failed attempt", async () => {
    const error = new Error("connection reset");
    let connected = true;
    const open = vi.fn(async () => {
      connected = false;
      throw error;
    });
    const onRetry = vi.fn();

    await expect(
      openUpstreamWithRetry({
        open,
        isRetryable: () => true,
        shouldContinue: () => connected,
        onRetry,
      }),
    ).rejects.toBe(error);
    expect(open).toHaveBeenCalledTimes(1);
    expect(onRetry).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  test("does not reopen upstream when the client disconnects during backoff", async () => {
    const error = new Error("connection reset");
    const open = vi.fn().mockRejectedValue(error);
    let connected = true;
    const result = openUpstreamWithRetry({
      open,
      isRetryable: () => true,
      shouldContinue: () => connected,
    });
    const rejected = expect(result).rejects.toBe(error);

    await vi.advanceTimersByTimeAsync(100);
    connected = false;
    await vi.runAllTimersAsync();
    await rejected;
    expect(open).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  test("honors an empty retry budget", async () => {
    const error = new Error("connection reset");
    const open = vi.fn().mockRejectedValue(error);

    await expect(
      openUpstreamWithRetry({
        open,
        isRetryable: () => true,
        shouldContinue: () => true,
        delaysMs: [],
      }),
    ).rejects.toBe(error);
    expect(open).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  test("retries a failed first read before exposing any stream chunks", async () => {
    const error = new Error("connection reset");
    const failedIterator = {
      next: vi
        .fn<() => Promise<IteratorResult<string>>>()
        .mockRejectedValue(error),
      return: vi.fn().mockResolvedValue({ done: true }),
    };
    const failedStream = { [Symbol.asyncIterator]: () => failedIterator };
    const open = vi
      .fn<() => Promise<AsyncIterable<string>>>()
      .mockImplementationOnce(() => withFirstChunk(failedStream))
      .mockImplementation(() =>
        withFirstChunk(
          (async function* () {
            yield "first";
            yield "second";
          })(),
        ),
      );
    const result = openUpstreamWithRetry({
      open,
      isRetryable: (failure) => failure === error,
      shouldContinue: () => true,
    });

    await vi.advanceTimersByTimeAsync(249);
    expect(open).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    const chunks: string[] = [];
    for await (const chunk of await result) chunks.push(chunk);

    expect(chunks).toEqual(["first", "second"]);
    expect(open).toHaveBeenCalledTimes(2);
    expect(failedIterator.return).toHaveBeenCalledTimes(1);
  });

  test("never reopens a stream that fails after its first chunk", async () => {
    const error = new Error("connection reset mid-stream");
    const open = vi.fn(() =>
      withFirstChunk(
        (async function* () {
          yield "already delivered";
          throw error;
        })(),
      ),
    );
    const onRetry = vi.fn();
    const stream = await openUpstreamWithRetry({
      open,
      isRetryable: () => true,
      shouldContinue: () => true,
      onRetry,
    });
    const chunks: string[] = [];
    await expect(
      (async () => {
        for await (const chunk of stream) chunks.push(chunk);
      })(),
    ).rejects.toBe(error);
    await vi.runAllTimersAsync();

    expect(chunks).toEqual(["already delivered"]);
    expect(open).toHaveBeenCalledTimes(1);
    expect(onRetry).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("withFirstChunk", () => {
  test("prefetches exactly one chunk and replays every chunk once in order", async () => {
    const next = vi
      .fn<() => Promise<IteratorResult<string>>>()
      .mockResolvedValueOnce({ value: "first", done: false })
      .mockResolvedValueOnce({ value: "second", done: false })
      .mockResolvedValue({ value: undefined, done: true });
    const stream = await withFirstChunk({
      [Symbol.asyncIterator]: () => ({ next }),
    });
    expect(next).toHaveBeenCalledTimes(1);

    const chunks: string[] = [];
    for await (const chunk of stream) chunks.push(chunk);

    expect(chunks).toEqual(["first", "second"]);
    expect(next).toHaveBeenCalledTimes(3);
    expect(() => stream[Symbol.asyncIterator]()).toThrow(/only once/);
  });

  test("does not yield a chunk or read again when prefetch finds an empty stream", async () => {
    const next = vi.fn().mockResolvedValue({ done: true });
    const close = vi.fn();
    const stream = await withFirstChunk({
      [Symbol.asyncIterator]: () => ({ next, return: close }),
    });
    const chunks: unknown[] = [];
    for await (const chunk of stream) chunks.push(chunk);

    expect(chunks).toEqual([]);
    expect(next).toHaveBeenCalledTimes(1);
    expect(close).not.toHaveBeenCalled();
  });

  test.each([false, true])(
    "closes a failed prefetch and preserves its error when cleanup rejects: %s",
    async (cleanupRejects) => {
      const error = new Error("connection reset before first chunk");
      const next = vi.fn().mockRejectedValue(error);
      const close = cleanupRejects
        ? vi.fn().mockRejectedValue(new Error("cleanup failed"))
        : vi.fn().mockResolvedValue({ done: true });

      await expect(
        withFirstChunk({
          [Symbol.asyncIterator]: () => ({ next, return: close }),
        }),
      ).rejects.toBe(error);
      expect(next).toHaveBeenCalledTimes(1);
      expect(close).toHaveBeenCalledTimes(1);
    },
  );

  test("closes upstream when the consumer stops after the prefetched chunk", async () => {
    let closed = false;
    const upstream = (async function* () {
      try {
        yield "first";
        yield "must not be read";
      } finally {
        closed = true;
      }
    })();
    const stream = await withFirstChunk(upstream);
    const chunks: string[] = [];

    for await (const chunk of stream) {
      chunks.push(chunk);
      break;
    }

    expect(chunks).toEqual(["first"]);
    expect(closed).toBe(true);
  });
});

describe("withFirstOutput", () => {
  const isPreamble = (chunk: string) => chunk.startsWith("opening");

  /** A stream whose chunks the test hands out one at a time. */
  function handFed() {
    const waiting: Array<{
      resolve: (result: IteratorResult<string>) => void;
      reject: (error: unknown) => void;
    }> = [];
    const close = vi.fn().mockResolvedValue({ done: true });
    const settle = async (act: (reader: (typeof waiting)[number]) => void) => {
      await vi.waitFor(() => expect(waiting.length).toBeGreaterThan(0));
      act(waiting.shift() as (typeof waiting)[number]);
    };
    return {
      close,
      stream: {
        [Symbol.asyncIterator]: () => ({
          next: () =>
            new Promise<IteratorResult<string>>((resolve, reject) => {
              waiting.push({ resolve, reject });
            }),
          return: close,
        }),
      },
      send: (value: string) =>
        settle(({ resolve }) => resolve({ done: false, value })),
      fail: (error: unknown) => settle(({ reject }) => reject(error)),
      end: () =>
        settle(({ resolve }) => resolve({ done: true, value: undefined })),
    };
  }

  test("resolves at the first output and replays the opening before it", async () => {
    const upstream = handFed();
    const onFirstChunk = vi.fn();
    let resolved = false;
    const opened = withFirstOutput(upstream.stream, {
      isPreamble,
      onFirstChunk,
    }).then((stream) => {
      resolved = true;
      return stream;
    });

    await upstream.send("opening 1");
    await upstream.send("opening 2");
    await Promise.resolve();
    expect(resolved).toBe(false);
    expect(onFirstChunk).toHaveBeenCalledTimes(1);

    await upstream.send("output");
    const stream = await opened;
    const chunks: string[] = [];
    const reading = (async () => {
      for await (const chunk of stream) chunks.push(chunk);
    })();
    await upstream.send("more output");
    await upstream.end();
    await reading;

    expect(chunks).toEqual(["opening 1", "opening 2", "output", "more output"]);
    expect(onFirstChunk).toHaveBeenCalledTimes(1);
    expect(upstream.close).not.toHaveBeenCalled();
  });

  test("fails with the provider's error, and none of the opening, when it comes before any output", async () => {
    const upstream = handFed();
    const error = new Error("rate limited inside the stream");
    const opened = withFirstOutput(upstream.stream, { isPreamble });
    const outcome = opened.then(
      () => "resolved",
      (reason: unknown) => reason,
    );

    await upstream.send("opening 1");
    await upstream.fail(error);

    expect(await outcome).toBe(error);
    expect(upstream.close).toHaveBeenCalledTimes(1);
  });

  test("lets go of the opening after the hold, and leaves a later failure to the reader", async () => {
    vi.useFakeTimers();
    try {
      const upstream = handFed();
      const error = new Error("failed long after the stream opened");
      const opened = withFirstOutput(upstream.stream, {
        isPreamble,
        holdMs: 5_000,
      });
      let resolved = false;
      void opened.then(() => {
        resolved = true;
      });

      await upstream.send("opening 1");
      await vi.advanceTimersByTimeAsync(4_999);
      expect(resolved).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      const stream = await opened;

      const chunks: string[] = [];
      const reading = (async () => {
        for await (const chunk of stream) chunks.push(chunk);
      })();
      await upstream.fail(error);

      await expect(reading).rejects.toBe(error);
      expect(chunks).toEqual(["opening 1"]);
    } finally {
      vi.useRealTimers();
    }
  });

  test("does not start the hold before the stream's first chunk", async () => {
    vi.useFakeTimers();
    try {
      const upstream = handFed();
      const opened = withFirstOutput(upstream.stream, {
        isPreamble,
        holdMs: 5_000,
      });
      let resolved = false;
      void opened.then(() => {
        resolved = true;
      });

      await vi.advanceTimersByTimeAsync(60_000);
      expect(resolved).toBe(false);

      await upstream.send("output");
      const chunks: string[] = [];
      for await (const chunk of await opened) {
        chunks.push(chunk);
        break;
      }
      expect(chunks).toEqual(["output"]);
    } finally {
      vi.useRealTimers();
    }
  });
});
