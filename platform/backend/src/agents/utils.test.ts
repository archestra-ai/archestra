import { beforeEach, describe, expect, test, vi } from "vitest";
import { type AllowedCacheKey, CacheKey, cacheManager } from "@/cache-manager";
import { setupTestCacheManager } from "@/test/cache-manager";
import { isRateLimited, type RateLimitEntry } from "./utils";

// The real cache, stored in this file's test database.
setupTestCacheManager();

describe("isRateLimited", () => {
  const testConfig = { windowMs: 60_000, maxRequests: 3 };
  const testCacheKey =
    `${CacheKey.WebhookRateLimit}-test-127.0.0.1` as AllowedCacheKey;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  test("allows first request and initializes counter", async () => {
    const result = await isRateLimited(testCacheKey, testConfig);

    expect(result).toBe(false);
    expect(await cacheManager.get(testCacheKey)).toMatchObject({
      count: 1,
    });
  });

  test("blocks requests at the limit", async () => {
    // Make requests up to the limit
    for (let i = 0; i < testConfig.maxRequests; i++) {
      await isRateLimited(testCacheKey, testConfig);
    }

    // Next request should be blocked
    const result = await isRateLimited(testCacheKey, testConfig);
    expect(result).toBe(true);
  });

  test("resets counter after window expires", async () => {
    // Set up an expired entry
    const expiredEntry: RateLimitEntry = {
      count: testConfig.maxRequests,
      windowStart: Date.now() - testConfig.windowMs - 1000, // 1 second past expiry
    };
    await cacheManager.set(testCacheKey, expiredEntry);

    // Should allow the request and reset counter
    const result = await isRateLimited(testCacheKey, testConfig);

    expect(result).toBe(false);
    expect(await cacheManager.get(testCacheKey)).toMatchObject({
      count: 1,
    });
  });

  test("preserves windowStart when incrementing count", async () => {
    // First request sets windowStart
    await isRateLimited(testCacheKey, testConfig);
    const initialEntry = await cacheManager.get<RateLimitEntry>(testCacheKey);
    const initialWindowStart = initialEntry?.windowStart;

    // Second request should preserve windowStart
    await isRateLimited(testCacheKey, testConfig);
    const updatedEntry = await cacheManager.get<RateLimitEntry>(testCacheKey);

    expect(updatedEntry?.windowStart).toBe(initialWindowStart);
    expect(updatedEntry?.count).toBe(2);
  });
});
