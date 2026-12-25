// Binds the ports of the layers below before any other module loads.
import "@/server/composition";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { assertPortsBound } from "@/models/ports";

// The composition module, imported first, bound the ports of the layers
// below; stop here if one is unbound.
assertPortsBound();

type JournalEntry = {
  idx: number;
  tag: string;
  when: number;
};

type Journal = {
  entries: JournalEntry[];
};

type OutOfOrderMigration = {
  previous: JournalEntry;
  current: JournalEntry;
};

export type DuplicateMigrationHash = {
  firstTag: string;
  duplicateTag: string;
  hash: string;
};

export type ModifiedBaseJournalEntry = {
  base: JournalEntry;
  current: JournalEntry | null;
  reason: "deleted_or_renamed" | "metadata_modified";
};

const KNOWN_LEGACY_OUT_OF_ORDER_PAIRS = new Set([
  "0253_rename-github-repository-files-flag->0254_black_skin",
]);

/**
 * Fixed one-time historical `platform-v1.3.81` cutoff matching
 * `HASH_TRACKED_MIGRATIONS_AFTER_WHEN` in `scripts/stage-pending-migrations.mjs`.
 */
export const HASH_TRACKED_MIGRATIONS_AFTER_WHEN = 1_788_918_138_111;

export function isReleaseMigrationBaseRef(baseRef: string): boolean {
  return /^(?:origin\/|refs\/heads\/)?release\/\d+\.\d+$/.test(baseRef.trim());
}

export function findOutOfOrderMigrations(
  entries: JournalEntry[],
): OutOfOrderMigration[] {
  const outOfOrder: OutOfOrderMigration[] = [];

  for (let i = 1; i < entries.length; i += 1) {
    const previous = entries[i - 1];
    const current = entries[i];
    if (!previous || !current || current.when > previous.when) continue;

    const pairKey = `${previous.tag}->${current.tag}`;
    if (KNOWN_LEGACY_OUT_OF_ORDER_PAIRS.has(pairKey)) continue;

    outOfOrder.push({ previous, current });
  }

  return outOfOrder;
}

/**
 * Cross-branch journal timestamp check against the PR's actual base branch
 * (`origin/main` for main PRs, `origin/release/X.Y` for stable backport PRs):
 *
 * - On `origin/main`, every added migration must be strictly newer than the
 *   newest entry on `origin/main`.
 * - On `origin/release/X.Y`, `db:backport-migration` assigns compact fork-gap
 *   timestamps (`maxPriorWhen + 1` relative to `origin/release/X.Y`, which sit
 *   below `origin/main`'s tip and below the next release line's first divergent
 *   migration). Comparing against `origin/release/X.Y`'s own `baseEntries`
 *   allows compact fork-gap timestamps older than `origin/main` while still
 *   requiring every added entry to be strictly newer than `origin/release/X.Y`'s
 *   tip and strictly above `HASH_TRACKED_MIGRATIONS_AFTER_WHEN`.
 */
export function findMigrationsOlderThanBase(params: {
  entries: JournalEntry[];
  baseEntries: JournalEntry[];
  baseRef?: string;
  hashTrackedAfterWhen?: number;
}): {
  added: JournalEntry;
  newestOnBase: JournalEntry;
  minExclusiveWhen: number;
}[] {
  const newestOnBase = params.baseEntries.reduce<JournalEntry | undefined>(
    (newest, entry) => (!newest || entry.when > newest.when ? entry : newest),
    undefined,
  );
  if (!newestOnBase) return [];

  const minExclusiveWhen = isReleaseMigrationBaseRef(params.baseRef ?? "")
    ? Math.max(
        newestOnBase.when,
        params.hashTrackedAfterWhen ?? HASH_TRACKED_MIGRATIONS_AFTER_WHEN,
      )
    : newestOnBase.when;

  const knownTags = new Set(params.baseEntries.map((entry) => entry.tag));
  return params.entries
    .filter((entry) => !knownTags.has(entry.tag))
    .filter((entry) => entry.when <= minExclusiveWhen)
    .map((added) => ({ added, newestOnBase, minExclusiveWhen }));
}

/**
 * Already-landed journal entries on the target base branch (`origin/main` or
 * `origin/release/X.Y`) are immutable: a branch must never delete, rename,
 * renumber (`idx`), or alter the timestamp (`when`) of an existing base entry.
 */
export function findModifiedBaseJournalEntries(params: {
  entries: JournalEntry[];
  baseEntries: JournalEntry[];
}): ModifiedBaseJournalEntry[] {
  const byTag = new Map(params.entries.map((entry) => [entry.tag, entry]));
  const modified: ModifiedBaseJournalEntry[] = [];

  for (const base of params.baseEntries) {
    const current = byTag.get(base.tag) ?? null;
    if (!current) {
      modified.push({ base, current: null, reason: "deleted_or_renamed" });
      continue;
    }
    if (current.idx !== base.idx || current.when !== base.when) {
      modified.push({ base, current, reason: "metadata_modified" });
    }
  }

  return modified;
}

/**
 * Hash-tracked backport deduplication keys migrations in `drizzle.__drizzle_migrations`
 * by SHA-256 SQL hash, so every journal entry must have distinct SQL bytes.
 */
export function findDuplicateMigrationHashes(
  entriesWithHashes: { tag: string; hash: string }[],
): DuplicateMigrationHash[] {
  const seen = new Map<string, string>();
  const duplicates: DuplicateMigrationHash[] = [];
  for (const entry of entriesWithHashes) {
    const existing = seen.get(entry.hash);
    if (existing) {
      duplicates.push({
        firstTag: existing,
        duplicateTag: entry.tag,
        hash: entry.hash,
      });
    } else {
      seen.set(entry.hash, entry.tag);
    }
  }
  return duplicates;
}

/**
 * Resolve the remote git ref against which migration journal ordering and
 * linting should compare (`origin/release/X.Y` on stable/backport branches —
 * including custom `backport/<fix-name>` branches and detached `HEAD` checkouts
 * branched from `origin/release/X.Y` — and `origin/main` otherwise).
 */
export function resolveMigrationBaseRef(params: {
  env?: NodeJS.ProcessEnv;
  currentBranch?: string | null;
  cwd?: string;
  detectGitAncestry?: boolean;
}): string {
  const env = params.env ?? process.env;
  const rawExplicit =
    env.ARCHESTRA_MIGRATION_BASE_REF?.trim() ||
    env.ARCHESTRA_MIGRATION_LINTER_BASE_REF?.trim() ||
    env.GITHUB_BASE_REF?.trim();

  if (rawExplicit) {
    const stripped = rawExplicit.replace(/^refs\/heads\//, "");
    return stripped.startsWith("origin/") ? stripped : `origin/${stripped}`;
  }

  const branch = params.currentBranch ?? "";
  const directRelease = /^release\/(\d+\.\d+)$/.exec(branch);
  if (directRelease) {
    return `origin/release/${directRelease[1]}`;
  }
  const backportBranch = /^backport\/release[-/](\d+\.\d+)(?:\/|-|$)/.exec(
    branch,
  );
  if (backportBranch) {
    return `origin/release/${backportBranch[1]}`;
  }

  if (params.detectGitAncestry ?? params.env === undefined) {
    const ancestorReleaseRef = detectReleaseBaseRefFromGitAncestry({
      cwd: params.cwd,
      currentBranch: params.currentBranch ?? null,
    });
    if (ancestorReleaseRef) {
      return ancestorReleaseRef;
    }
  }

  return "origin/main";
}

/**
 * Inspect git ancestry to determine whether `HEAD` is branched from an
 * `origin/release/X.Y` branch when `ARCHESTRA_MIGRATION_BASE_REF` is unset and
 * the local branch uses a free-form name (e.g. `backport/<fix-name>`) or
 * detached `HEAD` (e.g. during `git cherry-pick` or `pnpm preflight`).
 */
export function detectReleaseBaseRefFromGitAncestry(params?: {
  cwd?: string;
  currentBranch?: string | null;
}): string | null {
  const cwd = params?.cwd ?? process.cwd();
  const currentBranch = params?.currentBranch ?? null;
  try {
    const refsRaw = execFileSync(
      "git",
      [
        "for-each-ref",
        "--format=%(refname:short)",
        "refs/remotes/origin/release/",
      ],
      { cwd, encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
    if (!refsRaw) return null;

    const releaseRefs = refsRaw
      .split("\n")
      .map((line) => line.trim())
      .map((ref) => {
        const match = /^origin\/release\/(\d+)\.(\d+)$/.exec(ref);
        return match
          ? { ref, major: Number(match[1]), minor: Number(match[2]) }
          : null;
      })
      .filter((item): item is NonNullable<typeof item> => item !== null)
      .sort((a, b) => b.major - a.major || b.minor - a.minor);

    if (releaseRefs.length === 0) return null;

    const hasOriginMain = gitExitZero(
      ["rev-parse", "--verify", "--quiet", "origin/main^{commit}"],
      cwd,
    );
    const originMainSha = hasOriginMain
      ? tryGitStdout(["rev-parse", "origin/main^{commit}"], cwd)
      : null;
    const mergeBaseWithMain = hasOriginMain
      ? tryGitStdout(["merge-base", "HEAD", "origin/main"], cwd)
      : null;

    for (const candidate of releaseRefs) {
      if (
        !gitExitZero(
          ["merge-base", "--is-ancestor", candidate.ref, "HEAD"],
          cwd,
        )
      ) {
        continue;
      }
      // Diverged release branch (release version commits / cherry-picks not on main):
      // `HEAD` descending from `candidate.ref` is unambiguously on that release track.
      if (
        !hasOriginMain ||
        !gitExitZero(
          ["merge-base", "--is-ancestor", candidate.ref, "origin/main"],
          cwd,
        )
      ) {
        return candidate.ref;
      }
      // Freshly cut release branch with zero release-only commits yet, after
      // `origin/main` has advanced past the cut point: match detached HEAD or
      // `backport/*` branches anchored at that exact release cut commit.
      const candidateSha = tryGitStdout(
        ["rev-parse", `${candidate.ref}^{commit}`],
        cwd,
      );
      if (
        candidateSha &&
        originMainSha &&
        candidateSha !== originMainSha &&
        mergeBaseWithMain === candidateSha &&
        (!currentBranch || currentBranch.startsWith("backport/"))
      ) {
        return candidate.ref;
      }
    }
    return null;
  } catch {
    return null;
  }
}

// ===
// Internal helpers
// ===

function gitExitZero(args: string[], cwd: string): boolean {
  const res = spawnSync("git", args, {
    cwd,
    stdio: ["ignore", "ignore", "ignore"],
  });
  return res.status === 0;
}

function tryGitStdout(args: string[], cwd: string): string | null {
  try {
    return (
      execFileSync("git", args, {
        cwd,
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim() || null
    );
  } catch {
    return null;
  }
}

function detectCurrentGitBranch(): string | null {
  try {
    return (
      execFileSync("git", ["symbolic-ref", "--quiet", "--short", "HEAD"], {
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim() || null
    );
  } catch {
    return null;
  }
}

function readBaseJournal(
  journalPath: string,
  baseRef: string,
): JournalEntry[] | undefined {
  // Absent on a shallow clone or a checkout with no remote, which is a reason
  // to skip this check rather than to fail a build that cannot run it.
  const repoRelative = path.posix.join(
    "platform/backend",
    path.relative(process.cwd(), journalPath).split(path.sep).join("/"),
  );
  try {
    const raw = execFileSync("git", ["show", `${baseRef}:${repoRelative}`], {
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return (JSON.parse(raw) as Journal).entries;
  } catch {
    return undefined;
  }
}

function main() {
  const migrationsDir = path.resolve(process.cwd(), "src/database/migrations");
  const journalPath = path.join(migrationsDir, "meta", "_journal.json");
  const journal = JSON.parse(fs.readFileSync(journalPath, "utf-8")) as Journal;
  const outOfOrder = findOutOfOrderMigrations(journal.entries);

  if (outOfOrder.length > 0) {
    process.stderr.write(
      "Drizzle migration journal has out-of-order `when` values. " +
        "Generate new migrations after syncing with the base branch, and never insert a migration with a timestamp older than the previous entry.\n",
    );
    for (const issue of outOfOrder) {
      process.stderr.write(
        `- ${issue.current.idx}:${issue.current.tag} (${issue.current.when}) must be newer than ` +
          `${issue.previous.idx}:${issue.previous.tag} (${issue.previous.when})\n`,
      );
    }
    process.exit(1);
  }

  const duplicates = findDuplicateMigrationHashes(
    journal.entries.map((entry) => ({
      tag: entry.tag,
      hash: createHash("sha256")
        .update(
          fs.readFileSync(path.join(migrationsDir, `${entry.tag}.sql`), "utf8"),
        )
        .digest("hex"),
    })),
  );

  if (duplicates.length > 0) {
    process.stderr.write(
      "Drizzle migrations contain duplicate SQL SHA-256 hashes. " +
        "Each migration file must have unique SQL bytes so set-based migration tracking never aliases two migrations.\n",
    );
    for (const dup of duplicates) {
      process.stderr.write(
        `- ${dup.duplicateTag} has identical SQL bytes to ${dup.firstTag} (${dup.hash.slice(0, 12)})\n`,
      );
    }
    process.exit(1);
  }

  const baseRef = resolveMigrationBaseRef({
    currentBranch: detectCurrentGitBranch(),
  });
  const baseEntries = readBaseJournal(journalPath, baseRef);
  const modifiedBaseEntries = baseEntries
    ? findModifiedBaseJournalEntries({ entries: journal.entries, baseEntries })
    : [];

  if (modifiedBaseEntries.length > 0) {
    process.stderr.write(
      `Drizzle migration journal modified already-landed entries from ${baseRef}. ` +
        "Already-landed migrations are immutable: never delete, rename, renumber, or alter the `when` timestamp of an existing entry.\n",
    );
    for (const issue of modifiedBaseEntries) {
      if (issue.reason === "deleted_or_renamed" || !issue.current) {
        process.stderr.write(
          `- ${issue.base.idx}:${issue.base.tag} (${issue.base.when}) on ${baseRef} is missing from this branch\n`,
        );
      } else {
        process.stderr.write(
          `- ${issue.base.tag} changed from ${issue.base.idx}@${issue.base.when} on ${baseRef} to ${issue.current.idx}@${issue.current.when}\n`,
        );
      }
    }
    process.exit(1);
  }

  const staleAgainstBase = baseEntries
    ? findMigrationsOlderThanBase({
        entries: journal.entries,
        baseEntries,
        baseRef,
      })
    : [];

  if (staleAgainstBase.length > 0) {
    process.stderr.write(
      `Drizzle migrations added on this branch are older than the required floor on ${baseRef}. ` +
        "A database on that track that already applied the newer migration could skip older timestamps, or journal monotonicity breaks on merge. " +
        `Sync with ${baseRef}, then regenerate these migrations (using \`db:backport-migration\` on release/1.3+ backports).\n`,
    );
    for (const issue of staleAgainstBase) {
      process.stderr.write(
        `- ${issue.added.idx}:${issue.added.tag} (${issue.added.when}) must be newer than ` +
          `${baseRef} ${issue.newestOnBase.idx}:${issue.newestOnBase.tag} (${issue.minExclusiveWhen})\n`,
      );
    }
    process.exit(1);
  }

  process.stdout.write(
    baseEntries
      ? `Drizzle migration journal ordering is valid, on this branch and against ${baseRef}.\n`
      : `Drizzle migration journal ordering is valid. ${baseRef} was unavailable, so the cross-branch check was skipped.\n`,
  );
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main();
}
