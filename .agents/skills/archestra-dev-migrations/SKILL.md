---
name: archestra-dev-migrations
description: Use when changing Drizzle schemas, generating migrations, editing migration SQL, creating data-only migrations, diagnosing drizzle-kit check failures, or resolving migration/generated-client conflicts.
---

# Archestra Database Migrations

Use this skill for migration work.

Run commands from `platform/` unless specifically instructed otherwise.

## Large / hot tables

If the migration touches the `interactions` table (or any other very large,
write-hot table), read `archestra-dev-interactions-migrations` first. A blocking
operation on that table stalls the LLM proxy's write path, and its most common
trap — rebuilding an index inside a transactional migration — cannot be made
concurrent. That skill covers safe vs risky operations and a read-only audit of
the staging table.

## Merge/rebase conflicts

When git reports merge/rebase conflicts in Drizzle migration metadata or generated clients on a feature branch targeting `main`, follow `resolve-conflicts.md` instead of the normal migration flow.

That subpage overrides the default working directory rule and runs its procedure from the repo root where needed.

## Backporting migrations to `release/1.3+`

Schema migrations are never backported to `release/1.2` or older lines, nor to a `release/X.Y` branch that does not yet carry `scripts/backport-migration.mjs` and `scripts/stage-pending-migrations.mjs`. On maintained `release/1.3+` branches (`release/1.3`, `release/1.4`, `release/1.5`, and newer) with the tooling present, occasional strictly expand-only (never `allow-breaking`), commutative migrations that already merged to `main` can be backported — including different subsets of backports across `1.3`, `1.4`, and `1.5`:

1. Cherry-pick the `main` commit onto `backport/release-X.Y/pr-<N>` (`git cherry-pick -x <sha>`), and resolve any non-migration TypeScript conflicts first.
2. Never keep `main`'s `meta/NNNN_snapshot.json` or `_journal.json` entry on the release branch. Instead, from `platform/`, run:
   ```bash
   pnpm --dir backend db:backport-migration
   ```
   This rejects `allow-breaking` migrations, resets `migrations/` to the release branch's tip, runs `drizzle-kit generate` to create a valid branch-local snapshot chain and compact fork-gap journal timestamp (`maxPriorWhen + 1`), copies `main`'s exact `.sql` bytes so the SHA-256 SQL hash matches `main`, and checks for zero schema drift.
3. Verify cross-track upgrade convergence from `platform/` (also enforced automatically on open PRs and in the merge queue by `.github/workflows/database-migration-checks.yml` — including pre-merge SQL & schema backport simulation on real PostgreSQL 18 whenever a `main` PR carries `backport release/X.Y` + `backport-migrations`):
   ```bash
   python3 ../.github/scripts/check-migration-upgrades.py --base-branch release/X.Y
   pnpm --dir backend check:migrations
   pnpm --dir backend test:migration-upgrades
   ARCHESTRA_MIGRATION_TEST_DATABASE_URL=postgresql://archestra:archestra_dev_password@127.0.0.1:5432/postgres \
     pnpm --dir backend check:migration-backports:postgres --base-branch release/X.Y
   ```

## Common commands

```bash
pnpm db:generate
pnpm --dir backend exec drizzle-kit check
pnpm --dir backend check:migrations
pnpm db:migrate
pnpm db:studio
```

Ask before applying migrations locally if the command will modify database state. Generating migrations and checking consistency are safe.

## Schema migrations

When creating migrations that include schema changes and data migration logic:

1. Update the Drizzle schema files with the schema changes.
2. Run `pnpm db:generate`.
3. Add the data migration SQL to the generated file.
4. Run `pnpm --dir backend exec drizzle-kit check` and `pnpm --dir backend check:migrations`
   to verify consistency and journal ordering.

Drizzle creates a migration with a generated name such as `0119_military_alice.sql`. Use that generated filename. Never create manually named migration files because Drizzle tracks migrations through `backend/src/database/migrations/meta/_journal.json`, which references generated file names.

## Data migration SQL

Data migration SQL can include statements such as `INSERT`, `UPDATE`, and other data-changing statements inside the generated migration file.

Keep schema DDL before data migration statements when the data migration references newly created tables or columns.

Always verify with `pnpm --dir backend exec drizzle-kit check` and
`pnpm --dir backend check:migrations` after editing generated SQL.

## Custom data-only migrations

For pure data migrations with no schema changes, create an empty custom migration tracked by Drizzle:

```bash
pnpm --dir backend exec drizzle-kit generate --custom --name=<descriptive-name>
```

Then add the SQL to the generated file and run:

```bash
pnpm --dir backend exec drizzle-kit check
```

## Database connection

PostgreSQL runs in Kubernetes when managed by Tilt.

```bash
kubectl exec -n archestra-dev postgresql-0 -- env PGPASSWORD=archestra_dev_password psql -U archestra -d archestra_dev
```

Useful read-only inspection commands inside `psql` include `\dt`, `\d table_name`, and `SELECT COUNT(*) FROM drizzle.__drizzle_migrations;`.
