# Migration upgrades across release tracks

Every deployed stable version must upgrade cleanly to the next stable patch, to
any later RC, and to the next stable line.

Raw `drizzle-kit migrate` runs only migrations whose journal `when` is greater
than the database's latest recorded timestamp (`MAX(created_at)` in
`drizzle.__drizzle_migrations`). To allow occasional out-of-order migration
backports across multiple maintained stable lines (`release/1.3+`, e.g.
`release/1.3`, `release/1.4`, `release/1.5`) while keeping `drizzle-kit migrate`
as the sole SQL execution engine, `scripts/migrate-with-lock.mjs` pre-inspects
`drizzle.__drizzle_migrations` via `scripts/stage-pending-migrations.mjs`:

- **Legacy timestamp-ordered migrations (`when <= 1788918138111`, `HASH_TRACKED_MIGRATIONS_AFTER_WHEN` — fixed one-time historical cutoff at `0459_worthless_christian_walker` / `platform-v1.3.81`, never changed for future releases):**
  retain Drizzle's timestamp comparison rule so historical `1.0`–`1.3` databases never
  replay old skipped-and-repaired entries (`0046`, `0050`, `0116`, `0254`
  via `0260`, `0459`–`0460` via `0464`).
- **Hash-tracked migrations (`when > 1788918138111`, everything after `platform-v1.3.81` across `release/1.3+` and `main`):**
  execute if and only if their exact SQL SHA-256 `hash` is not yet satisfied in
  `drizzle.__drizzle_migrations` (or covered in `upgrade-repairs.json`), regardless of timestamp order.
- **Fast path vs. staged journal:** whenever Drizzle's native `when > dbMaxWhen`
  filter matches the pending list (fresh installs, no-op startups, sequential
  `main` upgrades, and sequential stable patches), `drizzle-kit migrate` runs
  directly against `src/database/migrations` unchanged. On a cross-track upgrade
  after out-of-order or per-branch backports (e.g. `1.3.Z` → `1.4.W` → `1.5.V` →
  `1.6.0`), `stage-pending-migrations.mjs` stages a temporary directory
  containing byte-identical copies of only the unapplied `.sql` files with
  monotonic `when` values above `dbMaxWhen` (aligning the final watermark with
  the target journal so subsequent restarts return immediately to the fast path)
  and passes `--config` to `drizzle-kit migrate`.

## Static cross-track check

PR validation and release creation run `.github/scripts/check-migration-upgrades.py`.
It checks upgrades within a line and from every older stable line (`release/X.Y`)
to `main`:

- Every migration in a release track must exist by exact SHA-256 SQL hash on
  `main` (or be covered in `upgrade-repairs.json`). Migrations must always land
  on `main` first.
- Across multiple active stable tracks (`release/1.3`, `release/1.4`,
  `release/1.5`), tracks may carry different subsets of expand-only hash-tracked
  backports from `main`: an older line's expand-only backport (no
  `allow-breaking` marker) safely carries forward across intermediate stable
  lines and is deduplicated by SHA-256 hash when upgrading to newer lines or
  `main`.
- Every journal must have unique SQL SHA-256 hashes across all entries.
- Pre-1.3 lines (`release/1.2` and older) and legacy timestamp-ordered migrations
  (`when <= 1788918138111`) remain bound by Drizzle's strict timestamp comparison rule.

## Released-tag and branch-tip upgrade replay

`backend/scripts/migration-tag-upgrades.test.mjs` replays the latest release tag
and branch tip of every active stable branch with Drizzle's real migrator and
`stage-pending-migrations.mjs`, upgrades the resulting database to the worktree's
history (and, on stable/backport branches, also replays `WORKTREE -> origin/main`),
and requires full catalog convergence (tables, columns, constraints, indexes,
enums, views, triggers, and public functions), no duplicate applied migrations,
and survival of pre-existing data.

Run from `platform/` after fetching the relevant refs:

```sh
python3 ../.github/scripts/check-migration-upgrades.py --base-branch main
python3 ../.github/scripts/check-migration-upgrades.py --base-branch release/1.5
pnpm --dir backend test:migration-upgrades
ARCHESTRA_MIGRATION_TEST_DATABASE_URL=postgresql://archestra:archestra_dev_password@127.0.0.1:5432/postgres \
  pnpm --dir backend check:migration-backports:postgres --base-branch main --backport-targets release/1.5
```

## Pre-merge PR and merge-queue CI gate (`Database Migration & Backport Checks`)

`.github/workflows/database-migration-checks.yml` runs automatically on
`pull_request` (`opened`, `synchronize`, `reopened`, `labeled`, `unlabeled`) and
`merge_group` before merging or deploying anything:

- **Fast scope & target enforcement (`detect`):** runs `.github/scripts/pr-migration-check-inputs.py`
  in seconds. Skips Postgres allocation on unrelated PRs, emits `backport_targets`
  whenever a `main` PR modifies `src/database/schemas/**` or `src/database/migrations/**`
  and carries `backport release/X.Y` (no extra label needed), and fails immediately
  if any requested target predates `release/1.3`.
- **Real PostgreSQL 18 verification & pre-merge backport simulation (`validate`):**
  runs static cross-track upgrade & fork-gap checks (`check-migration-upgrades.py`),
  Drizzle journal & SQL lint (`check:migrations`), PGlite released-tag matrix
  (`test:migration-upgrades`), and `scripts/verify-pr-migration-backport.mjs`
  against real `pgvector/pgvector:pg18`:
  - Verifies `drizzle-kit check` and zero uncommitted `drizzle-kit generate` drift.
  - Migrates a fresh `WORKTREE` database via `migrate-with-lock.mjs` and replays
    incoming upgrades from `origin/<base>` and active `origin/release/1.3+` lines
    (plus outgoing `WORKTREE -> newer release/* -> origin/main` chains on
    `release/X.Y` PRs), asserting 100% `pg_catalog` convergence, zero invalid
    concurrent indexes, and zero duplicate hashes.
  - When a `main` PR carries `backport release/X.Y`,
    verifies each target `origin/release/X.Y` has the migration-backport runtime,
    rejects `allow-breaking` or edited historical `.sql`, simulates applying the
    PR's new `.sql` onto `origin/release/X.Y` at compact fork-gap timestamps on
    real PostgreSQL 18 (catching missing `main`-only tables/columns or broken
    `CREATE INDEX CONCURRENTLY` transaction boundaries before merge), simulates
    Drizzle TypeScript schema + snapshot regeneration on a disposable release
    worktree, and verifies `release/X.Y (+backport) -> newer release/* -> main (+PR)`
    100% `pg_catalog` convergence.

## Backporting a migration (`release/1.3+` with injected tooling)

Only backport expand-only, rollout-safe migrations (`CREATE TABLE`, nullable
`ADD COLUMN`, `ADD COLUMN ... DEFAULT <const> NOT NULL`, `CREATE INDEX`,
idempotent backfills — never `allow-breaking` contract migrations) that do not
depend on un-backported `main` schema objects and commute with skipped `main`
migrations:

1. Ensure the target `release/X.Y` branch (`release/1.3+`) already has the
   migration-backport tooling (`scripts/stage-pending-migrations.mjs` and
   `scripts/backport-migration.mjs`) backported onto it, and land the migration
   PR on `main` first.
2. Add `backport release/X.Y` to the `main` PR (before or after merge; no extra
   label is needed). Before merge, CI simulates the SQL & schema backport on
   real PostgreSQL 18; after merge, the Backport Fixer agent automatically runs
   `pnpm --dir platform/backend db:backport-migration` and opens the backport PR.
3. For a manual backport on `backport/release-X.Y/pr-<N>`:
   ```sh
   git cherry-pick -x <main-commit-sha>
   # Resolve any non-migration code/schema TypeScript conflicts first, then:
   pnpm --dir platform/backend db:backport-migration
   ```
   `db:backport-migration` rejects `allow-breaking` SQL, restores `release/X.Y`'s
   `migrations/` tip, runs `drizzle-kit generate` to build a valid branch-local
   `meta/*_snapshot.json` chain and compact fork-gap `_journal.json` timestamp
   (`maxPriorWhen + 1`, staying below the next release line's first divergent
   migration so even pre-injection images of newer lines never skip DDL), copies
   `main`'s exact `.sql` bytes so SHA-256 hashes match `main`, and verifies
   `drizzle-kit check` plus zero remaining schema drift.
4. Run `python3 .github/scripts/check-migration-upgrades.py --base-branch release/X.Y`,
   `pnpm --dir platform/backend check:migrations`, and
   `pnpm --dir platform/backend test:migration-upgrades` before queueing.

## Repairing an already-shipped gap or non-commuting SQL divergence

If a shipped gap or an unavoidable SQL difference between stable and `main`
prevents byte-identical SQL (for example, `CREATE OR REPLACE FUNCTION` touching
a function also changed by a skipped `main` migration), generate a new
idempotent reconciliation migration on `main` newer than both histories,
register its covered SHA-256 hashes in `upgrade-repairs.json`, and verify it
with `pnpm --dir backend test:migration-upgrades` before merging the backport.
Keep `upgrade-repairs.json` outside `meta/`, which Drizzle reserves for
snapshots. Never edit shipped migration SQL or rewind a database's migration
ledger.
