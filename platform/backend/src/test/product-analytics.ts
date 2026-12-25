import { beforeEach, vi } from "vitest";
import config from "@/config";
import { productAnalytics } from "@/observability/product-analytics";

/**
 * Turns product analytics on for every test in the file and records what the
 * backend would send to PostHog, at the process boundary (`fetch`):
 *
 * ```ts
 * const posthog = recordProductEvents();
 * ...
 * expect(await posthog.events()).toEqual([
 *   expect.objectContaining({ event: "project_created" }),
 * ]);
 * ```
 *
 * The database-backed setup puts the original config back and removes the
 * `fetch` stub after every test.
 */
export function recordProductEvents(): {
  /** Sends what is buffered, then returns every event sent so far. */
  events: () => Promise<SentProductEvent[]>;
  /** Makes every later request fail the way an unreachable PostHog does. */
  failRequests: (error: Error) => void;
  /**
   * Leaves every later request unanswered, like a PostHog that hangs, until
   * the returned function is called.
   */
  holdRequests: () => () => void;
  requestCount: () => number;
} {
  let fetchMock = vi.fn<typeof fetch>();

  beforeEach(() => {
    fetchMock = vi.fn<typeof fetch>().mockResolvedValue({
      ok: true,
      status: 200,
      statusText: "OK",
    } as Response);
    vi.stubGlobal("fetch", fetchMock);
    config.analytics = {
      enabled: true,
      posthog: { key: "ph_test", host: "https://posthog.example.com" },
    };
  });

  return {
    events: async () => {
      await productAnalytics.flush();
      return fetchMock.mock.calls.flatMap(([url, init]) => {
        if (!String(url).endsWith("/batch/")) return [];
        const body = JSON.parse(String(init?.body)) as {
          batch: SentProductEvent[];
        };
        return body.batch;
      });
    },
    failRequests: (error) => {
      fetchMock.mockRejectedValue(error);
    },
    holdRequests: () => {
      let answer = () => {};
      const held = new Promise<void>((resolve) => {
        answer = resolve;
      });
      fetchMock.mockImplementation(async () => {
        await held;
        return { ok: true, status: 200, statusText: "OK" } as Response;
      });
      return () => answer();
    },
    requestCount: () => fetchMock.mock.calls.length,
  };
}

type SentProductEvent = {
  event: string;
  distinct_id: string;
  timestamp: string;
  properties: Record<string, unknown>;
};
