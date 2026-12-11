import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

// ===
// Public interface
// ===

/**
 * Journal `when` boundary (`0459_worthless_christian_walker` on `release/1.3` /
 * `platform-v1.3.81`, strictly above `main`'s `0461_worthless_christian_walker`
 * and every historically skipped migration across all published tags) separating
 * pre-epoch watermark-ordered migration history from post-epoch hash-set
 * migration tracking across `release/1.3+` (`1.3`, `1.4`, `1.5`, and newer).
 *
 * Pre-epoch migrations retain Drizzle's watermark check so long-lived `1.0`–`1.3`
 * databases that historically skipped out-of-order entries repaired later (`0046`,
 * `0050`, `0116`, `0254` via `0260`, `0459`–`0460` via `0464`) never replay those
 * skipped entries retroactively. Post-epoch migrations
 * (`when > SET_BASED_MIGRATION_EPOCH_WHEN`) execute iff their SQL SHA-256 hash is
 * not yet satisfied in `drizzle.__drizzle_migrations`.
 *
 * @public — consumed by migration upgrade tests and checks
 */
export const SET_BASED_MIGRATION_EPOCH_WHEN = 1788918138111;

/**
 * Inspect `drizzle.__drizzle_migrations` on an existing Postgres client and
 * prepare the arguments for `drizzle-kit migrate`.
 *
 * Fast path (fresh installs, no-op startups, sequential upgrades): returns
 * `staged: false` and `drizzleArgs: ["migrate"]`, leaving `drizzle-kit migrate`
 * completely untouched.
 *
 * Out-of-order cross-track path (e.g. upgrading from a stable branch with a
 * backported migration to `main`): copies only the unapplied `.sql` files into
 * an ephemeral temp directory with monotonic journal timestamps above the
 * database's current watermark, and passes `--config=<stagedConfig>` to
 * `drizzle-kit migrate`.
 */
export async function preparePendingMigrationExecution(params) {
  const {
    client,
    migrationsDir,
    baseConfigPath = path.resolve(process.cwd(), "drizzle.config.ts"),
    migrationsSchema = "drizzle",
    migrationsTable = "__drizzle_migrations",
    epochWhen = SET_BASED_MIGRATION_EPOCH_WHEN,
  } = params;

  const { ledgerExists, appliedRows } = await readAppliedMigrations(client, {
    migrationsSchema,
    migrationsTable,
  });

  // Brand-new database without a ledger table always matches native Drizzle.
  if (!ledgerExists) {
    return {
      staged: false,
      migrationsDir,
      drizzleArgs: ["migrate"],
      pendingTags: loadJournalEntriesWithHashes(migrationsDir).entries.map(
        (entry) => entry.tag,
      ),
      cleanup: async () => {},
    };
  }

  return stagePendingMigrationsForFolder({
    migrationsDir,
    appliedRows,
    baseConfigPath,
    epochWhen,
  });
}

/**
 * Stage an ephemeral migrations folder when `selectPendingMigrations` differs
 * from Drizzle's native `when > max(created_at)` selection. Shared by both
 * `migrate-with-lock.mjs` (Postgres) and `migration-tag-upgrades.test.mjs` (PGlite).
 *
 * @public — consumed by scripts/migration-tag-upgrades.test.mjs and unit tests
 */
export async function stagePendingMigrationsForFolder(params) {
  const {
    migrationsDir,
    appliedRows,
    baseConfigPath = null,
    epochWhen = SET_BASED_MIGRATION_EPOCH_WHEN,
  } = params;

  const { journal, entries } = loadJournalEntriesWithHashes(migrationsDir);
  const repairs = loadUpgradeRepairs(migrationsDir);
  const selection = selectPendingMigrations({
    entries,
    appliedRows,
    repairs,
    epochWhen,
  });

  if (selection.matchesNativeDrizzle) {
    return {
      staged: false,
      migrationsDir,
      drizzleArgs: ["migrate"],
      pendingTags: selection.pending.map((entry) => entry.tag),
      cleanup: async () => {},
    };
  }

  const tempRoot = await mkdtemp(
    path.join(os.tmpdir(), "archestra-drizzle-stage-"),
  );
  try {
    const stagedMigrationsDir = path.join(tempRoot, "migrations");
    await mkdir(path.join(stagedMigrationsDir, "meta"), { recursive: true });

    const journalMaxWhen = entries.reduce(
      (max, entry) => (entry.when > max ? entry.when : max),
      -1,
    );
    let cursor = selection.dbMaxWhen;
    const stagedEntries = [];
    for (const [idx, entry] of selection.pending.entries()) {
      const isLast = idx === selection.pending.length - 1;
      const minNextWhen = isLast
        ? Math.max(cursor + 1, journalMaxWhen)
        : cursor + 1;
      const stagedWhen = Math.max(entry.when, minNextWhen);
      cursor = stagedWhen;
      await copyFile(
        path.join(migrationsDir, `${entry.tag}.sql`),
        path.join(stagedMigrationsDir, `${entry.tag}.sql`),
      );
      stagedEntries.push({
        idx,
        version: entry.version ?? journal.version ?? "7",
        when: stagedWhen,
        tag: entry.tag,
        breakpoints: entry.breakpoints ?? true,
      });
    }

    await writeFile(
      path.join(stagedMigrationsDir, "meta", "_journal.json"),
      JSON.stringify(
        {
          version: journal.version ?? "7",
          dialect: journal.dialect ?? "postgresql",
          entries: stagedEntries,
        },
        null,
        2,
      ),
    );

    const drizzleArgs = ["migrate"];
    if (baseConfigPath) {
      const stagedConfigPath = path.join(tempRoot, "drizzle.config.ts");
      await writeFile(
        stagedConfigPath,
        `import baseConfig from ${JSON.stringify(baseConfigPath)};\n` +
          `export default { ...baseConfig, out: ${JSON.stringify(stagedMigrationsDir)} };\n`,
      );
      drizzleArgs.push(`--config=${stagedConfigPath}`);
    }

    return {
      staged: true,
      migrationsDir: stagedMigrationsDir,
      drizzleArgs,
      pendingTags: selection.pending.map((entry) => entry.tag),
      cleanup: () => rm(tempRoot, { recursive: true, force: true }),
    };
  } catch (error) {
    await rm(tempRoot, { recursive: true, force: true });
    throw error;
  }
}

/**
 * Pure two-regime selection logic comparing the required pending migrations
 * against what Drizzle's native `when > max(created_at)` watermark selects.
 *
 * @public — consumed by scripts/stage-pending-migrations.test.mjs
 */
export function selectPendingMigrations(params) {
  const {
    entries,
    appliedRows,
    repairs = {},
    epochWhen = SET_BASED_MIGRATION_EPOCH_WHEN,
  } = params;

  let dbMaxWhen = -1;
  let preEpochWatermark = -1;
  const satisfiedHashes = new Set();

  for (const row of appliedRows) {
    const createdAt = Number(row.createdAt);
    if (!Number.isSafeInteger(createdAt)) {
      throw new Error(
        `Invalid migration created_at timestamp in ledger: ${String(row.createdAt)}`,
      );
    }
    if (createdAt > dbMaxWhen) dbMaxWhen = createdAt;
    if (createdAt <= epochWhen && createdAt > preEpochWatermark) {
      preEpochWatermark = createdAt;
    }
    satisfiedHashes.add(row.hash);
  }

  const entriesByTag = new Map(entries.map((entry) => [entry.tag, entry]));
  for (const [repairTag, coveredMap] of Object.entries(repairs)) {
    const repairEntry = entriesByTag.get(repairTag);
    if (!repairEntry) continue;
    const repairApplied =
      satisfiedHashes.has(repairEntry.hash) ||
      (repairEntry.when <= epochWhen && repairEntry.when <= preEpochWatermark);
    if (!repairApplied) continue;

    for (const [coveredTag, expectedHash] of Object.entries(coveredMap)) {
      const coveredEntry = entriesByTag.get(coveredTag);
      if (coveredEntry && coveredEntry.hash === expectedHash) {
        satisfiedHashes.add(expectedHash);
      }
    }
  }

  const pending = entries.filter((entry) => {
    if (satisfiedHashes.has(entry.hash)) return false;
    if (entry.when <= epochWhen && entry.when <= preEpochWatermark) {
      return false;
    }
    return true;
  });

  const nativePending = entries.filter((entry) => entry.when > dbMaxWhen);
  const matchesNativeDrizzle =
    nativePending.length === pending.length &&
    nativePending.every((entry, idx) => entry.tag === pending[idx].tag);

  return {
    pending,
    nativePending,
    dbMaxWhen,
    preEpochWatermark,
    matchesNativeDrizzle,
  };
}

/**
 * Read `(hash, createdAt)` rows from `drizzle.__drizzle_migrations` if the
 * ledger table exists. Works with both `pg.Client` and `PGlite`.
 *
 * @public — consumed by scripts/migration-tag-upgrades.test.mjs
 */
export async function readAppliedMigrations(
  client,
  {
    migrationsSchema = "drizzle",
    migrationsTable = "__drizzle_migrations",
  } = {},
) {
  const qualified = `${quoteIdent(migrationsSchema)}.${quoteIdent(migrationsTable)}`;
  const existsResult = await client.query(
    "SELECT to_regclass($1) AS oid",
    [qualified],
  );
  if (!existsResult.rows[0]?.oid) {
    return { ledgerExists: false, appliedRows: [] };
  }

  const { rows } = await client.query(
    `SELECT hash, created_at::text AS created_at FROM ${qualified} ORDER BY id ASC`,
  );
  return {
    ledgerExists: true,
    appliedRows: rows.map((row) => ({
      hash: row.hash,
      createdAt: Number(row.created_at),
    })),
  };
}

// ===
// Internal helpers
// ===

function loadJournalEntriesWithHashes(migrationsDir) {
  const journalPath = path.join(migrationsDir, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8"));
  const entries = journal.entries.map((entry) => {
    const sqlText = readFileSync(
      path.join(migrationsDir, `${entry.tag}.sql`),
      "utf8",
    );
    return {
      ...entry,
      hash: createHash("sha256").update(sqlText).digest("hex"),
    };
  });
  return { journal, entries };
}

function loadUpgradeRepairs(migrationsDir) {
  const repairsPath = path.join(migrationsDir, "upgrade-repairs.json");
  if (!existsSync(repairsPath)) return {};
  return JSON.parse(readFileSync(repairsPath, "utf8"));
}

function quoteIdent(identifier) {
  return `"${String(identifier).replaceAll('"', '""')}"`;
}
