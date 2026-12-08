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
  const first = await migrateWithStaging(pg, v1, { epochWhen: 100 });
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
  const second = await migrateWithStaging(pg, v2, { epochWhen: 100 });
  assert.equal(second.staged, false);

  const noop = await migrateWithStaging(pg, v2, { epochWhen: 100 });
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

  await migrateWithStaging(pg, stable151, { epochWhen: 100 });
  const patchRun = await migrateWithStaging(pg, stable152, { epochWhen: 100 });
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
    epochWhen: 100,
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

  const upgradeRun = await migrateWithStaging(pg, main160, { epochWhen: 100 });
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
  const restartRun = await migrateWithStaging(pg, main160, { epochWhen: 100 });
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

  await migrateWithStaging(pg, source, { epochWhen: 100 });
  const upgrade = await migrateWithStaging(pg, target, { epochWhen: 100 });
  assert.equal(upgrade.staged, true);
  assert.deepEqual(upgrade.pendingTags, []);
  assert.deepEqual((await pg.query("SELECT n FROM runs")).rows, [{ n: 1 }]);
});

test("pre-epoch watermark neither replays legacy skipped migrations nor lets post-epoch backports mask unapplied pre-epoch ones", () => {
  const entries = [
    { tag: "0000_init", when: 100, hash: "h0" },
    { tag: "0001_legacy_skipped", when: 200, hash: "h1_skipped" },
    { tag: "0002_legacy_applied", when: 300, hash: "h2" },
    { tag: "0003_pre_epoch_unapplied", when: 350, hash: "h3_pre_unapplied" },
    { tag: "0004_post_epoch_unapplied", when: 450, hash: "h4_post" },
    { tag: "0005_post_epoch_backport", when: 600, hash: "h5_bp" },
  ];

  // DB applied up to 300 in pre-epoch (skipping 200) AND applied a post-epoch backport at 600.
  const selection = selectPendingMigrations({
    entries,
    appliedRows: [
      { hash: "h0", createdAt: 100 },
      { hash: "h2", createdAt: 300 },
      { hash: "h5_bp", createdAt: 600 },
    ],
    epochWhen: 400,
  });

  assert.equal(selection.preEpochWatermark, 300);
  assert.equal(selection.dbMaxWhen, 600);
  assert.equal(selection.matchesNativeDrizzle, false);
  assert.deepEqual(
    selection.pending.map((entry) => entry.tag),
    ["0003_pre_epoch_unapplied", "0004_post_epoch_unapplied"],
  );
});
