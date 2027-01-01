import { sql } from "drizzle-orm";
import { afterEach, describe, expect, test, vi } from "vitest";
import config from "@/config";
import db from "@/database";
import logger from "@/logging";
import { warnIfConnectionDemandExceedsServer } from "./connection-capacity-check";

async function serverMaxConnections(): Promise<number> {
  const result = await db.execute<{ max_connections: number }>(
    sql`SELECT current_setting('max_connections')::int AS max_connections`,
  );
  return Number(result.rows[0]?.max_connections);
}

describe("warnIfConnectionDemandExceedsServer", () => {
  const original = { ...config.database };

  afterEach(() => {
    Object.assign(config.database, original);
    vi.restoreAllMocks();
  });

  test("warns with the arithmetic and the fix when the pods outnumber the server's connections", async () => {
    const maxConnections = await serverMaxConnections();
    config.database.poolMax = 50;
    config.database.peakBackendPods = maxConnections;
    const warn = vi.spyOn(logger, "warn");

    await warnIfConnectionDemandExceedsServer();

    expect(warn).toHaveBeenCalledTimes(1);
    const [fields, message] = warn.mock.calls[0] as unknown as [
      Record<string, number>,
      string,
    ];
    expect(fields).toMatchObject({
      maxConnections,
      queryPool: 50,
      cachePool: 10,
      listeners: 2,
      peakBackendPods: maxConnections,
    });
    expect(fields.peakConnections).toBe(
      fields.connectionsPerPod * maxConnections,
    );
    expect(message).toContain(
      `PostgreSQL max_connections is ${maxConnections}`,
    );
    expect(message).toContain("archestra.database.connectionBudget");
  });

  test("stays quiet when the server covers the peak", async () => {
    config.database.poolMax = 1;
    config.database.peakBackendPods = 1;
    const warn = vi.spyOn(logger, "warn");

    await warnIfConnectionDemandExceedsServer();

    expect(warn).not.toHaveBeenCalled();
  });
});
