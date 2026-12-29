import { NocturneLostClaim } from "@/models/nocturne-write";

/**
 * Run `fn` on the items, at most `limit` at a time. The first failure starts
 * no more items and aborts the signal every running `fn` got; once they all
 * ended, it is thrown. A lost claim is thrown over any other failure,
 * whichever came first: a worker that lost the run must leave it as it is.
 * An aborted `signal` starts no more items either, and its reason is thrown
 * once they ended, unless an item failed: the caller never takes the items
 * as all done.
 */
export async function pool<T>(params: {
  items: T[];
  limit: number;
  signal: AbortSignal;
  fn: (item: T, signal: AbortSignal) => Promise<void>;
}): Promise<void> {
  const { items, limit, fn } = params;
  const stop = new AbortController();
  const signal = AbortSignal.any([params.signal, stop.signal]);
  let next = 0;
  const failures: unknown[] = [];
  const worker = async () => {
    while (!signal.aborted && next < items.length) {
      const item = items[next++];
      try {
        await fn(item, signal);
      } catch (error) {
        failures.push(error);
        stop.abort();
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, worker),
  );
  if (failures.length > 0) {
    throw (
      failures.find((error) => error instanceof NocturneLostClaim) ??
      failures[0]
    );
  }
  params.signal.throwIfAborted();
}

/**
 * At most `limit` calls at a time over every caller that shares it: `pool`
 * bounds one list, this the lists of several.
 */
export function sharedLimit(
  limit: number,
): <T>(fn: () => Promise<T>) => Promise<T> {
  let free = limit;
  const waiting: Array<() => void> = [];
  return async (fn) => {
    if (free > 0) free--;
    else await new Promise<void>((resolve) => waiting.push(resolve));
    try {
      return await fn();
    } finally {
      // The slot goes straight to the next in line, if any.
      const next = waiting.shift();
      if (next) next();
      else free++;
    }
  };
}
