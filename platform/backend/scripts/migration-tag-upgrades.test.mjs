// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite/vector";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import {
  HASH_TRACKED_MIGRATIONS_AFTER_WHEN,
  readAppliedMigrations,
  selectPendingMigrations,
  stagePendingMigrationsForFolder,
} from "./stage-pending-migrations.mjs";

// Replays real released and active stable-branch histories with the real Drizzle
// migrator (wrapped by stage-pending-migrations.mjs, matching migrate-with-lock.mjs):
// 1. Migrate a database with each active stable line's latest release tag and
//    branch tip (deduplicated when identical), then upgrade it to WORKTREE.
// 2. When WORKTREE is a stable/backport branch lacking main-only migrations,
//    also migrate a database with WORKTREE and upgrade it to origin/main.
//
// In every direction the upgraded schema (tables, columns, constraints, indexes,
// enums, views, triggers, and public functions) must converge with a from-scratch
// install, no migration may replay, and unrelated existing data must survive.

const migrations = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../src/database/migrations",
);
const migrationsRepoPath = "platform/backend/src/database/migrations";
const probeTable = "migration_upgrade_probe";
const repoRoot = execFileSync("git", ["rev-parse", "--show-toplevel"], {
  cwd: migrations,
  encoding: "utf8",
}).trim();

// Production migrates over node-postgres, which accepts multi-command
// statements; some early migrations rely on that. PGlite's query path uses the
// extended protocol and rejects them, poisoning the surrounding transaction,
// so multi-command statements must be routed to exec (simple protocol) before
// PGlite parses them. The executed SQL text is unchanged except for
// CONCURRENTLY (see withoutConcurrently), and Drizzle's ledger hash is computed
// from the migration file, not per-statement chunks, so replay fidelity is
// preserved.
class MigrationPGlite extends PGlite {
  async query(query, params, options) {
    query = withoutConcurrently(query);
    if ((!params || params.length === 0) && hasMultipleStatements(query)) {
      await super.exec(query);
      return { rows: [], fields: [], affectedRows: 0 };
    }
    return super.query(query, params, options);
  }

  async transaction(callback) {
    return super.transaction(async (tx) => {
      const original = tx.query.bind(tx);
      tx.query = async (query, params, options) => {
        query = withoutConcurrently(query);
        if ((!params || params.length === 0) && hasMultipleStatements(query)) {
          await tx.exec(query);
          return { rows: [], fields: [], affectedRows: 0 };
        }
        return original(query, params, options);
      };
      return callback(tx);
    });
  }
}

// PGlite cannot build or drop an index concurrently ("tuple concurrently
// updated"). The plain statement creates the same index, so both installs
// still converge on the same catalog.
function withoutConcurrently(text) {
  return typeof text === "string"
    ? text.replace(/\b(CREATE|DROP)\s+INDEX\s+CONCURRENTLY\b/gi, "$1 INDEX")
    : text;
}

// Counts top-level semicolons, skipping string literals, quoted identifiers,
// comments, and dollar-quoted bodies. Two or more means node-postgres would
// have run this as a multi-command simple query.
function hasMultipleStatements(text) {
  let semicolons = 0;
  let i = 0;
  while (i < text.length) {
    const char = text[i];
    if (char === "'") {
      i++;
      while (i < text.length) {
        if (text[i] === "'" && text[i + 1] === "'") i += 2;
        else if (text[i] === "'") {
          i++;
          break;
        } else i++;
      }
    } else if (char === '"') {
      i++;
      while (i < text.length && text[i] !== '"') i++;
      i++;
    } else if (char === "-" && text[i + 1] === "-") {
      while (i < text.length && text[i] !== "\n") i++;
    } else if (char === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i += 2;
    } else if (char === "$") {
      const tag = /^\$[A-Za-z0-9_]*\$/.exec(text.slice(i))?.[0];
      if (tag) {
        const end = text.indexOf(tag, i + tag.length);
        i = end === -1 ? text.length : end + tag.length;
      } else {
        i++;
      }
    } else {
      if (char === ";") semicolons++;
      i++;
    }
  }
  return semicolons > 1;
}

async function migrateWithStaging(pg, folder) {
  const { ledgerExists, appliedRows } = await readAppliedMigrations(pg);
  const prepared = ledgerExists
    ? await stagePendingMigrationsForFolder({
        migrationsDir: folder,
        appliedRows,
      })
    : {
        staged: false,
        migrationsDir: folder,
        cleanup: async () => {},
      };
  try {
    await migrate(drizzle(pg), { migrationsFolder: prepared.migrationsDir });
    return prepared;
  } finally {
    await prepared.cleanup();
  }
}

async function loadFolderMetadata(folder) {
  const journal = JSON.parse(
    await readFile(path.join(folder, "meta/_journal.json"), "utf8"),
  );
  const entries = await Promise.all(
    journal.entries.map(async (entry) => ({
      ...entry,
      hash: hashSql(await readFile(path.join(folder, `${entry.tag}.sql`), "utf8")),
    })),
  );
  const repairsPath = path.join(folder, "upgrade-repairs.json");
  const repairs = existsSync(repairsPath)
    ? JSON.parse(await readFile(repairsPath, "utf8"))
    : {};
  const maxWhen = Math.max(...entries.map((e) => e.when), -1);
  const fingerprint = createHash("sha256")
    .update(entries.map((e) => `${e.tag}:${e.when}:${e.hash}`).join("\n"))
    .digest("hex");
  return { journal, entries, repairs, maxWhen, fingerprint };
}

function satisfiedMetaHashes(meta) {
  const hashes = new Set(meta.entries.map((entry) => entry.hash));
  const byTag = new Map(meta.entries.map((entry) => [entry.tag, entry]));
  for (const [repairTag, coveredMap] of Object.entries(meta.repairs ?? {})) {
    if (!byTag.has(repairTag)) continue;
    for (const [coveredTag, expectedHash] of Object.entries(coveredMap)) {
      const original = byTag.get(coveredTag);
      if (original && original.hash === expectedHash) {
        hashes.add(expectedHash);
      }
    }
  }
  return hashes;
}

async function assertUpgradeConverges({
  t,
  sourceFolder,
  sourceMeta,
  targetFolder,
  targetMeta,
  freshTargetCatalog,
  mainContinuation = null,
}) {
  const upgraded = new MigrationPGlite("memory://", {
    extensions: { vector },
  });
  t.after(() => upgraded.close());

  await migrateWithStaging(upgraded, sourceFolder);
  const { appliedRows: appliedBeforeUpgrade } =
    await readAppliedMigrations(upgraded);

  // Stand-in for pre-existing application data that no migration owns.
  await upgraded.exec(
    `CREATE TABLE ${probeTable} (id text PRIMARY KEY); INSERT INTO ${probeTable} VALUES ('keep-me');`,
  );

  const expectedSelection = selectPendingMigrations({
    entries: targetMeta.entries,
    appliedRows: appliedBeforeUpgrade,
    repairs: targetMeta.repairs,
  });

  const upgradeRun = await migrateWithStaging(upgraded, targetFolder);

  const targetSatisfied = satisfiedMetaHashes(targetMeta);
  const carryForwardEntries = sourceMeta.entries.filter(
    (entry) => !targetSatisfied.has(entry.hash),
  );

  if (carryForwardEntries.length === 0) {
    assert.deepEqual(
      await catalogDump(upgraded),
      freshTargetCatalog,
      "upgraded schema diverged from a fresh install",
    );
  } else {
    assert.ok(
      mainContinuation !== null,
      `source has ${carryForwardEntries.length} migration(s) absent from target (${carryForwardEntries.map((e) => e.tag).join(", ")}) without an origin/main continuation target`,
    );
    for (const entry of carryForwardEntries) {
      assert.ok(
        entry.when > HASH_TRACKED_MIGRATIONS_AFTER_WHEN,
        `legacy timestamp-ordered source migration ${entry.tag} cannot carry forward past target without a repair`,
      );
      assert.ok(
        mainContinuation.mainSatisfied.has(entry.hash),
        `carry-forward source migration ${entry.tag} is missing from origin/main`,
      );
    }
  }

  assert.deepEqual(
    (await upgraded.query(`SELECT id FROM ${probeTable}`)).rows,
    [{ id: "keep-me" }],
    "upgrade dropped pre-existing data",
  );
  assert.deepEqual(
    (
      await upgraded.query(
        "SELECT hash FROM drizzle.__drizzle_migrations GROUP BY hash HAVING count(*) > 1",
      )
    ).rows,
    [],
    "a migration was applied twice",
  );

  const expectedLedger =
    sourceMeta.entries.length + expectedSelection.pending.length;
  const ledgerCount = (
    await upgraded.query(
      "SELECT count(*)::int AS count FROM drizzle.__drizzle_migrations",
    )
  ).rows[0].count;
  assert.equal(
    ledgerCount,
    expectedLedger,
    "migration ledger does not match the expected applied set",
  );

  const watermark = Number(
    (
      await upgraded.query(
        "SELECT max(created_at)::text AS watermark FROM drizzle.__drizzle_migrations",
      )
    ).rows[0].watermark,
  );
  if (upgradeRun.staged && expectedSelection.pending.length > 0) {
    assert.ok(
      watermark >= Math.max(sourceMeta.maxWhen, targetMeta.maxWhen),
      `staged watermark ${watermark} fell below expected floor`,
    );
  } else if (!upgradeRun.staged) {
    assert.equal(
      watermark,
      Math.max(sourceMeta.maxWhen, targetMeta.maxWhen),
    );
  }

  // When an older stable branch carries a hash-tracked backport not backported to
  // an intermediate stable target, continue upgrading the same DB to origin/main
  // to prove multi-hop catalog convergence and zero double-application.
  if (carryForwardEntries.length > 0 && mainContinuation) {
    await migrateWithStaging(upgraded, mainContinuation.mainFolder);
    assert.deepEqual(
      await catalogDump(upgraded),
      mainContinuation.freshMainCatalog,
      "multi-hop carry-forward upgrade diverged from a fresh origin/main install",
    );
    assert.deepEqual(
      (
        await upgraded.query(
          "SELECT hash FROM drizzle.__drizzle_migrations GROUP BY hash HAVING count(*) > 1",
        )
      ).rows,
      [],
      "a migration was applied twice during carry-forward upgrade to origin/main",
    );
  }
}

const sourceTags = latestStableTags();
assert.ok(
  sourceTags.length > 0,
  "No stable release tags found; fetch them with: " +
    "git fetch origin '+refs/tags/platform-v*:refs/tags/platform-v*'",
);
const sourceBranches = activeStableBranches();

test("from-scratch install and every released/active stable upgrade converge", async (t) => {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "archestra-tag-upgrade-"),
  );
  t.after(() => rm(directory, { recursive: true, force: true }));

  const targetMeta = await loadFolderMetadata(migrations);
  const fresh = new MigrationPGlite("memory://", { extensions: { vector } });
  t.after(() => fresh.close());
  await migrateWithStaging(fresh, migrations);
  const freshCatalog = await catalogDump(fresh);

  // Extract tags and active origin/release/* branch tips, deduplicating refs
  // whose migration history is currently byte-identical so CI never replays the
  // exact same 600-migration folder twice.
  const extractedGroups = new Map();
  for (const ref of [...sourceTags, ...sourceBranches]) {
    const safeName = ref.replaceAll("/", "__");
    const folder = await extractMigrations(ref, path.join(directory, safeName));
    const meta = await loadFolderMetadata(folder);
    const existing = extractedGroups.get(meta.fingerprint);
    if (existing) {
      existing.refs.push(ref);
    } else {
      extractedGroups.set(meta.fingerprint, {
        refs: [ref],
        folder,
        meta,
      });
    }
  }

  let mainContext = null;
  const ensureMainContext = async () => {
    if (mainContext || !hasGitRef("origin/main")) return mainContext;
    const mainFolder = await extractMigrations(
      "origin/main",
      path.join(directory, "origin__main"),
    );
    const mainMeta = await loadFolderMetadata(mainFolder);
    const freshMain = new MigrationPGlite("memory://", {
      extensions: { vector },
    });
    t.after(() => freshMain.close());
    await migrateWithStaging(freshMain, mainFolder);
    const freshMainCatalog = await catalogDump(freshMain);
    mainContext = {
      mainFolder,
      mainMeta,
      mainSatisfied: satisfiedMetaHashes(mainMeta),
      freshMainCatalog,
    };
    return mainContext;
  };

  const targetSatisfied = satisfiedMetaHashes(targetMeta);
  const anySourceCarriesForward = [...extractedGroups.values()].some((group) =>
    group.meta.entries.some((entry) => !targetSatisfied.has(entry.hash)),
  );
  const continuation = anySourceCarriesForward
    ? await ensureMainContext()
    : null;

  for (const group of extractedGroups.values()) {
    const label = group.refs.join(" / ");
    await t.test(`upgrade from ${label}`, async (t) => {
      await assertUpgradeConverges({
        t,
        sourceFolder: group.folder,
        sourceMeta: group.meta,
        targetFolder: migrations,
        targetMeta,
        freshTargetCatalog: freshCatalog,
        mainContinuation: continuation,
      });
    });
  }

  // When WORKTREE is a stable/backport branch lacking main-only migrations,
  // verify both direct WORKTREE -> origin/main convergence and multi-hop
  // upgrades through every newer active stable branch (e.g. 1.3 -> 1.4 -> 1.5 -> main).
  if (hasGitRef("origin/main")) {
    const mainPreviewFolder = mainContext
      ? mainContext.mainFolder
      : await extractMigrations(
          "origin/main",
          path.join(directory, "origin__main"),
        );
    const mainPreviewMeta = mainContext
      ? mainContext.mainMeta
      : await loadFolderMetadata(mainPreviewFolder);
    const worktreeHashes = new Set(targetMeta.entries.map((e) => e.hash));
    const mainHasExtraMigrations = mainPreviewMeta.entries.some(
      (entry) => !worktreeHashes.has(entry.hash),
    );
    const newerBranches = newerStableBranches();

    if (mainHasExtraMigrations) {
      if (!mainContext) {
        const freshMain = new MigrationPGlite("memory://", {
          extensions: { vector },
        });
        t.after(() => freshMain.close());
        await migrateWithStaging(freshMain, mainPreviewFolder);
        mainContext = {
          mainFolder: mainPreviewFolder,
          mainMeta: mainPreviewMeta,
          mainSatisfied: satisfiedMetaHashes(mainPreviewMeta),
          freshMainCatalog: await catalogDump(freshMain),
        };
      }

      await t.test("upgrade from WORKTREE -> origin/main", async (t) => {
        await assertUpgradeConverges({
          t,
          sourceFolder: migrations,
          sourceMeta: targetMeta,
          targetFolder: mainContext.mainFolder,
          targetMeta: mainContext.mainMeta,
          freshTargetCatalog: mainContext.freshMainCatalog,
        });
      });

      if (newerBranches.length > 0) {
        const hopFolders = [];
        for (const ref of newerBranches) {
          hopFolders.push({
            ref,
            folder: await extractMigrations(
              ref,
              path.join(directory, `newer__${ref.replaceAll("/", "__")}`),
            ),
          });
        }
        const chainLabel = [
          "WORKTREE",
          ...newerBranches,
          "origin/main",
        ].join(" -> ");
        await t.test(`multi-hop upgrade ${chainLabel}`, async (t) => {
          const chained = new MigrationPGlite("memory://", {
            extensions: { vector },
          });
          t.after(() => chained.close());

          await migrateWithStaging(chained, migrations);
          await chained.exec(
            `CREATE TABLE ${probeTable} (id text PRIMARY KEY); INSERT INTO ${probeTable} VALUES ('keep-me');`,
          );
          for (const hop of hopFolders) {
            await migrateWithStaging(chained, hop.folder);
          }
          await migrateWithStaging(chained, mainContext.mainFolder);

          assert.deepEqual(
            await catalogDump(chained),
            mainContext.freshMainCatalog,
            `multi-hop chain (${chainLabel}) diverged from fresh origin/main`,
          );
          assert.deepEqual(
            (await chained.query(`SELECT id FROM ${probeTable}`)).rows,
            [{ id: "keep-me" }],
          );
          assert.deepEqual(
            (
              await chained.query(
                "SELECT hash FROM drizzle.__drizzle_migrations GROUP BY hash HAVING count(*) > 1",
              )
            ).rows,
            [],
          );
        });
      }
    }
  }
});

function eligibleStableLines() {
  // A newer stable line is a downgrade from this checkout, which is not a
  // supported path, so only this checkout's line and older ones are sources.
  const ownLine = /^(\d+\.\d+)\./.exec(
    JSON.parse(
      readFileSync(path.join(repoRoot, "platform/package.json"), "utf8"),
    ).version,
  )[1];
  return git([
    "for-each-ref",
    "--format=%(refname:short)",
    "refs/remotes/origin/release/",
  ])
    .split("\n")
    .map((ref) => /^origin\/release\/(\d+\.\d+)$/.exec(ref)?.[1])
    .filter(Boolean)
    .filter((line) => compareVersions(line, ownLine) <= 0);
}

function latestStableTags() {
  const tags = [];
  for (const line of eligibleStableLines()) {
    const candidates = git(["tag", "--list", `platform-v${line}.*`])
      .split("\n")
      .filter((tag) => /^platform-v\d+\.\d+\.\d+$/.test(tag))
      .sort(compareVersions);
    if (candidates.length > 0) {
      tags.push(candidates[candidates.length - 1]);
    }
  }
  return [...new Set(tags)];
}

function activeStableBranches() {
  return eligibleStableLines().map((line) => `origin/release/${line}`);
}

function newerStableBranches() {
  const ownLine = /^(\d+\.\d+)\./.exec(
    JSON.parse(
      readFileSync(path.join(repoRoot, "platform/package.json"), "utf8"),
    ).version,
  )[1];
  return git([
    "for-each-ref",
    "--format=%(refname:short)",
    "refs/remotes/origin/release/",
  ])
    .split("\n")
    .map((ref) => /^origin\/release\/(\d+\.\d+)$/.exec(ref)?.[1])
    .filter(Boolean)
    .filter((line) => compareVersions(line, ownLine) > 0)
    .sort(compareVersions)
    .map((line) => `origin/release/${line}`);
}

function hasGitRef(ref) {
  try {
    git(["rev-parse", "--verify", `${ref}^{commit}`]);
    return true;
  } catch {
    return false;
  }
}

async function extractMigrations(ref, directory) {
  await mkdir(directory, { recursive: true });
  const files = git([
    "ls-tree",
    "-r",
    "--name-only",
    ref,
    "--",
    migrationsRepoPath,
  ])
    .split("\n")
    .filter(
      (name) =>
        name.endsWith(".sql") ||
        name.endsWith("_journal.json") ||
        name.endsWith("upgrade-repairs.json"),
    );
  const archive = execFileSync("git", ["archive", ref, "--", ...files], {
    cwd: repoRoot,
    maxBuffer: 512 * 1024 * 1024,
  });
  const archivePath = path.join(directory, "migrations.tar");
  await writeFile(archivePath, archive);
  execFileSync("tar", ["-xf", archivePath, "-C", directory]);
  await rm(archivePath);
  return path.join(directory, migrationsRepoPath);
}

async function catalogDump(pg) {
  const query = (sql) => pg.query(sql).then((result) => result.rows);
  return {
    tables: await query(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
       AND table_name <> '${probeTable}' ORDER BY 1`,
    ),
    columns: await query(
      `SELECT table_name, column_name, udt_name, is_nullable, column_default
       FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name <> '${probeTable}'
       ORDER BY 1, 2`,
    ),
    constraints: await query(
      `SELECT con.conname, pg_get_constraintdef(con.oid) AS def
       FROM pg_constraint con
       JOIN pg_class rel ON rel.oid = con.conrelid
       JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
       WHERE nsp.nspname = 'public' AND rel.relname <> '${probeTable}'
       ORDER BY 1, 2`,
    ),
    indexes: await query(
      `SELECT indexname, indexdef FROM pg_indexes
       WHERE schemaname = 'public' AND tablename <> '${probeTable}'
       ORDER BY 1`,
    ),
    enums: await query(
      `SELECT t.typname, e.enumlabel FROM pg_type t
       JOIN pg_enum e ON e.enumtypid = t.oid
       JOIN pg_namespace nsp ON nsp.oid = t.typnamespace
       WHERE nsp.nspname = 'public' ORDER BY 1, e.enumsortorder`,
    ),
    views: await query(
      `SELECT table_name, view_definition
       FROM information_schema.views
       WHERE table_schema = 'public'
       ORDER BY 1`,
    ),
    triggers: await query(
      `SELECT rel.relname AS table_name, tg.tgname AS trigger_name, pg_get_triggerdef(tg.oid, true) AS def
       FROM pg_trigger tg
       JOIN pg_class rel ON rel.oid = tg.tgrelid
       JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
       WHERE nsp.nspname = 'public' AND NOT tg.tgisinternal AND rel.relname <> '${probeTable}'
       ORDER BY 1, 2`,
    ),
    functions: await query(
      `SELECT p.proname, pg_get_function_identity_arguments(p.oid) AS args, pg_get_functiondef(p.oid) AS def
       FROM pg_proc p
       JOIN pg_namespace nsp ON nsp.oid = p.pronamespace
       WHERE nsp.nspname = 'public'
         AND p.prokind IN ('f', 'p')
         AND NOT EXISTS (
           SELECT 1 FROM pg_depend d
           WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e'
         )
       ORDER BY 1, 2`,
    ),
  };
}

function hashSql(content) {
  return createHash("sha256").update(content).digest("hex");
}

function compareVersions(a, b) {
  const pa = a.replace("platform-v", "").split(".").map(Number);
  const pb = b.replace("platform-v", "").split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function git(args) {
  return execFileSync("git", args, { cwd: repoRoot, encoding: "utf8" }).trim();
}
