// Real PostgreSQL 18 integration tests for the pre-merge PR & merge-queue
// migration and backport verifier (`scripts/verify-pr-migration-backport.mjs`).
//
// Exercises end-to-end PR checks against real PostgreSQL (`pgvector/pgvector:pg18`)
// and real `drizzle-kit` / `migrate-with-lock.mjs` subprocesses so regressions in
// non-transactional `CREATE INDEX CONCURRENTLY`, missing `main`-only tables/columns
// on older release branches, `allow-breaking` DDL, edited historical SQL, missing
// release-branch runtime scripts, or multi-release fork-gap timestamp collisions
// fail during PR checks BEFORE merging or attempting any cluster migration.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { backportMigrations } from "./backport-migration.mjs";
import { HASH_TRACKED_MIGRATIONS_AFTER_WHEN } from "./stage-pending-migrations.mjs";
import { verifyPrMigrationBackports } from "./verify-pr-migration-backport.mjs";

const realBackendDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const serverDatabaseUrl = process.env.ARCHESTRA_MIGRATION_TEST_DATABASE_URL;

/**
 * Builds a multi-release git repository with `origin/release/1.3`,
 * `origin/release/1.4`, `origin/release/1.5`, and `origin/main`, wired to the
 * real Drizzle Kit binary and `migrate-with-lock.mjs` runtime scripts.
 */
async function createMultiReleaseRepoFixture(
  t,
  { injectToolingOn13 = true } = {},
) {
  const scratch = await mkdtemp(path.join(os.tmpdir(), "archestra-pr-mig-ci-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));

  const originBare = path.join(scratch, "origin.git");
  const root = path.join(scratch, "work");
  mkdirSync(originBare, { recursive: true });
  mkdirSync(root, { recursive: true });

  execFileSync("git", ["init", "--bare", "-q", originBare]);

  const git = (...args) =>
    execFileSync("git", args, {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();

  git("init", "-q", "-b", "main");
  git("config", "user.name", "Migration CI Test");
  git("config", "user.email", "ci@example.com");
  git("remote", "add", "origin", originBare);

  writeFileSync(path.join(root, ".gitignore"), "node_modules\n");

  const platformDir = path.join(root, "platform");
  const sharedDir = path.join(platformDir, "shared");
  const backendDir = path.join(platformDir, "backend");
  const scriptsDir = path.join(backendDir, "scripts");
  const schemasDir = path.join(backendDir, "src", "database", "schemas");
  const migrationsDir = path.join(backendDir, "src", "database", "migrations");
  mkdirSync(sharedDir, { recursive: true });
  mkdirSync(scriptsDir, { recursive: true });
  mkdirSync(schemasDir, { recursive: true });
  mkdirSync(migrationsDir, { recursive: true });

  writeFileSync(
    path.join(sharedDir, "package.json"),
    JSON.stringify({ name: "@archestra/shared", private: true, type: "module" }),
  );
  writeFileSync(path.join(sharedDir, "index.ts"), "export const SHARED_OK = true;\n");

  writeFileSync(
    path.join(backendDir, "package.json"),
    JSON.stringify({ name: "@backend-fixture", private: true, type: "module" }),
  );
  copyFileSync(
    path.join(realBackendDir, "drizzle.config.ts"),
    path.join(backendDir, "drizzle.config.ts"),
  );

  const baseScripts = [
    "migrate-with-lock.mjs",
    "concurrent-index-leftovers.mjs",
    "rds-iam.mjs",
    "spinner-free-output.mjs",
  ];
  const backportRuntimeScripts = [
    "stage-pending-migrations.mjs",
    "backport-migration.mjs",
  ];
  for (const script of baseScripts) {
    copyFileSync(
      path.join(realBackendDir, "scripts", script),
      path.join(scriptsDir, script),
    );
  }
  if (injectToolingOn13) {
    for (const script of backportRuntimeScripts) {
      copyFileSync(
        path.join(realBackendDir, "scripts", script),
        path.join(scriptsDir, script),
      );
    }
  }

  symlinkSync(
    path.join(realBackendDir, "node_modules"),
    path.join(backendDir, "node_modules"),
    "dir",
  );
  symlinkSync(
    path.resolve(realBackendDir, "..", "node_modules"),
    path.join(platformDir, "node_modules"),
    "dir",
  );

  const drizzleKit = (...args) =>
    execFileSync(
      process.execPath,
      [path.join(backendDir, "node_modules", "drizzle-kit", "bin.cjs"), ...args],
      {
        cwd: backendDir,
        env: {
          ...process.env,
          ARCHESTRA_DATABASE_URL: serverDatabaseUrl,
        },
        encoding: "utf8",
      },
    );

  const setLastJournalWhen = (whenValue) => {
    const journalPath = path.join(migrationsDir, "meta", "_journal.json");
    const journal = JSON.parse(readFileSync(journalPath, "utf8"));
    journal.entries[journal.entries.length - 1].when = whenValue;
    writeFileSync(journalPath, `${JSON.stringify(journal, null, 2)}\n`);
    return journal.entries[journal.entries.length - 1];
  };

  // 0000 at hash-tracking cutoff: shared across release/1.3, release/1.4, release/1.5, and main.
  writeFileSync(
    path.join(schemasDir, "widgets.ts"),
    `import { pgTable, text } from "drizzle-orm/pg-core";
export const widgetsTable = pgTable("widgets", {
  id: text("id").primaryKey(),
  orgId: text("org_id").notNull(),
});\n`,
  );
  drizzleKit("generate", "--name=initial_widgets");
  setLastJournalWhen(HASH_TRACKED_MIGRATIONS_AFTER_WHEN);
  git("add", ".");
  git("commit", "-qm", "chore: initial schema at v1.3.81 cutoff");
  git("push", "-q", "origin", "HEAD:refs/heads/release/1.3");

  // Ensure 1.4+ always carries the backport runtime scripts even when 1.3 was left un-injected.
  if (!injectToolingOn13) {
    for (const script of backportRuntimeScripts) {
      copyFileSync(
        path.join(realBackendDir, "scripts", script),
        path.join(scriptsDir, script),
      );
    }
  }

  // 0001 on 1.4+: adds `v14_note` (leaving a 100,000 ms fork gap above release/1.3).
  writeFileSync(
    path.join(schemasDir, "widgets.ts"),
    `import { pgTable, text } from "drizzle-orm/pg-core";
export const widgetsTable = pgTable("widgets", {
  id: text("id").primaryKey(),
  orgId: text("org_id").notNull(),
  v14Note: text("v14_note"),
});\n`,
  );
  drizzleKit("generate", "--name=v14_widget_note");
  setLastJournalWhen(HASH_TRACKED_MIGRATIONS_AFTER_WHEN + 100_000);
  git("add", ".");
  git("commit", "-qm", "feat: v1.4 widget note");
  git("push", "-q", "origin", "HEAD:refs/heads/release/1.4");

  // 0002 on 1.5+: adds `v15_region` (leaving a 100,000 ms fork gap above release/1.4).
  writeFileSync(
    path.join(schemasDir, "widgets.ts"),
    `import { pgTable, text } from "drizzle-orm/pg-core";
export const widgetsTable = pgTable("widgets", {
  id: text("id").primaryKey(),
  orgId: text("org_id").notNull(),
  v14Note: text("v14_note"),
  v15Region: text("v15_region"),
});\n`,
  );
  drizzleKit("generate", "--name=v15_widget_region");
  setLastJournalWhen(HASH_TRACKED_MIGRATIONS_AFTER_WHEN + 200_000);
  git("add", ".");
  git("commit", "-qm", "feat: v1.5 widget region");
  git("push", "-q", "origin", "HEAD:refs/heads/release/1.5");

  // 0003 on main only: adds `main_only_features` table (absent from 1.3, 1.4, and 1.5!).
  writeFileSync(
    path.join(schemasDir, "main-only.ts"),
    `import { pgTable, text } from "drizzle-orm/pg-core";
export const mainOnlyFeaturesTable = pgTable("main_only_features", {
  id: text("id").primaryKey(),
  label: text("label").notNull(),
});\n`,
  );
  drizzleKit("generate", "--name=main_only_features");
  setLastJournalWhen(HASH_TRACKED_MIGRATIONS_AFTER_WHEN + 300_000);
  // The real snapshots are over 1 MiB, more than child_process buffers by default.
  const snapshot = path.join(migrationsDir, "meta", "0003_snapshot.json");
  writeFileSync(
    snapshot,
    readFileSync(snapshot, "utf8") + " ".repeat(2 * 1024 * 1024),
  );
  git("add", ".");
  git("commit", "-qm", "feat: main-only features table");
  git("push", "-q", "origin", "HEAD:refs/heads/main");
  git("fetch", "-q", "origin");

  return {
    root,
    backendDir,
    schemasDir,
    migrationsDir,
    git,
    drizzleKit,
    setLastJournalWhen,
  };
}

test(
  "passes pre-merge verification for an expand-only main PR (including CONCURRENTLY index DDL) backported across release/1.4 and release/1.5",
  {
    skip: !serverDatabaseUrl && "set ARCHESTRA_MIGRATION_TEST_DATABASE_URL",
    timeout: 180_000,
  },
  async (t) => {
    const fx = await createMultiReleaseRepoFixture(t);

    // Author a PR on main adding a new expand-only table + a non-transactional CONCURRENTLY index.
    writeFileSync(
      path.join(fx.schemasDir, "audit-events.ts"),
      `import { index, pgTable, text } from "drizzle-orm/pg-core";
export const auditEventsTable = pgTable(
  "audit_events",
  {
    id: text("id").primaryKey(),
    actor: text("actor").notNull(),
  },
  (table) => [index("audit_events_actor_idx").on(table.actor)],
);\n`,
    );
    fx.drizzleKit("generate", "--name=add_audit_events");
    const addedEntry = fx.setLastJournalWhen(
      HASH_TRACKED_MIGRATIONS_AFTER_WHEN + 400_000,
    );

    // Upgrade the generated index statement to non-transactional CREATE INDEX CONCURRENTLY,
    // matching production large-table migrations.
    const sqlPath = path.join(fx.migrationsDir, `${addedEntry.tag}.sql`);
    writeFileSync(
      sqlPath,
      `CREATE TABLE "audit_events" (
\t"id" text PRIMARY KEY NOT NULL,
\t"actor" text NOT NULL
);
--> statement-breakpoint
COMMIT;
--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "audit_events_actor_idx" ON "audit_events" USING btree ("actor");
--> statement-breakpoint
BEGIN;\n`,
    );
    fx.git("add", ".");
    fx.git("commit", "-qm", "feat(db): add audit_events table with concurrent index");

    const logs = [];
    await verifyPrMigrationBackports({
      backendDir: fx.backendDir,
      serverDatabaseUrl,
      baseBranch: "main",
      backportTargets: ["release/1.4", "release/1.5"],
      log: (msg) => logs.push(msg),
    });

    const combinedLog = logs.join("\n");
    assert.match(
      combinedLog,
      /Simulating Drizzle TypeScript schema \+ snapshot regeneration on origin\/release\/1\.4/,
    );
    assert.match(
      combinedLog,
      /Simulating Drizzle TypeScript schema \+ snapshot regeneration on origin\/release\/1\.5/,
    );
    assert.match(
      combinedLog,
      /Verifying multi-hop upgrade release\/1\.4 \(\+backport\) -> release\/1\.5 \(\+backport\) -> WORKTREE \(main\+PR\)/,
    );
  },
);

test(
  "rejects a main PR before merge when its backport-labeled SQL references a main-only table absent on release/1.5",
  {
    skip: !serverDatabaseUrl && "set ARCHESTRA_MIGRATION_TEST_DATABASE_URL",
    timeout: 180_000,
  },
  async (t) => {
    const fx = await createMultiReleaseRepoFixture(t);

    // Add a column to `main_only_features` (which exists on main, NOT on release/1.5!).
    writeFileSync(
      path.join(fx.schemasDir, "main-only.ts"),
      `import { pgTable, text } from "drizzle-orm/pg-core";
export const mainOnlyFeaturesTable = pgTable("main_only_features", {
  id: text("id").primaryKey(),
  label: text("label").notNull(),
  extraFlag: text("extra_flag").default("enabled").notNull(),
});\n`,
    );
    fx.drizzleKit("generate", "--name=extend_main_only_features");
    fx.setLastJournalWhen(HASH_TRACKED_MIGRATIONS_AFTER_WHEN + 400_000);
    fx.git("add", ".");
    fx.git("commit", "-qm", "feat(db): add extra_flag to main_only_features");

    // Without backport targets (main-only PR), this migration is 100% valid on main.
    await verifyPrMigrationBackports({
      backendDir: fx.backendDir,
      serverDatabaseUrl,
      baseBranch: "main",
      backportTargets: [],
      log: () => {},
    });

    // With `backport release/1.5`, pre-merge simulation catches PostgreSQL's
    // `relation "main_only_features" does not exist` BEFORE merging to main!
    await assert.rejects(
      verifyPrMigrationBackports({
        backendDir: fx.backendDir,
        serverDatabaseUrl,
        baseBranch: "main",
        backportTargets: ["release/1.5"],
        log: () => {},
      }),
      /relation "main_only_features" does not exist/,
    );
  },
);

test(
  "rejects a PR on real PostgreSQL 18 when CREATE INDEX CONCURRENTLY is missing a statement-breakpoint after COMMIT",
  {
    skip: !serverDatabaseUrl && "set ARCHESTRA_MIGRATION_TEST_DATABASE_URL",
    timeout: 180_000,
  },
  async (t) => {
    const fx = await createMultiReleaseRepoFixture(t);

    writeFileSync(
      path.join(fx.schemasDir, "broken-concurrent.ts"),
      `import { index, pgTable, text } from "drizzle-orm/pg-core";
export const brokenConcurrentTable = pgTable(
  "broken_concurrent",
  {
    id: text("id").primaryKey(),
    slug: text("slug").notNull(),
  },
  (table) => [index("broken_concurrent_slug_idx").on(table.slug)],
);\n`,
    );
    fx.drizzleKit("generate", "--name=broken_concurrent_idx");
    const entry = fx.setLastJournalWhen(
      HASH_TRACKED_MIGRATIONS_AFTER_WHEN + 400_000,
    );

    // Missing `--> statement-breakpoint` between `COMMIT;` and `CREATE INDEX CONCURRENTLY`:
    // PGlite's `withoutConcurrently` strips `CONCURRENTLY` and would miss this, whereas
    // real PostgreSQL 18 rejects multi-command implicit transactions containing CONCURRENTLY!
    writeFileSync(
      path.join(fx.migrationsDir, `${entry.tag}.sql`),
      `CREATE TABLE "broken_concurrent" ("id" text PRIMARY KEY NOT NULL, "slug" text NOT NULL);
--> statement-breakpoint
COMMIT;
CREATE INDEX CONCURRENTLY IF NOT EXISTS "broken_concurrent_slug_idx" ON "broken_concurrent" ("slug");
BEGIN;\n`,
    );
    fx.git("add", ".");
    fx.git("commit", "-qm", "feat(db): broken concurrent index");

    await assert.rejects(
      verifyPrMigrationBackports({
        backendDir: fx.backendDir,
        serverDatabaseUrl,
        baseBranch: "main",
        backportTargets: [],
        log: () => {},
      }),
      /CREATE INDEX CONCURRENTLY cannot run inside a transaction block/,
    );
  },
);

test(
  "rejects backport-targeted main PRs that use allow-breaking, edit historical SQL, or target an un-injected release branch",
  {
    skip: !serverDatabaseUrl && "set ARCHESTRA_MIGRATION_TEST_DATABASE_URL",
    timeout: 180_000,
  },
  async (t) => {
    const fx = await createMultiReleaseRepoFixture(t, {
      injectToolingOn13: false,
    });
    const baseHead = fx.git("rev-parse", "HEAD");

    // Case A: Targeting release/1.3 before the migration-backport runtime was backported to 1.3.
    writeFileSync(
      path.join(fx.schemasDir, "safe-addon.ts"),
      `import { pgTable, text } from "drizzle-orm/pg-core";
export const safeAddonTable = pgTable("safe_addon", {
  id: text("id").primaryKey(),
});\n`,
    );
    fx.drizzleKit("generate", "--name=safe_addon");
    const safeEntry = fx.setLastJournalWhen(
      HASH_TRACKED_MIGRATIONS_AFTER_WHEN + 400_000,
    );
    fx.git("add", ".");
    fx.git("commit", "-qm", "feat(db): safe addon");

    await assert.rejects(
      verifyPrMigrationBackports({
        backendDir: fx.backendDir,
        serverDatabaseUrl,
        baseBranch: "main",
        backportTargets: ["release/1.3"],
        log: () => {},
      }),
      /does not yet have the Drizzle migration-backport runtime/,
    );

    // Case B: Adding `-- drizzle-migration-linter: allow-breaking` on a backport-targeted PR.
    const safeSqlPath = path.join(fx.migrationsDir, `${safeEntry.tag}.sql`);
    writeFileSync(
      safeSqlPath,
      `-- drizzle-migration-linter: allow-breaking\n${readFileSync(safeSqlPath, "utf8")}`,
    );
    fx.git("add", ".");
    fx.git("commit", "-qm", "chore: mark allow-breaking");

    await assert.rejects(
      verifyPrMigrationBackports({
        backendDir: fx.backendDir,
        serverDatabaseUrl,
        baseBranch: "main",
        backportTargets: ["release/1.5"],
        log: () => {},
      }),
      /allow-breaking/,
    );

    // Case C: Modifying an already-landed SQL migration in-place.
    fx.git("reset", "--hard", baseHead);
    const existingJournal = JSON.parse(
      readFileSync(path.join(fx.migrationsDir, "meta", "_journal.json"), "utf8"),
    );
    const firstTag = existingJournal.entries[0].tag;
    const firstSqlPath = path.join(fx.migrationsDir, `${firstTag}.sql`);
    writeFileSync(
      firstSqlPath,
      `${readFileSync(firstSqlPath, "utf8")}\n-- mutated historical migration\n`,
    );
    fx.git("add", ".");
    fx.git("commit", "-qm", "chore: mutate existing sql");

    await assert.rejects(
      verifyPrMigrationBackports({
        backendDir: fx.backendDir,
        serverDatabaseUrl,
        baseBranch: "main",
        backportTargets: ["release/1.5"],
        log: () => {},
      }),
      /SQL was modified in-place/,
    );
  },
);

test(
  "verifies a main PR that drops one table and creates another, and still rejects wrong SQL or uncommitted drift",
  {
    skip: !serverDatabaseUrl && "set ARCHESTRA_MIGRATION_TEST_DATABASE_URL",
    timeout: 180_000,
  },
  async (t) => {
    const fx = await createMultiReleaseRepoFixture(t);
    const verifyMainOnly = () =>
      verifyPrMigrationBackports({
        backendDir: fx.backendDir,
        serverDatabaseUrl,
        baseBranch: "main",
        backportTargets: [],
        log: () => {},
      });
    const gadgetsSchema = `import { pgTable, text } from "drizzle-orm/pg-core";
export const gadgetsTable = pgTable("gadgets", {
  id: text("id").primaryKey(),
  label: text("label").notNull(),
});\n`;

    // Two one-sided migrations never prompt, but the verifier diffs main's
    // snapshot against the final schemas in one step, where drizzle-kit asks
    // whether `gadgets` is a rename of the dropped `main_only_features`.
    rmSync(path.join(fx.schemasDir, "main-only.ts"));
    fx.drizzleKit("generate", "--name=drop_main_only_features");
    fx.setLastJournalWhen(HASH_TRACKED_MIGRATIONS_AFTER_WHEN + 400_000);
    writeFileSync(path.join(fx.schemasDir, "gadgets.ts"), gadgetsSchema);
    fx.drizzleKit("generate", "--name=add_gadgets");
    const gadgetsEntry = fx.setLastJournalWhen(
      HASH_TRACKED_MIGRATIONS_AFTER_WHEN + 400_001,
    );
    fx.git("add", ".");
    fx.git("commit", "-qm", "feat(db): replace main_only_features with gadgets");
    const prHead = fx.git("rev-parse", "HEAD");

    await verifyMainOnly();

    // SQL that leaves out a column the TypeScript schema declares.
    writeFileSync(
      path.join(fx.migrationsDir, `${gadgetsEntry.tag}.sql`),
      `CREATE TABLE "gadgets" (\n\t"id" text PRIMARY KEY NOT NULL\n);\n`,
    );
    fx.git("add", ".");
    fx.git("commit", "-qm", "chore: drop a column from the gadgets SQL");
    await assert.rejects(
      verifyMainOnly(),
      /'gadgets\.label' expected .* got MISSING after running SQL migrations/,
    );

    // A drop-and-create left out of the migrations is still drift.
    fx.git("reset", "--hard", prHead);
    rmSync(path.join(fx.schemasDir, "gadgets.ts"));
    writeFileSync(
      path.join(fx.schemasDir, "gizmos.ts"),
      gadgetsSchema.replaceAll("gadgets", "gizmos"),
    );
    fx.git("add", ".");
    fx.git("commit", "-qm", "feat(db): rename gadgets without a migration");
    await assert.rejects(
      verifyMainOnly(),
      /Interactive Drizzle prompt detected — uncommitted database schema drift exists/,
    );
  },
);

test(
  "verifies backport PRs targeting release/1.4 across multi-release carry-forward upgrades and rejects divergent or non-compact backports",
  {
    skip: !serverDatabaseUrl && "set ARCHESTRA_MIGRATION_TEST_DATABASE_URL",
    timeout: 180_000,
  },
  async (t) => {
    const fx = await createMultiReleaseRepoFixture(t);

    // Land two expand-only migrations on main:
    // - `fix_13_only`: backported ONLY to release/1.3 (NOT release/1.4 or release/1.5),
    //   so upgrading `release/1.3 -> WORKTREE (release/1.4) -> main` exercises carry-forward!
    // - `fix_14_target`: the migration being backported in a PR targeting `release/1.4`.
    writeFileSync(
      path.join(fx.schemasDir, "hotfix-13.ts"),
      `import { pgTable, text } from "drizzle-orm/pg-core";
export const hotfix13Table = pgTable("hotfix_13", {
  id: text("id").primaryKey(),
});\n`,
    );
    fx.drizzleKit("generate", "--name=hotfix_13");
    fx.setLastJournalWhen(HASH_TRACKED_MIGRATIONS_AFTER_WHEN + 400_000);
    fx.git("add", ".");
    fx.git("commit", "-qm", "fix(db): hotfix for 1.3 and main");
    const hotfix13MainSha = fx.git("rev-parse", "HEAD");

    writeFileSync(
      path.join(fx.schemasDir, "hotfix-14.ts"),
      `import { pgTable, text } from "drizzle-orm/pg-core";
export const hotfix14Table = pgTable("hotfix_14", {
  id: text("id").primaryKey(),
  detail: text("detail").default("ok").notNull(),
});\n`,
    );
    fx.drizzleKit("generate", "--name=hotfix_14");
    fx.setLastJournalWhen(HASH_TRACKED_MIGRATIONS_AFTER_WHEN + 500_000);
    fx.git("add", ".");
    fx.git("commit", "-qm", "fix(db): hotfix for 1.4 and main");
    const hotfix14MainSha = fx.git("rev-parse", "HEAD");
    fx.git("push", "-q", "origin", "HEAD:refs/heads/main");

    // Backport `hotfix_13` onto `origin/release/1.3` using `backportMigrations`.
    fx.git("checkout", "-q", "-B", "release/1.3", "origin/release/1.3");
    try {
      fx.git("cherry-pick", "-x", hotfix13MainSha);
    } catch {}
    backportMigrations({
      backendDir: fx.backendDir,
      fromCommit: hotfix13MainSha,
      baseRef: "origin/release/1.3",
    });
    if (fx.git("status", "--porcelain")) {
      fx.git("add", ".");
      fx.git("commit", "-qm", "fix(db): backport hotfix_13 to release/1.3");
    }
    fx.git("push", "-q", "origin", "HEAD:refs/heads/release/1.3");

    // Now open a backport PR branch targeting `release/1.4` for `hotfix_14`.
    fx.git("checkout", "-q", "-B", "backport/release-1.4/hotfix-14", "origin/release/1.4");
    try {
      fx.git("cherry-pick", "-x", hotfix14MainSha);
    } catch {}
    const bpResult = backportMigrations({
      backendDir: fx.backendDir,
      fromCommit: hotfix14MainSha,
      baseRef: "origin/release/1.4",
    });
    if (fx.git("status", "--porcelain")) {
      fx.git("add", ".");
      fx.git("commit", "-qm", "fix(db): backport hotfix_14 to release/1.4");
    }
    fx.git("fetch", "-q", "origin");

    // 1. Valid backport PR targeting release/1.4 passes all incoming (`1.3 -> 1.4+bp -> main`),
    //    same-line (`1.4 -> 1.4+bp`), direct (`1.4+bp -> main`), and multi-hop (`1.4+bp -> 1.5 -> main`) checks!
    await verifyPrMigrationBackports({
      backendDir: fx.backendDir,
      serverDatabaseUrl,
      baseBranch: "release/1.4",
      log: () => {},
    });

    const validRelease14Sha = fx.git("rev-parse", "HEAD");
    const targetTag = bpResult.created[0].targetTag;

    // 2. If someone hand-edits the backported `.sql` on the release/1.4 PR so its SHA-256
    //    no longer matches `origin/main`, CI rejects it before merge!
    const bpSqlPath = path.join(fx.migrationsDir, `${targetTag}.sql`);
    writeFileSync(
      bpSqlPath,
      `${readFileSync(bpSqlPath, "utf8")}\n-- hand-edited divergence on release/1.4\n`,
    );
    fx.git("add", ".");
    fx.git("commit", "-qm", "chore: diverge release/1.4 sql from main");

    await assert.rejects(
      verifyPrMigrationBackports({
        backendDir: fx.backendDir,
        serverDatabaseUrl,
        baseBranch: "release/1.4",
        log: () => {},
      }),
      /does not exist on origin\/main \(SQL SHA-256 mismatch\)/,
    );

    // 3. If someone sets a non-compact wall-clock timestamp on release/1.4 that reaches
    //    or exceeds release/1.5's first divergent migration (`cutoff + 200_000`), CI rejects it!
    fx.git("reset", "--hard", validRelease14Sha);
    fx.setLastJournalWhen(HASH_TRACKED_MIGRATIONS_AFTER_WHEN + 250_000);
    fx.git("add", ".");
    fx.git("commit", "-qm", "chore: non-compact timestamp exceeding 1.5 fork gap");

    await assert.rejects(
      verifyPrMigrationBackports({
        backendDir: fx.backendDir,
        serverDatabaseUrl,
        baseBranch: "release/1.4",
        log: () => {},
      }),
      /reaches or exceeds origin\/release\/1\.5's first divergent migration/,
    );
  },
);

test(
  "rejects a backport when it applies cleanly to release/1.5 and upgrades without SQL error to main, yet leaves the upgraded main DB diverged from fresh main",
  {
    skip: !serverDatabaseUrl && "set ARCHESTRA_MIGRATION_TEST_DATABASE_URL",
    timeout: 180_000,
  },
  async (t) => {
    const fx = await createMultiReleaseRepoFixture(t);

    // Land an un-backported main-only custom migration (`0004`) that creates/updates
    // a PL/pgSQL function `widget_scoring_version()` returning 2 (and seeds 1 row).
    fx.drizzleKit("generate", "--custom", "--name=main_only_scoring_v2");
    const mainOnlyEntry = fx.setLastJournalWhen(
      HASH_TRACKED_MIGRATIONS_AFTER_WHEN + 350_000,
    );
    writeFileSync(
      path.join(fx.migrationsDir, `${mainOnlyEntry.tag}.sql`),
      `CREATE OR REPLACE FUNCTION public.widget_scoring_version() RETURNS integer
LANGUAGE sql IMMUTABLE AS $$ SELECT 2; $$;
--> statement-breakpoint
INSERT INTO "widgets" ("id", "org_id") VALUES ('seed-v2', 'org-main') ON CONFLICT ("id") DO NOTHING;\n`,
    );
    fx.git("add", ".");
    fx.git("commit", "-qm", "feat(db): main-only scoring function v2");
    fx.git("push", "-q", "origin", "HEAD:refs/heads/main");
    fx.git("fetch", "-q", "origin");

    // Now open a PR on main (`0005`) labeled `backport release/1.5` that updates the SAME
    // function to return 3!
    // - Applying `0005` onto `release/1.5` succeeds cleanly (returns 3 on 1.5).
    // - Upgrading `release/1.5 (+0005)` -> `main` ALSO exits 0 without any SQL error,
    //   BECAUSE `0004` (pending on 1.5!) runs AFTER `0005` and silently overwrites
    //   `widget_scoring_version()` back to `SELECT 2` instead of fresh main's `SELECT 3`!
    fx.drizzleKit("generate", "--custom", "--name=non_commuting_scoring_v3");
    const prEntry = fx.setLastJournalWhen(
      HASH_TRACKED_MIGRATIONS_AFTER_WHEN + 450_000,
    );
    writeFileSync(
      path.join(fx.migrationsDir, `${prEntry.tag}.sql`),
      `CREATE OR REPLACE FUNCTION public.widget_scoring_version() RETURNS integer
LANGUAGE sql IMMUTABLE AS $$ SELECT 3; $$;
--> statement-breakpoint
INSERT INTO "widgets" ("id", "org_id") VALUES ('seed-v3', 'org-shared') ON CONFLICT ("id") DO NOTHING;\n`,
    );
    fx.git("add", ".");
    fx.git("commit", "-qm", "fix(db): bump widget_scoring_version to v3");

    await assert.rejects(
      verifyPrMigrationBackports({
        backendDir: fx.backendDir,
        serverDatabaseUrl,
        baseBranch: "main",
        backportTargets: ["release/1.5"],
        log: () => {},
      }),
      /PostgreSQL pg_catalog 'functions' diverged from fresh install after release\/1\.5 \(\+backport\) -> WORKTREE/,
    );
  },
);

test(
  "rejects timestamp-only edits to landed migrations on main and release PRs and rejects zero-added-migrations backport requests",
  {
    skip: !serverDatabaseUrl && "set ARCHESTRA_MIGRATION_TEST_DATABASE_URL",
    timeout: 180_000,
  },
  async (t) => {
    const fx = await createMultiReleaseRepoFixture(t);
    const mainHead = fx.git("rev-parse", "HEAD");
    const journalPath = path.join(fx.migrationsDir, "meta", "_journal.json");

    // 1. Zero-added-migrations backport request on main (no new .sql added, e.g. metadata-only edit)
    await assert.rejects(
      verifyPrMigrationBackports({
        backendDir: fx.backendDir,
        serverDatabaseUrl,
        baseBranch: "main",
        backportTargets: ["release/1.5"],
        log: () => {},
      }),
      /adds zero new SQL migrations relative to origin\/main/,
    );

    // 2. Timestamp-only edit to an already-landed post-cutoff migration on main
    const mainJournal = JSON.parse(readFileSync(journalPath, "utf8"));
    mainJournal.entries[mainJournal.entries.length - 1].when += 500;
    writeFileSync(journalPath, `${JSON.stringify(mainJournal, null, 2)}\n`);
    fx.git("add", ".");
    fx.git("commit", "-qm", "chore: mutate landed main migration timestamp");

    await assert.rejects(
      verifyPrMigrationBackports({
        backendDir: fx.backendDir,
        serverDatabaseUrl,
        baseBranch: "main",
        backportTargets: [],
        log: () => {},
      }),
      /journal metadata \(idx\/when\) was modified in-place relative to origin\/main/,
    );

    // 3. Timestamp-only edit to an already-landed post-cutoff migration on a release/1.4 PR
    fx.git("reset", "--hard", mainHead);
    fx.git("checkout", "-q", "-B", "backport/release-1.4/ts-mutation", "origin/release/1.4");
    const relJournal = JSON.parse(readFileSync(journalPath, "utf8"));
    relJournal.entries[relJournal.entries.length - 1].when += 50;
    writeFileSync(journalPath, `${JSON.stringify(relJournal, null, 2)}\n`);
    fx.git("add", ".");
    fx.git("commit", "-qm", "chore: mutate landed release/1.4 migration timestamp");

    await assert.rejects(
      verifyPrMigrationBackports({
        backendDir: fx.backendDir,
        serverDatabaseUrl,
        baseBranch: "release/1.4",
        log: () => {},
      }),
      /journal metadata \(idx\/when\) was modified in-place relative to origin\/release\/1\.4/,
    );
  },
);

test(
  "simulates stacked merge_group backport commits against combined queue history and catches hidden dependencies on preceding main-only queue PRs",
  {
    skip: !serverDatabaseUrl && "set ARCHESTRA_MIGRATION_TEST_DATABASE_URL",
    timeout: 180_000,
  },
  async (t) => {
    const fx = await createMultiReleaseRepoFixture(t);

    // Commit C1 in the merge queue: PR #101 (main-only, NOT backported — even uses allow-breaking!)
    writeFileSync(
      path.join(fx.schemasDir, "queue-main-only.ts"),
      `import { pgTable, text } from "drizzle-orm/pg-core";
export const queueMainOnlyTable = pgTable("queue_main_only", {
  id: text("id").primaryKey(),
});\n`,
    );
    fx.drizzleKit("generate", "--name=queue_main_only");
    const c1Entry = fx.setLastJournalWhen(
      HASH_TRACKED_MIGRATIONS_AFTER_WHEN + 400_000,
    );
    const c1SqlPath = path.join(fx.migrationsDir, `${c1Entry.tag}.sql`);
    writeFileSync(
      c1SqlPath,
      `-- drizzle-migration-linter: allow-breaking\n${readFileSync(c1SqlPath, "utf8")}`,
    );
    fx.git("add", ".");
    fx.git("commit", "-qm", "feat(db): main-only queue table (#101)");
    const c1Sha = fx.git("rev-parse", "HEAD");

    // Commit C2 in the merge queue: PR #102 (`backport release/1.5`), adding an independent expand-only table
    writeFileSync(
      path.join(fx.schemasDir, "queue-bp-15.ts"),
      `import { pgTable, text } from "drizzle-orm/pg-core";
export const queueBp15Table = pgTable("queue_bp_15", {
  id: text("id").primaryKey(),
  label: text("label").default("ok").notNull(),
});\n`,
    );
    fx.drizzleKit("generate", "--name=queue_bp_15");
    fx.setLastJournalWhen(HASH_TRACKED_MIGRATIONS_AFTER_WHEN + 410_000);
    fx.git("add", ".");
    fx.git("commit", "-qm", "fix(db): independent backport in stacked queue (#102)");
    const c2Sha = fx.git("rev-parse", "HEAD");

    // Valid stacked merge_group: simulates ONLY C2 onto release/1.5 (not C1's allow-breaking main-only table)
    // AND upgrades `release/1.5 (+C2) -> WORKTREE (combined main + C1 + C2)` with 100% pg_catalog convergence!
    await verifyPrMigrationBackports({
      backendDir: fx.backendDir,
      serverDatabaseUrl,
      baseBranch: "main",
      backportTargets: ["release/1.5"],
      backportCommitsByTarget: { "release/1.5": [c2Sha] },
      log: () => {},
    });

    // Now replace C2 with a stacked PR #103 (`backport release/1.5`) that secretly indexes C1's `queue_main_only`!
    // Even though C1 + C3 works on `main`, simulating C3 onto `release/1.5` catches the missing table in merge_group!
    fx.git("reset", "--hard", c1Sha);
    fx.drizzleKit("generate", "--custom", "--name=depends_on_c1_table");
    const c3Entry = fx.setLastJournalWhen(
      HASH_TRACKED_MIGRATIONS_AFTER_WHEN + 420_000,
    );
    writeFileSync(
      path.join(fx.migrationsDir, `${c3Entry.tag}.sql`),
      `CREATE INDEX IF NOT EXISTS "queue_main_only_id_idx" ON "queue_main_only" ("id");\n`,
    );
    fx.git("add", ".");
    fx.git("commit", "-qm", "fix(db): backport secretly depending on preceding queue PR (#103)");
    const c3Sha = fx.git("rev-parse", "HEAD");

    await assert.rejects(
      verifyPrMigrationBackports({
        backendDir: fx.backendDir,
        serverDatabaseUrl,
        baseBranch: "main",
        backportTargets: ["release/1.5"],
        backportCommitsByTarget: { "release/1.5": [c3Sha] },
        log: () => {},
      }),
      /relation "queue_main_only" does not exist/,
    );
  },
);

test(
  "rejects a release/1.5 backport PR on real PostgreSQL 18 when TS schemas + snapshot declare a leaked main column missing from the copied SQL, and allows pure TS-only schema edits",
  {
    skip: !serverDatabaseUrl && "set ARCHESTRA_MIGRATION_TEST_DATABASE_URL",
    timeout: 180_000,
  },
  async (t) => {
    const fx = await createMultiReleaseRepoFixture(t);

    // 1. Pure TypeScript-only `$type<>` / comment edit in `src/database/schemas/widgets.ts`
    //    (zero SQL migrations, zero DDL drift) passes cleanly!
    const widgetsSchemaPath = path.join(fx.schemasDir, "widgets.ts");
    const originalWidgetsTs = readFileSync(widgetsSchemaPath, "utf8");
    writeFileSync(
      widgetsSchemaPath,
      `${originalWidgetsTs}\n// TypeScript-only metadata export with zero PostgreSQL DDL drift\nexport type WidgetTypeMarker = { readonly version: 1 };\n`,
    );
    fx.git("add", ".");
    fx.git("commit", "-qm", "fix(types): add TS-only schema helper");

    await verifyPrMigrationBackports({
      backendDir: fx.backendDir,
      serverDatabaseUrl,
      baseBranch: "main",
      backportTargets: [],
      log: () => {},
    });

    // 2. Now land TWO migrations on `main`:
    //    - `leaked_main_col` on `widgets` (NOT backported to `release/1.5`!)
    //    - `backported_col` on `widgets` (backported to `release/1.5`)
    writeFileSync(
      widgetsSchemaPath,
      `import { pgTable, text } from "drizzle-orm/pg-core";
export const widgetsTable = pgTable("widgets", {
  id: text("id").primaryKey(),
  orgId: text("org_id").notNull(),
  v14Note: text("v14_note"),
  v15Region: text("v15_region"),
  leakedMainCol: text("leaked_main_col"),
});\n`,
    );
    fx.drizzleKit("generate", "--name=add_leaked_main_col");
    fx.setLastJournalWhen(HASH_TRACKED_MIGRATIONS_AFTER_WHEN + 400_000);
    fx.git("add", ".");
    fx.git("commit", "-qm", "feat(db): add leaked_main_col on main");

    writeFileSync(
      widgetsSchemaPath,
      `import { pgTable, text } from "drizzle-orm/pg-core";
export const widgetsTable = pgTable("widgets", {
  id: text("id").primaryKey(),
  orgId: text("org_id").notNull(),
  v14Note: text("v14_note"),
  v15Region: text("v15_region"),
  leakedMainCol: text("leaked_main_col"),
  backportedCol: text("backported_col").default("safe").notNull(),
});\n`,
    );
    fx.drizzleKit("generate", "--name=add_backported_col");
    const bpSourceEntry = fx.setLastJournalWhen(
      HASH_TRACKED_MIGRATIONS_AFTER_WHEN + 410_000,
    );
    const bpSourceSql = readFileSync(
      path.join(fx.migrationsDir, `${bpSourceEntry.tag}.sql`),
      "utf8",
    );
    fx.git("add", ".");
    fx.git("commit", "-qm", "fix(db): add backported_col on main");
    fx.git("push", "-q", "origin", "HEAD:refs/heads/main");
    fx.git("fetch", "-q", "origin");

    // 3. On `release/1.5`, craft a broken backport PR that bypassed `db:backport-migration`:
    //    - `schemas/widgets.ts` accidentally kept `leakedMainCol` from `main`
    //    - `drizzle-kit generate` recorded BOTH `leaked_main_col` and `backported_col` in the snapshot
    //      (so `drizzle-kit check` AND `drizzle-kit generate` zero-drift check both pass!)
    //    - `.sql` was overwritten with `main`'s `bpSourceSql` (which ONLY adds `backported_col` —
    //      and `release/1.5 -> main` ALSO converges because `main` later runs `add_leaked_main_col`!)
    fx.git("checkout", "-q", "-B", "backport/release-1.5/leaked-col", "origin/release/1.5");
    writeFileSync(
      widgetsSchemaPath,
      `import { pgTable, text } from "drizzle-orm/pg-core";
export const widgetsTable = pgTable("widgets", {
  id: text("id").primaryKey(),
  orgId: text("org_id").notNull(),
  v14Note: text("v14_note"),
  v15Region: text("v15_region"),
  leakedMainCol: text("leaked_main_col"),
  backportedCol: text("backported_col").default("safe").notNull(),
});\n`,
    );
    fx.drizzleKit("generate", "--name=add_backported_col");
    const relJournalPath = path.join(fx.migrationsDir, "meta", "_journal.json");
    const relJournal = JSON.parse(readFileSync(relJournalPath, "utf8"));
    const lastRelEntry = relJournal.entries[relJournal.entries.length - 1];
    lastRelEntry.when =
      relJournal.entries[relJournal.entries.length - 2].when + 1;
    writeFileSync(relJournalPath, `${JSON.stringify(relJournal, null, 2)}\n`);
    writeFileSync(
      path.join(fx.migrationsDir, `${lastRelEntry.tag}.sql`),
      bpSourceSql,
    );
    fx.git("add", ".");
    fx.git("commit", "-qm", "fix(db): broken backport leaking main TS column into snapshot");

    await assert.rejects(
      verifyPrMigrationBackports({
        backendDir: fx.backendDir,
        serverDatabaseUrl,
        baseBranch: "release/1.5",
        log: () => {},
      }),
      /TypeScript schema \/ Drizzle snapshot mismatch with migrated PostgreSQL 18 'columns'.*widgets\.leaked_main_col.*MISSING/,
    );
  },
);

test(
  "projects mixed SQL + upgrade-repairs.json deltas with branch-local tag remapping during pre-merge PostgreSQL 18 simulation and rejects repairs covering main-only migrations",
  {
    skip: !serverDatabaseUrl && "set ARCHESTRA_MIGRATION_TEST_DATABASE_URL",
    timeout: 180_000,
  },
  async (t) => {
    const fx = await createMultiReleaseRepoFixture(t);

    // 1. Pre-populate `origin/main` with a `main`-only migration + pre-existing `main`-only
    //    `upgrade-repairs.json` entry so `origin/main`'s manifest already contains tags absent on `release/1.5`.
    fx.drizzleKit("generate", "--custom", "--name=main_only_gap");
    const mainGapEntry = fx.setLastJournalWhen(
      HASH_TRACKED_MIGRATIONS_AFTER_WHEN + 400_000,
    );
    const mainGapSql = `CREATE TABLE IF NOT EXISTS "main_only_gap_tbl" ("id" text PRIMARY KEY NOT NULL);\n`;
    writeFileSync(
      path.join(fx.migrationsDir, `${mainGapEntry.tag}.sql`),
      mainGapSql,
    );
    const mainGapHash = createHash("sha256").update(mainGapSql).digest("hex");

    fx.drizzleKit("generate", "--custom", "--name=repair_main_only_gap");
    const mainRepairEntry = fx.setLastJournalWhen(
      HASH_TRACKED_MIGRATIONS_AFTER_WHEN + 405_000,
    );
    writeFileSync(
      path.join(fx.migrationsDir, `${mainRepairEntry.tag}.sql`),
      `-- idempotent repair for main_only_gap_tbl\nCREATE TABLE IF NOT EXISTS "main_only_gap_tbl" ("id" text PRIMARY KEY NOT NULL);\n`,
    );
    writeFileSync(
      path.join(fx.migrationsDir, "upgrade-repairs.json"),
      `${JSON.stringify(
        {
          [mainRepairEntry.tag]: {
            [mainGapEntry.tag]: mainGapHash,
          },
        },
        null,
        2,
      )}\n`,
    );
    fx.git("add", ".");
    fx.git("commit", "-qm", "fix(db): pre-existing main-only repair manifest entry");
    fx.git("push", "-q", "origin", "HEAD:refs/heads/main");
    fx.git("fetch", "-q", "origin");
    const baseMainHead = fx.git("rev-parse", "HEAD");

    // 2. Find a shared migration that exists on BOTH `main` and `release/1.5` (`0000_...`).
    const mainJournal = JSON.parse(
      readFileSync(path.join(fx.migrationsDir, "meta", "_journal.json"), "utf8"),
    );
    const sharedTag = mainJournal.entries[0].tag;
    const sharedHash = createHash("sha256")
      .update(
        readFileSync(path.join(fx.migrationsDir, `${sharedTag}.sql`), "utf8"),
      )
      .digest("hex");

    // 3. Author a mixed PR on `main` (`backport release/1.5`) adding an idempotent repair `.sql`
    //    AND adding repair coverage for `sharedTag` to `upgrade-repairs.json`:
    //    must remap the new repair tag onto `release/1.5` without leaking `mainRepairEntry.tag`!
    fx.drizzleKit("generate", "--custom", "--name=repair_shared_widgets");
    const sharedRepairEntry = fx.setLastJournalWhen(
      HASH_TRACKED_MIGRATIONS_AFTER_WHEN + 410_000,
    );
    writeFileSync(
      path.join(fx.migrationsDir, `${sharedRepairEntry.tag}.sql`),
      `-- idempotent repair for shared widgets\nSELECT 1;\n`,
    );
    writeFileSync(
      path.join(fx.migrationsDir, "upgrade-repairs.json"),
      `${JSON.stringify(
        {
          [mainRepairEntry.tag]: {
            [mainGapEntry.tag]: mainGapHash,
          },
          [sharedRepairEntry.tag]: {
            [sharedTag]: sharedHash,
          },
        },
        null,
        2,
      )}\n`,
    );
    fx.git("add", ".");
    fx.git("commit", "-qm", "fix(db): mixed SQL + shared upgrade-repairs backport");

    await verifyPrMigrationBackports({
      backendDir: fx.backendDir,
      serverDatabaseUrl,
      baseBranch: "main",
      backportTargets: ["release/1.5"],
      log: () => {},
    });

    // 4. Reset to `baseMainHead` and author a mixed PR (`backport release/1.5`) whose new
    //    `upgrade-repairs.json` entry covers `mainGapEntry.tag` (absent on `release/1.5`):
    //    pre-merge simulation must reject it immediately!
    fx.git("reset", "--hard", baseMainHead);
    fx.drizzleKit("generate", "--custom", "--name=bad_backport_repair");
    const badRepairEntry = fx.setLastJournalWhen(
      HASH_TRACKED_MIGRATIONS_AFTER_WHEN + 420_000,
    );
    writeFileSync(
      path.join(fx.migrationsDir, `${badRepairEntry.tag}.sql`),
      `-- invalid backport repair referencing main-only migration\nSELECT 1;\n`,
    );
    writeFileSync(
      path.join(fx.migrationsDir, "upgrade-repairs.json"),
      `${JSON.stringify(
        {
          [mainRepairEntry.tag]: {
            [mainGapEntry.tag]: mainGapHash,
          },
          [badRepairEntry.tag]: {
            [mainGapEntry.tag]: mainGapHash,
          },
        },
        null,
        2,
      )}\n`,
    );
    fx.git("add", ".");
    fx.git("commit", "-qm", "fix(db): invalid backport covering main-only migration");

    await assert.rejects(
      verifyPrMigrationBackports({
        backendDir: fx.backendDir,
        serverDatabaseUrl,
        baseBranch: "main",
        backportTargets: ["release/1.5"],
        log: () => {},
      }),
      /covered migration SQL hash .* is not present on the target branch/,
    );
  },
);


