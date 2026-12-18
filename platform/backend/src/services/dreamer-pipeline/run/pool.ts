import { DreamerLostClaim } from "@/models/dreamer-write";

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
    while (failures.length === 0 && !signal.aborted && next < items.length) {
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
      failures.find((error) => error instanceof DreamerLostClaim) ?? failures[0]
    );
  }
  params.signal.throwIfAborted();
}
