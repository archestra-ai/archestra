import { sql } from "drizzle-orm";
import config from "@/config";
import logger from "@/logging";
import {
  CONNECTION_CAPACITY_REMEDY,
  peakConnectionDemand,
} from "@/utils/database-connection-capacity";
import db from "./index";

/**
 * Warn at startup when the backend pods can open more connections than the
 * server accepts. Pools fill lazily, so an undersized server works until load
 * arrives and then refuses connections mid-request. Helm cannot read an
 * external database's `max_connections`; the running process can.
 *
 * Never fails startup: the check is advice, and a server that will not report
 * the setting is still usable.
 */
export async function warnIfConnectionDemandExceedsServer(): Promise<void> {
  try {
    const result = await db.execute<{ max_connections: number }>(
      sql`SELECT current_setting('max_connections')::int AS max_connections`,
    );
    const maxConnections = Number(result.rows[0]?.max_connections);
    if (!Number.isFinite(maxConnections)) return;

    const demand = peakConnectionDemand({
      queryPool: config.database.poolMax,
      guardrailsPool: config.openappa.postgresMaxConnections,
      peakBackendPods: config.database.peakBackendPods,
    });
    if (demand.peakConnections <= maxConnections) return;

    logger.warn(
      { ...demand, maxConnections },
      `Backend pods can open up to ${demand.peakConnections} database connections (${demand.peakBackendPods} at peak, ${demand.connectionsPerPod} each), but PostgreSQL max_connections is ${maxConnections}. Under load the server will refuse connections and requests will fail. ${CONNECTION_CAPACITY_REMEDY}`,
    );
  } catch (error) {
    logger.debug({ error }, "Could not check database connection capacity");
  }
}
