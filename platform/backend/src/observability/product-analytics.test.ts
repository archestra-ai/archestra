import { vi } from "vitest";
import config from "@/config";
import logger from "@/logging";
import OrganizationModel from "@/models/organization";
import { describe, expect, test } from "@/test";
import { spyOnLogger } from "@/test/logging";
import { recordProductEvents } from "@/test/product-analytics";
import { productAnalytics } from "./product-analytics";

spyOnLogger();
const posthog = recordProductEvents();

describe("productAnalytics", () => {
  test("sends buffered events in one batch with the instance identity", async ({
    makeOrganization,
    makeUser,
  }) => {
    await makeOrganization();
    const user = await makeUser();
    config.api.version = "1.2.3";
    const { analyticsInstanceId } = await OrganizationModel.getAnalyticsState();

    productAnalytics.capture("app_opened", {
      userId: user.id,
      properties: { host: "archestra", is_author: true },
    });
    productAnalytics.capture("cost_export_run", {
      properties: {
        status: "success",
        destination_type: "s3",
        schedule: "daily",
        format: "focus_csv",
      },
    });

    expect(await posthog.events()).toEqual([
      {
        event: "app_opened",
        distinct_id: user.id,
        timestamp: expect.any(String),
        properties: {
          host: "archestra",
          is_author: true,
          app_version: "1.2.3",
          instance_id: analyticsInstanceId,
          source: "backend",
          $groups: { instance: analyticsInstanceId },
        },
      },
      {
        event: "cost_export_run",
        // Nobody acted: the event belongs to the installation.
        distinct_id: analyticsInstanceId,
        timestamp: expect.any(String),
        properties: {
          status: "success",
          destination_type: "s3",
          schedule: "daily",
          format: "focus_csv",
          app_version: "1.2.3",
          instance_id: analyticsInstanceId,
          source: "backend",
          $groups: { instance: analyticsInstanceId },
        },
      },
    ]);
    expect(posthog.requestCount()).toBe(1);
  });

  test("sends a full batch without waiting for the timer", async ({
    makeOrganization,
  }) => {
    await makeOrganization();

    for (let index = 0; index < 50; index += 1) {
      productAnalytics.capture("app_opened", {
        properties: { host: "archestra", is_author: false },
      });
    }
    await vi.waitFor(() => expect(posthog.requestCount()).toBe(1));

    expect(await posthog.events()).toHaveLength(50);
  });

  test("sends one request at a time, then the rest", async ({
    makeOrganization,
  }) => {
    await makeOrganization();
    const answer = posthog.holdRequests();

    for (let index = 0; index < 120; index += 1) {
      productAnalytics.capture("app_opened", {
        properties: { host: "archestra", is_author: false },
      });
    }
    await vi.waitFor(() => expect(posthog.requestCount()).toBe(1));

    answer();
    expect(await posthog.events()).toHaveLength(120);
    expect(posthog.requestCount()).toBe(3);
  });

  test("while PostHog hangs, keeps a bounded backlog and reports the overflow", async ({
    makeOrganization,
  }) => {
    await makeOrganization();
    const answer = posthog.holdRequests();

    // 50 leave in the first request, 10,000 wait, 7 do not fit.
    for (let index = 0; index < 10_057; index += 1) {
      productAnalytics.capture("app_opened", {
        properties: { host: "archestra", is_author: false },
      });
    }
    await vi.waitFor(() => expect(posthog.requestCount()).toBe(1));

    answer();
    expect(await posthog.events()).toHaveLength(10_050);
    expect(vi.mocked(logger.warn)).toHaveBeenCalledWith(
      { droppedCount: 7 },
      "Dropped product analytics events: PostHog is too slow to keep up",
    );
  });

  test("sends what is buffered when the timer fires", async ({
    makeOrganization,
  }) => {
    await makeOrganization();
    // Read the instance id and the admin's choice before time is faked.
    productAnalytics.capture("app_opened", {
      properties: { host: "archestra", is_author: false },
    });
    await productAnalytics.flush();

    vi.useFakeTimers();
    try {
      productAnalytics.capture("app_opened", {
        properties: { host: "external", is_author: false },
      });
      expect(posthog.requestCount()).toBe(1);

      await vi.advanceTimersByTimeAsync(10_000);

      expect(posthog.requestCount()).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  test("sends nothing when the deployment has analytics off", async ({
    makeOrganization,
  }) => {
    await makeOrganization();
    config.analytics = { ...config.analytics, enabled: false };

    productAnalytics.capture("app_opened", {
      properties: { host: "archestra", is_author: false },
    });

    expect(await posthog.events()).toEqual([]);
    expect(posthog.requestCount()).toBe(0);
  });

  test("sends nothing when the admin turned telemetry off", async ({
    makeOrganization,
  }) => {
    const organization = await makeOrganization();
    expect(
      await OrganizationModel.completeFirstRunSetup({
        id: organization.id,
        telemetryEnabled: false,
      }),
    ).toBe(true);

    productAnalytics.capture("app_opened", {
      properties: { host: "archestra", is_author: false },
    });

    expect(await posthog.events()).toEqual([]);
    expect(posthog.requestCount()).toBe(0);
  });

  test("logs and drops a batch PostHog does not accept", async ({
    makeOrganization,
  }) => {
    await makeOrganization();
    posthog.failRequests(new Error("network down"));

    productAnalytics.capture("app_opened", {
      properties: { host: "archestra", is_author: false },
    });
    await productAnalytics.flush();

    expect(vi.mocked(logger.warn)).toHaveBeenCalledWith(
      expect.objectContaining({ eventCount: 1 }),
      "Failed to send product analytics events",
    );
    // Not retried: the next batch holds only what was captured after.
    await productAnalytics.flush();
    expect(posthog.requestCount()).toBe(1);
  });
});
