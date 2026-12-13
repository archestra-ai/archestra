import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import pg from "pg";
import { dropInvalidConcurrentIndexes } from "./concurrent-index-leftovers.mjs";
import { buildPgConnectionConfig } from "./rds-iam.mjs";
import { forwardWithoutSpinner } from "./spinner-free-output.mjs";
import { preparePendingMigrationExecution } from "./stage-pending-migrations.mjs";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const DRIZZLE_KIT = path.join(scriptDir, "..", "node_modules", "drizzle-kit", "bin.cjs");
const migrationsDir = path.resolve(scriptDir, "../src/database/migrations");

dotenv.config({
  path: path.resolve(scriptDir, "../../.env"),
  quiet: true,
});

const databaseUrl =
  process.env.ARCHESTRA_DATABASE_URL || process.env.DATABASE_URL;
if (!databaseUrl) {
  throw new Error(
    "Database URL is not set. Set ARCHESTRA_DATABASE_URL or DATABASE_URL.",
  );
}

const MIGRATION_LOCK_KEY = "742947119433676426";
const LEASE_ID = 1;
const LEASE_TTL_MS = 60_000;
const HEARTBEAT_INTERVAL_MS = 10_000;
const ACQUIRE_RETRY_MS = 1_000;
const holder = randomUUID();
const client = new pg.Client(
  buildPgConnectionConfig(databaseUrl, {
    connectionTimeoutMillis: 10_000,
  }),
);
let leaseAcquired = false;

await client.connect();
try {
  await initializeLeaseTable();
  await acquireLease();
  leaseAcquired = true;

  let child;
  let heartbeatError;
  let heartbeatInFlight = Promise.resolve();
  const heartbeatTimer = setInterval(() => {
    if (heartbeatError) return;
    heartbeatInFlight = heartbeatInFlight
      .then(renewLease)
      .catch((error) => {
        heartbeatError = error;
        child?.kill("SIGTERM");
      });
  }, HEARTBEAT_INTERVAL_MS);
  heartbeatTimer.unref?.();

  let migrationError;
  try {
    // Retire the old statistics index before dropping its removed feature
    // columns. Drizzle's transaction cannot use DROP INDEX CONCURRENTLY.
    // Keep the remaining date/profile indexes; do not rebuild this large index
    // while proxy traffic is writing interactions.
    await client.query("SET lock_timeout = '5s'");
    try {
      await client.query(
        'DROP INDEX CONCURRENTLY IF EXISTS "interactions_statistics_covering_idx"',
      );
    } finally {
      await client.query("RESET lock_timeout");
    }
    // An interrupted concurrent index build leaves an invalid index that the
    // rerun would keep. Dropping it concurrently waits for older transactions
    // but blocks no one, so it gets the same lock_timeout as the build. It
    // runs on its own connection: the wait can outlast the lease, which this
    // connection must keep renewing meanwhile.
    const maintenance = new pg.Client(
      buildPgConnectionConfig(databaseUrl, {
        connectionTimeoutMillis: 10_000,
      }),
    );
    await maintenance.connect();
    try {
      await maintenance.query("SET lock_timeout = '5min'");
      for (const name of await dropInvalidConcurrentIndexes(maintenance, {
        migrationsDir,
      })) {
        console.log(
          `Dropped invalid index ${name} left by an interrupted concurrent build`,
        );
      }
    } finally {
      await maintenance.end();
    }
    // Without the lease, another process may already be migrating.
    if (heartbeatError) throw heartbeatError;
    const prepared = await preparePendingMigrationExecution({
      client,
      migrationsDir,
    });
    try {
      if (heartbeatError) throw heartbeatError;
      if (prepared.staged && prepared.pendingTags.length === 0) {
        console.log("[✓] migrations already applied (no pending SQL hashes)");
      } else {
        if (prepared.staged) {
          console.log(
            `Staging ${prepared.pendingTags.length} out-of-order pending migration(s) for drizzle-kit migrate`,
          );
        }
        // Node runs drizzle-kit's entry point itself: node_modules/.bin holds
        // `#!/bin/sh` shims, and the Kubernetes image has no shell.
        child = spawn(process.execPath, [DRIZZLE_KIT, ...prepared.drizzleArgs], {
          cwd: process.cwd(),
          env: process.env,
          // drizzle-kit draws a spinner. A log keeps every frame of it, so only a
          // terminal gets the output as it is.
          stdio: process.stdout.isTTY
            ? "inherit"
            : ["inherit", "pipe", "inherit"],
        });
        if (child.stdout) forwardWithoutSpinner(child.stdout, process.stdout);
        await waitForChild(child);
      }
    } finally {
      await prepared.cleanup();
    }
  } catch (error) {
    migrationError = error;
  } finally {
    clearInterval(heartbeatTimer);
    await heartbeatInFlight;
  }

  if (heartbeatError) {
    throw new AggregateError(
      migrationError ? [heartbeatError, migrationError] : [heartbeatError],
      "Lost the database migration lease while migrations were running",
    );
  }
  if (migrationError) throw migrationError;
} finally {
  try {
    if (leaseAcquired) {
      await client.query(
        'DELETE FROM "drizzle"."__archestra_migration_lock" WHERE id = $1 AND holder = $2',
        [LEASE_ID, holder],
      );
    }
  } finally {
    await client.end();
  }
}

async function initializeLeaseTable() {
  await client.query("BEGIN");
  try {
    // The transaction lock only serializes first-time table creation. The
    // durable lease row below protects the migration child across its commits.
    await client.query("SELECT pg_advisory_xact_lock($1::bigint)", [
      MIGRATION_LOCK_KEY,
    ]);
    await client.query('CREATE SCHEMA IF NOT EXISTS "drizzle"');
    await client.query(`
      CREATE TABLE IF NOT EXISTS "drizzle"."__archestra_migration_lock" (
        id integer PRIMARY KEY,
        holder text NOT NULL,
        expires_at timestamptz NOT NULL,
        CONSTRAINT "__archestra_migration_lock_singleton" CHECK (id = 1)
      )
    `);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

async function acquireLease() {
  while (true) {
    const result = await client.query(
      `
        INSERT INTO "drizzle"."__archestra_migration_lock" (id, holder, expires_at)
        VALUES ($1, $2, clock_timestamp() + $3 * interval '1 millisecond')
        ON CONFLICT (id) DO UPDATE
        SET holder = EXCLUDED.holder, expires_at = EXCLUDED.expires_at
        WHERE "__archestra_migration_lock".expires_at <= clock_timestamp()
        RETURNING holder
      `,
      [LEASE_ID, holder, LEASE_TTL_MS],
    );
    if (result.rowCount === 1) return;
    await sleep(ACQUIRE_RETRY_MS);
  }
}

async function renewLease() {
  const result = await client.query(
    `
      UPDATE "drizzle"."__archestra_migration_lock"
      SET expires_at = clock_timestamp() + $3 * interval '1 millisecond'
      WHERE id = $1 AND holder = $2 AND expires_at > clock_timestamp()
    `,
    [LEASE_ID, holder, LEASE_TTL_MS],
  );
  if (result.rowCount !== 1) {
    throw new Error("Database migration lease expired or changed owners");
  }
}

function waitForChild(child) {
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (code === 0) {
        resolve();
        return;
      }
      reject(
        new Error(
          signal
            ? `drizzle-kit migrate exited from signal ${signal}`
            : `drizzle-kit migrate exited with code ${code ?? "unknown"}`,
        ),
      );
    });
  });
}
