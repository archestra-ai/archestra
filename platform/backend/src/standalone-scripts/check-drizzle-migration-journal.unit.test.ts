import { describe, expect, test } from "vitest";
import {
  findDuplicateMigrationHashes,
  findMigrationsOlderThanBase,
  findOutOfOrderMigrations,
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
});
