import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, test } from "vitest";
import {
  detectReleaseBaseRefFromGitAncestry,
  findDuplicateMigrationHashes,
  findMigrationsOlderThanBase,
  findModifiedBaseJournalEntries,
  findOutOfOrderMigrations,
  HASH_TRACKED_MIGRATIONS_AFTER_WHEN,
  resolveMigrationBaseRef,
} from "./check-drizzle-migration-journal";

describe("findOutOfOrderMigrations", () => {
  test("allows the known legacy journal ordering issue", () => {
    expect(
      findOutOfOrderMigrations([
        {
          idx: 253,
          tag: "0253_rename-github-repository-files-flag",
          when: 2000,
        },
        { idx: 254, tag: "0254_black_skin", when: 1000 },
      ]),
    ).toEqual([]);
  });

  test("flags new migrations older than the previous journal entry", () => {
    expect(
      findOutOfOrderMigrations([
        { idx: 260, tag: "0260_repair", when: 3000 },
        { idx: 261, tag: "0261_new_feature", when: 2500 },
      ]),
    ).toEqual([
      {
        previous: { idx: 260, tag: "0260_repair", when: 3000 },
        current: { idx: 261, tag: "0261_new_feature", when: 2500 },
      },
    ]);
  });
});

describe("findMigrationsOlderThanBase", () => {
  const baseEntries = [
    { idx: 483, tag: "0483_shared", when: 3000 },
    { idx: 484, tag: "0484_landed_on_main", when: 5000 },
  ];

  test("flags a branch migration older than the newest entry on main", () => {
    expect(
      findMigrationsOlderThanBase({
        baseEntries,
        entries: [
          { idx: 483, tag: "0483_shared", when: 3000 },
          { idx: 484, tag: "0484_branch_work", when: 4000 },
        ],
      }),
    ).toEqual([
      {
        added: { idx: 484, tag: "0484_branch_work", when: 4000 },
        newestOnBase: { idx: 484, tag: "0484_landed_on_main", when: 5000 },
        minExclusiveWhen: 5000,
      },
    ]);
  });

  test("accepts compact fork-gap timestamps on origin/release/1.5 that are older than origin/main", () => {
    const releaseBaseEntries = [
      {
        idx: 678,
        tag: "0678_index-secret-foreign-keys",
        when: 1_796_570_404_422,
      },
    ];
    // Compact fork-gap timestamp `releaseTip + 1` (1796570404423) is older than
    // `origin/main` (1796994411089), yet strictly newer than `origin/release/1.5`
    // and above `HASH_TRACKED_MIGRATIONS_AFTER_WHEN`.
    expect(
      findMigrationsOlderThanBase({
        baseRef: "origin/release/1.5",
        baseEntries: releaseBaseEntries,
        entries: [
          ...releaseBaseEntries,
          {
            idx: 679,
            tag: "0679_backported_fix",
            when: 1_796_570_404_423,
          },
        ],
      }),
    ).toEqual([]);

    // Still rejects timestamps on a release branch that do not exceed the hash-tracking cutoff.
    const preCutoffBase = [
      { idx: 458, tag: "0458_old", when: 1_788_816_275_859 },
    ];
    expect(
      findMigrationsOlderThanBase({
        baseRef: "origin/release/1.3",
        baseEntries: preCutoffBase,
        entries: [
          ...preCutoffBase,
          {
            idx: 459,
            tag: "0459_below_cutoff",
            when: HASH_TRACKED_MIGRATIONS_AFTER_WHEN,
          },
        ],
      }),
    ).toEqual([
      {
        added: {
          idx: 459,
          tag: "0459_below_cutoff",
          when: HASH_TRACKED_MIGRATIONS_AFTER_WHEN,
        },
        newestOnBase: preCutoffBase[0],
        minExclusiveWhen: HASH_TRACKED_MIGRATIONS_AFTER_WHEN,
      },
    ]);
  });

  test("accepts a branch migration newer than everything on main", () => {
    expect(
      findMigrationsOlderThanBase({
        baseEntries,
        entries: [...baseEntries, { idx: 485, tag: "0485_branch", when: 6000 }],
      }),
    ).toEqual([]);
  });

  test("ignores entries main already carries", () => {
    expect(
      findMigrationsOlderThanBase({ baseEntries, entries: baseEntries }),
    ).toEqual([]);
  });

  test("reports nothing when main has no migrations to compare against", () => {
    expect(
      findMigrationsOlderThanBase({
        baseEntries: [],
        entries: [{ idx: 1, tag: "0001_first", when: 10 }],
      }),
    ).toEqual([]);
  });
});

describe("findModifiedBaseJournalEntries", () => {
  const baseEntries = [
    { idx: 681, tag: "0681_first", when: 1796741664940 },
    { idx: 682, tag: "0682_second", when: 1796994411089 },
  ];

  test("accepts an unchanged base prefix followed by new migrations", () => {
    expect(
      findModifiedBaseJournalEntries({
        baseEntries,
        entries: [
          ...baseEntries,
          { idx: 683, tag: "0683_added", when: 1796994500000 },
        ],
      }),
    ).toEqual([]);
  });

  test("flags timestamp-only and idx edits or deleted base entries", () => {
    expect(
      findModifiedBaseJournalEntries({
        baseEntries,
        entries: [{ idx: 681, tag: "0681_first", when: 1796741664941 }],
      }),
    ).toEqual([
      {
        base: { idx: 681, tag: "0681_first", when: 1796741664940 },
        current: { idx: 681, tag: "0681_first", when: 1796741664941 },
        reason: "metadata_modified",
      },
      {
        base: { idx: 682, tag: "0682_second", when: 1796994411089 },
        current: null,
        reason: "deleted_or_renamed",
      },
    ]);
  });
});

describe("findDuplicateMigrationHashes", () => {
  test("flags migrations with identical SQL hashes", () => {
    expect(
      findDuplicateMigrationHashes([
        { tag: "0681_first", hash: "abc" },
        { tag: "0682_other", hash: "def" },
        { tag: "0683_dup", hash: "abc" },
      ]),
    ).toEqual([
      { firstTag: "0681_first", duplicateTag: "0683_dup", hash: "abc" },
    ]);
  });
});

describe("resolveMigrationBaseRef", () => {
  test("normalizes explicit env refs including merge_group refs/heads/ prefixes", () => {
    expect(
      resolveMigrationBaseRef({
        env: { ARCHESTRA_MIGRATION_BASE_REF: "refs/heads/release/1.5" },
      }),
    ).toBe("origin/release/1.5");
    expect(
      resolveMigrationBaseRef({
        env: { GITHUB_BASE_REF: "release/1.5" },
      }),
    ).toBe("origin/release/1.5");
    expect(
      resolveMigrationBaseRef({
        env: { ARCHESTRA_MIGRATION_BASE_REF: "origin/main" },
      }),
    ).toBe("origin/main");
  });

  test("infers release base ref on release/X.Y and backport/release-X.Y/* branches", () => {
    expect(
      resolveMigrationBaseRef({ env: {}, currentBranch: "release/1.5" }),
    ).toBe("origin/release/1.5");
    expect(
      resolveMigrationBaseRef({
        env: {},
        currentBranch: "backport/release-1.5/pr-12000",
      }),
    ).toBe("origin/release/1.5");
    expect(
      resolveMigrationBaseRef({
        env: {},
        currentBranch: "feat/some-feature",
      }),
    ).toBe("origin/main");
  });

  test("keeps HASH_TRACKED_MIGRATIONS_AFTER_WHEN synchronized with stage-pending-migrations.mjs", () => {
    const stageScriptSource = fs.readFileSync(
      path.resolve(
        import.meta.dirname,
        "../../scripts/stage-pending-migrations.mjs",
      ),
      "utf-8",
    );
    const match =
      /export const HASH_TRACKED_MIGRATIONS_AFTER_WHEN\s*=\s*([\d_]+);/.exec(
        stageScriptSource,
      );
    expect(match).not.toBeNull();
    expect(HASH_TRACKED_MIGRATIONS_AFTER_WHEN).toBe(
      Number(match?.[1]?.replaceAll("_", "")),
    );
  });

  test("infers origin/release/1.5 from git ancestry on custom backport/<fix-name> branches and detached HEAD when env is unset", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "journal-ancestry-"));
    try {
      const git = (...args: string[]) =>
        execFileSync("git", args, {
          cwd: tmpDir,
          encoding: "utf-8",
          stdio: ["ignore", "pipe", "pipe"],
        }).trim();

      git("init", "-q", "-b", "main");
      git("config", "user.name", "Test");
      git("config", "user.email", "test@example.com");

      fs.writeFileSync(path.join(tmpDir, "file.txt"), "base\n");
      git("add", ".");
      git("commit", "-qm", "chore: fork base");

      // Diverge `origin/release/1.5` with a release version commit
      git("checkout", "-q", "-b", "release-local");
      fs.writeFileSync(path.join(tmpDir, "release.txt"), "1.5.0\n");
      git("add", ".");
      git("commit", "-qm", "chore(release): 1.5.0");
      const releaseSha = git("rev-parse", "HEAD");
      git("update-ref", "refs/remotes/origin/release/1.5", releaseSha);

      // Advance `origin/main` independently
      git("checkout", "-q", "main");
      fs.writeFileSync(path.join(tmpDir, "main.txt"), "1.6-dev\n");
      git("add", ".");
      git("commit", "-qm", "feat: main work");
      const mainSha = git("rev-parse", "HEAD");
      git("update-ref", "refs/remotes/origin/main", mainSha);

      // 1. Normal feature branch off `origin/main` resolves `origin/main`
      git("checkout", "-q", "-b", "feat/main-feature", "origin/main");
      expect(
        resolveMigrationBaseRef({
          env: {},
          currentBranch: "feat/main-feature",
          cwd: tmpDir,
          detectGitAncestry: true,
        }),
      ).toBe("origin/main");

      // 2. Manual `backport/<fix-name>` branch off `origin/release/1.5` (per RELEASE.md)
      //    without `ARCHESTRA_MIGRATION_BASE_REF` resolves `origin/release/1.5`!
      git(
        "checkout",
        "-q",
        "-b",
        "backport/fix-widget-timeout",
        "origin/release/1.5",
      );
      fs.writeFileSync(path.join(tmpDir, "bp.txt"), "backported\n");
      git("add", ".");
      git("commit", "-qm", "fix: backported migration");
      expect(
        detectReleaseBaseRefFromGitAncestry({
          cwd: tmpDir,
          currentBranch: "backport/fix-widget-timeout",
        }),
      ).toBe("origin/release/1.5");
      expect(
        resolveMigrationBaseRef({
          env: {},
          currentBranch: "backport/fix-widget-timeout",
          cwd: tmpDir,
          detectGitAncestry: true,
        }),
      ).toBe("origin/release/1.5");

      // 3. Detached HEAD at that backport commit (e.g. `git cherry-pick` or `pnpm preflight`)
      //    also resolves `origin/release/1.5` instead of `origin/main`!
      git("checkout", "-q", "--detach", "HEAD");
      expect(
        resolveMigrationBaseRef({
          env: {},
          currentBranch: null,
          cwd: tmpDir,
          detectGitAncestry: true,
        }),
      ).toBe("origin/release/1.5");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
