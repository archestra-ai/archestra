import { beforeEach, describe, expect, test, vi } from "vitest";

const counterInc = vi.fn();
const gauges = new Map<
  string,
  { collect: (this: { set: (v: number) => void }) => Promise<void> }
>();

vi.mock("prom-client", () => {
  return {
    default: {
      Counter: class {
        inc(...args: unknown[]) {
          return counterInc(...args);
        }
      },
      Gauge: class {
        constructor(config: {
          name: string;
          collect: (this: { set: (v: number) => void }) => Promise<void>;
        }) {
          gauges.set(config.name, config);
        }
      },
    },
  };
});

import {
  initializeAuditMetrics,
  reportAuditExportedEvents,
  reportAuditExportFailedBatch,
  reportAuditWriteFailure,
} from "./audit";

const readExportBacklog = vi.fn();

async function collectGauge(name: string): Promise<number | undefined> {
  let value: number | undefined;
  await gauges.get(name)?.collect.call({ set: (v) => (value = v) });
  return value;
}

describe("audit metrics", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    initializeAuditMetrics({ readExportBacklog });
  });

  test("reports an http write failure with resource type", () => {
    reportAuditWriteFailure({ source: "http", resourceType: "agent" });

    expect(counterInc).toHaveBeenCalledWith({
      source: "http",
      resource_type: "agent",
    });
  });

  test("reports an auth write failure", () => {
    reportAuditWriteFailure({ source: "auth", resourceType: "auth" });

    expect(counterInc).toHaveBeenCalledWith({
      source: "auth",
      resource_type: "auth",
    });
  });

  test("falls back to 'unknown' when resource type is null", () => {
    reportAuditWriteFailure({ source: "http", resourceType: null });

    expect(counterInc).toHaveBeenCalledWith({
      source: "http",
      resource_type: "unknown",
    });
  });

  test("counts exported events and failed batches", () => {
    reportAuditExportedEvents(42);
    reportAuditExportFailedBatch();

    expect(counterInc).toHaveBeenCalledWith(42);
    expect(counterInc).toHaveBeenCalledWith();
  });

  test("reads the export backlog from the database on collect", async () => {
    readExportBacklog.mockResolvedValue({
      pending: 7,
      oldestCreatedAt: new Date(Date.now() - 90_000),
    });

    expect(await collectGauge("audit_export_pending_events")).toBe(7);
    const age = await collectGauge("audit_export_oldest_pending_age_seconds");
    expect(age).toBeGreaterThanOrEqual(90);
    expect(age).toBeLessThan(100);
  });

  test("reports zero lag when nothing is pending", async () => {
    readExportBacklog.mockResolvedValue({ pending: 0, oldestCreatedAt: null });

    expect(await collectGauge("audit_export_pending_events")).toBe(0);
    expect(await collectGauge("audit_export_oldest_pending_age_seconds")).toBe(
      0,
    );
  });
});
