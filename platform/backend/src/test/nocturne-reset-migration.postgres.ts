import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import pg from "pg";

/**
 * The migration that resets the nocturne's derived data, on real PostgreSQL:
 * a database populated before it (migrated up to the migration before) that
 * it resets. `ARCHESTRA_MIGRATION_TEST_DATABASE_URL` names a server's
 * maintenance database; the test creates its own `*_test` database there and
 * drops it. Run from `platform/backend`.
 */

const RESET_TAG = "0707_curvy_invisible_woman";
const BACKEND = process.cwd();
const MIGRATIONS = path.join(BACKEND, "src/database/migrations");

const adminUrl = process.env.ARCHESTRA_MIGRATION_TEST_DATABASE_URL ?? "";
assert.ok(adminUrl, "ARCHESTRA_MIGRATION_TEST_DATABASE_URL is required");
assert.ok(
  existsSync(path.join(BACKEND, "drizzle.config.ts")),
  "Run from platform/backend",
);

const dbName = `nocturne_reset_${randomUUID().slice(0, 8)}_test`;
const dbUrl = new URL(adminUrl);
dbUrl.pathname = `/${dbName}`;

// The app's database module reads its URL as it loads: set before importing it.
process.env.ARCHESTRA_DATABASE_URL = dbUrl.toString();
const { default: db, initializeDatabase, schema } = await import("@/database");

const admin = new pg.Client({ connectionString: adminUrl });
const org = randomUUID();
/** An organization whose allowlist names no repo canonical now. */
const invalidOnly = randomUUID();
/** An organization with no allowlist: every repo may be read. */
const unrestricted = randomUUID();
const alice = randomUUID();
const piece = {
  /** Mined, with a record: mined again from scratch after the reset. */
  eligible: "aaaa1111-0001",
  /** Its miner state names a record its owner deleted. */
  ownerDeleted: "bbbb2222-0001",
  /** Skipped as private: stays skipped. */
  private: "cccc3333-0001",
  /** Withdrawn before the reset. */
  tombstoned: "dddd4444-0001",
};
const minerState = (pieces: unknown) => ({ minerVersion: "0.9.0", pieces });
const unmined = { record: null, checkpoint: null };
/** Each session's miner state after the reset, by its piece. */
const RESET_STATES: Record<string, unknown> = {
  [piece.eligible]: minerState({
    [piece.eligible]: { ...unmined, skipped: null, reviewedAt: "d" },
    [`${piece.eligible}-c1`]: 7,
  }),
  [piece.ownerDeleted]: minerState({ [piece.ownerDeleted]: unmined }),
  [piece.private]: minerState({
    [piece.private]: { ...unmined, skipped: "private" },
  }),
  "no-state": null,
  "no-pieces": minerState({}),
  "odd-pieces": minerState([]),
};

let initialized = false;

before(async () => {
  await admin.connect();
  await admin.query(`CREATE DATABASE "${dbName}"`);
  const staged = await mkdtemp(path.join(tmpdir(), "nocturne-reset-"));
  try {
    await stageMigrationsBefore(RESET_TAG, staged);
    migrate(path.join(staged, "drizzle.config.ts"));
  } finally {
    await rm(staged, { recursive: true, force: true });
  }
  await initializeDatabase();
  initialized = true;
  await seed();
  migrate();
});

// A failed `before` must still release the admin client, or its open socket
// keeps node:test waiting forever.
after(async () => {
  try {
    if (initialized) await db.$client.end();
    await admin.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
  } finally {
    await admin.end();
  }
});

test("the reset leaves the new shape and no lesson tables", async () => {
  const { tables, nullable } = EXPECTED_SHAPE;
  assert.deepEqual(
    await value(
      `SELECT json_build_object(
        'tables', (SELECT json_object_agg(t, to_regclass('public.' || t) IS NOT NULL) FROM unnest($1::text[]) t),
        'nullable', (SELECT json_object_agg(c, i.is_nullable) FROM unnest($2::text[]) c
          LEFT JOIN information_schema.columns i
            ON i.table_name = split_part(c, '.', 1) AND i.column_name = split_part(c, '.', 2)))`,
      [Object.keys(tables), Object.keys(nullable)],
    ),
    EXPECTED_SHAPE,
  );
});

test("every derived row and nocturne task is gone; tombstones, other tasks and Miner batches stay", async () => {
  const derived = [
    "dreamer_runs",
    "dreamer_insights",
    "dreamer_insight_entries",
    "dreamer_proposals",
    "dreamer_proposal_insights",
    "dreamer_labels",
    "dreamer_applies",
    "dreamer_records",
  ].map((table) => `(SELECT count(*) FROM ${table})`);
  assert.deepEqual(
    await value(`SELECT json_build_object(
      'derived', ${derived.join(" + ")},
      'tasks', (SELECT json_agg(task_type) FROM tasks WHERE payload ? 'seeded'),
      'batchRuns', (SELECT json_agg(run_id) FROM dreamer_miner_batches),
      'tombstones', (SELECT json_object_agg(piece_key, reason) FROM dreamer_tombstones))`),
    {
      derived: 0,
      tasks: ["batch_embedding"],
      // Left without its run, so the first run's sweep deletes it at OpenRouter.
      batchRuns: [null],
      tombstones: {
        // Its record went before the reset: its owner deleted it.
        [piece.ownerDeleted]: "deleted",
        [piece.private]: "skipped",
        [piece.tombstoned]: "deleted",
      },
    },
  );
});

test("settings stay, allowlists rewritten canonical; one left with none stays restrictive, never unrestricted", async () => {
  assert.deepEqual(
    await value(
      "SELECT json_object_agg(organization_id, json_build_array(thresholds, repo_allowlist)) FROM dreamer_settings",
    ),
    {
      [org]: [{ teamPeople: 3 }, ["github.com/acme/demo"]],
      [invalidOnly]: [{}, []],
      [unrestricted]: [{}, null],
    },
  );
});

test("each piece's record and checkpoint go; skips, other fields and odd shapes stay", async () => {
  assert.deepEqual(
    await value(
      "SELECT json_object_agg(session_id, miner_state) FROM coding_sessions",
    ),
    RESET_STATES,
  );
});

// === internal ===

const EXPECTED_SHAPE = {
  tables: {
    dreamer_lessons: false,
    dreamer_lesson_entries: false,
    dreamer_lesson_insights: false,
    dreamer_proposal_lessons: false,
    dreamer_setups: false,
    dreamer_proposal_insights: true,
  },
  nullable: {
    "dreamer_insights.kind": "NO",
    "dreamer_insights.no_change": "YES",
    "dreamer_proposals.citations": "NO",
    // Neither read nor written: no label needs one.
    "dreamer_labels.scope": "YES",
    "dreamer_labels.pieces": "NO",
    "dreamer_records.friction": "NO",
    "dreamer_records.entry_id_floor": "NO",
    "dreamer_records.prompt_hashes": "NO",
  },
};

/**
 * The repo's migration runner on the database; with `config`, drizzle-kit
 * on the migrations that config names.
 */
function migrate(config?: string) {
  const args = config
    ? [
        path.join(BACKEND, "node_modules/drizzle-kit/bin.cjs"),
        "migrate",
        `--config=${config}`,
      ]
    : [path.join(BACKEND, "scripts/migrate-with-lock.mjs")];
  const result = spawnSync(process.execPath, args, {
    cwd: BACKEND,
    encoding: "utf8",
  });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
}

/** The migrations before `tag` in `dir`, with a drizzle config that applies them. */
async function stageMigrationsBefore(tag: string, dir: string) {
  const out = path.join(dir, "migrations");
  await cp(MIGRATIONS, out, { recursive: true });
  const journalPath = path.join(out, "meta/_journal.json");
  const journal = JSON.parse(await readFile(journalPath, "utf8")) as {
    entries: Array<{ tag: string }>;
  };
  const cut = journal.entries.findIndex((entry) => entry.tag === tag);
  assert.ok(cut > 0, `No migration ${tag}`);
  journal.entries = journal.entries.slice(0, cut);
  await writeFile(journalPath, JSON.stringify(journal));
  await writeFile(
    path.join(dir, "drizzle.config.ts"),
    `import baseConfig from ${JSON.stringify(path.join(BACKEND, "drizzle.config.ts"))};\n` +
      `export default { ...baseConfig, out: ${JSON.stringify(out)} };\n`,
  );
}

/**
 * Nocturne data as the version before the reset kept it, lessons and legacy
 * nulls included, in its own SQL: the app's schema is the one after the
 * reset. Records and entries are written only where nocturne v2 says so.
 */
async function seed() {
  for (const id of [org, invalidOnly, unrestricted]) {
    await db
      .insert(schema.organizationsTable)
      .values({ id, name: id, slug: id, createdAt: new Date() });
  }
  await db
    .insert(schema.usersTable)
    .values({ id: alice, name: "Alice", email: `${alice}@example.com` });
  const mined = {
    record: { tasks: [], problems: [] },
    checkpoint: { miner_version: "0.9.0", events: 3, hash: "h" },
  };
  const states = JSON.stringify({
    ...RESET_STATES,
    [piece.eligible]: minerState({
      [piece.eligible]: { ...mined, skipped: null, reviewedAt: "d" },
      [`${piece.eligible}-c1`]: 7,
    }),
    [piece.ownerDeleted]: minerState({ [piece.ownerDeleted]: mined }),
  });
  await db.$client.query(`
    BEGIN;
    SELECT set_config('dreamer.v2', 'on', true);
    INSERT INTO coding_sessions (organization_id, user_id, client_id, session_id, repo, project, title, files, miner_state)
      SELECT '${org}', '${alice}', 'claude-code', s.key, '', 'app', '', '[]',
        NULLIF(s.value, 'null')
      FROM jsonb_each('${states}'::jsonb) s;
    -- As the normalizer before the reset stored .../demo.GIT, .../demo and .../.GIT.
    INSERT INTO dreamer_settings (organization_id, thresholds, repo_allowlist) VALUES
      ('${org}', '{"teamPeople": 3}', ARRAY['github.com/acme/demo.git', 'github.com/acme/demo', 'github.com/acme/.git']),
      ('${invalidOnly}', '{}', ARRAY['github.com/acme/.git']),
      ('${unrestricted}', '{}', NULL);
    INSERT INTO dreamer_tombstones (organization_id, user_id, piece_key, reason, direct)
      VALUES ('${org}', '${alice}', '${piece.tombstoned}', 'deleted', true);
    INSERT INTO tasks (task_type, payload) VALUES ('nocturne_run', '{"seeded": true}'), ('nocturne_run_v2', '{"seeded": true}'), ('batch_embedding', '{"seeded": true}');
    WITH run AS (
      INSERT INTO dreamer_runs (organization_id, seq, status, pipeline_version) VALUES ('${org}', 1, 'done', 'v') RETURNING id
    ), llm_key AS (
      INSERT INTO chat_api_keys (organization_id, name, provider) VALUES ('${org}', 'k', 'openrouter') RETURNING id
    ), batch AS (
      INSERT INTO dreamer_miner_batches (id, batch_id, organization_id, run_id, llm_api_key_id, account, models, custom_ids, sent_at)
        SELECT gen_random_uuid(), 'b', '${org}', run.id, llm_key.id, 'a', '["m"]', '["c"]', now() FROM run, llm_key
    ), rec AS (
      INSERT INTO dreamer_records (organization_id, user_id, session_id, repo, project, day, title, prompts_reviewed, miner_version, problems)
        VALUES ('${org}', '${alice}', '${piece.eligible}', '', 'app', '2026-12-01', 't', 3, '0.9.0', '[{"id": "p0", "what": "w"}]') RETURNING id
    ), insight AS (
      INSERT INTO dreamer_insights (organization_id, what, created_run_id, updated_run_id) SELECT '${org}', 'kindless', id, id FROM run RETURNING id
    ), entry AS (
      INSERT INTO dreamer_insight_entries (insight_id, record_id, entry_id, added_run_id) SELECT insight.id, rec.id, 'p0', run.id FROM insight, rec, run
    ), lesson AS (
      INSERT INTO dreamer_lessons (organization_id, run_id, text, change_kind, scope) SELECT '${org}', id, 'l', 'rule', 'personal' FROM run RETURNING id
    ), lesson_insight AS (
      INSERT INTO dreamer_lesson_insights (lesson_id, insight_id) SELECT lesson.id, insight.id FROM lesson, insight
    ), lesson_entry AS (
      INSERT INTO dreamer_lesson_entries (lesson_id, record_id, entry_id) SELECT lesson.id, rec.id, 'p0' FROM lesson, rec
    ), proposal AS (
      -- Citations null: one from before snapshots.
      INSERT INTO dreamer_proposals (organization_id, run_id, change_kind, scope, target, body, sessions_n, sessions_m)
        SELECT '${org}', id, 'rule', 'personal', 'CLAUDE.md', '{}', 1, 1 FROM run RETURNING id
    ), proposal_lesson AS (
      INSERT INTO dreamer_proposal_lessons (proposal_id, lesson_id) SELECT proposal.id, lesson.id FROM proposal, lesson
    ), label AS (
      INSERT INTO dreamer_labels (organization_id, target_type, target_id, label) SELECT '${org}', 'proposal', id, 'good' FROM proposal
    ), apply AS (
      INSERT INTO dreamer_applies (organization_id, proposal_id, sink, state) SELECT '${org}', id, 'pull_request', 'done' FROM proposal
    )
    INSERT INTO dreamer_setups (organization_id, user_id, setup) VALUES ('${org}', '${alice}', '{}');
    COMMIT;
  `);
}

/** The one value of a one-row, one-column query. */
async function value(text: string, values?: unknown[]): Promise<unknown> {
  const [row] = (await db.$client.query(text, values)).rows;
  return Object.values(row)[0];
}
