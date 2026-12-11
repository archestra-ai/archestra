# Migration upgrades across release tracks

Every deployed stable version must upgrade cleanly to the next stable patch, to
any later RC, and to the next stable line.

Raw `drizzle-kit migrate` runs only migrations whose journal `when` is greater
than the database's latest recorded timestamp (`MAX(created_at)` in
`drizzle.__drizzle_migrations`). To allow occasional out-of-order migration
backports starting with `release/1.5` while keeping `drizzle-kit migrate` as
the sole SQL execution engine, `scripts/migrate-with-lock.mjs` pre-inspects
`drizzle.__drizzle_migrations` via `scripts/stage-pending-migrations.mjs`:

- **Pre-epoch migrations (`when <= 1796570404422`, `0678_index-secret-foreign-keys`):**
  obey Drizzle's timestamp watermark rule so legacy `1.2` / `1.3` / `1.4`
  databases never replay historical skipped-and-repaired entries (`0254` via
  `0260`, `0459`–`0460` via `0464`).
- **Post-epoch migrations (`when > 1796570404422`, `release/1.5+`):** execute
  if and only if their exact SQL SHA-256 `hash` is not yet satisfied in
  `drizzle.__drizzle_migrations` (or covered in `upgrade-repairs.json`).
- **Fast path vs. staged journal:** whenever Drizzle's native `when > dbMaxWhen`
  filter matches the pending list (fresh installs, no-op startups, sequential
  `main` upgrades, and sequential `release/1.5` patches), `drizzle-kit migrate`
  runs directly against `src/database/migrations` unchanged. On a cross-track
  upgrade after an out-of-order backport (e.g. `1.5.Z` → `1.6.0`),
  `stage-pending-migrations.mjs` stages a temporary directory containing byte-identical
  copies of only the unapplied `.sql` files with monotonic `when` values above
  `dbMaxWhen` and passes `--config` to `drizzle-kit migrate`.

## Static cross-track check

PR validation and release creation run `.github/scripts/check-migration-upgrades.py`.
It checks upgrades within a line and from every older stable line (`release/X.Y`)
to `main`:

- Every migration in a source release track must exist by exact SHA-256 SQL hash
  in the target track (or be covered in `upgrade-repairs.json`). Migrations must
  always land on `main` first.
- Every journal must have unique SQL SHA-256 hashes across all entries.
- Legacy tracks (`release/1.3`, `release/1.4`) and pre-epoch migrations remain
  bound by the strict prefix/watermark rule.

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
```

## Backporting a migration (`release/1.5+` only)

Only backport expand-only, rollout-safe migrations (`CREATE TABLE`, nullable
`ADD COLUMN`, `ADD COLUMN ... DEFAULT <const> NOT NULL`, `CREATE INDEX`,
idempotent backfills) that do not depend on un-backported `main` schema objects
and commute with skipped `main` migrations:

1. Land the PR on `main` first.
2. For automated handling via the Backport Fixer agent, add both
   `backport release/1.5` and `backport-migrations` to the merged `main` PR.
3. For a manual backport on `backport/release-1.5/pr-<N>`:
   ```sh
   git cherry-pick -x <main-commit-sha>
   # Resolve any non-migration code/schema TypeScript conflicts first, then:
   pnpm --dir platform/backend db:backport-migration
   ```
   `db:backport-migration` restores `release/1.5`'s `migrations/` tip, runs
   `drizzle-kit generate` to build a valid branch-local `meta/*_snapshot.json`
   chain and monotonic `_journal.json` entry on `release/1.5`, copies `main`'s
   exact `.sql` bytes so SHA-256 hashes match `main`, and verifies
   `drizzle-kit check` plus zero remaining schema drift.
4. Run `python3 .github/scripts/check-migration-upgrades.py --base-branch release/1.5`,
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
