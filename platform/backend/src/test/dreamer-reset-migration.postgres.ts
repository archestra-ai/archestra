import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { gzipSync } from "node:zlib";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import pg from "pg";

/**
 * The migration that resets the dreamer's derived data, on real PostgreSQL:
 * a fresh install, and a database populated before it (migrated up to the
 * migration before) that it resets. `ARCHESTRA_MIGRATION_TEST_DATABASE_URL`
 * names a server's maintenance database; the test creates its own
 * `*_test` databases there and drops them. Run from `platform/backend`.
 */

const RESET_TAG = "0704_curvy_invisible_woman";
const BACKEND = process.cwd();
const MIGRATIONS = path.join(BACKEND, "src/database/migrations");
const OPENROUTER = "https://openrouter.reset.test/api/v1";
const OPENROUTER_KEY = "reset-key";
const DREAMER_TASKS = ["dreamer_run", "dreamer_run_v2"];

const adminUrl = process.env.ARCHESTRA_MIGRATION_TEST_DATABASE_URL ?? "";
assert.ok(adminUrl, "ARCHESTRA_MIGRATION_TEST_DATABASE_URL is required");
assert.ok(
  existsSync(path.join(BACKEND, "drizzle.config.ts")),
  "Run from platform/backend",
);

const suffix = randomUUID().slice(0, 8);
const populatedDb = `dreamer_reset_${suffix}_test`;
const freshDb = `dreamer_fresh_${suffix}_test`;
const urlOf = (name: string) => {
  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  return url.toString();
};

// The app's database module reads its URL as it loads: set before importing it.
process.env.ARCHESTRA_DATABASE_URL = urlOf(populatedDb);
const { default: db, initializeDatabase, schema } = await import("@/database");
const { dreamerEvidence } = await import("@/models/dreamer-evidence");
const { default: DreamerRunModel } = await import("@/models/dreamer-run");
const { default: LlmProviderApiKeyModel } =
  await import("@/models/llm-provider-api-key");
const { default: SecretModel } = await import("@/models/secret");
const { deleteOrphanMinerBatches } =
  await import("@/services/dreamer-miner-batch");
const { OpenRouterBatchClient } = await import("@/services/openrouter-batch");
const { mineSession } = await import("@/services/session-upload-dreamer");

const admin = new pg.Client({ connectionString: adminUrl });
const deletedBatches: string[] = [];
const openRouter = setupServer(
  http.delete(`${OPENROUTER}/batches/:id`, ({ params }) => {
    deletedBatches.push(String(params.id));
    return HttpResponse.json({ deleted: true });
  }),
);

/** What the populated database held before the reset. */
const world = {
  organizationId: "",
  alice: "",
  keyId: "",
  /** Mined, with a record: mined again from scratch after the reset. */
  eligible: { codingSessionId: "", pieceKey: "aaaa1111-0001" },
  /** Its miner state names a record its owner deleted. */
  ownerDeleted: "bbbb2222-0001",
  /** Skipped as private: stays skipped. */
  private: "cccc3333-0001",
  /** Withdrawn before the reset. */
  tombstoned: "dddd4444-0001",
  /** An organization whose allowlist names no repo canonical now. */
  invalidOnly: "",
  /** An organization with no allowlist: every repo may be read. */
  unrestricted: "",
};

before(async () => {
  await admin.connect();
  for (const name of [populatedDb, freshDb]) {
    await admin.query(`CREATE DATABASE "${name}"`);
  }
  migrate(urlOf(freshDb));

  const staged = await mkdtemp(path.join(tmpdir(), "dreamer-reset-"));
  try {
    await stageMigrationsBefore(RESET_TAG, staged);
    migrate(urlOf(populatedDb), path.join(staged, "drizzle.config.ts"));
  } finally {
    await rm(staged, { recursive: true, force: true });
  }
  await initializeDatabase();
  await seed();
  migrate(urlOf(populatedDb));
  openRouter.listen({ onUnhandledRequest: "bypass" });
});

after(async () => {
  openRouter.close();
  await db.$client.end();
  for (const name of [populatedDb, freshDb]) {
    await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  }
  await admin.end();
});

test("a fresh install has the new shape and no lesson tables", async () => {
  const fresh = new pg.Client({ connectionString: urlOf(freshDb) });
  await fresh.connect();
  try {
    assert.deepEqual(await shapeOf(fresh), EXPECTED_SHAPE);
  } finally {
    await fresh.end();
  }
});

test("the reset leaves the same shape", async () => {
  assert.deepEqual(await shapeOf(db.$client), EXPECTED_SHAPE);
});

test("every derived row is gone; tombstones, settings and other tasks stay", async () => {
  for (const table of [
    "dreamer_runs",
    "dreamer_insights",
    "dreamer_insight_entries",
    "dreamer_proposals",
    "dreamer_proposal_insights",
    "dreamer_labels",
    "dreamer_applies",
    "dreamer_records",
  ]) {
    assert.equal(await count(`SELECT count(*) FROM ${table}`), 0, table);
  }
  assert.deepEqual(
    await rows(
      `SELECT task_type FROM tasks WHERE task_type = ANY($1) OR payload->>'mark' = 'kept'`,
      [DREAMER_TASKS],
    ),
    [{ task_type: "batch_embedding" }],
  );
  assert.deepEqual(
    await rows(
      "SELECT thresholds, repo_allowlist FROM dreamer_settings WHERE organization_id = $1",
      [world.organizationId],
    ),
    [
      {
        thresholds: { teamPeople: 3 },
        repo_allowlist: ["github.com/acme/demo"],
      },
    ],
  );
  assert.deepEqual(
    await rows(
      "SELECT piece_key, reason FROM dreamer_tombstones WHERE user_id = $1 ORDER BY piece_key",
      [world.alice],
    ),
    [
      // Its record went before the reset: its owner deleted it.
      { piece_key: world.ownerDeleted, reason: "deleted" },
      { piece_key: world.private, reason: "skipped" },
      { piece_key: world.tombstoned, reason: "deleted" },
    ],
  );
});

test("an allowlist left with no canonical repo stays restrictive: empty, never unrestricted", async () => {
  assert.deepEqual(
    await rows(
      "SELECT organization_id, repo_allowlist FROM dreamer_settings WHERE organization_id = ANY($1) ORDER BY organization_id",
      [[world.invalidOnly, world.unrestricted]],
    ),
    [
      { organization_id: world.invalidOnly, repo_allowlist: [] },
      { organization_id: world.unrestricted, repo_allowlist: null },
    ].sort((a, b) => a.organization_id.localeCompare(b.organization_id)),
  );
});

test("each piece's record and checkpoint go; skips, other fields and odd shapes stay", async () => {
  const states = new Map(
    (
      await rows<{ session_id: string; miner_state: unknown }>(
        "SELECT session_id, miner_state FROM coding_sessions WHERE user_id = $1",
        [world.alice],
      )
    ).map((row) => [row.session_id, row.miner_state]),
  );
  assert.deepEqual(states.get(world.eligible.pieceKey), {
    minerVersion: "0.9.0",
    pieces: {
      [world.eligible.pieceKey]: {
        record: null,
        checkpoint: null,
        skipped: null,
        reviewedAt: "2026-12-01",
      },
      [`${world.eligible.pieceKey}-c1`]: 7,
    },
  });
  assert.deepEqual(states.get(world.private), {
    minerVersion: "0.9.0",
    pieces: {
      [world.private]: { record: null, checkpoint: null, skipped: "private" },
    },
  });
  assert.equal(states.get("no-state"), null);
  assert.deepEqual(states.get("no-pieces"), {
    minerVersion: "0.9.0",
    pieces: {},
  });
  assert.deepEqual(states.get("odd-pieces"), {
    minerVersion: "0.9.0",
    pieces: [],
  });
});

test("the first run's reconcile tombstones nothing more, and a tombstoned piece stays withdrawn", async () => {
  const tombstones = await count("SELECT count(*) FROM dreamer_tombstones");
  const reconciled = await dreamerEvidence.reconcile(world.organizationId);
  assert.deepEqual(reconciled, { records: 0, snapshots: 0 });
  assert.equal(
    await count("SELECT count(*) FROM dreamer_tombstones"),
    tombstones,
  );
  const read = await dreamerEvidence.read({
    piece: {
      organizationId: world.organizationId,
      userId: world.alice,
      pieceKey: world.tombstoned,
    },
    promptHashes: null,
  });
  assert.equal(read.tombstoned, true);
});

test("a Miner batch of a deleted run is deleted at OpenRouter by the first sweep, and forgotten", async () => {
  assert.deepEqual(
    await rows("SELECT batch_id, run_id FROM dreamer_miner_batches"),
    [{ batch_id: "batch-before-reset", run_id: null }],
  );
  assert.equal(await deleteOrphanMinerBatches(world.organizationId), 0);
  assert.deepEqual(deletedBatches, ["batch-before-reset"]);
  assert.equal(await count("SELECT count(*) FROM dreamer_miner_batches"), 0);
});

test("an eligible session is mined again once, then is up to date", async () => {
  const run = await DreamerRunModel.create({
    organizationId: world.organizationId,
    startedByUserId: null,
    pipelineVersion: "test",
  });
  const claimed = await DreamerRunModel.claim(run.id);
  assert.ok(claimed);
  const lease = { id: run.id, claim: claimed.claim };
  let calls = 0;
  const mine = () =>
    mineSession({
      codingSessionId: world.eligible.codingSessionId,
      ask: async () => {
        calls += 1;
        return {
          text: JSON.stringify({
            problems: [{ id: "", what: "The deploy login expired again" }],
          }),
          usage: { inputTokens: 1, outputTokens: 1 },
        };
      },
      signal: new AbortController().signal,
      lease,
    });

  assert.equal(await mine(), "succeeded");
  assert.equal(calls, 1);
  assert.deepEqual(
    await rows(
      "SELECT session_id, problems->0->>'what' AS what FROM dreamer_records WHERE user_id = $1",
      [world.alice],
    ),
    [
      {
        session_id: world.eligible.pieceKey,
        what: "The deploy login expired again",
      },
    ],
  );
  assert.equal(await mine(), "succeeded");
  assert.equal(calls, 1);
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

async function shapeOf(client: pg.Client | pg.Pool) {
  const tables: Record<string, boolean> = {};
  for (const table of Object.keys(EXPECTED_SHAPE.tables)) {
    const result = await client.query(
      "SELECT to_regclass($1) IS NOT NULL AS present",
      [`public.${table}`],
    );
    tables[table] = result.rows[0].present;
  }
  const nullable: Record<string, string> = {};
  for (const column of Object.keys(EXPECTED_SHAPE.nullable)) {
    const [table, name] = column.split(".");
    const result = await client.query(
      "SELECT is_nullable FROM information_schema.columns WHERE table_name = $1 AND column_name = $2",
      [table, name],
    );
    nullable[column] = result.rows[0]?.is_nullable;
  }
  return { tables, nullable };
}

/**
 * The repo's migration runner on the database; with `config`, drizzle-kit
 * on the migrations that config names.
 */
function migrate(url: string, config?: string) {
  const args = config
    ? [
        path.join(BACKEND, "node_modules/drizzle-kit/bin.cjs"),
        "migrate",
        `--config=${config}`,
      ]
    : [path.join(BACKEND, "scripts/migrate-with-lock.mjs")];
  const result = spawnSync(process.execPath, args, {
    cwd: BACKEND,
    env: { ...process.env, ARCHESTRA_DATABASE_URL: url },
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
 * Dreamer data as the version before the reset kept it, lessons and legacy
 * nulls included. Its tables are written in their own SQL: the app's schema
 * is the one after the reset.
 */
async function seed() {
  world.organizationId = randomUUID();
  await db.insert(schema.organizationsTable).values({
    id: world.organizationId,
    name: "Reset test",
    slug: `reset-${suffix}`,
    createdAt: new Date(),
  });
  for (const name of ["invalidOnly", "unrestricted"] as const) {
    world[name] = randomUUID();
    await db.insert(schema.organizationsTable).values({
      id: world[name],
      name,
      slug: `reset-${name.toLowerCase()}-${suffix}`,
      createdAt: new Date(),
    });
  }
  world.alice = randomUUID();
  await db.insert(schema.usersTable).values({
    id: world.alice,
    name: "Alice",
    email: `${world.alice}@example.com`,
  });
  const secret = await SecretModel.create({
    name: "openrouter",
    secret: { apiKey: OPENROUTER_KEY },
  });
  const key = await LlmProviderApiKeyModel.create({
    organizationId: world.organizationId,
    secretId: secret.id,
    name: "OpenRouter",
    provider: "openrouter",
    scope: "org",
    userId: null,
    baseUrl: OPENROUTER,
  });
  world.keyId = key.id;

  const day = new Date().toISOString().slice(0, 10);
  const session = async (sessionId: string, minerState: unknown) => {
    const text = `${[0, 1, 2]
      .map((n) =>
        JSON.stringify({
          type: "user",
          timestamp: `${day}T10:${String(5 * n).padStart(2, "0")}:00Z`,
          message: { role: "user", content: `prompt ${n}` },
        }),
      )
      .join("\n")}\n`;
    const [row] = await db
      .insert(schema.codingSessionsTable)
      .values({
        organizationId: world.organizationId,
        userId: world.alice,
        clientId: "claude-code",
        sessionId,
        repo: "https://github.com/acme/app.git",
        project: "app",
        title: "",
        files: [],
        minerState: minerState as never,
      })
      .returning({ id: schema.codingSessionsTable.id });
    await db.insert(schema.codingSessionFilesTable).values({
      codingSessionId: row.id,
      path: `${sessionId}.jsonl`,
      size: Buffer.byteLength(text),
      sha256: randomUUID(),
      data: gzipSync(text),
    });
    return row.id;
  };
  const record = { tasks: [], problems: [] };
  const checkpoint = { miner_version: "0.9.0", events: 3, hash: "h" };
  world.eligible.codingSessionId = await session(world.eligible.pieceKey, {
    minerVersion: "0.9.0",
    pieces: {
      [world.eligible.pieceKey]: {
        record,
        checkpoint,
        skipped: null,
        reviewedAt: "2026-12-01",
      },
      [`${world.eligible.pieceKey}-c1`]: 7,
    },
  });
  await session(world.ownerDeleted, {
    minerVersion: "0.9.0",
    pieces: { [world.ownerDeleted]: { record, checkpoint, skipped: null } },
  });
  await session(world.private, {
    minerVersion: "0.9.0",
    pieces: {
      [world.private]: { record: null, checkpoint: null, skipped: "private" },
    },
  });
  await session("no-state", null);
  await session("no-pieces", { minerVersion: "0.9.0", pieces: {} });
  await session("odd-pieces", { minerVersion: "0.9.0", pieces: [] });

  const client = await db.$client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('dreamer.v2', 'on', true)");
    const q = async (text: string, values: unknown[] = []) =>
      (await client.query(text, values)).rows;
    const org = world.organizationId;
    const alice = world.alice;
    await q(
      `INSERT INTO dreamer_settings (organization_id, thresholds, repo_allowlist) VALUES ($1, '{"teamPeople": 3}', $2)`,
      // As the normalizer before the reset stored `.../demo.GIT`, `.../demo`
      // and `.../.GIT`.
      [
        org,
        [
          "github.com/acme/demo.git",
          "github.com/acme/demo",
          "github.com/acme/.git",
        ],
      ],
    );
    await q(
      `INSERT INTO dreamer_settings (organization_id, thresholds, repo_allowlist) VALUES ($1, '{}', $2), ($3, '{}', NULL)`,
      [world.invalidOnly, ["github.com/acme/.git"], world.unrestricted],
    );
    await q(
      `INSERT INTO dreamer_tombstones (organization_id, user_id, piece_key, reason, direct) VALUES ($1, $2, $3, 'deleted', true)`,
      [org, alice, world.tombstoned],
    );
    const [done] = await q(
      `INSERT INTO dreamer_runs (organization_id, seq, status, pipeline_version) VALUES ($1, 1, 'done', 'v') RETURNING id`,
      [org],
    );
    const [running] = await q(
      `INSERT INTO dreamer_runs (organization_id, seq, status, pipeline_version, state) VALUES ($1, 2, 'running', 'v', '{"stage": "miner"}') RETURNING id`,
      [org],
    );
    await q(
      `INSERT INTO dreamer_miner_batches (id, batch_id, organization_id, run_id, llm_api_key_id, account, models, custom_ids, sent_at)
       VALUES ($1, 'batch-before-reset', $2, $3, $4, $5, '["m"]', '["c"]', now())`,
      [
        randomUUID(),
        org,
        running.id,
        world.keyId,
        new OpenRouterBatchClient({
          baseUrl: OPENROUTER,
          apiKey: OPENROUTER_KEY,
        }).account,
      ],
    );
    const [rec] = await q(
      `INSERT INTO dreamer_records (organization_id, user_id, session_id, repo, project, day, title, prompts_reviewed, miner_version, problems)
       VALUES ($1, $2, $3, 'https://github.com/acme/app.git', 'app', $4, 't', 3, '0.9.0', '[{"id": "p0", "what": "w"}]') RETURNING id`,
      [org, alice, world.eligible.pieceKey, day],
    );
    const [insight] = await q(
      `INSERT INTO dreamer_insights (organization_id, what, created_run_id, updated_run_id) VALUES ($1, 'kindless', $2, $2) RETURNING id`,
      [org, done.id],
    );
    await q(
      `INSERT INTO dreamer_insight_entries (insight_id, record_id, entry_id, added_run_id) VALUES ($1, $2, 'p0', $3)`,
      [insight.id, rec.id, done.id],
    );
    const [lesson] = await q(
      `INSERT INTO dreamer_lessons (organization_id, run_id, text, change_kind, scope) VALUES ($1, $2, 'l', 'rule', 'personal') RETURNING id`,
      [org, done.id],
    );
    await q(
      `INSERT INTO dreamer_lesson_insights (lesson_id, insight_id) VALUES ($1, $2)`,
      [lesson.id, insight.id],
    );
    await q(
      `INSERT INTO dreamer_lesson_entries (lesson_id, record_id, entry_id) VALUES ($1, $2, 'p0')`,
      [lesson.id, rec.id],
    );
    // Citations null: one from before snapshots.
    const [proposal] = await q(
      `INSERT INTO dreamer_proposals (organization_id, run_id, change_kind, scope, target, body, sessions_n, sessions_m)
       VALUES ($1, $2, 'rule', 'personal', 'CLAUDE.md', '{}', 1, 1) RETURNING id`,
      [org, done.id],
    );
    await q(
      `INSERT INTO dreamer_proposal_lessons (proposal_id, lesson_id) VALUES ($1, $2)`,
      [proposal.id, lesson.id],
    );
    await q(
      `INSERT INTO dreamer_labels (organization_id, target_type, target_id, label) VALUES ($1, 'proposal', $2, 'good')`,
      [org, proposal.id],
    );
    await q(
      `INSERT INTO dreamer_applies (organization_id, proposal_id, sink, state) VALUES ($1, $2, 'pull_request', 'done')`,
      [org, proposal.id],
    );
    await q(
      `INSERT INTO dreamer_setups (organization_id, user_id, setup) VALUES ($1, $2, '{}')`,
      [org, alice],
    );
    for (const [taskType, mark] of [
      ...DREAMER_TASKS.map((type) => [type, "gone"]),
      ["batch_embedding", "kept"],
    ]) {
      await q(
        `INSERT INTO tasks (task_type, payload) VALUES ($1, jsonb_build_object('mark', $2::text))`,
        [taskType, mark],
      );
    }
    await q("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function rows<T = Record<string, unknown>>(
  text: string,
  values: unknown[] = [],
): Promise<T[]> {
  return (await db.$client.query(text, values)).rows as T[];
}

async function count(text: string): Promise<number> {
  const [row] = await rows<{ count: string }>(text);
  return Number(row.count);
}
