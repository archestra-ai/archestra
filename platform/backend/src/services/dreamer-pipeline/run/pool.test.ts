import { describe, expect, test } from "vitest";
import { DreamerLostClaim } from "@/models/dreamer-write";
import { pool } from "./pool";

describe("pool", () => {
  test("a failure starts no more items, stops the running ones, and is thrown once they ended", async () => {
    const started: number[] = [];
    const released = gate();
    let siblingSawAbort = false;
    let settled = false;

    const running = pool({
      items: [1, 2, 3],
      limit: 2,
      signal: new AbortController().signal,
      fn: async (item, signal) => {
        started.push(item);
        if (item === 1) throw new Error("boom");
        await aborted(signal);
        siblingSawAbort = true;
        await released.promise;
      },
    }).finally(() => {
      settled = true;
    });
    await until(() => siblingSawAbort);
    await tick();

    expect(settled).toBe(false);
    released.open();
    await expect(running).rejects.toThrow("boom");
    expect(started).toEqual([1, 2]);
  });

  test("a parent abort starts no more items and is thrown once the running ones ended", async () => {
    const parent = new AbortController();
    const started: number[] = [];
    const released = gate();
    let settled = false;

    const running = pool({
      items: [1, 2, 3, 4],
      limit: 2,
      signal: parent.signal,
      fn: async (item) => {
        started.push(item);
        await released.promise;
      },
    }).finally(() => {
      settled = true;
    });
    await until(() => started.length === 2);
    parent.abort(new Error("shutdown"));
    await tick();

    expect(settled).toBe(false);
    released.open();
    await expect(running).rejects.toThrow("shutdown");
    expect(started).toEqual([1, 2]);
  });

  test("a worker's failure is thrown over the parent's abort", async () => {
    const parent = new AbortController();
    await expect(
      pool({
        items: [1, 2],
        limit: 2,
        signal: parent.signal,
        fn: async (item, signal) => {
          if (item === 1) {
            await aborted(signal);
            throw new Error("boom");
          }
          parent.abort(new Error("shutdown"));
        },
      }),
    ).rejects.toThrow("boom");
  });

  test("a lost claim is thrown over a failure that came before it", async () => {
    await expect(
      pool({
        items: [1, 2],
        limit: 2,
        signal: new AbortController().signal,
        fn: async (item, signal) => {
          if (item === 1) throw new Error("boom");
          await aborted(signal);
          throw new DreamerLostClaim();
        },
      }),
    ).rejects.toBeInstanceOf(DreamerLostClaim);
  });

  test("a lost claim is thrown over a failure that came after it", async () => {
    await expect(
      pool({
        items: [1, 2],
        limit: 2,
        signal: new AbortController().signal,
        fn: async (item, signal) => {
          if (item === 1) throw new DreamerLostClaim();
          await aborted(signal);
          throw new Error("boom");
        },
      }),
    ).rejects.toBeInstanceOf(DreamerLostClaim);
  });
});

function gate() {
  let open = () => {};
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

function aborted(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 10));
}

async function until(condition: () => boolean): Promise<void> {
  while (!condition()) await tick();
}
