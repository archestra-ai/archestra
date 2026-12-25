import { afterEach, describe, expect, test, vi } from "vitest";
import { cacheManager } from "@/cache-manager";
import { setupTestCacheManager } from "@/test/cache-manager";
import {
  isOvertakenByFollowUp,
  recordFollowUpSequence,
} from "./follow-up-marker";

// The real distributed cache, stored in this file's test database.
setupTestCacheManager();

const THREAD = {
  provider: "slack",
  channelId: "C1",
  threadId: "1700000000.0001",
  senderId: "U1",
} as const;

describe("follow-up marker", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  test("outlives a turn that runs for hours", async () => {
    await recordFollowUpSequence({ ...THREAD, sequence: 900 });
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 3 * 60 * 60_000 });

    expect(await isOvertakenByFollowUp({ ...THREAD, sequence: 100 })).toBe(
      true,
    );
  });

  test("a message is overtaken only by a strictly newer one", async () => {
    await recordFollowUpSequence({ ...THREAD, sequence: 200 });

    expect(await isOvertakenByFollowUp({ ...THREAD, sequence: 100 })).toBe(
      true,
    );
    expect(await isOvertakenByFollowUp({ ...THREAD, sequence: 200 })).toBe(
      false,
    );
    expect(await isOvertakenByFollowUp({ ...THREAD, sequence: 300 })).toBe(
      false,
    );
  });

  test("concurrent writers keep the highest sequence", async () => {
    await Promise.all(
      [500, 300, 900, 100, 700].map((sequence) =>
        recordFollowUpSequence({ ...THREAD, sequence }),
      ),
    );

    expect(await isOvertakenByFollowUp({ ...THREAD, sequence: 899 })).toBe(
      true,
    );
    expect(await isOvertakenByFollowUp({ ...THREAD, sequence: 900 })).toBe(
      false,
    );
  });

  test("a late older message does not lower the marker", async () => {
    await recordFollowUpSequence({ ...THREAD, sequence: 900 });
    await recordFollowUpSequence({ ...THREAD, sequence: 100 });

    expect(await isOvertakenByFollowUp({ ...THREAD, sequence: 500 })).toBe(
      true,
    );
  });

  test("is separate per sender, thread and bot", async () => {
    await recordFollowUpSequence({ ...THREAD, sequence: 900 });

    for (const other of [
      { senderId: "U2" },
      { threadId: "1700000000.9999" },
      { scope: "other-bot" },
    ]) {
      expect(
        await isOvertakenByFollowUp({ ...THREAD, ...other, sequence: 100 }),
      ).toBe(false);
    }
  });

  test("never silences a reply when the cache is unavailable", async () => {
    await recordFollowUpSequence({ ...THREAD, sequence: 900 });
    cacheManager.shutdown();

    await expect(
      recordFollowUpSequence({ ...THREAD, sequence: 1000 }),
    ).resolves.toBeUndefined();
    expect(await isOvertakenByFollowUp({ ...THREAD, sequence: 100 })).toBe(
      false,
    );
  });
});
