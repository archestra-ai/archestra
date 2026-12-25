import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { backportMigrations } from "./backport-migration.mjs";

const realBackendDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

async function createMiniRepoFixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "archestra-bp-cli-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const backendDir = path.join(root, "platform", "backend");
  const schemasDir = path.join(backendDir, "src", "database", "schemas");
  const migrationsDir = path.join(backendDir, "src", "database", "migrations");
  mkdirSync(schemasDir, { recursive: true });
  mkdirSync(migrationsDir, { recursive: true });

  symlinkSync(
    path.join(realBackendDir, "node_modules"),
    path.join(backendDir, "node_modules"),
    "dir",
  );
  symlinkSync(
    path.resolve(realBackendDir, "..", "node_modules"),
    path.join(root, "platform", "node_modules"),
    "dir",
  );

  writeFileSync(
    path.join(backendDir, "package.json"),
    JSON.stringify({ name: "@backend-fixture", private: true, type: "module" }),
  );
  writeFileSync(
    path.join(backendDir, "drizzle.config.ts"),
    `import { defineConfig } from "drizzle-kit";
export default defineConfig({
  out: "./src/database/migrations",
  schema: "./src/database/schemas",
  dialect: "postgresql",
  casing: "snake_case",
  dbCredentials: { url: process.env.ARCHESTRA_DATABASE_URL || "postgresql://u:p@127.0.0.1:5432/db" },
});\n`,
  );

  const git = (...args) =>
    execFileSync("git", args, {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();

  const drizzleKit = (...args) =>
    execFileSync(
      process.execPath,
      [path.join(backendDir, "node_modules", "drizzle-kit", "bin.cjs"), ...args],
      {
        cwd: backendDir,
        env: {
          ...process.env,
          ARCHESTRA_DATABASE_URL: "postgresql://u:p@127.0.0.1:5432/db",
        },
        encoding: "utf8",
      },
    );

  git("init", "-q", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.com");

  writeFileSync(
    path.join(schemasDir, "widgets.ts"),
    `import { pgTable, text } from "drizzle-orm/pg-core";
export const widgetsTable = pgTable("widgets", {
  id: text("id").primaryKey(),
});\n`,
  );
  drizzleKit("generate", "--name=initial_widgets");
  // The real snapshots are over 1 MiB, more than child_process buffers by default.
  const snapshot = path.join(migrationsDir, "meta", "0000_snapshot.json");
  writeFileSync(
    snapshot,
    readFileSync(snapshot, "utf8") + " ".repeat(2 * 1024 * 1024),
  );
  git("add", ".");
  git("commit", "-qm", "chore: initial schema");

  const journal0 = JSON.parse(
    readFileSync(path.join(migrationsDir, "meta", "_journal.json"), "utf8"),
  );
  const hashTrackedAfterWhen = journal0.entries[0].when;

  // Cut release/1.5 at 0000_initial_widgets.
  git("branch", "release/1.5");
  git("branch", "release/1.4");

  return {
    root,
    backendDir,
    schemasDir,
    migrationsDir,
    git,
    drizzleKit,
    hashTrackedAfterWhen,
  };
}

test("backports schema+data and custom data-only migrations across diverged snapshots during git cherry-pick", async (t) => {
  const fx = await createMiniRepoFixture(t);

  // Land two main-only migrations (0001 and 0002) that release/1.5 will NOT take.
  writeFileSync(
    path.join(fx.schemasDir, "main-only.ts"),
    `import { pgTable, text } from "drizzle-orm/pg-core";
export const mainFeatureATable = pgTable("main_feature_a", {
  id: text("id").primaryKey(),
});\n`,
  );
  fx.drizzleKit("generate", "--name=main_feature_a");
  fx.git("add", ".");
  fx.git("commit", "-qm", "feat: main feature A");

  writeFileSync(
    path.join(fx.schemasDir, "main-only.ts"),
    `import { pgTable, text } from "drizzle-orm/pg-core";
export const mainFeatureATable = pgTable("main_feature_a", {
  id: text("id").primaryKey(),
  extra: text("extra"),
});\n`,
  );
  fx.drizzleKit("generate", "--name=main_feature_b");
  fx.git("add", ".");
  fx.git("commit", "-qm", "feat: main feature B");

  // Land 0003 on main: schema change on widgets.ts + custom backfill SQL + linter header.
  writeFileSync(
    path.join(fx.schemasDir, "widgets.ts"),
    `import { integer, pgTable, text } from "drizzle-orm/pg-core";
export const widgetsTable = pgTable("widgets", {
  id: text("id").primaryKey(),
  timeoutMs: integer("timeout_ms").default(5000).notNull(),
});\n`,
  );
  fx.drizzleKit("generate", "--name=widget_timeout_fix");
  const mainSqlPath = path.join(
    fx.migrationsDir,
    "0003_widget_timeout_fix.sql",
  );
  const generatedDdl = readFileSync(mainSqlPath, "utf8");
  const fullSourceSql =
    `-- Custom header preserved\nSET LOCAL lock_timeout = '5s';\n--> statement-breakpoint\n` +
    `${generatedDdl}\n--> statement-breakpoint\n` +
    `UPDATE "widgets" SET "timeout_ms" = 5000 WHERE "timeout_ms" IS NULL;\n`;
  writeFileSync(mainSqlPath, fullSourceSql);
  const expectedHash = createHash("sha256").update(fullSourceSql).digest("hex");
  fx.git("add", ".");
  fx.git("commit", "-qm", "fix: widget timeout");
  const schemaFixCommit = fx.git("rev-parse", "HEAD");

  // Land 0004 on main: pure custom data-only migration.
  fx.drizzleKit("generate", "--custom", "--name=cleanup_stale_widgets");
  const customSqlPath = path.join(
    fx.migrationsDir,
    "0004_cleanup_stale_widgets.sql",
  );
  const customSql = `DELETE FROM "widgets" WHERE "id" = 'obsolete';\n`;
  writeFileSync(customSqlPath, customSql);
  const expectedCustomHash = createHash("sha256")
    .update(customSql)
    .digest("hex");
  fx.git("add", ".");
  fx.git("commit", "-qm", "fix: cleanup stale widgets");
  const customFixCommit = fx.git("rev-parse", "HEAD");

  // Switch to release/1.5 and cherry-pick 0003 (conflicts on _journal.json!).
  fx.git("checkout", "-b", "backport/release-1.5/pr-101", "release/1.5");
  assert.throws(() => fx.git("cherry-pick", "-x", schemaFixCommit));

  // Auto-detects CHERRY_PICK_HEAD and HEAD!
  const res1 = backportMigrations({
    backendDir: fx.backendDir,
    hashTrackedAfterWhen: fx.hashTrackedAfterWhen,
  });
  assert.equal(res1.created.length, 1);
  assert.equal(res1.created[0].sourceTag, "0003_widget_timeout_fix");
  assert.equal(res1.created[0].targetTag, "0001_widget_timeout_fix");
  assert.equal(res1.created[0].when, fx.hashTrackedAfterWhen + 1);
  assert.equal(res1.created[0].hash, expectedHash);
  assert.equal(
    existsSync(path.join(fx.migrationsDir, "0003_widget_timeout_fix.sql")),
    false,
    "obsolete main migration file must be removed",
  );
  assert.equal(
    existsSync(path.join(fx.migrationsDir, "meta", "0003_snapshot.json")),
    false,
    "obsolete main snapshot file must be removed",
  );

  // Snapshot on release/1.5 must NOT leak main_feature_a!
  const snap1 = JSON.parse(
    readFileSync(
      path.join(fx.migrationsDir, "meta", "0001_snapshot.json"),
      "utf8",
    ),
  );
  assert.equal("public.main_feature_a" in snap1.tables, false);
  assert.equal("timeout_ms" in snap1.tables["public.widgets"].columns, true);

  fx.git("commit", "--no-edit");

  // Now cherry-pick 0004 (custom data-only migration) onto the same release/1.5 branch.
  // Note: Git's 3-way merge may either conflict on _journal.json or auto-merge a broken
  // idx sequence (0, 1, 4) — backportMigrations handles BOTH states cleanly!
  let pausedOnConflict = false;
  try {
    fx.git("cherry-pick", "-x", customFixCommit);
  } catch {
    pausedOnConflict = true;
  }
  const res2 = backportMigrations({
    backendDir: fx.backendDir,
    hashTrackedAfterWhen: fx.hashTrackedAfterWhen,
  });
  assert.equal(res2.created.length, 1);
  assert.equal(res2.created[0].targetTag, "0002_cleanup_stale_widgets");
  assert.equal(res2.created[0].when, fx.hashTrackedAfterWhen + 2);
  assert.equal(res2.created[0].hash, expectedCustomHash);
  assert.equal(
    existsSync(path.join(fx.migrationsDir, "0004_cleanup_stale_widgets.sql")),
    false,
  );
  if (pausedOnConflict) {
    fx.git("commit", "--no-edit");
  } else {
    fx.git("commit", "-qm", "chore: regenerate branch-local migration metadata");
  }

  // Verify a branch predating the v1.3.81 hash-tracking cutoff is refused automatically.
  fx.git("checkout", "-b", "backport/release-1.4/pr-101", "release/1.4");
  assert.throws(() => fx.git("cherry-pick", "-x", schemaFixCommit));
  assert.throws(
    () =>
      backportMigrations({
        backendDir: fx.backendDir,
        hashTrackedAfterWhen: fx.hashTrackedAfterWhen + 10_000,
      }),
    /predates the v1\.3\.81 SQL hash-tracking cutoff/,
  );
  fx.git("cherry-pick", "--abort");

  // Verify `allow-breaking` migrations on main are refused for stable backports.
  fx.git("checkout", "main");
  fx.drizzleKit("generate", "--custom", "--name=contract_drop");
  writeFileSync(
    path.join(fx.migrationsDir, "0005_contract_drop.sql"),
    "-- drizzle-migration-linter: allow-breaking\n-- drizzle-migration-linter: reason=contract\nDROP TABLE IF EXISTS old_unused;\n",
  );
  fx.git("add", ".");
  fx.git("commit", "-qm", "chore: contract drop");
  const breakingCommit = fx.git("rev-parse", "HEAD");

  fx.git("checkout", "-b", "backport/release-1.5/pr-102", "release/1.5");
  try {
    fx.git("cherry-pick", "-x", breakingCommit);
  } catch {
    // expected conflict
  }
  assert.throws(
    () =>
      backportMigrations({
        backendDir: fx.backendDir,
        hashTrackedAfterWhen: fx.hashTrackedAfterWhen,
      }),
    /allow-breaking/,
  );
  fx.git("cherry-pick", "--abort");

  // Verify snapshot-vs-SQL mismatch is rejected when conflict resolution on release/1.5
  // accidentally leaves an un-backported main column (`leaked_main_col`) in `schemas/widgets.ts`
  // while backporting a commit whose `.sql` only added `backported_flag`!
  fx.git("checkout", "main");
  writeFileSync(
    path.join(fx.schemasDir, "widgets.ts"),
    `import { integer, pgTable, text } from "drizzle-orm/pg-core";
export const widgetsTable = pgTable("widgets", {
  id: text("id").primaryKey(),
  timeoutMs: integer("timeout_ms").default(5000).notNull(),
  leakedMainCol: text("leaked_main_col"),
});\n`,
  );
  fx.drizzleKit("generate", "--name=unbackported_main_col");
  fx.git("add", ".");
  fx.git("commit", "-qm", "feat: un-backported main column on widgets");

  writeFileSync(
    path.join(fx.schemasDir, "widgets.ts"),
    `import { integer, pgTable, text } from "drizzle-orm/pg-core";
export const widgetsTable = pgTable("widgets", {
  id: text("id").primaryKey(),
  timeoutMs: integer("timeout_ms").default(5000).notNull(),
  leakedMainCol: text("leaked_main_col"),
  backportedFlag: text("backported_flag").default("on").notNull(),
});\n`,
  );
  fx.drizzleKit("generate", "--name=add_backported_flag");
  fx.git("add", ".");
  fx.git("commit", "-qm", "fix: add backported_flag column");
  const flagCommit = fx.git("rev-parse", "HEAD");

  fx.git("checkout", "-b", "backport/release-1.5/pr-leaked", "backport/release-1.5/pr-101");
  try {
    fx.git("cherry-pick", "-x", flagCommit);
  } catch {}
  // Simulate bad conflict resolution on `schemas/widgets.ts` that accidentally kept `leakedMainCol`:
  writeFileSync(
    path.join(fx.schemasDir, "widgets.ts"),
    `import { integer, pgTable, text } from "drizzle-orm/pg-core";
export const widgetsTable = pgTable("widgets", {
  id: text("id").primaryKey(),
  timeoutMs: integer("timeout_ms").default(5000).notNull(),
  leakedMainCol: text("leaked_main_col"),
  backportedFlag: text("backported_flag").default("on").notNull(),
});\n`,
  );
  fx.git("add", path.join(fx.schemasDir, "widgets.ts"));

  assert.throws(
    () =>
      backportMigrations({
        backendDir: fx.backendDir,
        fromCommit: flagCommit,
        baseRef: "backport/release-1.5/pr-101",
        hashTrackedAfterWhen: fx.hashTrackedAfterWhen,
      }),
    /table:public\.widgets:columns:leaked_main_col: added in release-branch Drizzle snapshot\/TS schema, but NOT part of the source commit's migration delta/,
  );

  // Confirm failed backportMigrations reset migrations/ cleanly rather than leaving broken snapshot files!
  const journalAfterReject = JSON.parse(
    readFileSync(path.join(fx.migrationsDir, "meta", "_journal.json"), "utf8"),
  );
  assert.equal(journalAfterReject.entries.length, 3);
});

test("preserves and remaps upgrade-repairs.json across mixed SQL+manifest backports and rejects repairs covering missing main-only migrations", async (t) => {
  const fx = await createMiniRepoFixture(t);

  // 1. Land two main-only migrations (`0001_main_feature_a` and `0002_repair_main_feature_a`)
  //    plus a pre-existing main-only `upgrade-repairs.json` entry that release/1.5 never took.
  writeFileSync(
    path.join(fx.schemasDir, "main-only.ts"),
    `import { pgTable, text } from "drizzle-orm/pg-core";
export const mainFeatureATable = pgTable("main_feature_a", {
  id: text("id").primaryKey(),
});\n`,
  );
  fx.drizzleKit("generate", "--name=main_feature_a");
  const mainOnlySql = readFileSync(
    path.join(fx.migrationsDir, "0001_main_feature_a.sql"),
    "utf8",
  );
  const mainOnlyHash = createHash("sha256").update(mainOnlySql).digest("hex");
  fx.git("add", ".");
  fx.git("commit", "-qm", "feat: main feature A");

  fx.drizzleKit("generate", "--custom", "--name=repair_main_feature_a");
  writeFileSync(
    path.join(fx.migrationsDir, "0002_repair_main_feature_a.sql"),
    `CREATE TABLE IF NOT EXISTS "main_feature_a" ("id" text PRIMARY KEY NOT NULL);\n`,
  );
  writeFileSync(
    path.join(fx.migrationsDir, "upgrade-repairs.json"),
    `${JSON.stringify(
      {
        "0002_repair_main_feature_a": {
          "0001_main_feature_a": mainOnlyHash,
        },
      },
      null,
      2,
    )}\n`,
  );
  fx.git("add", ".");
  fx.git("commit", "-qm", "fix: pre-existing main-only upgrade-repairs entry");

  // 2. Land `0003_widget_label` on `main` and backport it to `release/1.5` (where it gets
  //    branch-local tag `0001_widget_label` with the exact same SQL SHA-256 hash).
  writeFileSync(
    path.join(fx.schemasDir, "widgets.ts"),
    `import { pgTable, text } from "drizzle-orm/pg-core";
export const widgetsTable = pgTable("widgets", {
  id: text("id").primaryKey(),
  label: text("label").default("v1").notNull(),
});\n`,
  );
  fx.drizzleKit("generate", "--name=widget_label");
  const widgetLabelSql = readFileSync(
    path.join(fx.migrationsDir, "0003_widget_label.sql"),
    "utf8",
  );
  const widgetLabelHash = createHash("sha256")
    .update(widgetLabelSql)
    .digest("hex");
  fx.git("add", ".");
  fx.git("commit", "-qm", "fix: add widget label");
  const widgetLabelCommit = fx.git("rev-parse", "HEAD");

  fx.git("checkout", "-b", "backport/release-1.5/pr-201", "release/1.5");
  try {
    fx.git("cherry-pick", "-x", widgetLabelCommit);
  } catch {}
  const firstBp = backportMigrations({
    backendDir: fx.backendDir,
    fromCommit: widgetLabelCommit,
    baseRef: "release/1.5",
    hashTrackedAfterWhen: fx.hashTrackedAfterWhen,
  });
  assert.equal(firstBp.created[0].targetTag, "0001_widget_label");
  assert.equal(firstBp.repairsUpdated, false);
  assert.equal(
    existsSync(path.join(fx.migrationsDir, "upgrade-repairs.json")),
    false,
  );
  fx.git("commit", "-qm", "fix: backport widget label onto release/1.5");

  // 3. On `main`, land a MIXED commit that adds `0004_repair_widget_label.sql` AND adds
  //    coverage for `0003_widget_label` to `upgrade-repairs.json`.
  fx.git("checkout", "main");
  fx.drizzleKit("generate", "--custom", "--name=repair_widget_label");
  const repairSql = `ALTER TABLE "widgets" ADD COLUMN IF NOT EXISTS "label" text DEFAULT 'v1' NOT NULL;\n`;
  writeFileSync(
    path.join(fx.migrationsDir, "0004_repair_widget_label.sql"),
    repairSql,
  );
  writeFileSync(
    path.join(fx.migrationsDir, "upgrade-repairs.json"),
    `${JSON.stringify(
      {
        "0002_repair_main_feature_a": {
          "0001_main_feature_a": mainOnlyHash,
        },
        "0004_repair_widget_label": {
          "0003_widget_label": widgetLabelHash,
        },
      },
      null,
      2,
    )}\n`,
  );
  fx.git("add", ".");
  fx.git("commit", "-qm", "fix: mixed SQL + upgrade-repairs.json commit");
  const mixedRepairCommit = fx.git("rev-parse", "HEAD");

  // Backport the mixed commit onto `backport/release-1.5/pr-201`:
  // both `0004_repair_widget_label -> 0002_repair_widget_label` AND
  // `0003_widget_label -> 0001_widget_label` must be preserved and remapped!
  fx.git(
    "checkout",
    "-b",
    "backport/release-1.5/pr-202",
    "backport/release-1.5/pr-201",
  );
  try {
    fx.git("cherry-pick", "-x", mixedRepairCommit);
  } catch {}
  const mixedRes = backportMigrations({
    backendDir: fx.backendDir,
    fromCommit: mixedRepairCommit,
    baseRef: "backport/release-1.5/pr-201",
    hashTrackedAfterWhen: fx.hashTrackedAfterWhen,
  });
  assert.equal(mixedRes.created.length, 1);
  assert.equal(mixedRes.created[0].targetTag, "0002_repair_widget_label");
  assert.equal(mixedRes.repairsUpdated, true);

  const remappedRepairs = JSON.parse(
    readFileSync(path.join(fx.migrationsDir, "upgrade-repairs.json"), "utf8"),
  );
  assert.deepEqual(remappedRepairs, {
    "0002_repair_widget_label": {
      "0001_widget_label": widgetLabelHash,
    },
  });
  fx.git("commit", "-qm", "fix: backport mixed SQL + upgrade-repairs");

  // 4. Reject a mixed SQL + `upgrade-repairs.json` commit whose newly added repair entry
  //    covers a `main`-only migration (`0001_main_feature_a`) absent from `release/1.5`.
  fx.git("checkout", "main");
  fx.drizzleKit("generate", "--custom", "--name=second_main_only_repair");
  writeFileSync(
    path.join(fx.migrationsDir, "0005_second_main_only_repair.sql"),
    `SELECT 1;\n`,
  );
  writeFileSync(
    path.join(fx.migrationsDir, "upgrade-repairs.json"),
    `${JSON.stringify(
      {
        "0002_repair_main_feature_a": {
          "0001_main_feature_a": mainOnlyHash,
        },
        "0004_repair_widget_label": {
          "0003_widget_label": widgetLabelHash,
        },
        "0005_second_main_only_repair": {
          "0001_main_feature_a": mainOnlyHash,
        },
      },
      null,
      2,
    )}\n`,
  );
  fx.git("add", ".");
  fx.git("commit", "-qm", "fix: repair main-only table");
  const invalidMixedCommit = fx.git("rev-parse", "HEAD");

  fx.git(
    "checkout",
    "-b",
    "backport/release-1.5/pr-203",
    "backport/release-1.5/pr-202",
  );
  try {
    fx.git("cherry-pick", "-x", invalidMixedCommit);
  } catch {}
  assert.throws(
    () =>
      backportMigrations({
        backendDir: fx.backendDir,
        fromCommit: invalidMixedCommit,
        baseRef: "backport/release-1.5/pr-202",
        hashTrackedAfterWhen: fx.hashTrackedAfterWhen,
      }),
    /covered migration SQL hash .* is not present on the target branch/,
  );

  // Confirm failed run restored `backport/release-1.5/pr-202`'s `upgrade-repairs.json` cleanly.
  const restoredRepairs = JSON.parse(
    readFileSync(path.join(fx.migrationsDir, "upgrade-repairs.json"), "utf8"),
  );
  assert.deepEqual(restoredRepairs, {
    "0002_repair_widget_label": {
      "0001_widget_label": widgetLabelHash,
    },
  });
});

test("bounds drizzle-kit subprocesses with a finite timeout when an interactive prompt hangs waiting for input", async (t) => {
  const fx = await createMiniRepoFixture(t);

  writeFileSync(
    path.join(fx.schemasDir, "widgets.ts"),
    `import { pgTable, text } from "drizzle-orm/pg-core";
export const widgetsTable = pgTable("widgets", {
  id: text("id").primaryKey(),
  title: text("title"),
});\n`,
  );
  fx.drizzleKit("generate", "--name=add_widget_title");
  fx.git("add", ".");
  fx.git("commit", "-qm", "feat: add widget title");
  const sourceCommit = fx.git("rev-parse", "HEAD");

  const hangingDrizzleScript = path.join(fx.root, "fake-hanging-drizzle.mjs");
  writeFileSync(
    hangingDrizzleScript,
    `process.stdout.write("❯ Is title column in widgets table created or renamed from another column?\\n");
setTimeout(() => {}, 30_000);\n`,
  );

  fx.git("checkout", "-b", "backport/release-1.5/pr-hang", "release/1.5");
  writeFileSync(
    path.join(fx.schemasDir, "widgets.ts"),
    `import { pgTable, text } from "drizzle-orm/pg-core";
export const widgetsTable = pgTable("widgets", {
  id: text("id").primaryKey(),
  title: text("title"),
});\n`,
  );

  const startedAt = Date.now();
  assert.throws(
    () =>
      backportMigrations({
        backendDir: fx.backendDir,
        fromCommit: sourceCommit,
        baseRef: "release/1.5",
        hashTrackedAfterWhen: fx.hashTrackedAfterWhen,
        drizzleKitBin: hangingDrizzleScript,
        drizzleKitTimeoutMs: 250,
      }),
    /drizzle-kit generate timed out after 250ms waiting for interactive disambiguation[\s\S]*created or renamed/,
  );
  assert.equal(
    Date.now() - startedAt < 10_000,
    true,
    "hanging drizzle-kit child must be terminated promptly by timeout",
  );

  const journalAfterTimeout = JSON.parse(
    readFileSync(path.join(fx.migrationsDir, "meta", "_journal.json"), "utf8"),
  );
  assert.equal(journalAfterTimeout.entries.length, 1);
});
