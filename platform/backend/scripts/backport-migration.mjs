#!/usr/bin/env node
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { HASH_TRACKED_MIGRATIONS_AFTER_WHEN } from "./stage-pending-migrations.mjs";

// ===
// Public interface
// ===

/**
 * Backport Drizzle SQL migration(s) from a `main` commit onto a supported
 * `release/X.Y` branch (`release/1.3+`, after the `v1.3.81` hash-tracking cutoff):
 *
 * 1. Verifies every source `.sql` migration is expand-only (no `allow-breaking`
 *    override) so intermediate stable branches remain compatible when multiple
 *    release lines carry different sets of backports.
 * 2. Restores `src/database/migrations/` to the target release branch's tip.
 * 3. Runs `drizzle-kit generate` against the release branch's TypeScript schemas
 *    and snapshot chain so `meta/*_snapshot.json` and `meta/_journal.json` stay
 *    valid and monotonic on the release branch.
 * 4. Assigns compact fork-gap timestamps (`maxPriorWhen + 1`) so upgrades from
 *    a patched older release line into already-published pre-injection images of
 *    a newer line never skip newer-line migrations.
 * 5. Copies the source commit's exact `.sql` bytes into the newly generated
 *    migration file(s) so SHA-256 hashes match `main` byte-for-byte, and
 *    projects any `upgrade-repairs.json` manifest changes with branch-local
 *    tag remapping.
 * 6. Verifies `drizzle-kit check` and zero remaining `drizzle-kit generate` drift
 *    using bounded subprocess timeouts.
 */
export function backportMigrations(params) {
  const {
    backendDir = defaultBackendDir,
    fromCommit,
    baseRef,
    hashTrackedAfterWhen = HASH_TRACKED_MIGRATIONS_AFTER_WHEN,
    stageGit = true,
    drizzleKitBin = null,
    drizzleKitTimeoutMs = DEFAULT_DRIZZLE_KIT_TIMEOUT_MS,
  } = params;

  const repoRoot = git(["rev-parse", "--show-toplevel"], backendDir).trim();
  const migrationsDir = path.join(backendDir, "src", "database", "migrations");
  const migrationsRelToRoot = path
    .relative(repoRoot, migrationsDir)
    .split(path.sep)
    .join("/");

  const resolvedFrom = resolveSourceCommit({ repoRoot, fromCommit });
  const resolvedBase = resolveBaseRef({ repoRoot, baseRef });

  assertNoUnmergedNonMigrationFiles({ repoRoot, migrationsRelToRoot });

  const sourceMigrations = extractAddedSourceMigrations({
    repoRoot,
    migrationsRelToRoot,
    fromCommit: resolvedFrom,
  });
  if (sourceMigrations.length === 0) {
    throw new Error(
      `Source commit ${resolvedFrom} does not add any Drizzle SQL migrations under ${migrationsRelToRoot}. ` +
        "TypeScript-only src/database/schemas/ edits without SQL migrations should be cherry-picked directly without db:backport-migration.",
    );
  }
  for (const source of sourceMigrations) {
    if (ALLOW_BREAKING_MARKER.test(source.sqlBytes.toString("utf8"))) {
      throw new Error(
        `Source migration ${source.tag} carries '-- drizzle-migration-linter: allow-breaking' and cannot be backported ` +
          `to a stable release branch. Backported migrations must be strictly expand-only so intermediate release lines ` +
          `remain compatible during multi-release upgrades.`,
      );
    }
  }

  const baseJournal = readJsonAtRef(
    repoRoot,
    resolvedBase,
    `${migrationsRelToRoot}/meta/_journal.json`,
  );
  const baseMaxWhen = Math.max(
    ...baseJournal.entries.map((entry) => entry.when),
    -1,
  );
  if (baseMaxWhen < hashTrackedAfterWhen) {
    throw new Error(
      `Target base ${resolvedBase} ends at journal timestamp ${baseMaxWhen}, which predates ` +
        `the v1.3.81 SQL hash-tracking cutoff (${hashTrackedAfterWhen}). Schema/migration backports are only supported on release/1.3+ after that cutoff.`,
    );
  }

  const sourceParent = firstParentCommit(repoRoot, resolvedFrom);
  const sourceSnapshots = extractSourceCommitSnapshots({
    repoRoot,
    migrationsRelToRoot,
    fromCommit: resolvedFrom,
    parentCommit: sourceParent,
  });
  const baseTargetSnapshot = readLatestSnapshotAtRef({
    repoRoot,
    migrationsRelToRoot,
    ref: resolvedBase,
    journal: baseJournal,
  });
  const repairsRelPath = `${migrationsRelToRoot}/upgrade-repairs.json`;
  const parentRepairsInfo = readOptionalJsonAtRef(
    repoRoot,
    sourceParent,
    repairsRelPath,
  );
  const fromRepairsInfo = readOptionalJsonAtRef(
    repoRoot,
    resolvedFrom,
    repairsRelPath,
  );
  const baseRepairsInfo = readOptionalJsonAtRef(
    repoRoot,
    resolvedBase,
    repairsRelPath,
  );
  const sourceRepairsModified =
    stableStringify(parentRepairsInfo.data) !==
    stableStringify(fromRepairsInfo.data);
  const drizzleRunOpts = {
    drizzleKitBin,
    timeoutMs: drizzleKitTimeoutMs,
  };

  resetMigrationsDirectoryToRef({
    repoRoot,
    migrationsDir,
    migrationsRelToRoot,
    baseRef: resolvedBase,
  });

  const created = [];
  let repairsUpdated = false;
  try {
    for (const source of sourceMigrations) {
      const beforeJournal = readLocalJournal(migrationsDir);
      const beforeCount = beforeJournal.entries.length;

      runDrizzleKit(
        backendDir,
        ["generate", `--name=${source.slug}`],
        "drizzle-kit generate",
        drizzleRunOpts,
      );

      let afterJournal = readLocalJournal(migrationsDir);
      if (afterJournal.entries.length === beforeCount) {
        // Data-only migration (`--custom`) or second migration in a multi-migration PR
        // whose schema diff was already captured by the first snapshot.
        runDrizzleKit(
          backendDir,
          ["generate", "--custom", `--name=${source.slug}`],
          "drizzle-kit generate --custom",
          drizzleRunOpts,
        );
        afterJournal = readLocalJournal(migrationsDir);
      }

      if (afterJournal.entries.length !== beforeCount + 1) {
        throw new Error(
          `Expected drizzle-kit generate to append 1 journal entry for ${source.tag}, ` +
            `got ${afterJournal.entries.length - beforeCount}.`,
        );
      }

      // Compact fork-gap timestamping (`maxPriorWhen + 1`): keeps the stable
      // branch's journal strictly monotonic and above the hash-tracking cutoff
      // while staying inside
      // the multi-hour timestamp gap below the next release line's first divergent
      // migration, so even pre-injection images of a newer line never skip DDL.
      const maxPriorWhen = beforeJournal.entries.reduce(
        (max, entry) => (entry.when > max ? entry.when : max),
        hashTrackedAfterWhen,
      );
      const compactWhen = maxPriorWhen + 1;
      const newEntry = afterJournal.entries[afterJournal.entries.length - 1];
      if (newEntry.when !== compactWhen) {
        newEntry.when = compactWhen;
        writeLocalJournal(migrationsDir, afterJournal);
      }

      const targetSqlPath = path.join(migrationsDir, `${newEntry.tag}.sql`);
      writeFileSync(targetSqlPath, source.sqlBytes);
      const actualHash = sha256Hex(readFileSync(targetSqlPath, "utf8"));
      if (actualHash !== source.hash) {
        throw new Error(
          `SHA-256 mismatch after writing ${newEntry.tag}.sql (expected ${source.hash}, got ${actualHash}).`,
        );
      }

      const prefix = newEntry.tag.split("_", 1)[0];
      created.push({
        sourceTag: source.tag,
        targetTag: newEntry.tag,
        when: newEntry.when,
        hash: actualHash,
        sqlPath: targetSqlPath,
        snapshotPath: path.join(migrationsDir, "meta", `${prefix}_snapshot.json`),
      });
    }

    // Verify that the regenerated Drizzle snapshot delta on the release branch matches
    // the source commit's Drizzle snapshot delta (catching conflict-resolution mistakes
    // where un-backported main columns/tables leaked into src/database/schemas/*.ts while
    // main's copied .sql bytes did not create them).
    const finalTargetJournal = readLocalJournal(migrationsDir);
    const finalTargetSnapshot = readLatestLocalSnapshot(
      migrationsDir,
      finalTargetJournal,
    );
    const contextLabel = `backport of ${resolvedFrom.slice(0, 12)} onto ${resolvedBase.slice(0, 12)}`;
    assertSnapshotDeltaMatchesSource({
      parentSourceSnapshot: sourceSnapshots.parentSnapshot,
      finalSourceSnapshot: sourceSnapshots.fromSnapshot,
      baseTargetSnapshot,
      finalTargetSnapshot,
      contextLabel,
    });

    if (sourceRepairsModified) {
      const parentSourceEntries = readJournalEntriesWithHashesAtRef(
        repoRoot,
        sourceParent,
        migrationsRelToRoot,
      );
      const finalSourceEntries = readJournalEntriesWithHashesAtRef(
        repoRoot,
        resolvedFrom,
        migrationsRelToRoot,
      );
      const finalTargetEntries = readLocalEntriesWithHashes(
        migrationsDir,
        finalTargetJournal,
      );
      const projected = projectUpgradeRepairsDelta({
        parentSourceRepairs: parentRepairsInfo.data,
        finalSourceRepairs: fromRepairsInfo.data,
        parentSourceEntries,
        finalSourceEntries,
        baseTargetRepairs: baseRepairsInfo.data,
        finalTargetEntries,
        contextLabel,
      });
      const localRepairsPath = path.join(migrationsDir, "upgrade-repairs.json");
      if (
        !baseRepairsInfo.exists &&
        Object.keys(projected.repairs).length === 0
      ) {
        rmSync(localRepairsPath, { force: true });
      } else {
        writeFileSync(
          localRepairsPath,
          `${JSON.stringify(projected.repairs, null, 2)}\n`,
        );
      }
      repairsUpdated = projected.changed;
    }

    // Verify snapshot parent chain and confirm zero remaining schema drift.
    runDrizzleKit(backendDir, ["check"], "drizzle-kit check", drizzleRunOpts);
    const countBeforeVerify = readLocalJournal(migrationsDir).entries.length;
    const verifyOutput = runDrizzleKit(
      backendDir,
      ["generate"],
      "drizzle-kit generate (drift check)",
      drizzleRunOpts,
    );
    const countAfterVerify = readLocalJournal(migrationsDir).entries.length;
    if (countAfterVerify !== countBeforeVerify) {
      throw new Error(
        `Schema drift remained after backporting migrations (${countAfterVerify - countBeforeVerify} unexpected migration(s) generated). ` +
          `Ensure src/database/schemas/*.ts matches the backported migration(s).\n${verifyOutput}`,
      );
    }
  } catch (error) {
    // Never leave half-regenerated/mismatched snapshots on disk if verification fails.
    try {
      resetMigrationsDirectoryToRef({
        repoRoot,
        migrationsDir,
        migrationsRelToRoot,
        baseRef: resolvedBase,
      });
    } catch {}
    throw error;
  }

  if (stageGit) {
    git(["add", "--", migrationsRelToRoot], repoRoot);
  }

  return {
    fromCommit: resolvedFrom,
    baseRef: resolvedBase,
    created,
    repairsUpdated,
  };
}

/**
 * Project any `upgrade-repairs.json` manifest changes from a source commit
 * (`parentSourceRepairs -> finalSourceRepairs`) onto a target release branch's
 * `baseTargetRepairs`, remapping both repair migration tags and covered
 * migration tags to their branch-local tags via SHA-256 SQL hash.
 *
 * Throws if an added or modified repair entry references a repair migration or
 * covered migration whose SQL SHA-256 hash does not exist on the target branch
 * (or whose target repair timestamp is not newer than the covered migration).
 */
export function projectUpgradeRepairsDelta({
  parentSourceRepairs = {},
  finalSourceRepairs = {},
  parentSourceEntries = [],
  finalSourceEntries = [],
  baseTargetRepairs = {},
  finalTargetEntries = [],
  contextLabel = "backport",
}) {
  validateRepairsManifestObject(
    parentSourceRepairs,
    `parent upgrade-repairs.json (${contextLabel})`,
  );
  validateRepairsManifestObject(
    finalSourceRepairs,
    `source upgrade-repairs.json (${contextLabel})`,
  );
  validateRepairsManifestObject(
    baseTargetRepairs,
    `target upgrade-repairs.json (${contextLabel})`,
  );

  const nextRepairs = cloneRepairsManifest(baseTargetRepairs);
  if (
    stableStringify(parentSourceRepairs) === stableStringify(finalSourceRepairs)
  ) {
    return {
      sourceChanged: false,
      changed: false,
      repairs: nextRepairs,
    };
  }

  const parentHashByTag = new Map(
    parentSourceEntries.map((entry) => [entry.tag, entry.hash]),
  );
  const finalSourceEntryByTag = new Map(
    finalSourceEntries.map((entry) => [entry.tag, entry]),
  );
  const targetEntryByHash = new Map(
    finalTargetEntries.map((entry) => [entry.hash, entry]),
  );

  // 1. Apply removals from parentSourceRepairs -> finalSourceRepairs.
  for (const [srcRepairTag, prevCoveredMap] of Object.entries(
    parentSourceRepairs,
  )) {
    const srcRepairHash =
      parentHashByTag.get(srcRepairTag) ??
      finalSourceEntryByTag.get(srcRepairTag)?.hash ??
      null;
    const dstRepairTag =
      (srcRepairHash && targetEntryByHash.get(srcRepairHash)?.tag) ||
      (srcRepairTag in nextRepairs ? srcRepairTag : null);
    if (!dstRepairTag || !(dstRepairTag in nextRepairs)) continue;

    if (!(srcRepairTag in finalSourceRepairs)) {
      delete nextRepairs[dstRepairTag];
      continue;
    }

    const finalCoveredMap = finalSourceRepairs[srcRepairTag];
    const remainingHashes = new Set(Object.values(finalCoveredMap));
    for (const [prevCoveredTag, prevCoveredHash] of Object.entries(
      prevCoveredMap,
    )) {
      if (
        !remainingHashes.has(prevCoveredHash) ||
        finalCoveredMap[prevCoveredTag] !== prevCoveredHash
      ) {
        for (const [dstCoveredKey, dstCoveredVal] of Object.entries(
          nextRepairs[dstRepairTag],
        )) {
          if (
            (!remainingHashes.has(prevCoveredHash) &&
              dstCoveredVal === prevCoveredHash) ||
            (!(prevCoveredTag in finalCoveredMap) &&
              dstCoveredKey === prevCoveredTag &&
              dstCoveredVal === prevCoveredHash)
          ) {
            delete nextRepairs[dstRepairTag][dstCoveredKey];
          }
        }
      }
    }
    if (Object.keys(nextRepairs[dstRepairTag]).length === 0) {
      delete nextRepairs[dstRepairTag];
    }
  }

  // 2. Apply additions and modifications from parentSourceRepairs -> finalSourceRepairs.
  for (const [srcRepairTag, finalCoveredMap] of Object.entries(
    finalSourceRepairs,
  )) {
    const prevCoveredMap = parentSourceRepairs[srcRepairTag] ?? null;
    if (
      prevCoveredMap !== null &&
      stableStringify(prevCoveredMap) === stableStringify(finalCoveredMap)
    ) {
      continue;
    }

    const srcRepairEntry = finalSourceEntryByTag.get(srcRepairTag);
    if (!srcRepairEntry) {
      throw new Error(
        `Invalid upgrade-repairs.json in source commit (${contextLabel}): unknown repair migration '${srcRepairTag}'.`,
      );
    }
    const dstRepairEntry = targetEntryByHash.get(srcRepairEntry.hash);
    if (!dstRepairEntry) {
      throw new Error(
        `Cannot backport upgrade-repairs.json entry '${srcRepairTag}' (${contextLabel}): ` +
          `repair migration SQL hash ${srcRepairEntry.hash.slice(0, 12)} is not present on the target branch.`,
      );
    }

    for (const [srcCoveredTag, coveredHash] of Object.entries(
      finalCoveredMap,
    )) {
      if (prevCoveredMap && prevCoveredMap[srcCoveredTag] === coveredHash) {
        continue;
      }
      const srcCoveredEntry = finalSourceEntryByTag.get(srcCoveredTag);
      if (!srcCoveredEntry || srcCoveredEntry.hash !== coveredHash) {
        throw new Error(
          `Invalid upgrade-repairs.json in source commit (${contextLabel}): ` +
            `'${srcRepairTag}' coverage for '${srcCoveredTag}' does not match its SQL SHA-256 hash.`,
        );
      }
      const dstCoveredEntry = targetEntryByHash.get(coveredHash);
      if (!dstCoveredEntry) {
        throw new Error(
          `Cannot backport upgrade-repairs.json entry '${srcRepairTag} -> ${srcCoveredTag}' (${contextLabel}): ` +
            `covered migration SQL hash ${coveredHash.slice(0, 12)} is not present on the target branch.`,
        );
      }
      if (dstRepairEntry.when <= dstCoveredEntry.when) {
        throw new Error(
          `Cannot backport upgrade-repairs.json entry '${dstRepairEntry.tag} -> ${dstCoveredEntry.tag}' (${contextLabel}): ` +
            `repair timestamp (${dstRepairEntry.when}) must be newer than covered migration timestamp (${dstCoveredEntry.when}).`,
        );
      }

      nextRepairs[dstRepairEntry.tag] ??= {};
      for (const [existingKey, existingHash] of Object.entries(
        nextRepairs[dstRepairEntry.tag],
      )) {
        if (existingHash === coveredHash && existingKey !== dstCoveredEntry.tag) {
          delete nextRepairs[dstRepairEntry.tag][existingKey];
        }
      }
      nextRepairs[dstRepairEntry.tag][dstCoveredEntry.tag] = coveredHash;
    }
  }

  return {
    sourceChanged: true,
    changed: stableStringify(nextRepairs) !== stableStringify(baseTargetRepairs),
    repairs: nextRepairs,
  };
}

/**
 * Verify that the Drizzle snapshot entity delta produced on the target release
 * branch (`baseTargetSnapshot -> finalTargetSnapshot`) matches the Drizzle
 * snapshot entity delta of the source commit (`parentSourceSnapshot -> finalSourceSnapshot`).
 *
 * Catches conflict-resolution mistakes where un-backported `main` columns/tables
 * leaked into `src/database/schemas/*.ts` on the release branch (or where a
 * backported column was omitted from `src/database/schemas/*.ts`), which
 * `drizzle-kit check` alone cannot detect after copying `main`'s `.sql` bytes.
 */
export function assertSnapshotDeltaMatchesSource({
  parentSourceSnapshot,
  finalSourceSnapshot,
  baseTargetSnapshot,
  finalTargetSnapshot,
  contextLabel = "backport",
}) {
  const sourceDelta = computeSnapshotEntityDelta(
    parentSourceSnapshot,
    finalSourceSnapshot,
  );
  const targetDelta = computeSnapshotEntityDelta(
    baseTargetSnapshot,
    finalTargetSnapshot,
  );

  const mismatches = [];
  const allKeys = [
    ...new Set([...sourceDelta.keys(), ...targetDelta.keys()]),
  ].sort();

  for (const key of allKeys) {
    const src = sourceDelta.get(key) ?? null;
    const dst = targetDelta.get(key) ?? null;
    if (!src && dst) {
      mismatches.push(
        `  - ${key}: ${dst.kind} in release-branch Drizzle snapshot/TS schema, ` +
          "but NOT part of the source commit's migration delta (remove un-backported main schema declarations)",
      );
    } else if (src && !dst) {
      mismatches.push(
        `  - ${key}: ${src.kind} in source commit's migration delta, ` +
          "but missing from the release-branch Drizzle snapshot/TS schema",
      );
    } else if (src && dst && (src.kind !== dst.kind || src.after !== dst.after)) {
      mismatches.push(
        `  - ${key}: definition differs between source commit (${src.kind}: ${src.after}) ` +
          `and release-branch snapshot (${dst.kind}: ${dst.after})`,
      );
    }
  }

  if (mismatches.length > 0) {
    throw new Error(
      `Regenerated Drizzle snapshot delta does not match copied SQL migration schema delta (${contextLabel}):\n` +
        mismatches.join("\n"),
    );
  }
}

// ===
// Internal helpers
// ===

const ALLOW_BREAKING_MARKER =
  /--[ \t]*drizzle-migration-linter:[ \t]*allow-breaking\b/i;

// A meta/*_snapshot.json holds the whole schema and is over 1 MiB, Node's default limit.
const GIT_MAX_BUFFER_BYTES = 256 * 1024 * 1024;
const DEFAULT_DRIZZLE_KIT_TIMEOUT_MS = 60_000;

const defaultBackendDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

function parseCliArgs(argv) {
  let fromCommit = null;
  let baseRef = null;
  let stageGit = true;
  let hashTrackedAfterWhen = HASH_TRACKED_MIGRATIONS_AFTER_WHEN;
  let drizzleKitTimeoutMs = DEFAULT_DRIZZLE_KIT_TIMEOUT_MS;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--from" && argv[i + 1]) {
      fromCommit = argv[++i];
    } else if (arg.startsWith("--from=")) {
      fromCommit = arg.slice("--from=".length);
    } else if (arg === "--base" && argv[i + 1]) {
      baseRef = argv[++i];
    } else if (arg.startsWith("--base=")) {
      baseRef = arg.slice("--base=".length);
    } else if (arg === "--no-stage") {
      stageGit = false;
    } else if (arg === "--hash-tracked-after-when" && argv[i + 1]) {
      hashTrackedAfterWhen = Number(argv[++i]);
    } else if (arg.startsWith("--hash-tracked-after-when=")) {
      hashTrackedAfterWhen = Number(
        arg.slice("--hash-tracked-after-when=".length),
      );
    } else if (arg === "--drizzle-timeout-ms" && argv[i + 1]) {
      drizzleKitTimeoutMs = Number(argv[++i]);
    } else if (arg.startsWith("--drizzle-timeout-ms=")) {
      drizzleKitTimeoutMs = Number(arg.slice("--drizzle-timeout-ms=".length));
    } else if (arg === "--help" || arg === "-h") {
      printUsage();
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return {
    fromCommit,
    baseRef,
    stageGit,
    hashTrackedAfterWhen,
    drizzleKitTimeoutMs,
  };
}

function printUsage() {
  process.stdout.write(
    "Usage: pnpm --dir backend db:backport-migration [--from <main-commit>] [--base <release-ref>] [--no-stage]\n" +
      "\n" +
      "During an active `git cherry-pick -x <sha>`, `--from` defaults to CHERRY_PICK_HEAD and `--base` defaults to HEAD.\n",
  );
}

function resolveSourceCommit({ repoRoot, fromCommit }) {
  if (fromCommit) {
    return git(["rev-parse", "--verify", `${fromCommit}^{commit}`], repoRoot).trim();
  }
  try {
    return git(["rev-parse", "--verify", "CHERRY_PICK_HEAD^{commit}"], repoRoot).trim();
  } catch {
    // Fall back to a cherry-pick that Git auto-committed without pausing on conflicts.
    const cherryPicked = detectCommittedCherryPickSource(repoRoot);
    if (cherryPicked) return cherryPicked;
    throw new Error(
      "Missing --from <commit> (and neither CHERRY_PICK_HEAD nor a cherry-picked HEAD commit was found).",
    );
  }
}

function resolveBaseRef({ repoRoot, baseRef }) {
  if (baseRef) {
    return git(["rev-parse", "--verify", `${baseRef}^{commit}`], repoRoot).trim();
  }
  if (hasCherryPickHead(repoRoot)) {
    return git(["rev-parse", "--verify", "HEAD^{commit}"], repoRoot).trim();
  }
  if (detectCommittedCherryPickSource(repoRoot)) {
    return git(["rev-parse", "--verify", "HEAD~1^{commit}"], repoRoot).trim();
  }
  throw new Error(
    "Missing --base <release-ref> (required when CHERRY_PICK_HEAD is not active, e.g. --base origin/release/1.5).",
  );
}

function detectCommittedCherryPickSource(repoRoot) {
  try {
    const body = git(["show", "-s", "--format=%B", "HEAD"], repoRoot);
    const match = /\(cherry picked from commit ([0-9a-f]{40})\)/.exec(body);
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

function hasCherryPickHead(repoRoot) {
  try {
    git(["rev-parse", "--verify", "CHERRY_PICK_HEAD^{commit}"], repoRoot);
    return true;
  } catch {
    return false;
  }
}

function assertNoUnmergedNonMigrationFiles({ repoRoot, migrationsRelToRoot }) {
  const unmerged = git(["diff", "--name-only", "--diff-filter=U"], repoRoot)
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .filter((file) => !file.startsWith(`${migrationsRelToRoot}/`));

  if (unmerged.length > 0) {
    throw new Error(
      "Resolve non-migration merge conflicts before running db:backport-migration " +
        "(drizzle-kit generate parses TypeScript schemas and their imports):\n" +
        unmerged.map((file) => `  - ${file}`).join("\n"),
    );
  }
}

function extractAddedSourceMigrations({
  repoRoot,
  migrationsRelToRoot,
  fromCommit,
}) {
  const parents = git(["show", "-s", "--format=%P", fromCommit], repoRoot)
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (parents.length === 0) {
    throw new Error(`Cannot extract migrations from root commit ${fromCommit}.`);
  }
  const parent = parents[0];
  const parentJournal = readJsonAtRef(
    repoRoot,
    parent,
    `${migrationsRelToRoot}/meta/_journal.json`,
  );
  const fromJournal = readJsonAtRef(
    repoRoot,
    fromCommit,
    `${migrationsRelToRoot}/meta/_journal.json`,
  );
  const parentTags = new Set(parentJournal.entries.map((entry) => entry.tag));
  const addedEntries = fromJournal.entries.filter(
    (entry) => !parentTags.has(entry.tag),
  );

  return addedEntries.map((entry) => {
    const slugMatch = /^\d+_(.+)$/.exec(entry.tag);
    if (!slugMatch) {
      throw new Error(`Unexpected migration tag format: ${entry.tag}`);
    }
    const sqlBytes = execFileSync(
      "git",
      ["show", `${fromCommit}:${migrationsRelToRoot}/${entry.tag}.sql`],
      { cwd: repoRoot },
    );
    return {
      tag: entry.tag,
      slug: slugMatch[1],
      sqlBytes,
      hash: sha256Hex(sqlBytes.toString("utf8")),
    };
  });
}

function resetMigrationsDirectoryToRef({
  repoRoot,
  migrationsDir,
  migrationsRelToRoot,
  baseRef,
}) {
  const expectedFiles = new Set(
    git(["ls-tree", "-r", "--name-only", baseRef, "--", migrationsRelToRoot], repoRoot)
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .map((relPath) => path.resolve(repoRoot, relPath)),
  );

  // Remove any staged/untracked SQL or snapshot files introduced by the cherry-pick.
  for (const dir of [migrationsDir, path.join(migrationsDir, "meta")]) {
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const fullPath = path.join(dir, entry.name);
      if (!expectedFiles.has(fullPath)) {
        rmSync(fullPath, { force: true });
      }
    }
  }

  git([" reset", "-q", "--", migrationsRelToRoot].map((s) => s.trim()), repoRoot);
  git(["checkout", baseRef, "--", migrationsRelToRoot], repoRoot);
}

function runDrizzleKit(
  backendDir,
  args,
  label,
  {
    drizzleKitBin: drizzleKitBinOverride = null,
    timeoutMs = DEFAULT_DRIZZLE_KIT_TIMEOUT_MS,
  } = {},
) {
  const drizzleKitBin =
    drizzleKitBinOverride ??
    path.join(backendDir, "node_modules", "drizzle-kit", "bin.cjs");
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`Invalid drizzle-kit timeout (${timeoutMs}).`);
  }
  const result = spawnSync(process.execPath, [drizzleKitBin, ...args], {
    cwd: backendDir,
    env: {
      ...process.env,
      // drizzle.config.ts validates that a database URL exists even for offline
      // `generate` and `check` invocations.
      ARCHESTRA_DATABASE_URL:
        process.env.ARCHESTRA_DATABASE_URL ||
        process.env.DATABASE_URL ||
        "postgresql://placeholder:placeholder@127.0.0.1:5432/placeholder",
    },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: timeoutMs,
  });
  const combined = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  const hasInteractivePrompt = /❯|Is .* created or renamed/i.test(combined);
  if (result.error?.code === "ETIMEDOUT") {
    if (hasInteractivePrompt) {
      throw new Error(
        `${label} timed out after ${timeoutMs}ms waiting for interactive disambiguation ` +
          `(ambiguous rename vs create — resolve src/database/schemas/*.ts so Drizzle does not prompt interactively):\n${combined}`,
      );
    }
    throw new Error(`${label} timed out after ${timeoutMs}ms:\n${combined}`);
  }
  if (result.error) {
    throw new Error(
      `${label} failed to spawn (${result.error.message}):\n${combined}`,
    );
  }
  if (hasInteractivePrompt) {
    throw new Error(
      `${label} requested interactive disambiguation (ambiguous rename vs create):\n${combined}`,
    );
  }
  if (result.status !== 0) {
    throw new Error(
      `${label} failed (exit ${result.status ?? result.signal ?? "unknown"}):\n${combined}`,
    );
  }
  return combined;
}

function readLocalJournal(migrationsDir) {
  return JSON.parse(
    readFileSync(path.join(migrationsDir, "meta", "_journal.json"), "utf8"),
  );
}

function writeLocalJournal(migrationsDir, journal) {
  writeFileSync(
    path.join(migrationsDir, "meta", "_journal.json"),
    `${JSON.stringify(journal, null, 2)}\n`,
  );
}

function readJsonAtRef(repoRoot, ref, repoRelativePath) {
  const raw = git(["show", `${ref}:${repoRelativePath}`], repoRoot);
  return JSON.parse(raw);
}

function snapshotPrefixForJournal(journal) {
  if (!journal?.entries?.length) return null;
  const lastTag = journal.entries[journal.entries.length - 1].tag;
  return lastTag.split("_", 1)[0];
}

function readLatestSnapshotAtRef({
  repoRoot,
  migrationsRelToRoot,
  ref,
  journal,
}) {
  const resolvedJournal =
    journal ??
    readJsonAtRef(repoRoot, ref, `${migrationsRelToRoot}/meta/_journal.json`);
  const prefix = snapshotPrefixForJournal(resolvedJournal);
  if (!prefix) return {};
  return readJsonAtRef(
    repoRoot,
    ref,
    `${migrationsRelToRoot}/meta/${prefix}_snapshot.json`,
  );
}

function readLatestLocalSnapshot(migrationsDir, journal) {
  const prefix = snapshotPrefixForJournal(journal);
  if (!prefix) return {};
  return JSON.parse(
    readFileSync(
      path.join(migrationsDir, "meta", `${prefix}_snapshot.json`),
      "utf8",
    ),
  );
}

function firstParentCommit(repoRoot, commitSha) {
  const parents = git(["show", "-s", "--format=%P", commitSha], repoRoot)
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (parents.length === 0) {
    throw new Error(`Cannot inspect parent of root commit ${commitSha}.`);
  }
  return parents[0];
}

function gitRefHasFile(repoRoot, ref, repoRelativePath) {
  const probe = spawnSync(
    "git",
    ["cat-file", "-e", `${ref}:${repoRelativePath}`],
    {
      cwd: repoRoot,
      stdio: ["ignore", "ignore", "ignore"],
    },
  );
  return probe.status === 0;
}

function readOptionalJsonAtRef(repoRoot, ref, repoRelativePath) {
  if (!gitRefHasFile(repoRoot, ref, repoRelativePath)) {
    return { exists: false, data: {} };
  }
  return {
    exists: true,
    data: readJsonAtRef(repoRoot, ref, repoRelativePath),
  };
}

function readJournalEntriesWithHashesAtRef(repoRoot, ref, migrationsRelToRoot) {
  const journal = readJsonAtRef(
    repoRoot,
    ref,
    `${migrationsRelToRoot}/meta/_journal.json`,
  );
  return (journal.entries ?? []).map((entry) => {
    const sqlBytes = execFileSync(
      "git",
      ["show", `${ref}:${migrationsRelToRoot}/${entry.tag}.sql`],
      { cwd: repoRoot },
    );
    return {
      ...entry,
      hash: sha256Hex(sqlBytes.toString("utf8")),
    };
  });
}

function readLocalEntriesWithHashes(migrationsDir, journal) {
  return (journal.entries ?? []).map((entry) => {
    const sqlText = readFileSync(
      path.join(migrationsDir, `${entry.tag}.sql`),
      "utf8",
    );
    return {
      ...entry,
      hash: sha256Hex(sqlText),
    };
  });
}

function validateRepairsManifestObject(repairs, label) {
  if (!repairs || typeof repairs !== "object" || Array.isArray(repairs)) {
    throw new Error(`${label} must be a JSON object mapping repair tags to covered migration hashes.`);
  }
  for (const [repairTag, covered] of Object.entries(repairs)) {
    if (!covered || typeof covered !== "object" || Array.isArray(covered)) {
      throw new Error(`${label} entry '${repairTag}' must map covered tags to SHA-256 hashes.`);
    }
    for (const [coveredTag, hash] of Object.entries(covered)) {
      if (typeof hash !== "string" || hash.length === 0) {
        throw new Error(`${label} entry '${repairTag} -> ${coveredTag}' must have a non-empty SHA-256 string.`);
      }
    }
  }
}

function cloneRepairsManifest(repairs) {
  const out = {};
  for (const [repairTag, covered] of Object.entries(repairs ?? {})) {
    out[repairTag] = { ...covered };
  }
  return out;
}

function extractSourceCommitSnapshots({
  repoRoot,
  migrationsRelToRoot,
  fromCommit,
  parentCommit,
}) {
  const parent = parentCommit ?? firstParentCommit(repoRoot, fromCommit);
  return {
    parentSnapshot: readLatestSnapshotAtRef({
      repoRoot,
      migrationsRelToRoot,
      ref: parent,
    }),
    fromSnapshot: readLatestSnapshotAtRef({
      repoRoot,
      migrationsRelToRoot,
      ref: fromCommit,
    }),
  };
}

function stableStringify(value) {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(",")}}`;
}

function flattenDrizzleSnapshot(snapshot) {
  const flat = new Map();
  if (!snapshot || typeof snapshot !== "object") return flat;

  for (const [enumKey, enumObj] of Object.entries(snapshot.enums ?? {})) {
    if (!enumObj || typeof enumObj !== "object") continue;
    flat.set(
      `enum:${enumKey}:meta`,
      stableStringify({
        name: enumObj.name ?? enumKey,
        schema: enumObj.schema ?? "",
      }),
    );
    for (const val of enumObj.values ?? []) {
      flat.set(`enum:${enumKey}:value:${val}`, stableStringify(val));
    }
  }

  for (const section of ["schemas", "sequences", "roles", "policies", "views"]) {
    for (const [key, val] of Object.entries(snapshot[section] ?? {})) {
      flat.set(`${section}:${key}`, stableStringify(val));
    }
  }

  for (const [tblKey, tbl] of Object.entries(snapshot.tables ?? {})) {
    if (!tbl || typeof tbl !== "object") continue;
    flat.set(
      `table:${tblKey}:meta`,
      stableStringify({
        name: tbl.name ?? tblKey,
        schema: tbl.schema ?? "",
        isRLSEnabled: Boolean(tbl.isRLSEnabled),
      }),
    );
    for (const sub of [
      "columns",
      "indexes",
      "foreignKeys",
      "compositePrimaryKeys",
      "uniqueConstraints",
      "policies",
      "checkConstraints",
    ]) {
      for (const [itemKey, itemVal] of Object.entries(tbl[sub] ?? {})) {
        flat.set(`table:${tblKey}:${sub}:${itemKey}`, stableStringify(itemVal));
      }
    }
  }

  return flat;
}

function computeSnapshotEntityDelta(beforeSnapshot, afterSnapshot) {
  const beforeMap = flattenDrizzleSnapshot(beforeSnapshot);
  const afterMap = flattenDrizzleSnapshot(afterSnapshot);
  const delta = new Map();

  for (const key of new Set([...beforeMap.keys(), ...afterMap.keys()])) {
    const beforeVal = beforeMap.get(key) ?? null;
    const afterVal = afterMap.get(key) ?? null;
    if (beforeVal === afterVal) continue;
    const kind =
      beforeVal === null
        ? "added"
        : afterVal === null
          ? "removed"
          : "modified";
    delta.set(key, { kind, before: beforeVal, after: afterVal });
  }
  return delta;
}

function sha256Hex(text) {
  return createHash("sha256").update(text).digest("hex");
}

function git(args, cwd) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: GIT_MAX_BUFFER_BYTES,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const options = parseCliArgs(process.argv.slice(2));
    const result = backportMigrations(options);
    for (const item of result.created) {
      process.stdout.write(
        `Backported ${item.sourceTag} -> ${item.targetTag} (when=${item.when}, sha256=${item.hash.slice(0, 12)})\n`,
      );
    }
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exit(1);
  }
}
