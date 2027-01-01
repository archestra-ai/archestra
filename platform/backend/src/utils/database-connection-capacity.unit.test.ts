import { describe, expect, test } from "vitest";
import {
  CONNECTION_CAPACITY_REMEDY,
  peakConnectionDemand,
} from "./database-connection-capacity";

describe("peakConnectionDemand", () => {
  test("counts every pool a backend pod opens, across the peak pod count", () => {
    expect(
      peakConnectionDemand({
        queryPool: 50,
        guardrailsPool: 12,
        peakBackendPods: 6,
      }),
    ).toEqual({
      queryPool: 50,
      cachePool: 10,
      listeners: 2,
      guardrailsPool: 12,
      connectionsPerPod: 74,
      peakBackendPods: 6,
      peakConnections: 444,
    });
  });

  test("counts a single process outside Helm", () => {
    expect(
      peakConnectionDemand({
        queryPool: 9,
        guardrailsPool: 12,
        peakBackendPods: 1,
      }).peakConnections,
    ).toBe(33);
  });
});

describe("CONNECTION_CAPACITY_REMEDY", () => {
  test("names the settings to change and links the sizing docs", () => {
    expect(CONNECTION_CAPACITY_REMEDY).toContain(
      "archestra.database.connectionBudget",
    );
    expect(CONNECTION_CAPACITY_REMEDY).toContain("ARCHESTRA_DATABASE_POOL_MAX");
    expect(CONNECTION_CAPACITY_REMEDY).toContain(
      "/docs/admin/deployment/database#connection-capacity",
    );
  });
});
