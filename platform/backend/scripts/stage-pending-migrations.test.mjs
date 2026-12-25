import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import {
  readAppliedMigrations,
  selectPendingMigrations,
  stagePendingMigrationsForFolder,
} from "./stage-pending-migrations.mjs";

async function migrateWithStaging(pg, migrationsDir, options = {}) {
  const { ledgerExists, appliedRows } = await readAppliedMigrations(pg);
  const prepared = ledgerExists
    ? await stagePendingMigrationsForFolder({
        migrationsDir,
        appliedRows,
        ...options,
      })
    : {
        staged: false,
        migrationsDir,
        pendingTags: [],
        cleanup: async () => {},
      };
  try {
    await migrate(drizzle(pg), { migrationsFolder: prepared.migrationsDir });
    return prepared;
  } finally {
    await prepared.cleanup();
  }
}

async function writeHistory(root, name, entries, repairs = null) {
  const dir = path.join(root, name);
  await mkdir(path.join(dir, "meta"), { recursive: true });
  const journalEntries = entries.map((entry, idx) => ({
    idx,
    version: "7",
    when: entry.when,
    tag: entry.tag,
    breakpoints: true,
  }));
  await writeFile(
    path.join(dir, "meta", "_journal.json"),
    JSON.stringify({
      version: "7",
      dialect: "postgresql",
      entries: journalEntries,
    }),
  );
  for (const entry of entries) {
    await writeFile(path.join(dir, `${entry.tag}.sql`), entry.sql);
  }
  if (repairs) {
    await writeFile(
      path.join(dir, "upgrade-repairs.json"),
      JSON.stringify(repairs),
    );
  }
  return dir;
}

test("fast path leaves fresh installs and sequential upgrades unstaged", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "archestra-stage-fast-"));
  const pg = new PGlite();
  t.after(async () => {
    await pg.close();
    await rm(root, { recursive: true, force: true });
  });

  const v1 = await writeHistory(root, "v1", [
    {
      tag: "0000_init",
      when: 100,
      sql: "CREATE TABLE items (id text PRIMARY KEY);",
    },
  ]);
  const first = await migrateWithStaging(pg, v1, { hashTrackedAfterWhen: 100 });
  assert.equal(first.staged, false);

  const v2 = await writeHistory(root, "v2", [
    {
      tag: "0000_init",
      when: 100,
      sql: "CREATE TABLE items (id text PRIMARY KEY);",
    },
    {
      tag: "0001_next",
      when: 200,
      sql: "ALTER TABLE items ADD COLUMN label text;",
    },
  ]);
  const second = await migrateWithStaging(pg, v2, { hashTrackedAfterWhen: 100 });
  assert.equal(second.staged, false);

  const noop = await migrateWithStaging(pg, v2, { hashTrackedAfterWhen: 100 });
  assert.equal(noop.staged, false);
  assert.deepEqual(noop.pendingTags, []);
});

test("out-of-order backports on stable upgrade cleanly to main without skipping or double-applying SQL", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "archestra-stage-bp-"));
  const pg = new PGlite();
  t.after(async () => {
    await pg.close();
    await rm(root, { recursive: true, force: true });
  });

  const baseSql =
    "CREATE TABLE events (name text PRIMARY KEY, runs int NOT NULL);";
  const featASql =
    "ALTER TABLE events ADD COLUMN feat_a text DEFAULT 'a' NOT NULL;--> statement-breakpoint\nINSERT INTO events (name, runs) VALUES ('feat_a', 1);";
  const featBSql =
    "ALTER TABLE events ADD COLUMN feat_b text DEFAULT 'b' NOT NULL;--> statement-breakpoint\nINSERT INTO events (name, runs) VALUES ('feat_b', 1);";
  // Non-idempotent DDL + row counter proves the migration cannot run twice.
  const fix1Sql =
    "CREATE TABLE fix_one (id int PRIMARY KEY);--> statement-breakpoint\nINSERT INTO events (name, runs) VALUES ('fix_1', 1);";
  const featCSql = "INSERT INTO events (name, runs) VALUES ('feat_c', 1);";
  const fix2Sql =
    "CREATE TABLE fix_two (id int PRIMARY KEY);--> statement-breakpoint\nINSERT INTO events (name, runs) VALUES ('fix_2', 1);";

  // Stable 1.5.1 backports fix_2 FIRST (when=700), then 1.5.2 backports earlier fix_1 SECOND (when=800).
  const stable151 = await writeHistory(root, "stable-1.5.1", [
    { tag: "0000_base", when: 100, sql: baseSql },
    { tag: "0001_fix_2", when: 700, sql: fix2Sql },
  ]);
  const stable152 = await writeHistory(root, "stable-1.5.2", [
    { tag: "0000_base", when: 100, sql: baseSql },
    { tag: "0001_fix_2", when: 700, sql: fix2Sql },
    { tag: "0002_fix_1", when: 800, sql: fix1Sql },
  ]);

  await migrateWithStaging(pg, stable151, { hashTrackedAfterWhen: 100 });
  const patchRun = await migrateWithStaging(pg, stable152, { hashTrackedAfterWhen: 100 });
  assert.equal(patchRun.staged, false);

  // Main 1.6.0 has all entries with original timestamps (200..600), all below stable's 800 watermark,
  // plus a newer 0006_feat_d at 900.
  const main160 = await writeHistory(root, "main-1.6.0", [
    { tag: "0000_base", when: 100, sql: baseSql },
    { tag: "0001_feat_a", when: 200, sql: featASql },
    { tag: "0002_feat_b", when: 300, sql: featBSql },
    { tag: "0003_fix_1", when: 400, sql: fix1Sql },
    { tag: "0004_feat_c", when: 500, sql: featCSql },
    { tag: "0005_fix_2", when: 600, sql: fix2Sql },
    {
      tag: "0006_feat_d",
      when: 900,
      sql: "INSERT INTO events (name, runs) VALUES ('feat_d', 1);",
    },
  ]);

  let stagedDirPath;
  const { appliedRows } = await readAppliedMigrations(pg);
  const preview = await stagePendingMigrationsForFolder({
    migrationsDir: main160,
    appliedRows,
    hashTrackedAfterWhen: 100,
  });
  stagedDirPath = preview.migrationsDir;
  assert.equal(preview.staged, true);
  assert.deepEqual(preview.pendingTags, [
    "0001_feat_a",
    "0002_feat_b",
    "0004_feat_c",
    "0006_feat_d",
  ]);
  await preview.cleanup();
  assert.equal(
    existsSync(stagedDirPath),
    false,
    "staged temp directory must be removed on cleanup",
  );

  const upgradeRun = await migrateWithStaging(pg, main160, { hashTrackedAfterWhen: 100 });
  assert.equal(upgradeRun.staged, true);

  const rows = (
    await pg.query("SELECT name, runs, feat_a, feat_b FROM events ORDER BY name")
  ).rows;
  assert.deepEqual(rows, [
    { name: "feat_a", runs: 1, feat_a: "a", feat_b: "b" },
    { name: "feat_b", runs: 1, feat_a: "a", feat_b: "b" },
    { name: "feat_c", runs: 1, feat_a: "a", feat_b: "b" },
    { name: "feat_d", runs: 1, feat_a: "a", feat_b: "b" },
    { name: "fix_1", runs: 1, feat_a: "a", feat_b: "b" },
    { name: "fix_2", runs: 1, feat_a: "a", feat_b: "b" },
  ]);

  // Next restart on main-1.6.0 is back on the unstaged fast path.
  const restartRun = await migrateWithStaging(pg, main160, { hashTrackedAfterWhen: 100 });
  assert.equal(restartRun.staged, false);
  assert.deepEqual(restartRun.pendingTags, []);
});

test("suppresses replay when an already-applied backport has a higher timestamp on target than on source", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "archestra-stage-above-"));
  const pg = new PGlite();
  t.after(async () => {
    await pg.close();
    await rm(root, { recursive: true, force: true });
  });

  const baseSql =
    "CREATE TABLE runs (n int NOT NULL);--> statement-breakpoint\nINSERT INTO runs VALUES (0);";
  const fixSql = "UPDATE runs SET n = n + 1;";

  const source = await writeHistory(root, "source", [
    { tag: "0000_base", when: 100, sql: baseSql },
    { tag: "0001_fix", when: 200, sql: fixSql },
  ]);
  const target = await writeHistory(root, "target", [
    { tag: "0000_base", when: 100, sql: baseSql },
    { tag: "0001_fix_later_ts", when: 500, sql: fixSql },
  ]);

  await migrateWithStaging(pg, source, { hashTrackedAfterWhen: 100 });
  const upgrade = await migrateWithStaging(pg, target, { hashTrackedAfterWhen: 100 });
  assert.equal(upgrade.staged, true);
  assert.deepEqual(upgrade.pendingTags, []);
  assert.deepEqual((await pg.query("SELECT n FROM runs")).rows, [{ n: 1 }]);
});

test("legacy timestamp cutoff neither replays historical skipped migrations nor lets hash-tracked backports mask unapplied legacy ones", () => {
  const entries = [
    { tag: "0000_init", when: 100, hash: "h0" },
    { tag: "0001_legacy_skipped", when: 200, hash: "h1_skipped" },
    { tag: "0002_legacy_applied", when: 300, hash: "h2" },
    { tag: "0003_legacy_unapplied", when: 350, hash: "h3_legacy_unapplied" },
    { tag: "0004_hash_tracked_unapplied", when: 450, hash: "h4_hash_tracked" },
    { tag: "0005_hash_tracked_backport", when: 600, hash: "h5_bp" },
  ];

  // DB applied up to 300 in the legacy timestamp-ordered regime (skipping 200)
  // AND applied a hash-tracked backport at 600.
  const selection = selectPendingMigrations({
    entries,
    appliedRows: [
      { hash: "h0", createdAt: 100 },
      { hash: "h2", createdAt: 300 },
      { hash: "h5_bp", createdAt: 600 },
    ],
    hashTrackedAfterWhen: 400,
  });

  assert.equal(selection.legacyTimestampMaxAppliedWhen, 300);
  assert.equal(selection.dbMaxWhen, 600);
  assert.equal(selection.matchesNativeDrizzle, false);
  assert.deepEqual(
    selection.pending.map((entry) => entry.tag),
    ["0003_legacy_unapplied", "0004_hash_tracked_unapplied"],
  );
});

test("multi-hop 1.3 -> 1.4 -> 1.5 -> main upgrade with different backports per stable branch converges without double-apply", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "archestra-stage-multihop-"));
  const pg = new PGlite();
  t.after(async () => {
    await pg.close();
    await rm(root, { recursive: true, force: true });
  });

  const base13Sql = "CREATE TABLE ledger_events (name text PRIMARY KEY, hits int NOT NULL);";
  const feat14Sql = "INSERT INTO ledger_events VALUES ('feat_14', 1);";
  const feat15Sql = "INSERT INTO ledger_events VALUES ('feat_15', 1);";
  const featMainSql = "INSERT INTO ledger_events VALUES ('feat_main', 1);";

  // Four backportable fixes on main, distributed differently across 1.3, 1.4, and 1.5:
  // - bpOnly13: backported ONLY to 1.3 (carried forward across 1.4 and 1.5!)
  // - bpOnly14: backported ONLY to 1.4 (carried forward across 1.5!)
  // - bpOnly15: backported ONLY to 1.5
  // - bpShared: backported to 1.3, 1.4, and 1.5 (with ascending fork-gap timestamps 102, 202, 302, 440)
  const bpOnly13Sql =
    "INSERT INTO ledger_events VALUES ('bp_13', 0);--> statement-breakpoint\nUPDATE ledger_events SET hits = hits + 1 WHERE name = 'bp_13';";
  const bpOnly14Sql =
    "INSERT INTO ledger_events VALUES ('bp_14', 0);--> statement-breakpoint\nUPDATE ledger_events SET hits = hits + 1 WHERE name = 'bp_14';";
  const bpOnly15Sql =
    "INSERT INTO ledger_events VALUES ('bp_15', 0);--> statement-breakpoint\nUPDATE ledger_events SET hits = hits + 1 WHERE name = 'bp_15';";
  const bpSharedSql =
    "INSERT INTO ledger_events VALUES ('bp_shared', 0) ON CONFLICT (name) DO NOTHING;--> statement-breakpoint\nUPDATE ledger_events SET hits = hits + 1 WHERE name = 'bp_shared';";

  const rel13 = await writeHistory(root, "rel-1.3", [
    { tag: "0000_base_13", when: 100, sql: base13Sql },
    { tag: "0001_bp_13", when: 101, sql: bpOnly13Sql },
    { tag: "0002_bp_shared", when: 102, sql: bpSharedSql },
  ]);
  const rel14 = await writeHistory(root, "rel-1.4", [
    { tag: "0000_base_13", when: 100, sql: base13Sql },
    { tag: "0001_feat_14", when: 200, sql: feat14Sql },
    { tag: "0002_bp_14", when: 201, sql: bpOnly14Sql },
    { tag: "0003_bp_shared", when: 202, sql: bpSharedSql },
  ]);
  const rel15 = await writeHistory(root, "rel-1.5", [
    { tag: "0000_base_13", when: 100, sql: base13Sql },
    { tag: "0001_feat_14", when: 200, sql: feat14Sql },
    { tag: "0002_feat_15", when: 300, sql: feat15Sql },
    { tag: "0003_bp_15", when: 301, sql: bpOnly15Sql },
    { tag: "0004_bp_shared", when: 302, sql: bpSharedSql },
  ]);
  const mainTrack = await writeHistory(root, "main", [
    { tag: "0000_base_13", when: 100, sql: base13Sql },
    { tag: "0001_feat_14", when: 200, sql: feat14Sql },
    { tag: "0002_feat_15", when: 300, sql: feat15Sql },
    { tag: "0003_feat_main", when: 400, sql: featMainSql },
    { tag: "0004_bp_13", when: 410, sql: bpOnly13Sql },
    { tag: "0005_bp_14", when: 420, sql: bpOnly14Sql },
    { tag: "0006_bp_15", when: 430, sql: bpOnly15Sql },
    { tag: "0007_bp_shared", when: 440, sql: bpSharedSql },
  ]);

  // 1.3 install
  const r13 = await migrateWithStaging(pg, rel13, { hashTrackedAfterWhen: 100 });
  assert.equal(r13.staged, false);

  // 1.3 -> 1.4 (skips bpShared @ 202, applies feat_14 + bpOnly14, aligns watermark to >= 202!)
  const r14 = await migrateWithStaging(pg, rel14, { hashTrackedAfterWhen: 100 });
  assert.equal(r14.staged, true);
  assert.deepEqual(r14.pendingTags, ["0001_feat_14", "0002_bp_14"]);
  const r14Restart = await migrateWithStaging(pg, rel14, { hashTrackedAfterWhen: 100 });
  assert.equal(r14Restart.staged, false, "post-upgrade restart on 1.4 returns to fast path");

  // 1.4 -> 1.5 (skips bpShared @ 302, applies feat_15 + bpOnly15, aligns watermark to >= 302!)
  const r15 = await migrateWithStaging(pg, rel15, { hashTrackedAfterWhen: 100 });
  assert.equal(r15.staged, true);
  assert.deepEqual(r15.pendingTags, ["0002_feat_15", "0003_bp_15"]);
  const r15Restart = await migrateWithStaging(pg, rel15, { hashTrackedAfterWhen: 100 });
  assert.equal(r15Restart.staged, false, "post-upgrade restart on 1.5 returns to fast path");

  // 1.5 -> main (skips bpOnly13, bpOnly14, bpOnly15, and bpShared; applies only feat_main!)
  const rMain = await migrateWithStaging(pg, mainTrack, { hashTrackedAfterWhen: 100 });
  assert.equal(rMain.staged, true);
  assert.deepEqual(rMain.pendingTags, ["0003_feat_main"]);
  const rMainRestart = await migrateWithStaging(pg, mainTrack, { hashTrackedAfterWhen: 100 });
  assert.equal(rMainRestart.staged, false, "post-upgrade restart on main returns to fast path");

  const finalRows = (
    await pg.query("SELECT name, hits FROM ledger_events ORDER BY name")
  ).rows;
  assert.deepEqual(finalRows, [
    { name: "bp_13", hits: 1 },
    { name: "bp_14", hits: 1 },
    { name: "bp_15", hits: 1 },
    { name: "bp_shared", hits: 1 },
    { name: "feat_14", hits: 1 },
    { name: "feat_15", hits: 1 },
    { name: "feat_main", hits: 1 },
  ]);
});
