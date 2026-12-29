#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import {
  copyFile,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import {
  assertSnapshotDeltaMatchesSource,
  projectUpgradeRepairsDelta,
} from "./backport-migration.mjs";
import { HASH_TRACKED_MIGRATIONS_AFTER_WHEN } from "./stage-pending-migrations.mjs";

// ===
// Public interface
// ===

/**
 * End-to-end PR & merge-queue database migration and backport verifier against
 * a real PostgreSQL 18 server (`pgvector/pgvector:pg18`).
 *
 * Verifies BEFORE merging or deploying anything:
 * 1. Drizzle snapshot parent chain (`drizzle-kit check`) and zero uncommitted
 *    schema drift (`drizzle-kit generate`) on the PR checkout.
 * 2. Real PostgreSQL 18 execution via `migrate-with-lock.mjs` (`PGOPTIONS="-c lock_timeout=5s"`):
 *    - From-scratch `WORKTREE` install + idempotent second startup run.
 *    - Upgrade from `origin/<baseBranch>` and all eligible `origin/release/*`
 *      branches -> `WORKTREE`, asserting 100% `pg_catalog` convergence, zero
 *      invalid concurrent indexes, and zero duplicate hashes.
 *    - When `baseBranch` is `release/X.Y`: direct `WORKTREE -> origin/main` and
 *      multi-hop `WORKTREE -> newer origin/release/* -> origin/main` upgrades on
 *      real PostgreSQL 18, asserting 100% `pg_catalog` convergence with a fresh
 *      `origin/main` install.
 * 3. Pre-merge SQL & schema backport simulation when `baseBranch === "main"` and
 *    `backportTargets` (`backport release/X.Y` PR labels) are present:
 *    - Verifies every target `origin/release/X.Y` (`>= 1.3`) has the migration
 *      backport runtime present, and rejects `allow-breaking` or edited/deleted
 *      existing `.sql` files.
 *    - Applies the PR's new `.sql` migration(s) onto each `origin/release/X.Y`
 *      database at compact fork-gap timestamps on real PostgreSQL 18, then
 *      upgrades `release/X.Y (+backport) -> newer release/* -> WORKTREE (main+PR)`
 *      and verifies 100% `pg_catalog` convergence.
 *    - Simulates Drizzle TypeScript schema + snapshot regeneration on a
 *      disposable `origin/release/X.Y` worktree whenever `src/database/schemas/`
 *      applies cleanly without a git text conflict.
 *
 * @public — invoked by CI (`pnpm --dir backend check:migration-backports:postgres`) and tests
 */
export async function verifyPrMigrationBackports(params) {
  const {
    backendDir = defaultBackendDir,
    serverDatabaseUrl = process.env.ARCHESTRA_MIGRATION_TEST_DATABASE_URL ||
      process.env.ARCHESTRA_DATABASE_URL ||
      process.env.DATABASE_URL,
    baseBranch = "main",
    baseRef = null,
    mainRef = "origin/main",
    backportTargets = [],
    backportCommitsByTarget = null,
    skipSchemaDriftCheck = false,
    hashTrackedAfterWhen = HASH_TRACKED_MIGRATIONS_AFTER_WHEN,
    log = (msg) => console.log(msg),
  } = params ?? {};

  if (!serverDatabaseUrl) {
    throw new Error(
      "Missing PostgreSQL server URL. Pass --database-url or set ARCHESTRA_MIGRATION_TEST_DATABASE_URL.",
    );
  }

  const normalizedBaseBranch = baseBranch.replace(/^refs\/heads\//, "");
  const resolvedBaseRef = baseRef ?? `origin/${normalizedBaseBranch}`;
  const normalizedCommitsByTarget = normalizeBackportCommitsByTarget(
    backportCommitsByTarget,
  );
  const normalizedTargets = [
    ...new Set([
      ...backportTargets
        .map((t) => String(t).trim().replace(/^refs\/heads\//, ""))
        .filter(Boolean),
      ...Object.keys(normalizedCommitsByTarget),
    ]),
  ].sort(compareReleaseBranches);

  const repoRoot = git(["rev-parse", "--show-toplevel"], backendDir);
  const worktreeMigrationsDir = path.join(
    backendDir,
    "src/database/migrations",
  );
  const migrationsRepoRel = path
    .relative(repoRoot, worktreeMigrationsDir)
    .split(path.sep)
    .join("/");

  if (!skipSchemaDriftCheck) {
    log("[1/4] Verifying Drizzle snapshot chain (drizzle-kit check) and zero schema drift...");
    verifyDrizzleSchemaIntegrity({
      backendDir,
      repoRoot,
      migrationsRepoRel,
      databaseUrl: serverDatabaseUrl,
    });
  } else {
    log("[1/4] Skipping live worktree Drizzle schema drift check (requested by caller).");
  }

  const scratch = await mkdtemp(
    path.join(os.tmpdir(), "archestra-pr-mig-verify-"),
  );
  const admin = new pg.Client({ connectionString: serverDatabaseUrl });
  await admin.connect();
  const createdDatabases = [];

  const allocateDbName = (prefix) => {
    const safePrefix = prefix.replace(/[^a-z0-9_]/gi, "_").toLowerCase().slice(0, 28);
    const name = `pr_mig_${safePrefix}_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    createdDatabases.push(name);
    return name;
  };

  const dbUrlFor = (dbName) => {
    const url = new URL(serverDatabaseUrl);
    url.pathname = `/${dbName}`;
    url.search = "";
    return url.toString();
  };

  const createEmptyDb = async (prefix) => {
    const name = allocateDbName(prefix);
    await admin.query(`CREATE DATABASE "${name}"`);
    const client = new pg.Client({ connectionString: dbUrlFor(name) });
    await client.connect();
    try {
      await client.query("CREATE EXTENSION IF NOT EXISTS vector");
    } finally {
      await client.end();
    }
    return name;
  };

  const cloneDbFromTemplate = async (prefix, templateDbName) => {
    const name = allocateDbName(prefix);
    await admin.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [templateDbName],
    );
    await admin.query(
      `CREATE DATABASE "${name}" TEMPLATE "${templateDbName}"`,
    );
    return name;
  };

  try {
    const worktreeMeta = await loadFolderMetadata(worktreeMigrationsDir);
    assertNoDuplicateJournalHashes("WORKTREE", worktreeMeta);
    assertValidRepairsManifest("WORKTREE", worktreeMeta);

    // Discover active stable branches in git refs
    const stableRefs = discoverStableRefs(repoRoot);
    const refTemplates = new Map();
    const extractedFolders = new Map();
    const fingerprintTemplates = new Map();

    const getExtractedRef = async (ref) => {
      if (extractedFolders.has(ref)) return extractedFolders.get(ref);
      const safe = ref.replace(/[^a-zA-Z0-9._-]/g, "__");
      const folder = await extractMigrationsFromRef({
        repoRoot,
        ref,
        migrationsRepoRel,
        destRoot: path.join(scratch, "refs", safe),
      });
      const meta = await loadFolderMetadata(folder);
      const hasStageScript = gitRefHasPath(
        repoRoot,
        ref,
        path
          .relative(
            repoRoot,
            path.join(backendDir, "scripts/stage-pending-migrations.mjs"),
          )
          .split(path.sep)
          .join("/"),
      );
      const hasBackportScript = gitRefHasPath(
        repoRoot,
        ref,
        path
          .relative(
            repoRoot,
            path.join(backendDir, "scripts/backport-migration.mjs"),
          )
          .split(path.sep)
          .join("/"),
      );
      const info = { ref, folder, meta, hasStageScript, hasBackportScript };
      extractedFolders.set(ref, info);
      return info;
    };

    // Fast fail-closed git/journal invariant checks BEFORE allocating PostgreSQL template DBs.
    if (!gitHasRef(repoRoot, resolvedBaseRef)) {
      throw new Error(
        `Base ref '${resolvedBaseRef}' not found in git repository.`,
      );
    }
    const baseReleaseLine = parseReleaseLine(normalizedBaseBranch);
    if (normalizedBaseBranch !== "main" && !baseReleaseLine) {
      throw new Error(
        `Unsupported base branch '${normalizedBaseBranch}' (expected 'main' or 'release/X.Y').`,
      );
    }

    const baseInfo = await getExtractedRef(resolvedBaseRef);
    assertBaseMigrationsUnmodified({
      baseRef: resolvedBaseRef,
      baseMeta: baseInfo.meta,
      worktreeMeta,
    });

    if (baseReleaseLine) {
      if (!gitHasRef(repoRoot, mainRef)) {
        throw new Error(
          `Main ref '${mainRef}' is required for release-branch upgrade checks.`,
        );
      }
      const previewMainInfo = await getExtractedRef(mainRef);
      const baseHashes = new Set(baseInfo.meta.entries.map((e) => e.hash));
      const mainSatisfied = satisfiedHashes(previewMainInfo.meta);
      for (const entry of worktreeMeta.entries) {
        if (!baseHashes.has(entry.hash)) {
          if (entry.when <= hashTrackedAfterWhen) {
            throw new Error(
              `Backport migration ${entry.tag} on ${normalizedBaseBranch} has timestamp ${entry.when} <= hash-tracking cutoff (${hashTrackedAfterWhen}).`,
            );
          }
          if (ALLOW_BREAKING_RE.test(entry.sql)) {
            throw new Error(
              `Backport migration ${entry.tag} on ${normalizedBaseBranch} carries '-- drizzle-migration-linter: allow-breaking'; only expand-only migrations may be backported.`,
            );
          }
          if (!mainSatisfied.has(entry.hash)) {
            throw new Error(
              `Backport migration ${entry.tag} on ${normalizedBaseBranch} does not exist on ${mainRef} (SQL SHA-256 mismatch); every release-branch migration must be backported byte-for-byte from ${mainRef}.`,
            );
          }
        }
      }
      const newerStableForCheck = stableRefs.filter(
        (item) => compareLines(item.line, baseReleaseLine) > 0,
      );
      const wtHashes = new Set(worktreeMeta.entries.map((e) => e.hash));
      for (const newer of newerStableForCheck) {
        const newerInfo = await getExtractedRef(newer.ref);
        const firstDivergent = newerInfo.meta.entries.find(
          (e) => !wtHashes.has(e.hash) && e.when > hashTrackedAfterWhen,
        );
        if (firstDivergent && worktreeMeta.maxWhen >= firstDivergent.when) {
          throw new Error(
            `Backport high-water timestamp on ${normalizedBaseBranch} (${worktreeMeta.maxWhen}) reaches or exceeds ` +
              `${newer.ref}'s first divergent migration ${firstDivergent.tag} (${firstDivergent.when}); run 'pnpm --dir backend db:backport-migration' for compact fork-gap timestamps.`,
          );
        }
      }
    }

    const targetBackportPlans = new Map();
    if (normalizedBaseBranch === "main" && normalizedTargets.length > 0) {
      const schemasRel = path
        .relative(repoRoot, path.join(backendDir, "src/database/schemas"))
        .split(path.sep)
        .join("/");
      const worktreeHashes = new Set(worktreeMeta.entries.map((e) => e.hash));

      let defaultPlan = null;
      const getDefaultSinglePrPlan = () => {
        if (defaultPlan) return defaultPlan;
        const addedMigrations = inspectAddedMainMigrations({
          baseRef: resolvedBaseRef,
          baseMeta: baseInfo.meta,
          worktreeMeta,
          hashTrackedAfterWhen,
        });
        const schemaPatch = getSchemaDiffPatch({
          repoRoot,
          baseRef: resolvedBaseRef,
          schemasRel,
        });
        const sharedPatch = getSchemaDiffPatch({
          repoRoot,
          baseRef: resolvedBaseRef,
          schemasRel: "platform/shared",
        });
        if (addedMigrations.length === 0) {
          if (schemaPatch.trim().length > 0) {
            throw new Error(
              `Database schema files under ${schemasRel} changed relative to ${resolvedBaseRef}, ` +
                "but no new SQL migration was added to meta/_journal.json.",
            );
          }
          throw new Error(
            `PR requests database migration backport to [${normalizedTargets.join(", ")}], ` +
              `but adds zero new SQL migrations relative to ${resolvedBaseRef}; ` +
              "already-landed migrations and snapshots must not be edited without adding a new migration.",
          );
        }
        defaultPlan = {
          addedMigrations,
          schemaPatches: schemaPatch.trim().length > 0 ? [schemaPatch] : [],
          sharedPatches: sharedPatch.trim().length > 0 ? [sharedPatch] : [],
          repairsSteps: [
            {
              parentSourceRepairs: baseInfo.meta.repairs,
              finalSourceRepairs: worktreeMeta.repairs,
              parentSourceEntries: baseInfo.meta.entries,
              finalSourceEntries: worktreeMeta.entries,
              label: "PR",
            },
          ],
          singleCommitParentRef: resolvedBaseRef,
          singleCommitFinalSnapshot: readLatestLocalSnapshot(
            worktreeMigrationsDir,
            worktreeMeta.journal,
          ),
        };
        return defaultPlan;
      };

      for (const targetBranch of normalizedTargets) {
        const targetLine = parseReleaseLine(targetBranch);
        if (!targetLine || compareLines(targetLine, [1, 3]) < 0) {
          throw new Error(
            `Backport target '${targetBranch}' predates the release/1.3+ Drizzle migration-backport floor.`,
          );
        }
        const targetRef = `origin/${targetBranch}`;
        if (!gitHasRef(repoRoot, targetRef)) {
          throw new Error(
            `Backport target ref '${targetRef}' does not exist in git.`,
          );
        }
        const targetInfo = await getExtractedRef(targetRef);
        if (!targetInfo.hasStageScript || !targetInfo.hasBackportScript) {
          throw new Error(
            `Target branch '${targetRef}' does not yet have the Drizzle migration-backport runtime ` +
              "(scripts/stage-pending-migrations.mjs and scripts/backport-migration.mjs). " +
              `Backport the migration-backport tooling onto ${targetBranch} before backporting SQL migrations to it.`,
          );
        }

        const commitList = normalizedCommitsByTarget[targetBranch];
        if (Array.isArray(commitList) && commitList.length > 0) {
          const addedMigrations = [];
          const seenAddedHashes = new Set();
          const schemaPatches = [];
          const sharedPatches = [];
          const repairsSteps = [];

          for (const commitSha of commitList) {
            const parentRef = `${commitSha}^1`;
            if (!gitHasRef(repoRoot, commitSha) || !gitHasRef(repoRoot, parentRef)) {
              throw new Error(
                `Merge-group commit '${commitSha}' (or its parent '${parentRef}') for backport target '${targetBranch}' is missing from git.`,
              );
            }
            const parentInfo = await getExtractedRef(parentRef);
            const commitInfo = await getExtractedRef(commitSha);
            const commitAdded = inspectAddedMainMigrations({
              baseRef: parentRef,
              baseMeta: parentInfo.meta,
              worktreeMeta: commitInfo.meta,
              hashTrackedAfterWhen,
            });
            if (commitAdded.length === 0) {
              throw new Error(
                `Merge-group commit '${commitSha}' requests database migration backport to ${targetBranch}, ` +
                  `but adds zero new SQL migrations relative to ${parentRef}; ` +
                  "already-landed migrations and snapshots are immutable.",
              );
            }
            for (const entry of commitAdded) {
              if (!worktreeHashes.has(entry.hash)) {
                throw new Error(
                  `Migration '${entry.tag}' introduced by merge-group commit '${commitSha}' was subsequently altered or removed in the combined queue tree.`,
                );
              }
              if (!seenAddedHashes.has(entry.hash)) {
                seenAddedHashes.add(entry.hash);
                addedMigrations.push(entry);
              }
            }
            const commitSchemaPatch = getCommitPathDiffPatch({
              repoRoot,
              fromRef: parentRef,
              toRef: commitSha,
              pathRel: schemasRel,
            });
            if (commitSchemaPatch.trim().length > 0) {
              schemaPatches.push(commitSchemaPatch);
            }
            const commitSharedPatch = getCommitPathDiffPatch({
              repoRoot,
              fromRef: parentRef,
              toRef: commitSha,
              pathRel: "platform/shared",
            });
            if (commitSharedPatch.trim().length > 0) {
              sharedPatches.push(commitSharedPatch);
            }
            repairsSteps.push({
              parentSourceRepairs: parentInfo.meta.repairs,
              finalSourceRepairs: commitInfo.meta.repairs,
              parentSourceEntries: parentInfo.meta.entries,
              finalSourceEntries: commitInfo.meta.entries,
              label: `commit ${commitSha.slice(0, 12)}`,
            });
          }
          targetBackportPlans.set(targetBranch, {
            addedMigrations,
            schemaPatches,
            sharedPatches,
            repairsSteps,
            singleCommitParentRef:
              commitList.length === 1 ? `${commitList[0]}^1` : null,
            singleCommitFinalSnapshot:
              commitList.length === 1
                ? readLatestSnapshotFromGitRef({
                    repoRoot,
                    migrationsRepoRel,
                    ref: commitList[0],
                  })
                : null,
          });
        } else {
          targetBackportPlans.set(targetBranch, getDefaultSinglePrPlan());
        }
      }
    }

    // 2. Migrate fresh WORKTREE database on real PostgreSQL 18 + verify idempotent rerun
    log("[2/4] Migrating fresh WORKTREE database on real PostgreSQL 18...");
    const worktreeFixture = await createRunnableFixture({
      scratch,
      label: "worktree",
      backendDir,
      migrationsSourceDir: worktreeMigrationsDir,
    });

    const tmplWorktreeDb = await createEmptyDb("tmpl_wt");
    await runMigrateFixture(worktreeFixture, dbUrlFor(tmplWorktreeDb));
    const idempotentOut = await runMigrateFixture(
      worktreeFixture,
      dbUrlFor(tmplWorktreeDb),
    );
    assert.doesNotMatch(
      idempotentOut,
      /Staging \d+ out-of-order/,
      "Second run on fresh WORKTREE database unexpectedly triggered out-of-order staging",
    );

    const worktreeSnapshot = await withDb(dbUrlFor(tmplWorktreeDb), async (client) => {
      await assertHealthyLedgerAndIndexes(client, {
        label: "fresh WORKTREE",
        expectedCount: worktreeMeta.entries.length,
      });
      return dumpCatalog(client);
    });

    const getTemplateDbForRef = async (ref) => {
      if (refTemplates.has(ref)) return refTemplates.get(ref);
      const info = await getExtractedRef(ref);
      if (fingerprintTemplates.has(info.meta.fingerprint)) {
        const existing = fingerprintTemplates.get(info.meta.fingerprint);
        refTemplates.set(ref, existing);
        return existing;
      }
      const fixture = await createRunnableFixture({
        scratch,
        label: `ref_${ref.replace(/[^a-zA-Z0-9]/g, "_")}`,
        backendDir,
        migrationsSourceDir: info.folder,
      });
      const dbName = await createEmptyDb(`tmpl_${ref}`);
      await runMigrateFixture(fixture, dbUrlFor(dbName));
      fingerprintTemplates.set(info.meta.fingerprint, dbName);
      refTemplates.set(ref, dbName);
      return dbName;
    };

    // Verify on real PostgreSQL 18 that any migrations added on WORKTREE relative to
    // `resolvedBaseRef` produce a live database catalog that matches what Drizzle
    // generates directly from `WORKTREE`'s `src/database/schemas/*.ts` (catching
    // backport conflict-resolution bugs where `meta/*_snapshot.json` and TS schemas
    // declare leaked `main` columns/tables that the copied `.sql` never created).
    if (
      !skipSchemaDriftCheck &&
      worktreeMeta.entries.length > baseInfo.meta.entries.length
    ) {
      log(
        `  -> Verifying WORKTREE TypeScript schemas match migrated PostgreSQL 18 catalog relative to ${resolvedBaseRef}...`,
      );
      const baseTmpl = await getTemplateDbForRef(resolvedBaseRef);
      await verifyTsSchemaDeltaMatchesMigratedDb({
        repoRoot,
        backendDir,
        migrationsRepoRel,
        baseRef: resolvedBaseRef,
        baseMigrationsFolder: baseInfo.folder,
        baseJournal: baseInfo.meta.journal,
        schemasSourceDir: path.join(backendDir, "src/database/schemas"),
        baseTemplateDb: baseTmpl,
        actualCatalog: worktreeSnapshot,
        cloneDbFromTemplate,
        dbUrlFor,
        scratch,
        contextLabel: `WORKTREE (${normalizedBaseBranch}) vs ${resolvedBaseRef}`,
      });
    }

    // 3. Replay incoming upgrades into WORKTREE (and outgoing -> main when base is release/X.Y)
    log(`[3/4] Verifying real PostgreSQL 18 upgrade paths for base '${normalizedBaseBranch}'...`);
    const incomingSources = [resolvedBaseRef];
    if (normalizedBaseBranch === "main") {
      for (const item of stableRefs) {
        if (compareLines(item.line, [1, 3]) >= 0) {
          incomingSources.push(item.ref);
        }
      }
    } else if (baseReleaseLine) {
      for (const item of stableRefs) {
        if (
          compareLines(item.line, [1, 3]) >= 0 &&
          compareLines(item.line, baseReleaseLine) < 0
        ) {
          incomingSources.push(item.ref);
        }
      }
    }

    // Deduplicate incoming source refs with identical migration fingerprints
    const incomingByFingerprint = new Map();
    for (const ref of incomingSources) {
      const info = await getExtractedRef(ref);
      const existing = incomingByFingerprint.get(info.meta.fingerprint);
      if (existing) {
        existing.refs.push(ref);
      } else {
        incomingByFingerprint.set(info.meta.fingerprint, {
          refs: [ref],
          info,
        });
      }
    }

    let freshMainSnapshot = null;
    let mainFixture = null;
    let mainInfo = null;
    const ensureMainBaseline = async () => {
      if (freshMainSnapshot) return;
      if (!gitHasRef(repoRoot, mainRef)) {
        throw new Error(`Main ref '${mainRef}' is required for release-branch upgrade checks.`);
      }
      mainInfo = await getExtractedRef(mainRef);
      mainFixture = await createRunnableFixture({
        scratch,
        label: "origin_main",
        backendDir,
        migrationsSourceDir: mainInfo.folder,
      });
      const mainTmpl = await getTemplateDbForRef(mainRef);
      freshMainSnapshot = await withDb(dbUrlFor(mainTmpl), (client) =>
        dumpCatalog(client),
      );
    };

    const worktreeSatisfied = satisfiedHashes(worktreeMeta);
    for (const group of incomingByFingerprint.values()) {
      const label = group.refs.join(" / ");
      log(`  -> Replaying upgrade ${label} -> WORKTREE on PostgreSQL 18...`);
      const srcTmpl = await getTemplateDbForRef(group.refs[0]);
      const upgDb = await cloneDbFromTemplate("upg_in", srcTmpl);
      await runMigrateFixture(worktreeFixture, dbUrlFor(upgDb));

      const carryForward = group.info.meta.entries.filter(
        (entry) => !worktreeSatisfied.has(entry.hash),
      );

      if (carryForward.length === 0) {
        await withDb(dbUrlFor(upgDb), async (client) => {
          await assertHealthyLedgerAndIndexes(client, {
            label: `${label} -> WORKTREE`,
            requiredTargetMeta: worktreeMeta,
            hashTrackedAfterWhen,
          });
          const actual = await dumpCatalog(client);
          assertCatalogsEqual(actual, worktreeSnapshot, `${label} -> WORKTREE`);
        });
      } else {
        if (!baseReleaseLine) {
          throw new Error(
            `Source ${label} contains ${carryForward.length} migration(s) missing from WORKTREE (${carryForward.map((e) => e.tag).join(", ")}); rebase onto ${resolvedBaseRef}.`,
          );
        }
        for (const entry of carryForward) {
          if (entry.when <= hashTrackedAfterWhen) {
            throw new Error(
              `Source ${label} legacy timestamp-ordered migration ${entry.tag} is missing from WORKTREE without repair coverage.`,
            );
          }
          if (ALLOW_BREAKING_RE.test(entry.sql)) {
            throw new Error(
              `Carry-forward migration ${entry.tag} from ${label} carries allow-breaking and cannot safely traverse ${normalizedBaseBranch}.`,
            );
          }
        }
        await ensureMainBaseline();
        await runMigrateFixture(mainFixture, dbUrlFor(upgDb));
        await withDb(dbUrlFor(upgDb), async (client) => {
          await assertHealthyLedgerAndIndexes(client, {
            label: `${label} -> WORKTREE -> ${mainRef}`,
            requiredTargetMeta: mainInfo.meta,
            hashTrackedAfterWhen,
            minMaxWhen: mainInfo.meta.maxWhen,
          });
          const actual = await dumpCatalog(client);
          assertCatalogsEqual(
            actual,
            freshMainSnapshot,
            `${label} -> WORKTREE -> ${mainRef}`,
          );
        });
      }
    }

    // Outgoing upgrades when PR targets release/X.Y
    if (baseReleaseLine) {
      await ensureMainBaseline();
      log(`  -> Replaying direct cross-track upgrade WORKTREE (${normalizedBaseBranch}) -> ${mainRef} on PostgreSQL 18...`);
      const directToMainDb = await cloneDbFromTemplate(
        "upg_wt_main",
        tmplWorktreeDb,
      );
      await runMigrateFixture(mainFixture, dbUrlFor(directToMainDb));
      const postMainNoop = await runMigrateFixture(
        mainFixture,
        dbUrlFor(directToMainDb),
      );
      assert.doesNotMatch(
        postMainNoop,
        /Staging \d+ out-of-order/,
        `Post-upgrade startup after WORKTREE -> ${mainRef} did not return to unstaged fast path`,
      );
      await withDb(dbUrlFor(directToMainDb), async (client) => {
        await assertHealthyLedgerAndIndexes(client, {
          label: `WORKTREE -> ${mainRef}`,
          requiredTargetMeta: mainInfo.meta,
          hashTrackedAfterWhen,
          minMaxWhen: mainInfo.meta.maxWhen,
        });
        const actual = await dumpCatalog(client);
        assertCatalogsEqual(
          actual,
          freshMainSnapshot,
          `WORKTREE (${normalizedBaseBranch}) -> ${mainRef}`,
        );
      });

      const newerStable = stableRefs.filter(
        (item) => compareLines(item.line, baseReleaseLine) > 0,
      );
      if (newerStable.length > 0) {
        const chainDesc = [
          `WORKTREE (${normalizedBaseBranch})`,
          ...newerStable.map((s) => s.ref),
          mainRef,
        ].join(" -> ");
        log(`  -> Replaying multi-hop cross-track upgrade ${chainDesc} on PostgreSQL 18...`);
        const multiHopDb = await cloneDbFromTemplate(
          "upg_wt_hop",
          tmplWorktreeDb,
        );
        for (const newer of newerStable) {
          const newerInfo = await getExtractedRef(newer.ref);
          const hopFixture = await createRunnableFixture({
            scratch,
            label: `hop_${newer.ref.replace(/[^a-zA-Z0-9]/g, "_")}`,
            backendDir,
            migrationsSourceDir: newerInfo.folder,
            useRawDrizzle: !newerInfo.hasStageScript,
          });
          await runMigrateFixture(hopFixture, dbUrlFor(multiHopDb));
        }
        await runMigrateFixture(mainFixture, dbUrlFor(multiHopDb));
        const postMultiHopNoop = await runMigrateFixture(
          mainFixture,
          dbUrlFor(multiHopDb),
        );
        assert.doesNotMatch(
          postMultiHopNoop,
          /Staging \d+ out-of-order/,
          `Post-upgrade startup after ${chainDesc} did not return to unstaged fast path`,
        );
        await withDb(dbUrlFor(multiHopDb), async (client) => {
          await assertHealthyLedgerAndIndexes(client, {
            label: chainDesc,
            requiredTargetMeta: mainInfo.meta,
            hashTrackedAfterWhen,
            minMaxWhen: mainInfo.meta.maxWhen,
          });
          const actual = await dumpCatalog(client);
          assertCatalogsEqual(actual, freshMainSnapshot, chainDesc);
        });
      }
    }

    // 4. Pre-merge backport simulation when PR targets main and carries backport target(s)
    if (normalizedBaseBranch === "main" && normalizedTargets.length > 0) {
      log(
        `[4/4] Simulating pre-merge SQL & schema backport onto [${normalizedTargets.join(", ")}] on PostgreSQL 18...`,
      );
      const simFolders = new Map();

      for (const targetBranch of normalizedTargets) {
        const plan = targetBackportPlans.get(targetBranch);
        const addedMigrations = plan?.addedMigrations ?? [];
        const targetLine = parseReleaseLine(targetBranch);
        const targetRef = `origin/${targetBranch}`;
        const targetInfo = await getExtractedRef(targetRef);

        const simDir = path.join(
          scratch,
          `sim_${targetBranch.replaceAll("/", "_")}`,
        );
        await cp(targetInfo.folder, simDir, { recursive: true });

        const simJournalPath = path.join(simDir, "meta/_journal.json");
        const simJournal = JSON.parse(await readFile(simJournalPath, "utf8"));
        const existingTargetHashes = new Set(
          targetInfo.meta.entries.map((e) => e.hash),
        );

        for (const added of addedMigrations) {
          if (existingTargetHashes.has(added.hash)) continue;
          const maxPriorWhen = simJournal.entries.reduce(
            (max, entry) => (entry.when > max ? entry.when : max),
            hashTrackedAfterWhen,
          );
          const nextIdx = simJournal.entries.length;
          const slug = added.tag.replace(/^\d+_/, "");
          const targetTag = `${String(nextIdx).padStart(4, "0")}_${slug}`;
          const compactWhen = maxPriorWhen + 1;

          await writeFile(path.join(simDir, `${targetTag}.sql`), added.sql);
          simJournal.entries.push({
            idx: nextIdx,
            version: added.version ?? simJournal.version ?? "7",
            when: compactWhen,
            tag: targetTag,
            breakpoints: added.breakpoints ?? true,
          });
        }
        await writeFile(
          simJournalPath,
          `${JSON.stringify(simJournal, null, 2)}\n`,
        );

        let simMeta = await loadFolderMetadata(simDir);
        assertNoDuplicateJournalHashes(
          `simulated ${targetBranch}`,
          simMeta,
        );

        // Project any `upgrade-repairs.json` delta from the PR / merge-group commit(s)
        // onto `targetBranch` using the same branch-local hash-to-tag remapping policy
        // as `backport-migration.mjs` (instead of overwriting with raw `main` tags).
        const baseRepairsExisted = existsSync(
          path.join(targetInfo.folder, "upgrade-repairs.json"),
        );
        let projectedRepairs = targetInfo.meta.repairs;
        let anySourceRepairsChanged = false;
        for (const step of plan?.repairsSteps ?? []) {
          const projected = projectUpgradeRepairsDelta({
            parentSourceRepairs: step.parentSourceRepairs,
            finalSourceRepairs: step.finalSourceRepairs,
            parentSourceEntries: step.parentSourceEntries,
            finalSourceEntries: step.finalSourceEntries,
            baseTargetRepairs: projectedRepairs,
            finalTargetEntries: simMeta.entries,
            contextLabel: `${step.label} simulated backport onto ${targetBranch}`,
          });
          if (projected.sourceChanged) {
            anySourceRepairsChanged = true;
            projectedRepairs = projected.repairs;
          }
        }
        if (anySourceRepairsChanged) {
          const simRepairsPath = path.join(simDir, "upgrade-repairs.json");
          if (
            !baseRepairsExisted &&
            Object.keys(projectedRepairs).length === 0
          ) {
            await rm(simRepairsPath, { force: true });
          } else {
            await writeFile(
              simRepairsPath,
              `${JSON.stringify(projectedRepairs, null, 2)}\n`,
            );
          }
          simMeta = await loadFolderMetadata(simDir);
        }
        assertValidRepairsManifest(`simulated ${targetBranch}`, simMeta);

        // Verify compact fork-gap ceiling against any newer active release/* branch
        for (const newer of stableRefs) {
          if (compareLines(newer.line, targetLine) <= 0) continue;
          const newerInfo = await getExtractedRef(newer.ref);
          const simHashes = new Set(simMeta.entries.map((e) => e.hash));
          const firstDivergent = newerInfo.meta.entries.find(
            (e) => !simHashes.has(e.hash) && e.when > hashTrackedAfterWhen,
          );
          if (firstDivergent && simMeta.maxWhen >= firstDivergent.when) {
            throw new Error(
              `Simulated backport timestamp on ${targetBranch} (${simMeta.maxWhen}) reaches or exceeds ` +
                `${newer.ref}'s first divergent migration ${firstDivergent.tag} (${firstDivergent.when}).`,
            );
          }
        }

        const simFixture = await createRunnableFixture({
          scratch,
          label: `sim_fixture_${targetBranch.replaceAll("/", "_")}`,
          backendDir,
          migrationsSourceDir: simDir,
        });
        simFolders.set(targetBranch, {
          targetRef,
          targetLine,
          targetInfo,
          simDir,
          simMeta,
          simFixture,
          plan,
        });
      }

      // Execute real PostgreSQL 18 backport application + cross-track upgrade convergence for every target
      const targetSet = new Set(normalizedTargets);
      for (const targetBranch of normalizedTargets) {
        const sim = simFolders.get(targetBranch);
        const addedMigrations = sim.plan.addedMigrations;
        log(
          `  -> Applying simulated backport (${addedMigrations.map((m) => m.tag).join(", ")}) onto ${sim.targetRef} on PostgreSQL 18...`,
        );
        const baseTargetTmpl = await getTemplateDbForRef(sim.targetRef);
        const appliedBpDb = await cloneDbFromTemplate(
          `bp_${targetBranch}`,
          baseTargetTmpl,
        );
        await runMigrateFixture(sim.simFixture, dbUrlFor(appliedBpDb));
        await withDb(dbUrlFor(appliedBpDb), async (client) => {
          await assertHealthyLedgerAndIndexes(client, {
            label: `${sim.targetRef} + backported SQL`,
            expectedCount: sim.simMeta.entries.length,
          });
        });

        // Direct upgrade: (targetBranch + backported SQL) -> WORKTREE (main + PR / combined merge_group)
        log(
          `  -> Verifying upgrade ${targetBranch} (+backport) -> WORKTREE (main+PR) on PostgreSQL 18...`,
        );
        const directMainDb = await cloneDbFromTemplate(
          `bp_to_main_${targetBranch}`,
          appliedBpDb,
        );
        await runMigrateFixture(worktreeFixture, dbUrlFor(directMainDb));
        const noopAfterDirect = await runMigrateFixture(
          worktreeFixture,
          dbUrlFor(directMainDb),
        );
        assert.doesNotMatch(
          noopAfterDirect,
          /Staging \d+ out-of-order/,
          `Post-upgrade startup after ${targetBranch} (+backport) -> WORKTREE did not return to fast path`,
        );
        await withDb(dbUrlFor(directMainDb), async (client) => {
          await assertHealthyLedgerAndIndexes(client, {
            label: `${targetBranch} (+backport) -> WORKTREE`,
            requiredTargetMeta: worktreeMeta,
            hashTrackedAfterWhen,
            minMaxWhen: worktreeMeta.maxWhen,
          });
          const actual = await dumpCatalog(client);
          assertCatalogsEqual(
            actual,
            worktreeSnapshot,
            `${targetBranch} (+backport) -> WORKTREE`,
          );
        });

        // Multi-hop upgrade through any newer stable lines -> WORKTREE (main + PR / combined merge_group)
        const newerLines = stableRefs.filter(
          (item) => compareLines(item.line, sim.targetLine) > 0,
        );
        if (newerLines.length > 0) {
          const hopNames = newerLines.map((n) =>
            targetSet.has(`release/${n.line[0]}.${n.line[1]}`)
              ? `release/${n.line[0]}.${n.line[1]} (+backport)`
              : n.ref,
          );
          const chainLabel = [
            `${targetBranch} (+backport)`,
            ...hopNames,
            "WORKTREE (main+PR)",
          ].join(" -> ");
          log(`  -> Verifying multi-hop upgrade ${chainLabel} on PostgreSQL 18...`);
          const hopDb = await cloneDbFromTemplate(
            `bp_hop_${targetBranch}`,
            appliedBpDb,
          );
          for (const newer of newerLines) {
            const branchName = `release/${newer.line[0]}.${newer.line[1]}`;
            if (simFolders.has(branchName)) {
              await runMigrateFixture(
                simFolders.get(branchName).simFixture,
                dbUrlFor(hopDb),
              );
            } else {
              const newerInfo = await getExtractedRef(newer.ref);
              const newerFixture = await createRunnableFixture({
                scratch,
                label: `sim_newer_${newer.ref.replace(/[^a-zA-Z0-9]/g, "_")}`,
                backendDir,
                migrationsSourceDir: newerInfo.folder,
                useRawDrizzle: !newerInfo.hasStageScript,
              });
              await runMigrateFixture(newerFixture, dbUrlFor(hopDb));
            }
          }
          await runMigrateFixture(worktreeFixture, dbUrlFor(hopDb));
          const noopAfterHop = await runMigrateFixture(
            worktreeFixture,
            dbUrlFor(hopDb),
          );
          assert.doesNotMatch(
            noopAfterHop,
            /Staging \d+ out-of-order/,
            `Post-upgrade startup after ${chainLabel} did not return to fast path`,
          );
          await withDb(dbUrlFor(hopDb), async (client) => {
            await assertHealthyLedgerAndIndexes(client, {
              label: chainLabel,
              requiredTargetMeta: worktreeMeta,
              hashTrackedAfterWhen,
              minMaxWhen: worktreeMeta.maxWhen,
            });
            const actual = await dumpCatalog(client);
            assertCatalogsEqual(actual, worktreeSnapshot, chainLabel);
          });
        }

        // Drizzle TypeScript schema & snapshot generation simulation on a disposable worktree
        if (sim.plan.schemaPatches.length > 0 && !skipSchemaDriftCheck) {
          const appliedBpCatalog = await withDb(dbUrlFor(appliedBpDb), (client) =>
            dumpCatalog(client),
          );
          await simulateDrizzleSchemaBackport({
            repoRoot,
            backendDir,
            migrationsRepoRel,
            sourceBaseRef: sim.plan.singleCommitParentRef ?? resolvedBaseRef,
            sourceHeadSnapshot: sim.plan.singleCommitFinalSnapshot ?? null,
            targetRef: sim.targetRef,
            targetBranch,
            targetBaseMigrationsFolder: sim.targetInfo.folder,
            targetBaseTemplateDb: baseTargetTmpl,
            appliedBackportCatalog: appliedBpCatalog,
            cloneDbFromTemplate,
            dbUrlFor,
            schemaPatches: sim.plan.schemaPatches,
            sharedPatches: sim.plan.sharedPatches,
            addedMigrations,
            hashTrackedAfterWhen,
            databaseUrl: serverDatabaseUrl,
            scratch,
            log,
          });
        }
      }
    } else {
      log("[4/4] No pre-merge backport target simulation requested.");
    }

    log("✅ All PostgreSQL 18 migration & backport checks passed.");
  } finally {
    for (const dbName of createdDatabases.reverse()) {
      try {
        await admin.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
      } catch {}
    }
    await admin.end();
    await rm(scratch, { recursive: true, force: true });
  }
}

// ===
// Internal helpers
// ===

const ALLOW_BREAKING_RE =
  /--[ \t]*drizzle-migration-linter:[ \t]*allow-breaking\b/i;

const DRIZZLE_KIT_SUBPROCESS_TIMEOUT_MS = 90_000;

const DRIZZLE_RESOLVE_PROMPT_RE = /created or renamed from another/g;
const ANSI_ESCAPE_RE = /\x1b\[[0-9;?]*[A-Za-z]/g;

/**
 * Runs `drizzle-kit generate`, answering every create-vs-rename prompt with its
 * default (first) choice, "create". Only for probes whose generated SQL is judged
 * by the final catalog it produces: create+drop and rename end in the same
 * catalog, so the choice cannot hide a wrong migration.
 *
 * Each prompt opens and closes its own readline, so keystrokes sent ahead of a
 * prompt are lost: answer one Enter per prompt seen on stdout.
 */
function runDrizzleGenerateResolvingAsCreate({ drizzleBin, args, cwd, env }) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [drizzleBin, "generate", ...args], {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let output = "";
    let answered = 0;
    let timedOut = false;
    const onOutput = (chunk) => {
      output += chunk;
      const prompts = (output.match(DRIZZLE_RESOLVE_PROMPT_RE) ?? []).length;
      for (; answered < prompts; answered += 1) {
        child.stdin.write("\r");
      }
    };
    child.stdout.setEncoding("utf8").on("data", onOutput);
    child.stderr.setEncoding("utf8").on("data", onOutput);
    // A dead child closes its stdin pipe; the exit status reports the failure.
    child.stdin.on("error", () => {});
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, DRIZZLE_KIT_SUBPROCESS_TIMEOUT_MS);
    child.on("close", (status) => {
      clearTimeout(timer);
      resolve({
        status,
        timedOut,
        answered,
        output: output.replace(ANSI_ESCAPE_RE, ""),
      });
    });
  });
}

const defaultBackendDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

function parseCliArgs(argv) {
  let baseBranch =
    process.env.ARCHESTRA_MIGRATION_BASE_REF ||
    process.env.BASE_BRANCH ||
    "main";
  let databaseUrl =
    process.env.ARCHESTRA_MIGRATION_TEST_DATABASE_URL ||
    process.env.ARCHESTRA_DATABASE_URL ||
    process.env.DATABASE_URL ||
    null;
  let backportTargetsRaw = process.env.ARCHESTRA_BACKPORT_TARGETS || "";
  let backportCommitsJsonRaw =
    process.env.ARCHESTRA_BACKPORT_COMMITS_JSON || "";
  let skipSchemaDriftCheck = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--base-branch" && argv[i + 1]) {
      baseBranch = argv[++i];
    } else if (arg.startsWith("--base-branch=")) {
      baseBranch = arg.slice("--base-branch=".length);
    } else if (arg === "--database-url" && argv[i + 1]) {
      databaseUrl = argv[++i];
    } else if (arg.startsWith("--database-url=")) {
      databaseUrl = arg.slice("--database-url=".length);
    } else if (arg === "--backport-targets" && argv[i + 1] !== undefined) {
      backportTargetsRaw = argv[++i];
    } else if (arg.startsWith("--backport-targets=")) {
      backportTargetsRaw = arg.slice("--backport-targets=".length);
    } else if (arg === "--backport-commits-json" && argv[i + 1] !== undefined) {
      backportCommitsJsonRaw = argv[++i];
    } else if (arg.startsWith("--backport-commits-json=")) {
      backportCommitsJsonRaw = arg.slice("--backport-commits-json=".length);
    } else if (arg === "--skip-schema-drift-check") {
      skipSchemaDriftCheck = true;
    } else if (arg === "--help" || arg === "-h") {
      process.stdout.write(
        "Usage: node ./scripts/verify-pr-migration-backport.mjs " +
          "[--base-branch <main|release/X.Y>] [--database-url <url>] " +
          "[--backport-targets <release/1.4,release/1.5>] " +
          "[--backport-commits-json '{\"release/1.5\":[\"<sha>\"]}'] " +
          "[--skip-schema-drift-check]\n",
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  const backportTargets = backportTargetsRaw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const backportCommitsByTarget = backportCommitsJsonRaw.trim()
    ? JSON.parse(backportCommitsJsonRaw)
    : null;

  return {
    baseBranch,
    serverDatabaseUrl: databaseUrl,
    backportTargets,
    backportCommitsByTarget,
    skipSchemaDriftCheck,
  };
}

function normalizeBackportCommitsByTarget(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }
  const out = {};
  for (const [key, value] of Object.entries(raw)) {
    const target = String(key).trim().replace(/^refs\/heads\//, "");
    if (!target || !Array.isArray(value)) continue;
    const commits = value.map((c) => String(c).trim()).filter(Boolean);
    if (commits.length > 0) {
      out[target] = commits;
    }
  }
  return out;
}

function verifyDrizzleSchemaIntegrity({
  backendDir,
  repoRoot,
  migrationsRepoRel,
  databaseUrl,
}) {
  const drizzleBin = path.join(
    backendDir,
    "node_modules",
    "drizzle-kit",
    "bin.cjs",
  );
  const env = {
    ...process.env,
    ARCHESTRA_DATABASE_URL: databaseUrl,
  };

  const beforeStatus = git(
    ["status", "--porcelain", "--untracked-files=all", "--", migrationsRepoRel],
    repoRoot,
  );

  const checkRes = spawnSync(process.execPath, [drizzleBin, "check"], {
    cwd: backendDir,
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: DRIZZLE_KIT_SUBPROCESS_TIMEOUT_MS,
  });
  if (checkRes.status !== 0 || checkRes.error?.code === "ETIMEDOUT") {
    throw new Error(
      `drizzle-kit check failed (exit ${checkRes.status ?? checkRes.error?.code ?? "unknown"}):\n${checkRes.stdout ?? ""}${checkRes.stderr ?? ""}`,
    );
  }

  const genRes = spawnSync(process.execPath, [drizzleBin, "generate"], {
    cwd: backendDir,
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: DRIZZLE_KIT_SUBPROCESS_TIMEOUT_MS,
  });
  const combinedOut = `${genRes.stdout ?? ""}${genRes.stderr ?? ""}`;
  if (genRes.error?.code === "ETIMEDOUT") {
    throw new Error(
      `drizzle-kit generate timed out (likely waiting on an interactive rename/table prompt — uncommitted schema drift exists):\n${combinedOut}`,
    );
  }
  if (genRes.status !== 0) {
    throw new Error(
      `drizzle-kit generate failed (exit ${genRes.status ?? "unknown"}):\n${combinedOut}`,
    );
  }
  if (/❯|Is .* (?:table|column|enum) created or renamed/i.test(combinedOut)) {
    throw new Error(
      `Interactive Drizzle prompt detected — uncommitted database schema drift exists:\n${combinedOut}`,
    );
  }

  const afterStatus = git(
    ["status", "--porcelain", "--untracked-files=all", "--", migrationsRepoRel],
    repoRoot,
  );
  if (afterStatus !== beforeStatus) {
    throw new Error(
      `TypeScript database schemas have uncommitted drift relative to meta/*_snapshot.json:\n${afterStatus}\n${combinedOut}`,
    );
  }
}

async function simulateDrizzleSchemaBackport({
  repoRoot,
  backendDir,
  migrationsRepoRel,
  sourceBaseRef,
  sourceHeadSnapshot,
  targetRef,
  targetBranch,
  targetBaseMigrationsFolder,
  targetBaseTemplateDb,
  appliedBackportCatalog,
  cloneDbFromTemplate,
  dbUrlFor,
  schemaPatches,
  sharedPatches = [],
  addedMigrations,
  hashTrackedAfterWhen,
  databaseUrl,
  scratch,
  log,
}) {
  const wtDir = path.join(
    scratch,
    `wt_schema_${targetBranch.replaceAll("/", "_")}`,
  );
  const drizzleBin = path.join(
    backendDir,
    "node_modules",
    "drizzle-kit",
    "bin.cjs",
  );
  git(["worktree", "add", "--detach", wtDir, targetRef], repoRoot);
  try {
    // Check whether the PR's TypeScript schema diff(s) apply cleanly onto targetRef.
    const pendingPatches = schemaPatches.filter((p) => p.trim().length > 0);
    if (pendingPatches.length === 0) return;

    log(
      `  -> Simulating Drizzle TypeScript schema + snapshot regeneration on ${targetRef}...`,
    );
    for (const patch of pendingPatches) {
      const checkApply = spawnSync("git", ["apply", "--check", "-"], {
        cwd: wtDir,
        input: patch,
        encoding: "utf8",
      });
      if (checkApply.status !== 0) {
        log(
          `  -> Note: TypeScript schema patch has a git text conflict on ${targetRef} ` +
            "(Backport Fixer will resolve and run drizzle-kit check on the backport PR); " +
            "SQL DDL and PostgreSQL 18 cross-track schema convergence verified cleanly.",
        );
        return;
      }
      execFileSync("git", ["apply", "-"], {
        cwd: wtDir,
        input: patch,
        encoding: "utf8",
      });
    }

    // Also opportunistically apply platform/shared diff(s) if present and clean, so
    // any newly exported shared enum/constant referenced by schemas/*.ts resolves.
    for (const sharedPatch of sharedPatches) {
      if (!sharedPatch || sharedPatch.trim().length === 0) continue;
      const sharedCheck = spawnSync("git", ["apply", "--check", "-"], {
        cwd: wtDir,
        input: sharedPatch,
        encoding: "utf8",
      });
      if (sharedCheck.status === 0) {
        execFileSync("git", ["apply", "-"], {
          cwd: wtDir,
          input: sharedPatch,
          encoding: "utf8",
        });
      }
    }

    // Wire node_modules in the temp worktree while keeping @archestra/shared
    // pointed at the temp worktree's own platform/shared directory.
    const wtPlatform = path.join(wtDir, "platform");
    const wtBackend = path.join(wtPlatform, "backend");
    const mainPlatformNodeModules = path.resolve(backendDir, "../node_modules");
    if (!existsSync(path.join(wtPlatform, "node_modules"))) {
      await symlink(
        mainPlatformNodeModules,
        path.join(wtPlatform, "node_modules"),
        "dir",
      );
    }

    const wtBackendNodeModules = path.join(wtBackend, "node_modules");
    if (!existsSync(wtBackendNodeModules)) {
      await mkdir(path.join(wtBackendNodeModules, "@archestra"), {
        recursive: true,
      });
      for (const entry of readdirSync(path.join(backendDir, "node_modules"))) {
        if (entry === "@archestra") continue;
        await symlink(
          path.join(backendDir, "node_modules", entry),
          path.join(wtBackendNodeModules, entry),
        );
      }
      const wtShared = path.join(wtPlatform, "shared");
      if (existsSync(wtShared)) {
        await symlink(
          wtShared,
          path.join(wtBackendNodeModules, "@archestra", "shared"),
          "dir",
        );
      }
    }

    const wtMigrationsDir = path.join(wtBackend, "src/database/migrations");
    const baseTargetJournal = JSON.parse(
      readFileSync(path.join(wtMigrationsDir, "meta/_journal.json"), "utf8"),
    );
    const baseTargetSnapshot = readLatestLocalSnapshot(
      wtMigrationsDir,
      baseTargetJournal,
    );
    const env = {
      ...process.env,
      ARCHESTRA_DATABASE_URL: databaseUrl,
    };

    for (const source of addedMigrations) {
      const before = JSON.parse(
        readFileSync(path.join(wtMigrationsDir, "meta/_journal.json"), "utf8"),
      );
      const slug = source.tag.replace(/^\d+_/, "");
      let gen = spawnSync(
        process.execPath,
        [drizzleBin, "generate", `--name=${slug}`],
        {
          cwd: wtBackend,
          env,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
          timeout: DRIZZLE_KIT_SUBPROCESS_TIMEOUT_MS,
        },
      );
      if (
        gen.status !== 0 ||
        gen.error?.code === "ETIMEDOUT" ||
        /❯|created or renamed/i.test(`${gen.stdout}${gen.stderr}`)
      ) {
        throw new Error(
          `Simulated drizzle-kit generate on ${targetRef} failed or hit interactive prompt for ${source.tag}:\n${gen.stdout ?? ""}${gen.stderr ?? ""}`,
        );
      }

      let after = JSON.parse(
        readFileSync(path.join(wtMigrationsDir, "meta/_journal.json"), "utf8"),
      );
      if (after.entries.length === before.entries.length) {
        gen = spawnSync(
          process.execPath,
          [drizzleBin, "generate", "--custom", `--name=${slug}`],
          {
            cwd: wtBackend,
            env,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
            timeout: DRIZZLE_KIT_SUBPROCESS_TIMEOUT_MS,
          },
        );
        if (gen.status !== 0 || gen.error?.code === "ETIMEDOUT") {
          throw new Error(
            `Simulated drizzle-kit generate --custom on ${targetRef} failed for ${source.tag}:\n${gen.stdout ?? ""}${gen.stderr ?? ""}`,
          );
        }
        after = JSON.parse(
          readFileSync(path.join(wtMigrationsDir, "meta/_journal.json"), "utf8"),
        );
      }

      if (after.entries.length !== before.entries.length + 1) {
        throw new Error(
          `Expected exactly 1 generated migration on ${targetRef} for ${source.tag}, got ${after.entries.length - before.entries.length}.`,
        );
      }

      const maxPriorWhen = before.entries.reduce(
        (max, e) => (e.when > max ? e.when : max),
        hashTrackedAfterWhen,
      );
      const createdEntry = after.entries[after.entries.length - 1];
      createdEntry.when = maxPriorWhen + 1;
      await writeFile(
        path.join(wtMigrationsDir, "meta/_journal.json"),
        `${JSON.stringify(after, null, 2)}\n`,
      );
      await writeFile(
        path.join(wtMigrationsDir, `${createdEntry.tag}.sql`),
        source.sql,
      );
    }

    if (sourceBaseRef && sourceHeadSnapshot) {
      const parentSourceSnapshot = readLatestSnapshotFromGitRef({
        repoRoot,
        migrationsRepoRel,
        ref: sourceBaseRef,
      });
      const finalTargetJournal = JSON.parse(
        readFileSync(path.join(wtMigrationsDir, "meta/_journal.json"), "utf8"),
      );
      const finalTargetSnapshot = readLatestLocalSnapshot(
        wtMigrationsDir,
        finalTargetJournal,
      );
      assertSnapshotDeltaMatchesSource({
        parentSourceSnapshot,
        finalSourceSnapshot: sourceHeadSnapshot,
        baseTargetSnapshot,
        finalTargetSnapshot,
        contextLabel: `simulated backport onto ${targetRef}`,
      });
    }

    const checkSim = spawnSync(process.execPath, [drizzleBin, "check"], {
      cwd: wtBackend,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: DRIZZLE_KIT_SUBPROCESS_TIMEOUT_MS,
    });
    if (checkSim.status !== 0 || checkSim.error?.code === "ETIMEDOUT") {
      throw new Error(
        `Simulated drizzle-kit check failed after backporting onto ${targetRef}:\n${checkSim.stdout ?? ""}${checkSim.stderr ?? ""}`,
      );
    }

    const countBeforeDrift = JSON.parse(
      readFileSync(path.join(wtMigrationsDir, "meta/_journal.json"), "utf8"),
    ).entries.length;
    const driftRes = spawnSync(process.execPath, [drizzleBin, "generate"], {
      cwd: wtBackend,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: DRIZZLE_KIT_SUBPROCESS_TIMEOUT_MS,
    });
    const driftOut = `${driftRes.stdout ?? ""}${driftRes.stderr ?? ""}`;
    if (
      driftRes.status !== 0 ||
      driftRes.error?.code === "ETIMEDOUT" ||
      /❯|created or renamed/i.test(driftOut)
    ) {
      throw new Error(
        `Simulated schema drift check failed after backporting onto ${targetRef}:\n${driftOut}`,
      );
    }
    const countAfterDrift = JSON.parse(
      readFileSync(path.join(wtMigrationsDir, "meta/_journal.json"), "utf8"),
    ).entries.length;
    if (countAfterDrift !== countBeforeDrift) {
      throw new Error(
        `Backporting TypeScript schema changes onto ${targetRef} left ${countAfterDrift - countBeforeDrift} unexpected migration(s) of drift not covered by the PR's SQL migration(s).`,
      );
    }

    await verifyTsSchemaDeltaMatchesMigratedDb({
      repoRoot,
      backendDir: wtBackend,
      migrationsRepoRel,
      baseRef: targetRef,
      baseMigrationsFolder: targetBaseMigrationsFolder,
      baseJournal: baseTargetJournal,
      schemasSourceDir: path.join(wtBackend, "src/database/schemas"),
      baseTemplateDb: targetBaseTemplateDb,
      actualCatalog: appliedBackportCatalog,
      cloneDbFromTemplate,
      dbUrlFor,
      scratch,
      contextLabel: `simulated ${targetBranch} TypeScript schemas vs copied SQL`,
    });
  } finally {
    try {
      git(["worktree", "remove", "--force", wtDir], repoRoot);
    } catch {
      await rm(wtDir, { recursive: true, force: true });
      try {
        git(["worktree", "prune"], repoRoot);
      } catch {}
    }
  }
}

function readLatestLocalSnapshot(migrationsDir, journal) {
  if (!journal?.entries?.length) return {};
  const lastTag = journal.entries[journal.entries.length - 1].tag;
  const prefix = lastTag.split("_", 1)[0];
  const snapPath = path.join(migrationsDir, "meta", `${prefix}_snapshot.json`);
  if (!existsSync(snapPath)) return {};
  return JSON.parse(readFileSync(snapPath, "utf8"));
}

function readLatestSnapshotFromGitRef({ repoRoot, migrationsRepoRel, ref }) {
  const journalRaw = git(
    ["show", `${ref}:${migrationsRepoRel}/meta/_journal.json`],
    repoRoot,
  );
  const journal = JSON.parse(journalRaw);
  if (!journal?.entries?.length) return {};
  const lastTag = journal.entries[journal.entries.length - 1].tag;
  const prefix = lastTag.split("_", 1)[0];
  const snapRaw = git(
    ["show", `${ref}:${migrationsRepoRel}/meta/${prefix}_snapshot.json`],
    repoRoot,
  );
  return JSON.parse(snapRaw);
}

async function verifyTsSchemaDeltaMatchesMigratedDb({
  repoRoot,
  backendDir,
  migrationsRepoRel,
  baseRef,
  baseMigrationsFolder,
  baseJournal,
  schemasSourceDir,
  baseTemplateDb,
  actualCatalog,
  cloneDbFromTemplate,
  dbUrlFor,
  scratch,
  contextLabel,
}) {
  const probeRoot = await mkdtemp(path.join(scratch, "ts_delta_probe_"));
  const probeBackend = path.join(probeRoot, "platform/backend");
  const probeMigrations = path.join(probeBackend, "src/database/migrations");
  await mkdir(path.join(probeBackend, "src/database"), { recursive: true });
  await cp(baseMigrationsFolder, probeMigrations, { recursive: true });

  // Materialize only the latest base snapshot needed by `drizzle-kit generate`.
  if (baseJournal?.entries?.length) {
    const lastTag = baseJournal.entries[baseJournal.entries.length - 1].tag;
    const prefix = lastTag.split("_", 1)[0];
    const snapRel = `${migrationsRepoRel}/meta/${prefix}_snapshot.json`;
    if (gitRefHasPath(repoRoot, baseRef, snapRel)) {
      const snapBytes = execFileSync("git", ["show", `${baseRef}:${snapRel}`], {
        cwd: repoRoot,
        maxBuffer: 64 * 1024 * 1024,
      });
      await writeFile(
        path.join(probeMigrations, "meta", `${prefix}_snapshot.json`),
        snapBytes,
      );
    }
  }

  await cp(schemasSourceDir, path.join(probeBackend, "src/database/schemas"), {
    recursive: true,
  });
  await symlink(
    path.join(defaultBackendDir, "scripts"),
    path.join(probeBackend, "scripts"),
    "dir",
  );
  await symlink(
    path.join(backendDir, "node_modules"),
    path.join(probeBackend, "node_modules"),
    "dir",
  );
  await symlink(
    path.resolve(backendDir, "../node_modules"),
    path.join(probeRoot, "platform/node_modules"),
    "dir",
  );
  await writeFile(
    path.join(probeBackend, "package.json"),
    '{"type":"module"}\n',
  );
  await copyFile(
    path.join(backendDir, "drizzle.config.ts"),
    path.join(probeBackend, "drizzle.config.ts"),
  );

  const drizzleBin = path.join(
    backendDir,
    "node_modules",
    "drizzle-kit",
    "bin.cjs",
  );
  const beforeCount = baseJournal?.entries?.length ?? 0;
  const maxBaseWhen = (baseJournal?.entries ?? []).reduce(
    (max, entry) => (entry.when > max ? entry.when : max),
    HASH_TRACKED_MIGRATIONS_AFTER_WHEN,
  );
  const tsExpectedDb = await cloneDbFromTemplate(
    "ts_expected",
    baseTemplateDb,
  );
  // A PR that drops some tables and creates others makes drizzle-kit ask whether
  // each new table is a rename. This probe only needs the expected final catalog,
  // which is then compared with what the PR's real SQL produces, so "create" is safe.
  const genRes = await runDrizzleGenerateResolvingAsCreate({
    drizzleBin,
    args: ["--name=ts_expected_delta"],
    cwd: probeBackend,
    env: {
      ...process.env,
      ARCHESTRA_DATABASE_URL: dbUrlFor(tsExpectedDb),
    },
  });
  if (
    genRes.status !== 0 ||
    genRes.timedOut ||
    /will be renamed/.test(genRes.output)
  ) {
    throw new Error(
      `Failed to generate TypeScript schema delta for PostgreSQL verification (${contextLabel}):\n${genRes.output}`,
    );
  }

  const afterJournalPath = path.join(probeMigrations, "meta/_journal.json");
  const afterJournal = JSON.parse(await readFile(afterJournalPath, "utf8"));
  if (genRes.answered > 0 && afterJournal.entries.length === beforeCount) {
    throw new Error(
      `drizzle-kit answered ${genRes.answered} create-or-rename prompt(s) but generated no TypeScript schema delta (${contextLabel}):\n${genRes.output}`,
    );
  }
  const catalogContext =
    genRes.answered > 0
      ? `${contextLabel}; ${genRes.answered} create-or-rename prompt(s) resolved as create`
      : contextLabel;
  if (afterJournal.entries.length > beforeCount) {
    let nextWhen = maxBaseWhen + 1;
    for (let idx = beforeCount; idx < afterJournal.entries.length; idx += 1) {
      if (afterJournal.entries[idx].when <= maxBaseWhen) {
        afterJournal.entries[idx].when = nextWhen;
        nextWhen += 1;
      }
    }
    await writeFile(
      afterJournalPath,
      `${JSON.stringify(afterJournal, null, 2)}\n`,
    );
    const probeFixture = await createRunnableFixture({
      scratch: probeRoot,
      label: "probe_exec",
      backendDir: defaultBackendDir,
      migrationsSourceDir: probeMigrations,
    });
    await runMigrateFixture(probeFixture, dbUrlFor(tsExpectedDb));
  }

  const baseCatalog = await withDb(dbUrlFor(baseTemplateDb), (client) =>
    dumpCatalog(client),
  );
  const tsCatalog = await withDb(dbUrlFor(tsExpectedDb), (client) =>
    dumpCatalog(client),
  );

  // 1. Every table & column delta in TypeScript schemas MUST match the actual migrated DB 1-for-1.
  const tableKey = (row) => row.table_name;
  const colKey = (row) => `${row.table_name}.${row.column_name}`;
  assertCatalogDeltaMatches({
    surface: "tables",
    baseRows: baseCatalog.tables,
    tsRows: tsCatalog.tables,
    actualRows: actualCatalog.tables,
    keyFn: tableKey,
    exactBidirectional: true,
    contextLabel: catalogContext,
  });
  assertCatalogDeltaMatches({
    surface: "columns",
    baseRows: baseCatalog.columns,
    tsRows: tsCatalog.columns,
    actualRows: actualCatalog.columns,
    keyFn: colKey,
    exactBidirectional: true,
    contextLabel: catalogContext,
  });

  // 2. Every enum value, sequence, constraint, and index added/modified by TypeScript schemas
  //    MUST exist in the actual migrated DB (while allowing custom SQL migrations to add
  //    extra custom SQL-only constraints, expression/partial indexes, functions, triggers, or views).
  assertCatalogDeltaMatches({
    surface: "enums",
    baseRows: baseCatalog.enums,
    tsRows: tsCatalog.enums,
    actualRows: actualCatalog.enums,
    keyFn: (r) => `${r.typname}:${r.enumlabel}`,
    exactBidirectional: false,
    contextLabel: catalogContext,
  });
  assertCatalogDeltaMatches({
    surface: "sequences",
    baseRows: baseCatalog.sequences,
    tsRows: tsCatalog.sequences,
    actualRows: actualCatalog.sequences,
    keyFn: (r) => r.sequencename,
    exactBidirectional: false,
    contextLabel: catalogContext,
  });
  assertCatalogDeltaMatches({
    surface: "constraints",
    baseRows: baseCatalog.constraints,
    tsRows: tsCatalog.constraints,
    actualRows: actualCatalog.constraints,
    keyFn: (r) => `${r.table_name}:${r.contype}:${r.def}`,
    normalizeFn: (r) =>
      JSON.stringify({
        table_name: r.table_name,
        contype: r.contype,
        convalidated: r.convalidated,
        def: r.def,
      }),
    exactBidirectional: false,
    contextLabel: catalogContext,
  });
  assertCatalogDeltaMatches({
    surface: "indexes",
    baseRows: baseCatalog.indexes,
    tsRows: tsCatalog.indexes,
    actualRows: actualCatalog.indexes,
    keyFn: (r) => `${r.tablename}:${r.indexname}`,
    exactBidirectional: false,
    contextLabel: catalogContext,
  });
}

function assertCatalogDeltaMatches({
  surface,
  baseRows,
  tsRows,
  actualRows,
  keyFn,
  normalizeFn = (r) => JSON.stringify(r),
  exactBidirectional,
  contextLabel,
}) {
  const toMap = (rows) => {
    const m = new Map();
    for (const row of rows) {
      m.set(keyFn(row), normalizeFn(row));
    }
    return m;
  };
  const baseMap = toMap(baseRows);
  const tsMap = toMap(tsRows);
  const actualMap = toMap(actualRows);

  for (const [key, tsVal] of tsMap.entries()) {
    if (baseMap.get(key) === tsVal) continue;
    const actualVal = actualMap.get(key);
    if (actualVal !== tsVal) {
      throw new Error(
        `TypeScript schema / Drizzle snapshot mismatch with migrated PostgreSQL 18 '${surface}' (${contextLabel}): ` +
          `'${key}' expected ${tsVal} from src/database/schemas/, got ${actualVal ?? "MISSING"} after running SQL migrations.`,
      );
    }
  }

  if (exactBidirectional) {
    for (const [key, baseVal] of baseMap.entries()) {
      if (!tsMap.has(key) && actualMap.has(key) && actualMap.get(key) === baseVal) {
        throw new Error(
          `TypeScript schema / Drizzle snapshot mismatch with migrated PostgreSQL 18 '${surface}' (${contextLabel}): ` +
            `'${key}' was removed from src/database/schemas/, but still exists in PostgreSQL after running SQL migrations.`,
        );
      }
    }
    for (const [key, actualVal] of actualMap.entries()) {
      if (baseMap.get(key) === actualVal) continue;
      const tsVal = tsMap.get(key);
      if (tsVal !== actualVal) {
        throw new Error(
          `TypeScript schema / Drizzle snapshot mismatch with migrated PostgreSQL 18 '${surface}' (${contextLabel}): ` +
            `SQL migrations created/modified '${key}' (${actualVal}), which does not match src/database/schemas/ (${tsVal ?? "MISSING"}).`,
        );
      }
    }
  }
}

function assertBaseMigrationsUnmodified({ baseRef, baseMeta, worktreeMeta }) {
  const worktreeByTag = new Map(
    worktreeMeta.entries.map((entry) => [entry.tag, entry]),
  );

  for (const baseEntry of baseMeta.entries) {
    const wtEntry = worktreeByTag.get(baseEntry.tag);
    if (!wtEntry) {
      throw new Error(
        `Existing migration '${baseEntry.tag}' from ${baseRef} was deleted or renamed; already-landed migrations are immutable.`,
      );
    }
    if (wtEntry.hash !== baseEntry.hash) {
      throw new Error(
        `Existing migration '${baseEntry.tag}' SQL was modified in-place relative to ${baseRef}; already-landed migrations must not be altered.`,
      );
    }
    if (wtEntry.when !== baseEntry.when || wtEntry.idx !== baseEntry.idx) {
      throw new Error(
        `Existing migration '${baseEntry.tag}' journal metadata (idx/when) was modified in-place relative to ${baseRef} (${baseEntry.idx}@${baseEntry.when} -> ${wtEntry.idx}@${wtEntry.when}); already-landed migrations are immutable.`,
      );
    }
  }
}

function inspectAddedMainMigrations({
  baseRef = "origin/main",
  baseMeta,
  worktreeMeta,
  hashTrackedAfterWhen,
}) {
  assertBaseMigrationsUnmodified({
    baseRef,
    baseMeta,
    worktreeMeta,
  });

  const baseHashes = new Set(baseMeta.entries.map((e) => e.hash));
  const added = worktreeMeta.entries.filter((e) => !baseHashes.has(e.hash));

  for (const entry of added) {
    if (entry.when <= hashTrackedAfterWhen) {
      throw new Error(
        `Added migration '${entry.tag}' has timestamp ${entry.when} <= hash-tracking cutoff (${hashTrackedAfterWhen}); backported migrations must be newer than the v1.3.81 cutoff.`,
      );
    }
    if (ALLOW_BREAKING_RE.test(entry.sql)) {
      throw new Error(
        `Added migration '${entry.tag}' carries '-- drizzle-migration-linter: allow-breaking' and cannot be backported to a stable release branch.`,
      );
    }
  }

  return added;
}

function getCommitPathDiffPatch({ repoRoot, fromRef, toRef, pathRel }) {
  return execFileSync(
    "git",
    ["diff", "--binary", fromRef, toRef, "--", pathRel],
    {
      cwd: repoRoot,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    },
  );
}

function getSchemaDiffPatch({ repoRoot, baseRef, schemasRel }) {
  let diffBase = baseRef;
  try {
    const mb = git(["merge-base", baseRef, "HEAD"], repoRoot);
    if (mb) diffBase = mb;
  } catch {
    // Shallow clone without common ancestor: on GitHub `pull_request` checkouts
    // (`refs/pull/<N>/merge`), `HEAD^1` is the exact base commit merged with `HEAD^2`.
    if (gitHasRef(repoRoot, "HEAD^2")) {
      diffBase = git(["rev-parse", "HEAD^1"], repoRoot);
    }
  }
  return execFileSync("git", ["diff", "--binary", diffBase, "--", schemasRel], {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
}

async function createRunnableFixture({
  scratch,
  label,
  backendDir,
  migrationsSourceDir,
  useRawDrizzle = false,
}) {
  const root = path.join(scratch, "fixtures", label);
  const directory = path.join(root, "platform/backend");
  const scripts = path.join(directory, "scripts");
  const migrations = path.join(directory, "src/database/migrations");
  await mkdir(scripts, { recursive: true });
  await cp(migrationsSourceDir, migrations, { recursive: true });

  for (const file of [
    "migrate-with-lock.mjs",
    "concurrent-index-leftovers.mjs",
    "rds-iam.mjs",
    "spinner-free-output.mjs",
    "stage-pending-migrations.mjs",
  ]) {
    await copyFile(
      path.join(backendDir, "scripts", file),
      path.join(scripts, file),
    );
  }

  await symlink(
    path.join(backendDir, "node_modules"),
    path.join(directory, "node_modules"),
    "dir",
  );
  await symlink(
    path.resolve(backendDir, "../node_modules"),
    path.join(root, "platform/node_modules"),
    "dir",
  );
  await writeFile(path.join(directory, "package.json"), '{"type":"module"}\n');
  await copyFile(
    path.join(backendDir, "drizzle.config.ts"),
    path.join(directory, "drizzle.config.ts"),
  );

  return { directory, useRawDrizzle };
}

function runMigrateFixture(fixture, databaseUrl) {
  return new Promise((resolve, reject) => {
    const args = fixture.useRawDrizzle
      ? ["node_modules/drizzle-kit/bin.cjs", "migrate"]
      : ["scripts/migrate-with-lock.mjs"];
    const child = spawn(process.execPath, args, {
      cwd: fixture.directory,
      env: {
        ...process.env,
        ARCHESTRA_DATABASE_URL: databaseUrl,
        PGOPTIONS: "-c lock_timeout=5s",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (chunk) => {
      output += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      output += chunk.toString();
    });
    child.on("error", reject);
    child.on("exit", (code, signal) => {
      if (code === 0) {
        resolve(output);
      } else {
        reject(
          new Error(
            `Migration command (${args.join(" ")}) failed (${signal ?? `exit ${code}`}):\n${output}`,
          ),
        );
      }
    });
  });
}

async function extractMigrationsFromRef({
  repoRoot,
  ref,
  migrationsRepoRel,
  destRoot,
}) {
  await mkdir(destRoot, { recursive: true });
  const files = git(
    ["ls-tree", "-r", "--name-only", ref, "--", migrationsRepoRel],
    repoRoot,
  )
    .split("\n")
    .filter(
      (name) =>
        name.endsWith(".sql") ||
        name.endsWith("_journal.json") ||
        name.endsWith("upgrade-repairs.json"),
    );
  if (files.length === 0) {
    throw new Error(`No migration files found in ref '${ref}' under ${migrationsRepoRel}`);
  }
  const archive = execFileSync("git", ["archive", ref, "--", ...files], {
    cwd: repoRoot,
    maxBuffer: 512 * 1024 * 1024,
  });
  const tarPath = path.join(destRoot, "migrations.tar");
  await writeFile(tarPath, archive);
  execFileSync("tar", ["-xf", tarPath, "-C", destRoot]);
  await rm(tarPath);
  return path.join(destRoot, migrationsRepoRel);
}

async function loadFolderMetadata(folder) {
  const journal = JSON.parse(
    await readFile(path.join(folder, "meta/_journal.json"), "utf8"),
  );
  const entries = await Promise.all(
    journal.entries.map(async (entry) => {
      const sql = await readFile(path.join(folder, `${entry.tag}.sql`), "utf8");
      return {
        ...entry,
        sql,
        hash: createHash("sha256").update(sql).digest("hex"),
      };
    }),
  );
  const repairsPath = path.join(folder, "upgrade-repairs.json");
  const repairs = existsSync(repairsPath)
    ? JSON.parse(await readFile(repairsPath, "utf8"))
    : {};
  const maxWhen = entries.reduce((m, e) => (e.when > m ? e.when : m), -1);
  const fingerprint = createHash("sha256")
    .update(
      `${entries.map((e) => `${e.tag}:${e.when}:${e.hash}`).join("\n")}\n--repairs--\n${JSON.stringify(repairs)}`,
    )
    .digest("hex");
  return { journal, entries, repairs, maxWhen, fingerprint };
}

function assertValidRepairsManifest(label, meta) {
  const repairs = meta.repairs ?? {};
  if (!repairs || typeof repairs !== "object" || Array.isArray(repairs)) {
    throw new Error(`${label} upgrade-repairs.json must be a JSON object.`);
  }
  const byTag = new Map(meta.entries.map((entry) => [entry.tag, entry]));
  for (const [repairTag, replacements] of Object.entries(repairs)) {
    const repairEntry = byTag.get(repairTag);
    if (!repairEntry) {
      throw new Error(
        `${label} upgrade-repairs.json references unknown repair migration '${repairTag}'.`,
      );
    }
    if (
      !replacements ||
      typeof replacements !== "object" ||
      Array.isArray(replacements)
    ) {
      throw new Error(
        `${label} upgrade-repairs.json entry '${repairTag}' must map covered tags to SHA-256 hashes.`,
      );
    }
    for (const [coveredTag, expectedHash] of Object.entries(replacements)) {
      const coveredEntry = byTag.get(coveredTag);
      if (!coveredEntry || coveredEntry.hash !== expectedHash) {
        throw new Error(
          `${label} upgrade-repairs.json '${repairTag}' coverage for '${coveredTag}' does not match its SQL SHA-256 hash.`,
        );
      }
      if (repairEntry.when <= coveredEntry.when) {
        throw new Error(
          `${label} upgrade-repairs.json '${repairTag}' (${repairEntry.when}) must be newer than '${coveredTag}' (${coveredEntry.when}).`,
        );
      }
    }
  }
}

function assertNoDuplicateJournalHashes(label, meta) {
  const seen = new Map();
  for (const entry of meta.entries) {
    const prev = seen.get(entry.hash);
    if (prev) {
      throw new Error(
        `${label} journal contains duplicate SQL SHA-256 hash between '${prev}' and '${entry.tag}'.`,
      );
    }
    seen.set(entry.hash, entry.tag);
  }
}

function satisfiedHashes(meta) {
  const set = new Set(meta.entries.map((e) => e.hash));
  const byTag = new Map(meta.entries.map((e) => [e.tag, e]));
  for (const [repairTag, covered] of Object.entries(meta.repairs ?? {})) {
    if (!byTag.has(repairTag)) continue;
    for (const [coveredTag, expectedHash] of Object.entries(covered)) {
      const orig = byTag.get(coveredTag);
      if (orig && orig.hash === expectedHash) set.add(expectedHash);
    }
  }
  return set;
}

async function withDb(databaseUrl, fn) {
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

async function assertHealthyLedgerAndIndexes(
  client,
  {
    label,
    expectedCount = null,
    minMaxWhen = null,
    requiredTargetMeta = null,
    hashTrackedAfterWhen = HASH_TRACKED_MIGRATIONS_AFTER_WHEN,
  },
) {
  const dupRes = await client.query(
    `SELECT hash, count(*)::int AS cnt
     FROM "drizzle"."__drizzle_migrations"
     GROUP BY hash
     HAVING count(*) > 1`,
  );
  if (dupRes.rowCount > 0) {
    throw new Error(
      `${label}: duplicate migration hash(es) recorded in drizzle.__drizzle_migrations: ${JSON.stringify(dupRes.rows)}`,
    );
  }

  const invalidIdx = await client.query(
    `SELECT c.relname AS index_name
     FROM pg_index i
     JOIN pg_class c ON c.oid = i.indexrelid
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND (NOT i.indisvalid OR NOT i.indisready)`,
  );
  if (invalidIdx.rowCount > 0) {
    throw new Error(
      `${label}: invalid/unready index(es) left behind in pg_index: ${invalidIdx.rows.map((r) => r.index_name).join(", ")}`,
    );
  }

  if (expectedCount !== null) {
    const countRes = await client.query(
      'SELECT count(*)::int AS cnt FROM "drizzle"."__drizzle_migrations"',
    );
    assert.equal(
      countRes.rows[0].cnt,
      expectedCount,
      `${label}: expected ${expectedCount} rows in drizzle.__drizzle_migrations, got ${countRes.rows[0].cnt}`,
    );
  }

  if (requiredTargetMeta !== null) {
    const ledgerRows = await client.query(
      'SELECT hash FROM "drizzle"."__drizzle_migrations"',
    );
    const appliedHashes = new Set(ledgerRows.rows.map((r) => r.hash));
    const targetByTag = new Map(
      requiredTargetMeta.entries.map((entry) => [entry.tag, entry]),
    );
    for (const [repairTag, covered] of Object.entries(
      requiredTargetMeta.repairs ?? {},
    )) {
      const repairEntry = targetByTag.get(repairTag);
      if (!repairEntry || !appliedHashes.has(repairEntry.hash)) continue;
      for (const [coveredTag, expectedHash] of Object.entries(covered)) {
        const orig = targetByTag.get(coveredTag);
        if (orig && orig.hash === expectedHash) {
          appliedHashes.add(expectedHash);
        }
      }
    }

    const missingHashTracked = requiredTargetMeta.entries.filter(
      (entry) =>
        entry.when > hashTrackedAfterWhen && !appliedHashes.has(entry.hash),
    );
    if (missingHashTracked.length > 0) {
      throw new Error(
        `${label}: upgraded database is missing ${missingHashTracked.length} hash-tracked target migration(s) in drizzle.__drizzle_migrations: ${missingHashTracked.map((e) => e.tag).join(", ")}`,
      );
    }
  }

  if (minMaxWhen !== null) {
    const maxRes = await client.query(
      'SELECT max(created_at)::text AS max_when FROM "drizzle"."__drizzle_migrations"',
    );
    const actualMax = Number(maxRes.rows[0].max_when);
    assert.ok(
      actualMax >= minMaxWhen,
      `${label}: expected max(created_at) (${actualMax}) >= ${minMaxWhen}`,
    );
  }
}

async function dumpCatalog(client) {
  const q = (sql) => client.query(sql).then((r) => r.rows);
  return {
    extensions: await q(
      `SELECT extname
       FROM pg_extension
       WHERE extname <> 'plpgsql'
       ORDER BY 1`,
    ),
    tables: await q(
      `SELECT c.relname AS table_name,
              c.relpersistence AS persistence,
              c.relrowsecurity AS rls_enabled,
              c.relforcerowsecurity AS rls_forced
       FROM pg_class c
       JOIN pg_namespace nsp ON nsp.oid = c.relnamespace
       WHERE nsp.nspname = 'public' AND c.relkind = 'r'
       ORDER BY 1`,
    ),
    columns: await q(
      `SELECT table_name,
              column_name,
              data_type,
              udt_name,
              character_maximum_length,
              numeric_precision,
              numeric_scale,
              is_nullable,
              column_default,
              is_identity,
              identity_generation,
              is_generated,
              generation_expression
       FROM information_schema.columns
       WHERE table_schema = 'public'
       ORDER BY 1, 2`,
    ),
    constraints: await q(
      `SELECT rel.relname AS table_name,
              con.conname,
              con.contype,
              con.convalidated,
              con.condeferrable,
              con.condeferred,
              pg_get_constraintdef(con.oid, true) AS def
       FROM pg_constraint con
       JOIN pg_class rel ON rel.oid = con.conrelid
       JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
       WHERE nsp.nspname = 'public'
       ORDER BY 1, 2`,
    ),
    indexes: await q(
      `SELECT tablename, indexname, indexdef
       FROM pg_indexes
       WHERE schemaname = 'public'
       ORDER BY 1, 2`,
    ),
    sequences: await q(
      `SELECT sequencename,
              data_type::text AS data_type,
              start_value::text AS start_value,
              min_value::text AS min_value,
              max_value::text AS max_value,
              increment_by::text AS increment_by,
              cycle
       FROM pg_sequences
       WHERE schemaname = 'public'
       ORDER BY 1`,
    ),
    enums: await q(
      `SELECT t.typname, e.enumlabel
       FROM pg_type t
       JOIN pg_enum e ON e.enumtypid = t.oid
       JOIN pg_namespace nsp ON nsp.oid = t.typnamespace
       WHERE nsp.nspname = 'public'
       ORDER BY 1, e.enumsortorder`,
    ),
    views: await q(
      `SELECT table_name, view_definition
       FROM information_schema.views
       WHERE table_schema = 'public'
       ORDER BY 1`,
    ),
    materializedViews: await q(
      `SELECT matviewname, definition, ispopulated
       FROM pg_matviews
       WHERE schemaname = 'public'
       ORDER BY 1`,
    ),
    triggers: await q(
      `SELECT rel.relname AS table_name,
              tg.tgname AS trigger_name,
              tg.tgenabled,
              pg_get_triggerdef(tg.oid, true) AS def
       FROM pg_trigger tg
       JOIN pg_class rel ON rel.oid = tg.tgrelid
       JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
       WHERE nsp.nspname = 'public' AND NOT tg.tgisinternal
       ORDER BY 1, 2`,
    ),
    functions: await q(
      `SELECT p.proname,
              pg_get_function_identity_arguments(p.oid) AS args,
              pg_get_functiondef(p.oid) AS def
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
    policies: await q(
      `SELECT tablename, policyname, permissive, roles, cmd, qual, with_check
       FROM pg_policies
       WHERE schemaname = 'public'
       ORDER BY 1, 2`,
    ),
    seedRowCounts: await q(
      `SELECT table_name,
              (xpath('/row/cnt/text()',
                     query_to_xml(format('SELECT count(*)::bigint AS cnt FROM public.%I', table_name),
                                  false, true, '')))[1]::text AS row_count
       FROM information_schema.tables
       WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
       ORDER BY 1`,
    ),
  };
}

function assertCatalogsEqual(actual, expected, label) {
  for (const section of Object.keys(expected)) {
    assert.deepEqual(
      actual[section],
      expected[section],
      `PostgreSQL pg_catalog '${section}' diverged from fresh install after ${label}`,
    );
  }
}

function parseReleaseLine(branch) {
  const match = /^release\/(\d+)\.(\d+)$/.exec(branch);
  if (!match) return null;
  return [Number(match[1]), Number(match[2])];
}

function compareLines(a, b) {
  if (a[0] !== b[0]) return a[0] - b[0];
  return a[1] - b[1];
}

function compareReleaseBranches(a, b) {
  return compareLines(parseReleaseLine(a) ?? [0, 0], parseReleaseLine(b) ?? [0, 0]);
}

function discoverStableRefs(repoRoot) {
  const out = git(
    ["for-each-ref", "--format=%(refname:short)", "refs/remotes/origin/release/"],
    repoRoot,
  );
  if (!out) return [];
  return out
    .split("\n")
    .map((ref) => {
      const m = /^origin\/release\/(\d+)\.(\d+)$/.exec(ref.trim());
      return m ? { ref: ref.trim(), line: [Number(m[1]), Number(m[2])] } : null;
    })
    .filter(Boolean)
    .sort((x, y) => compareLines(x.line, y.line));
}

function gitHasRef(repoRoot, ref) {
  try {
    git(["rev-parse", "--verify", `${ref}^{commit}`], repoRoot);
    return true;
  } catch {
    return false;
  }
}

function gitRefHasPath(repoRoot, ref, relPath) {
  try {
    return Boolean(
      git(["ls-tree", "--full-tree", "--name-only", ref, relPath], repoRoot),
    );
  } catch {
    return false;
  }
}

function git(args, cwd) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    // A meta/*_snapshot.json is over 1 MiB, Node's default limit.
    maxBuffer: 256 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

const isDirectEntry =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectEntry) {
  try {
    const cli = parseCliArgs(process.argv.slice(2));
    await verifyPrMigrationBackports(cli);
  } catch (error) {
    console.error(error?.stack || error?.message || String(error));
    process.exit(1);
  }
}
