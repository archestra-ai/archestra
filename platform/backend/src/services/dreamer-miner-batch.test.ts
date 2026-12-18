import { setTimeout as sleep } from "node:timers/promises";
import { gzipSync } from "node:zlib";
import { eq, sql } from "drizzle-orm";
import { HttpResponse, http } from "msw";
import { vi } from "vitest";
import config from "@/config";
import db, { schema } from "@/database";
import {
  LlmProviderApiKeyModelLinkModel,
  ModelModel,
  OrganizationModel,
} from "@/models";
import CodingSessionModel from "@/models/coding-session";
import DreamerRunModel from "@/models/dreamer-run";
import DreamerSettingsModel from "@/models/dreamer-settings";
import {
  sha256,
  signedInDevice,
} from "@/routes/session-upload/session-upload.test-helpers";
import { secretManager } from "@/secrets-manager";
import { encodeOpenAiCodexCredential } from "@/services/openai-codex-credentials";
import { TaskInterruptedByShutdownError } from "@/task-queue/task-interrupted-error";
import { TaskQueueService } from "@/task-queue/task-queue";
import { TaskReschedule } from "@/task-queue/task-reschedule";
import { describe, expect, test } from "@/test";
import { useMswServer } from "@/test/msw";
import { codexStreamResponse } from "@/test/openai-codex-backend";
import { enqueueDreamerRun } from "./dreamer";
import { handleDreamerRun } from "./dreamer-job";
import {
  advanceMinerBatch,
  MinerBatchStateSchema,
  startMinerBatch,
} from "./dreamer-miner-batch";
import { getDreamerSettings } from "./dreamer-settings";

const BASE_URL = "https://openrouter.test/api/v1";
const MINER_MODEL = "acme/miner-model";
const RUN_MODEL = "acme/run-model";
const CODEX_MODEL = "gpt-5";
const PRICE = { prompt: 0.000001, completion: 0.000002 };
const USAGE = { prompt_tokens: 100, completion_tokens: 20 };
/** The cost a batch reports per request, when its results give none. */
const BATCH_COST_EACH = 0.0001;
/** A Miner's record of one problem, whatever the session. */
const MINED = JSON.stringify({
  problems: [{ id: "", what: "The deploy login expired once more" }],
});
/** The Grouper groups nothing: the run ends with no insight. */
const GROUPED_NOTHING = JSON.stringify({ into: [], new: [] });
const SESSIONS = ["aaaa1111-0001", "bbbb2222-0002", "cccc3333-0003"];
/** The Miner key's secret, which names its OpenRouter account here. */
const ACCOUNT = "test-key";

const server = useMswServer();

/**
 * OpenRouter as the Miner's batches and the run's calls reach it: batches
 * are kept in memory, each reports `script` in turn on its reads (the last
 * status stays), and each request is answered by `answer`.
 */
function fakeOpenRouter(options: {
  /**
   * `stored_lost`: the batch is kept but the send gets no answer; `lost`:
   * neither; `garbled`: kept, and the success answer cannot be read.
   */
  post?: "ok" | "stored_lost" | "lost" | "garbled";
  /** Keys that reach another key's account, by key. */
  sameAccountAs?: Record<string, string>;
  /** `refused`: listing batches always answers 403. */
  list?: "ok" | "refused";
  /**
   * Someone else's batch of the Miner's model, as many requests, created
   * now in the same account: it reports `rival.status`.
   */
  rival?: { status: string };
  script?: string[];
  batchVariant?: boolean;
  answer?: (request: { batch: number; index: number }) => FakeResult;
  /** Called when results are read, before they are answered. */
  onResults?: () => void;
  /** A finished batch's results never come (409). */
  resultsNeverReady?: boolean;
  /** The first delete of each batch answers 409. */
  deleteConflictsOnce?: boolean;
  /** Results carry no usage of their own; the batch has the whole. */
  batchUsageOnly?: boolean;
  /** Whether a running batch may be cancelled (403 when not, as by default). */
  cancel?: "ok" | "refused";
  /** Keys every batch call of which answers 401; it may change. */
  refusedKeys?: Set<string>;
  /** The batch is kept, and its send answered with this status. */
  postStatus?: number;
  /** Listed batches do not say how many requests they hold. */
  noRequestCounts?: boolean;
  /** The list always says it has more: it cannot be read to its end. */
  listEndless?: boolean;
  /** Result pages say they have more, with no cursor to read it by. */
  resultsIncomplete?: boolean;
}) {
  const script = options.script ?? ["completed"];
  const answer = options.answer ?? (() => ok(MINED));
  const batches: FakeBatch[] = [
    // Someone else's batch of another model, listed too.
    {
      id: "batch-other",
      account: ACCOUNT,
      model: "other/model",
      createdAt: Math.floor(Date.now() / 1000),
      requests: [{ custom_id: "x", body: {} }],
      reads: 0,
      deleted: false,
      deleteTries: 0,
      cancelled: false,
    },
  ];
  const rival = options.rival;
  if (rival) {
    batches.push({
      id: "batch-rival",
      account: ACCOUNT,
      model: `${MINER_MODEL}-20261201`,
      createdAt: Math.floor(Date.now() / 1000),
      requests: SESSIONS.map((_, n) => ({
        custom_id: `theirs-${n}`,
        body: {},
      })),
      reads: 0,
      deleted: false,
      deleteTries: 0,
      cancelled: false,
      status: () => rival.status,
    });
  }
  const seen = {
    posts: 0,
    reads: 0,
    lists: 0,
    deleted: [] as string[],
    cancelled: [] as string[],
    /** The model of each chat completion, in order. */
    chat: [] as string[],
    /** The `custom_id`s of each batch sent, in order. */
    sent: [] as string[][],
    /** The batch reports the script's last status from now on. */
    finish: (id: string) => {
      const batch = batches.find((candidate) => candidate.id === id);
      if (batch) batch.reads = Math.max(batch.reads, script.length);
    },
  };
  const statusOf = (batch: FakeBatch) =>
    batch.cancelled
      ? "cancelled"
      : (batch.status?.() ??
        script[Math.min(batch.reads, script.length) - 1] ??
        "validating");
  const view = (batch: FakeBatch) => ({
    id: batch.id,
    object: "batch",
    endpoint: "/v1/chat/completions",
    model: batch.model,
    completion_window: "24h",
    status: statusOf(batch),
    created_at: batch.createdAt,
    expires_at: batch.createdAt + 86_400,
    request_counts: options.noRequestCounts
      ? undefined
      : { total: batch.requests.length, completed: 0, failed: 0 },
    usage:
      options.batchUsageOnly && TERMINAL.has(statusOf(batch))
        ? {
            prompt_tokens: USAGE.prompt_tokens * batch.requests.length,
            completion_tokens: USAGE.completion_tokens * batch.requests.length,
            cost: BATCH_COST_EACH * batch.requests.length,
          }
        : null,
  });
  // Each key reaches its own account, which knows only its own batches.
  const accountOf = (request: Request) => {
    const key =
      request.headers.get("authorization")?.replace("Bearer ", "") ?? "";
    return options.sameAccountAs?.[key] ?? key;
  };
  const refused = (request: Request) =>
    options.refusedKeys?.has(accountOf(request))
      ? new HttpResponse(null, { status: 401 })
      : null;
  const find = (id: unknown, request: Request) =>
    batches.find(
      (batch) =>
        batch.id === id &&
        !batch.deleted &&
        batch.account === accountOf(request),
    );

  server.use(
    http.get(`${BASE_URL}/models`, () =>
      HttpResponse.json({
        data: [
          {
            id: MINER_MODEL,
            pricing: { prompt: "0.000002", completion: "0.000004" },
          },
          ...(options.batchVariant === false
            ? []
            : [
                {
                  id: `${MINER_MODEL}:batch`,
                  canonical_slug: `${MINER_MODEL}-20261201`,
                  pricing: {
                    prompt: String(PRICE.prompt),
                    completion: String(PRICE.completion),
                  },
                },
              ]),
        ],
      }),
    ),
    http.post(`${BASE_URL}/batches`, async ({ request }) => {
      const refusal = refused(request);
      if (refusal) return refusal;
      seen.posts += 1;
      const body = (await request.json()) as {
        model: string;
        requests: FakeBatch["requests"];
      };
      seen.sent.push(body.requests.map(({ custom_id }) => custom_id));
      const batch: FakeBatch = {
        id: `batch-${seen.posts}`,
        account: accountOf(request),
        model: `${body.model}-20261201`,
        createdAt: Math.floor(Date.now() / 1000),
        requests: body.requests,
        reads: 0,
        deleted: false,
        deleteTries: 0,
        cancelled: false,
      };
      if (options.post === "lost") return HttpResponse.error();
      batches.push(batch);
      if (options.post === "stored_lost") return HttpResponse.error();
      if (options.postStatus) {
        return new HttpResponse(null, { status: options.postStatus });
      }
      if (options.post === "garbled") {
        return new HttpResponse("{ not json", {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return HttpResponse.json(
        { ...view(batch), status: "validating" },
        { status: 202 },
      );
    }),
    http.get(`${BASE_URL}/batches`, ({ request }) => {
      const refusal = refused(request);
      if (refusal) return refusal;
      seen.lists += 1;
      if (options.list === "refused") {
        return new HttpResponse(null, { status: 403 });
      }
      return HttpResponse.json({
        object: "list",
        data: batches
          .filter(
            (batch) => !batch.deleted && batch.account === accountOf(request),
          )
          .reverse()
          .map(view),
        has_more: options.listEndless ?? false,
        last_id: options.listEndless ? "batch-other" : null,
      });
    }),
    http.get(`${BASE_URL}/batches/:id`, ({ params, request }) => {
      const refusal = refused(request);
      if (refusal) return refusal;
      const batch = find(params.id, request);
      if (!batch) return new HttpResponse(null, { status: 404 });
      seen.reads += 1;
      batch.reads += 1;
      return HttpResponse.json(view(batch));
    }),
    http.get(`${BASE_URL}/batches/:id/results`, ({ params, request }) => {
      const refusal = refused(request);
      if (refusal) return refusal;
      const batch = find(params.id, request);
      if (!batch) return new HttpResponse(null, { status: 404 });
      if (!TERMINAL.has(statusOf(batch)) || options.resultsNeverReady) {
        return new HttpResponse(null, { status: 409 });
      }
      options.onResults?.();
      const number = Number(batch.id.replace("batch-", "")) || 0;
      return HttpResponse.json({
        object: "list",
        data: batch.requests.map(({ custom_id }, index) => {
          const result = answer({ batch: number, index });
          if (options.batchUsageOnly && result.response) {
            const { usage: _, ...body } = result.response.body as {
              usage: unknown;
            };
            result.response = { ...result.response, body };
          }
          return { id: `result-${custom_id}`, custom_id, ...result };
        }),
        has_more: options.resultsIncomplete ?? false,
        next_cursor: null,
      });
    }),
    http.post(`${BASE_URL}/batches/:id/cancel`, ({ params, request }) => {
      const refusal = refused(request);
      if (refusal) return refusal;
      const batch = find(params.id, request);
      if (!batch) return new HttpResponse(null, { status: 404 });
      if (options.cancel !== "ok") {
        return new HttpResponse(null, { status: 403 });
      }
      batch.cancelled = true;
      seen.cancelled.push(batch.id);
      return HttpResponse.json(view(batch));
    }),
    http.delete(`${BASE_URL}/batches/:id`, ({ params, request }) => {
      const refusal = refused(request);
      if (refusal) return refusal;
      const batch = find(params.id, request);
      if (!batch) return new HttpResponse(null, { status: 404 });
      batch.deleteTries += 1;
      if (
        !TERMINAL.has(statusOf(batch)) ||
        (options.deleteConflictsOnce && batch.deleteTries === 1)
      ) {
        return new HttpResponse(null, { status: 409 });
      }
      batch.deleted = true;
      seen.deleted.push(batch.id);
      return HttpResponse.json({ id: batch.id, object: "batch.deleted" });
    }),
    http.post(`${BASE_URL}/chat/completions`, async ({ request }) => {
      const { model } = (await request.json()) as { model: string };
      seen.chat.push(model);
      return HttpResponse.json({
        id: "chatcmpl-test",
        object: "chat.completion",
        created: 0,
        model,
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: model === MINER_MODEL ? MINED : GROUPED_NOTHING,
            },
            finish_reason: "stop",
          },
        ],
        usage: { ...USAGE, total_tokens: 120 },
      });
    }),
  );
  return seen;
}

type FakeBatch = {
  id: string;
  /** The key that sent it: only that account has it. */
  account: string;
  model: string;
  createdAt: number;
  requests: Array<{ custom_id: string; body: unknown }>;
  reads: number;
  deleted: boolean;
  deleteTries: number;
  cancelled: boolean;
  /** Its status whatever the script says. */
  status?: () => string;
};

type FakeResult = {
  response: { status_code: number; body: unknown } | null;
  error: { type: string } | null;
};

function ok(content: string): FakeResult {
  return {
    response: {
      status_code: 200,
      body: {
        choices: [{ index: 0, message: { role: "assistant", content } }],
        usage: USAGE,
      },
    },
    error: null,
  };
}

const FAILED: FakeResult = {
  response: { status_code: 500, body: { error: { message: "the prompt" } } },
  error: { type: "server_error" },
};

const TERMINAL = new Set(["completed", "failed", "expired", "cancelled"]);

type Fixtures = {
  makeOrganization: () => Promise<{ id: string }>;
  makeUser: (input?: { name?: string }) => Promise<{ id: string }>;
  makeSecret: (input: {
    secret: Record<string, string>;
  }) => Promise<{ id: string }>;
  makeLlmProviderApiKey: (
    organizationId: string,
    secretId: string | null,
    overrides: { provider: "openrouter" | "openai"; baseUrl: string },
  ) => Promise<{ id: string }>;
};

/**
 * An organization whose Miner batches through OpenRouter, with three
 * sessions of Alice long enough to review and not reviewed yet.
 */
async function setup(fixtures: Fixtures) {
  const organization = await fixtures.makeOrganization();
  const alice = await fixtures.makeUser({ name: "Alice" });
  const secret = await fixtures.makeSecret({ secret: { apiKey: ACCOUNT } });
  const key = await fixtures.makeLlmProviderApiKey(organization.id, secret.id, {
    provider: "openrouter",
    baseUrl: BASE_URL,
  });
  const [miner, run] = await Promise.all(
    [MINER_MODEL, RUN_MODEL].map((modelId) =>
      ModelModel.create({
        provider: "openrouter",
        modelId,
        externalId: `openrouter/${modelId}`,
        inputModalities: ["text"],
        outputModalities: ["text"],
        outputLength: 4096,
      }),
    ),
  );
  await LlmProviderApiKeyModelLinkModel.linkModelsToApiKey(key.id, [
    miner.id,
    run.id,
  ]);
  await OrganizationModel.patch(organization.id, {
    defaultLlmApiKeyId: key.id,
    defaultModelId: run.id,
  });
  await DreamerSettingsModel.put({
    organizationId: organization.id,
    minerLlmApiKeyId: key.id,
    minerModelId: miner.id,
    runLlmApiKeyId: null,
    runModelId: null,
    grouperModelId: null,
    minerBatch: true,
    thresholds: (await getDreamerSettings(organization.id)).defaultThresholds,
  });

  const { deviceId } = await signedInDevice({
    organizationId: organization.id,
    userId: alice.id,
  });
  const owner = { organizationId: organization.id, userId: alice.id };
  for (const [n, sessionId] of SESSIONS.entries()) {
    const day = new Date(Date.now() - (n + 2) * 86_400_000)
      .toISOString()
      .slice(0, 10);
    const text = `${[0, 1, 2]
      .map((k) =>
        JSON.stringify({
          type: "user",
          timestamp: `${day}T10:${String(5 * k).padStart(2, "0")}:00Z`,
          message: { role: "user", content: `prompt ${k}` },
        }),
      )
      .join("\n")}\n`;
    const entry = {
      path: `${sessionId}.jsonl`,
      size: Buffer.byteLength(text),
      sha256: sha256(text),
    };
    await CodingSessionModel.upsert({
      owner,
      desktopDeviceId: deviceId,
      clientId: "claude-code",
      sessionId,
      body: {
        repo: "https://github.com/acme/app.git",
        project: "demo",
        title: "",
        startedAt: null,
        endedAt: new Date(`${day}T12:00:00Z`),
        checkout: "",
        files: [entry],
      },
    });
    const session = await CodingSessionModel.find({
      owner,
      clientId: "claude-code",
      sessionId,
    });
    if (!session) throw new Error("the session was not stored");
    await CodingSessionModel.putFile({
      codingSessionId: session.id,
      ...entry,
      gzip: gzipSync(text),
    });
  }

  const createRun = async () =>
    (
      await DreamerRunModel.create({
        organizationId: organization.id,
        startedByUserId: alice.id,
        pipelineVersion: "test",
      })
    ).id;
  return { organization, alice, createRun, key, secret, miner, run };
}

/** Steps of the run's task until the run ends; the steps it took. */
async function stepUntilEnded(runId: string): Promise<number> {
  for (let steps = 1; steps < 50; steps++) {
    try {
      await step(runId);
    } catch (error) {
      if (!(error instanceof TaskReschedule)) throw error;
    }
    const { status } = await runRow(runId);
    if (status === "done" || status === "failed") return steps;
  }
  throw new Error("the run did not end");
}

async function batchesLeft() {
  return db.select().from(schema.dreamerMinerBatchesTable);
}

async function runRow(id: string) {
  const [row] = await db
    .select()
    .from(schema.dreamerRunsTable)
    .where(eq(schema.dreamerRunsTable.id, id));
  return row;
}

/** Steps of the run's task, each due when the last asked: rescheduled. */
async function stepRescheduled(runId: string) {
  await expect(step(runId)).rejects.toBeInstanceOf(TaskReschedule);
}

/** The clock moved on by `ms` (only `Date`; timers run as they do). */
function later(ms: number) {
  vi.setSystemTime(Date.now() + ms);
}

async function minerRows() {
  return db
    .select()
    .from(schema.interactionsTable)
    .where(eq(schema.interactionsTable.source, "dreamer:miner"));
}

async function recordedSessions(): Promise<string[]> {
  const records = await db.select().from(schema.dreamerRecordsTable);
  return records.map(({ sessionId }) => sessionId).sort();
}

/** One step of the run's task, called as the queue calls it. */
function step(runId: string, shutdownSignal?: AbortSignal) {
  return handleDreamerRun({ runId }, { taskId: "task", shutdownSignal });
}

/**
 * The run's task through a real queue worker until the run ends. A
 * re-armed task is made due at once, as if its time had come.
 */
async function runThroughQueue(runId: string) {
  config.kb.taskWorkerPollIntervalSeconds = 0.05;
  const worker = new TaskQueueService();
  worker.registerHandler("dreamer_run_v2", (payload, context) =>
    handleDreamerRun(payload, context),
  );
  await enqueueDreamerRun(runId);
  worker.startWorker();
  try {
    for (let tick = 0; tick < 600; tick++) {
      await sleep(50);
      const [task] = await db
        .select()
        .from(schema.tasksTable)
        .where(eq(schema.tasksTable.taskType, "dreamer_run_v2"));
      if (task.status === "completed" || task.status === "dead") return task;
      await db.execute(sql`
        update tasks set scheduled_for = now() - interval '1 second'
        where task_type = 'dreamer_run_v2' and status = 'pending'
          and scheduled_for > now()`);
    }
    throw new Error("the run's task did not end");
  } finally {
    await worker.stopWorker();
  }
}

describe("the Miner in batches", () => {
  test("a batch that ends with one failed request sends it once more, then the run goes on; one row per request, every batch deleted", async ({
    makeOrganization,
    makeUser,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const world = await setup({
      makeOrganization,
      makeUser,
      makeSecret,
      makeLlmProviderApiKey,
    });
    const openRouter = fakeOpenRouter({
      script: ["validating", "in_progress", "completed"],
      answer: ({ batch, index }) =>
        batch === 1 && index === 0 ? FAILED : ok(MINED),
    });
    const runId = await world.createRun();

    const task = await runThroughQueue(runId);

    // Re-armed past its three attempts, and still the one row.
    expect(task).toMatchObject({ status: "completed", maxAttempts: 3 });
    expect(openRouter.reads).toBeGreaterThanOrEqual(6);
    // The first batch, then the one failed request under a new id.
    expect(openRouter.posts).toBe(2);
    const [first, again] = openRouter.sent;
    expect(first).toHaveLength(3);
    expect(again).toHaveLength(1);
    expect(first).not.toContain(again[0]);
    // The Miner made no call of its own.
    expect(openRouter.chat).not.toContain(MINER_MODEL);
    expect(openRouter.deleted.sort()).toEqual(["batch-1", "batch-2"]);
    expect(await batchesLeft()).toEqual([]);

    const rows = await minerRows();
    expect(rows.map(({ id }) => id).sort()).toEqual(
      [...first, ...again].sort(),
    );
    const failed = rows.find(({ id }) => id === first[0]);
    expect(failed).toMatchObject({ inputTokens: 0, outputTokens: 0 });
    expect(JSON.stringify(failed?.response)).not.toContain("the prompt");
    for (const row of rows.filter(({ id }) => id !== first[0])) {
      expect(row).toMatchObject({ inputTokens: 100, outputTokens: 20 });
      expect(Number(row.cost)).toBeCloseTo(
        100 * PRICE.prompt + 20 * PRICE.completion,
        12,
      );
    }

    expect(await recordedSessions()).toEqual(SESSIONS);
    expect(await runRow(runId)).toMatchObject({
      status: "done",
      sessions: 3,
      sessionsSucceeded: 3,
      sessionsFailed: 0,
      stageTokens: expect.objectContaining({
        miner: { input: 300, output: 60 },
      }),
    });
  });

  test("a request answered with no text is a billed failure: its tokens count before it is sent again", async ({
    makeOrganization,
    makeUser,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const world = await setup({
      makeOrganization,
      makeUser,
      makeSecret,
      makeLlmProviderApiKey,
    });
    const filtered: FakeResult = {
      response: {
        status_code: 200,
        body: {
          choices: [
            { index: 0, message: { role: "assistant", content: null } },
          ],
          usage: USAGE,
        },
      },
      error: null,
    };
    const openRouter = fakeOpenRouter({
      script: ["validating", "in_progress", "completed"],
      answer: ({ batch, index }) =>
        batch === 1 && index === 0 ? filtered : ok(MINED),
    });
    const runId = await world.createRun();

    await runThroughQueue(runId);

    const [first, again] = openRouter.sent;
    expect(again).toHaveLength(1);
    const rows = await minerRows();
    expect(rows).toHaveLength(4);
    for (const row of rows) {
      expect(row).toMatchObject({ inputTokens: 100, outputTokens: 20 });
      expect(Number(row.cost)).toBeCloseTo(
        100 * PRICE.prompt + 20 * PRICE.completion,
        12,
      );
    }
    expect(rows.find(({ id }) => id === first[0])?.response).toMatchObject({
      error: expect.any(String),
    });
    expect(await runRow(runId)).toMatchObject({
      status: "done",
      sessionsSucceeded: 3,
      stageTokens: expect.objectContaining({
        miner: { input: 400, output: 80 },
      }),
    });
  });

  test("a step stopped while it reads the results resumes from the batch it sent: nothing is sent twice", async ({
    makeOrganization,
    makeUser,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const world = await setup({
      makeOrganization,
      makeUser,
      makeSecret,
      makeLlmProviderApiKey,
    });
    const shutdown = new AbortController();
    const openRouter = fakeOpenRouter({
      onResults: () => shutdown.abort(),
      deleteConflictsOnce: true,
    });
    const runId = await world.createRun();

    await expect(step(runId)).rejects.toBeInstanceOf(TaskReschedule);
    await expect(step(runId, shutdown.signal)).rejects.toBeInstanceOf(
      TaskInterruptedByShutdownError,
    );
    expect(await minerRows()).toEqual([]);
    expect(await recordedSessions()).toEqual([]);

    // The results are applied; the batch is not deleted yet (409).
    await expect(step(runId)).rejects.toBeInstanceOf(TaskReschedule);
    expect(openRouter.deleted).toEqual([]);
    await step(runId);

    expect(openRouter.posts).toBe(1);
    expect((await minerRows()).map(({ id }) => id).sort()).toEqual(
      [...openRouter.sent[0]].sort(),
    );
    expect(await recordedSessions()).toEqual(SESSIONS);
    expect(openRouter.deleted).toEqual(["batch-1"]);
    expect(await runRow(runId)).toMatchObject({ status: "done" });
  });

  test("a batch whose send got no answer is found among the listed batches and taken as sent", async ({
    makeOrganization,
    makeUser,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const world = await setup({
      makeOrganization,
      makeUser,
      makeSecret,
      makeLlmProviderApiKey,
    });
    const openRouter = fakeOpenRouter({
      post: "stored_lost",
      batchUsageOnly: true,
    });
    const runId = await world.createRun();

    await expect(step(runId)).rejects.toBeInstanceOf(TaskReschedule);
    await expect(step(runId)).rejects.toBeInstanceOf(TaskReschedule);
    await step(runId);

    expect(openRouter.posts).toBe(1);
    const rows = await minerRows();
    expect(rows.map(({ id }) => id).sort()).toEqual(
      [...openRouter.sent[0]].sort(),
    );
    // The batch's whole, shared among its answers.
    for (const row of rows) {
      expect(row).toMatchObject({ inputTokens: 100, outputTokens: 20 });
      expect(Number(row.cost)).toBeCloseTo(BATCH_COST_EACH, 12);
    }
    expect(await recordedSessions()).toEqual(SESSIONS);
    expect(openRouter.chat).not.toContain(MINER_MODEL);
    expect(await runRow(runId)).toMatchObject({
      status: "done",
      sessionsSucceeded: 3,
    });
  });

  test("a batch whose send got no answer and that is not listed is not sent again, nor reviewed another way: its sessions fail", async ({
    makeOrganization,
    makeUser,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const world = await setup({
      makeOrganization,
      makeUser,
      makeSecret,
      makeLlmProviderApiKey,
    });
    const openRouter = fakeOpenRouter({ post: "lost" });
    const runId = await world.createRun();

    // Sent, then looked for three times.
    expect(await stepUntilEnded(runId)).toBe(4);

    expect(openRouter.posts).toBe(1);
    expect(openRouter.chat).not.toContain(MINER_MODEL);
    expect(await minerRows()).toEqual([]);
    expect(await recordedSessions()).toEqual([]);
    expect(await runRow(runId)).toMatchObject({
      status: "done",
      sessions: 3,
      sessionsFailed: 3,
    });
    // Its note stays, for the sweep to look for it a while longer.
    expect(await batchesLeft()).toEqual([
      expect.objectContaining({ batchId: null }),
    ]);
  });

  test("batches that fail with an error for every request are sent once more, then the Miner calls the model for what is left", async ({
    makeOrganization,
    makeUser,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const world = await setup({
      makeOrganization,
      makeUser,
      makeSecret,
      makeLlmProviderApiKey,
    });
    const openRouter = fakeOpenRouter({
      script: ["failed"],
      answer: () => FAILED,
    });
    const runId = await world.createRun();

    let steps = 1;
    for (; steps < 50; steps++) {
      try {
        await step(runId);
        break;
      } catch (error) {
        if (!(error instanceof TaskReschedule)) throw error;
      }
    }

    expect(steps).toBeLessThan(50);
    expect(openRouter.posts).toBe(2);
    expect(openRouter.deleted.sort()).toEqual(["batch-1", "batch-2"]);
    expect(
      openRouter.chat.filter((model) => model === MINER_MODEL),
    ).toHaveLength(3);
    // A failed row per request of each batch, and one per direct call.
    const rows = await minerRows();
    expect(rows).toHaveLength(9);
    expect(rows.filter(({ inputTokens }) => inputTokens === 0)).toHaveLength(6);
    expect(await recordedSessions()).toEqual(SESSIONS);
    expect(await runRow(runId)).toMatchObject({
      status: "done",
      sessionsSucceeded: 3,
    });
  });

  test("a run that fails while its batch runs still has the batch cancelled and deleted, by its task coming back", async ({
    makeOrganization,
    makeUser,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const world = await setup({
      makeOrganization,
      makeUser,
      makeSecret,
      makeLlmProviderApiKey,
    });
    const openRouter = fakeOpenRouter({
      script: ["in_progress"],
      cancel: "ok",
    });
    const runId = await world.createRun();

    await expect(step(runId)).rejects.toBeInstanceOf(TaskReschedule);
    expect(openRouter.posts).toBe(1);
    // Failing drops the state, and with it the batch's id.
    await DreamerRunModel.markFailed({ id: runId, error: "stopped" });

    // Still running: asked to stop, deleted when the task comes back.
    await expect(step(runId)).rejects.toBeInstanceOf(TaskReschedule);
    expect(openRouter.cancelled).toEqual(["batch-1"]);
    expect(openRouter.deleted).toEqual([]);
    await step(runId);

    expect(openRouter.deleted).toEqual(["batch-1"]);
    expect(await batchesLeft()).toEqual([]);
    expect(await runRow(runId)).toMatchObject({ status: "failed" });
  });

  test("a stale run's batch is deleted when the next run starts", async ({
    makeOrganization,
    makeUser,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const world = await setup({
      makeOrganization,
      makeUser,
      makeSecret,
      makeLlmProviderApiKey,
    });
    const openRouter = fakeOpenRouter({});
    const staleRunId = await world.createRun();
    await expect(step(staleRunId)).rejects.toBeInstanceOf(TaskReschedule);
    await sleep(5);

    const next = await DreamerRunModel.createIfIdle({
      organizationId: world.organization.id,
      startedByUserId: world.alice.id,
      pipelineVersion: "test",
      staleAfterMs: 0,
    });
    expect(await runRow(staleRunId)).toMatchObject({
      status: "failed",
      state: null,
    });
    if (!next) throw new Error("the stale run kept the next one from starting");
    openRouter.finish("batch-1");
    await runThroughQueue(next.id);

    expect(openRouter.cancelled).toEqual([]);
    expect(openRouter.deleted.sort()).toEqual(["batch-1", "batch-2"]);
    expect(await batchesLeft()).toEqual([]);
  });

  test("a Miner model with no batch variant is called directly", async ({
    makeOrganization,
    makeUser,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const world = await setup({
      makeOrganization,
      makeUser,
      makeSecret,
      makeLlmProviderApiKey,
    });
    const openRouter = fakeOpenRouter({ batchVariant: false });
    const runId = await world.createRun();

    await step(runId);

    expect(openRouter.posts).toBe(0);
    expect(
      openRouter.chat.filter((model) => model === MINER_MODEL),
    ).toHaveLength(3);
    expect(await minerRows()).toHaveLength(3);
    expect(await recordedSessions()).toEqual(SESSIONS);
    expect(await runRow(runId)).toMatchObject({
      status: "done",
      sessionsSucceeded: 3,
    });
  });
  test("a Miner on a ChatGPT subscription sends no batch: it calls the Codex backend directly", async ({
    makeOrganization,
    makeUser,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const world = await setup({
      makeOrganization,
      makeUser,
      makeSecret,
      makeLlmProviderApiKey,
    });
    const subscription = await makeSecret({
      secret: {
        apiKey: encodeOpenAiCodexCredential({
          refreshToken: "refresh-token",
          accessToken: "access-token",
          accessTokenExpiresAtMs: Date.now() + 3_600_000,
          accountId: "account-1",
        }),
      },
    });
    const key = await makeLlmProviderApiKey(
      world.organization.id,
      subscription.id,
      { provider: "openai", baseUrl: "https://api.openai.test/v1" },
    );
    const model = await ModelModel.create({
      provider: "openai",
      modelId: CODEX_MODEL,
      externalId: `openai/${CODEX_MODEL}`,
      inputModalities: ["text"],
      outputModalities: ["text"],
      outputLength: 4096,
    });
    await LlmProviderApiKeyModelLinkModel.linkModelsToApiKey(key.id, [
      model.id,
    ]);
    await DreamerSettingsModel.put({
      organizationId: world.organization.id,
      minerLlmApiKeyId: key.id,
      minerModelId: model.id,
      runLlmApiKeyId: null,
      runModelId: null,
      grouperModelId: null,
      minerBatch: true,
      thresholds: (await getDreamerSettings(world.organization.id))
        .defaultThresholds,
    });
    const openRouter = fakeOpenRouter({});
    let codexCalls = 0;
    server.use(
      http.post(`${config.llm.openai.codex.apiBaseUrl}/responses`, () => {
        codexCalls++;
        return codexStreamResponse({
          model: CODEX_MODEL,
          output: [{ type: "message", id: "msg_1", text: MINED }],
        });
      }),
    );
    const runId = await world.createRun();

    await step(runId);

    expect(openRouter.posts).toBe(0);
    expect(openRouter.chat.filter((name) => name === MINER_MODEL)).toHaveLength(
      0,
    );
    expect(codexCalls).toBe(3);
    expect(await minerRows()).toHaveLength(3);
    expect(await recordedSessions()).toEqual(SESSIONS);
    expect(await runRow(runId)).toMatchObject({
      status: "done",
      sessionsSucceeded: 3,
    });
  });
  test("a step stopped after the answers are applied, before the batch is shown collected, counts nothing twice when it resumes", async ({
    makeOrganization,
    makeUser,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const world = await setup({
      makeOrganization,
      makeUser,
      makeSecret,
      makeLlmProviderApiKey,
    });
    const openRouter = fakeOpenRouter({});
    const runId = await world.createRun();
    await expect(step(runId)).rejects.toBeInstanceOf(TaskReschedule);

    // The step as the job takes it, with a worker that stops at the save
    // that would show the batch collected.
    const { claimToken: claim, state: saved } = await runRow(runId);
    const batch = MinerBatchStateSchema.safeParse(saved);
    if (!claim || !batch.success) throw new Error("no batch stage");
    const state = batch.data;
    const crash = new Error("the worker stopped");
    await expect(
      advanceMinerBatch({
        organizationId: world.organization.id,
        lease: { id: runId, claim },
        state,
        save: async (counted) => {
          if (state.minerBatch.slots.some((s) => s.status === "collected")) {
            throw crash;
          }
          await DreamerRunModel.saveState({
            id: runId,
            claim,
            state,
            records: [],
            counted,
          });
        },
        heartbeat: async () => {},
        signal: new AbortController().signal,
      }),
    ).rejects.toBe(crash);
    expect(await minerRows()).toHaveLength(3);
    expect(await recordedSessions()).toEqual(SESSIONS);
    expect(await runRow(runId)).toMatchObject({
      callsDone: 3,
      stageTokens: { miner: { input: 300, output: 60 } },
    });

    expect(await stepUntilEnded(runId)).toBeLessThan(5);

    expect(openRouter.posts).toBe(1);
    expect(openRouter.chat).not.toContain(MINER_MODEL);
    expect(await minerRows()).toHaveLength(3);
    expect(openRouter.deleted).toEqual(["batch-1"]);
    expect(await runRow(runId)).toMatchObject({
      status: "done",
      sessionsSucceeded: 3,
      stageTokens: expect.objectContaining({
        miner: { input: 300, output: 60 },
      }),
    });
  });

  test("a batch keeps the key that sent it: the Miner moved to another account's key reads and deletes it with the first", async ({
    makeOrganization,
    makeUser,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const world = await setup({
      makeOrganization,
      makeUser,
      makeSecret,
      makeLlmProviderApiKey,
    });
    const openRouter = fakeOpenRouter({
      script: ["in_progress", "completed"],
    });
    const runId = await world.createRun();
    await expect(step(runId)).rejects.toBeInstanceOf(TaskReschedule);

    const other = await makeSecret({ secret: { apiKey: "another-account" } });
    const otherKey = await makeLlmProviderApiKey(
      world.organization.id,
      other.id,
      { provider: "openrouter", baseUrl: BASE_URL },
    );
    await LlmProviderApiKeyModelLinkModel.linkModelsToApiKey(otherKey.id, [
      world.miner.id,
      world.run.id,
    ]);
    await DreamerSettingsModel.put({
      organizationId: world.organization.id,
      minerLlmApiKeyId: otherKey.id,
      minerModelId: world.miner.id,
      runLlmApiKeyId: null,
      runModelId: null,
      grouperModelId: null,
      minerBatch: true,
      thresholds: (await getDreamerSettings(world.organization.id))
        .defaultThresholds,
    });
    await stepUntilEnded(runId);

    // Not taken as gone (which would send it again) nor reviewed directly.
    expect(openRouter.posts).toBe(1);
    expect(openRouter.chat).not.toContain(MINER_MODEL);
    expect(openRouter.deleted).toEqual(["batch-1"]);
    expect(await batchesLeft()).toEqual([]);
    expect(await recordedSessions()).toEqual(SESSIONS);
  });

  test("a key whose secret now reaches another account: the batch counts neither as gone nor as deleted", async ({
    makeOrganization,
    makeUser,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const world = await setup({
      makeOrganization,
      makeUser,
      makeSecret,
      makeLlmProviderApiKey,
    });
    const openRouter = fakeOpenRouter({ script: ["in_progress"] });
    const runId = await world.createRun();
    await expect(step(runId)).rejects.toBeInstanceOf(TaskReschedule);

    await secretManager().updateSecret(world.secret.id, {
      apiKey: "another-account",
    });
    await stepUntilEnded(runId);

    // Another account answers 404 for the batch: it is asked nothing.
    expect(openRouter.reads).toBe(0);
    expect(openRouter.posts).toBe(1);
    expect(openRouter.chat).not.toContain(MINER_MODEL);
    expect(openRouter.deleted).toEqual([]);
    expect(await batchesLeft()).toEqual([
      expect.objectContaining({ batchId: "batch-1" }),
    ]);
    expect(await runRow(runId)).toMatchObject({
      status: "done",
      sessionsFailed: 3,
    });
  });

  test("a send whose success answer cannot be read is found among the listed batches", async ({
    makeOrganization,
    makeUser,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const world = await setup({
      makeOrganization,
      makeUser,
      makeSecret,
      makeLlmProviderApiKey,
    });
    const openRouter = fakeOpenRouter({ post: "garbled" });
    const runId = await world.createRun();

    await stepUntilEnded(runId);

    expect(openRouter.posts).toBe(1);
    expect((await minerRows()).map(({ id }) => id).sort()).toEqual(
      [...openRouter.sent[0]].sort(),
    );
    expect(openRouter.deleted).toEqual(["batch-1"]);
    expect(await batchesLeft()).toEqual([]);
    expect(await runRow(runId)).toMatchObject({
      status: "done",
      sessionsSucceeded: 3,
    });
  });

  test("a run that fails while its send's outcome is unknown still has the batch found, shown to be ours and deleted", async ({
    makeOrganization,
    makeUser,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const world = await setup({
      makeOrganization,
      makeUser,
      makeSecret,
      makeLlmProviderApiKey,
    });
    const openRouter = fakeOpenRouter({
      post: "stored_lost",
      script: ["in_progress", "completed"],
      cancel: "ok",
    });
    const runId = await world.createRun();
    await expect(step(runId)).rejects.toBeInstanceOf(TaskReschedule);
    await DreamerRunModel.markFailed({ id: runId, error: "stopped" });

    // Running and not shown to be ours yet: waited for, not cancelled.
    await expect(step(runId)).rejects.toBeInstanceOf(TaskReschedule);
    expect(openRouter.cancelled).toEqual([]);
    expect(openRouter.deleted).toEqual([]);

    openRouter.finish("batch-1");
    await step(runId);

    expect(openRouter.deleted).toEqual(["batch-1"]);
    expect(await batchesLeft()).toEqual([]);
  });

  test("a listed batch whose results are not ours is never cancelled or deleted", async ({
    makeOrganization,
    makeUser,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const world = await setup({
      makeOrganization,
      makeUser,
      makeSecret,
      makeLlmProviderApiKey,
    });
    const rival = { status: "in_progress" };
    const openRouter = fakeOpenRouter({ post: "lost", rival, cancel: "ok" });
    const runId = await world.createRun();

    // Sent with no answer, then the rival is taken for it.
    await expect(step(runId)).rejects.toBeInstanceOf(TaskReschedule);
    await expect(step(runId)).rejects.toBeInstanceOf(TaskReschedule);
    await DreamerRunModel.markFailed({ id: runId, error: "stopped" });
    await expect(step(runId)).rejects.toBeInstanceOf(TaskReschedule);
    rival.status = "completed";
    await expect(step(runId)).rejects.toBeInstanceOf(TaskReschedule);

    expect(openRouter.cancelled).toEqual([]);
    expect(openRouter.deleted).toEqual([]);
    expect(await batchesLeft()).toEqual([
      expect.objectContaining({ batchId: null }),
    ]);
  });

  test("listing batches that keeps failing ends the looking: the run ends and the next one may start", async ({
    makeOrganization,
    makeUser,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const world = await setup({
      makeOrganization,
      makeUser,
      makeSecret,
      makeLlmProviderApiKey,
    });
    const openRouter = fakeOpenRouter({ post: "lost", list: "refused" });
    const runId = await world.createRun();

    expect(await stepUntilEnded(runId)).toBe(4);

    expect(openRouter.posts).toBe(1);
    expect(openRouter.chat).not.toContain(MINER_MODEL);
    expect(await runRow(runId)).toMatchObject({
      status: "done",
      sessionsFailed: 3,
    });
    expect(
      await DreamerRunModel.createIfIdle({
        organizationId: world.organization.id,
        startedByUserId: world.alice.id,
        pipelineVersion: "test",
        staleAfterMs: 60 * 60_000,
      }),
    ).not.toBeNull();
  });

  test("a later run whose sessions need no model call counts them from the planning", async ({
    makeOrganization,
    makeUser,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const world = await setup({
      makeOrganization,
      makeUser,
      makeSecret,
      makeLlmProviderApiKey,
    });
    const openRouter = fakeOpenRouter({});
    await stepUntilEnded(await world.createRun());
    const again = await world.createRun();

    await stepUntilEnded(again);

    expect(openRouter.posts).toBe(1);
    expect(openRouter.chat).not.toContain(MINER_MODEL);
    expect(await runRow(again)).toMatchObject({
      status: "done",
      sessions: 3,
      sessionsSucceeded: 3,
    });
  });
  test("a key given a new secret of the same account goes on with the batch it sent", async ({
    makeOrganization,
    makeUser,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const world = await setup({
      makeOrganization,
      makeUser,
      makeSecret,
      makeLlmProviderApiKey,
    });
    const openRouter = fakeOpenRouter({
      script: ["in_progress", "completed"],
      sameAccountAs: { "test-key-rotated": ACCOUNT },
    });
    const runId = await world.createRun();
    await expect(step(runId)).rejects.toBeInstanceOf(TaskReschedule);

    await secretManager().updateSecret(world.secret.id, {
      apiKey: "test-key-rotated",
    });
    await stepUntilEnded(runId);

    expect(openRouter.posts).toBe(1);
    expect(openRouter.chat).not.toContain(MINER_MODEL);
    expect(openRouter.deleted).toEqual(["batch-1"]);
    expect(await batchesLeft()).toEqual([]);
    expect(await runRow(runId)).toMatchObject({
      status: "done",
      sessionsSucceeded: 3,
    });
  });

  test("a step stopped after its send was answered, before saving that, takes the batch as sent when it resumes", async ({
    makeOrganization,
    makeUser,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const world = await setup({
      makeOrganization,
      makeUser,
      makeSecret,
      makeLlmProviderApiKey,
    });
    const openRouter = fakeOpenRouter({});
    const runId = await world.createRun();
    const claimed = await DreamerRunModel.claim(runId);
    const sessions = await CodingSessionModel.findForRun(
      world.organization.id,
      null,
    );
    if (!claimed) throw new Error("the run was not claimed");
    const { claim } = claimed;
    const state = await startMinerBatch({
      organizationId: world.organization.id,
      sessions: sessions.map(({ id }) => id),
      lease: { id: runId, claim },
    });
    if (!state) throw new Error("no batch stage");
    await DreamerRunModel.saveState({ id: runId, claim, state, records: [] });

    const crash = new Error("the worker stopped");
    await expect(
      advanceMinerBatch({
        organizationId: world.organization.id,
        lease: { id: runId, claim },
        state,
        save: async (counted) => {
          if (state.minerBatch.slots.some((s) => s.status === "submitted")) {
            throw crash;
          }
          await DreamerRunModel.saveState({
            id: runId,
            claim,
            state,
            records: [],
            counted,
          });
        },
        heartbeat: async () => {},
        signal: new AbortController().signal,
      }),
    ).rejects.toBe(crash);
    expect(openRouter.posts).toBe(1);

    await stepUntilEnded(runId);

    expect(openRouter.posts).toBe(1);
    expect(openRouter.chat).not.toContain(MINER_MODEL);
    expect(openRouter.deleted).toEqual(["batch-1"]);
    expect(await recordedSessions()).toEqual(SESSIONS);
    expect(await runRow(runId)).toMatchObject({
      status: "done",
      sessionsSucceeded: 3,
    });
  });
});

describe("the Miner in batches, when its key fails", () => {
  test("a changed secret that cannot be checked holds the run for two hours, then its sessions fail and the batch's note stays", async ({
    makeOrganization,
    makeUser,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const world = await setup({
        makeOrganization,
        makeUser,
        makeSecret,
        makeLlmProviderApiKey,
      });
      const openRouter = fakeOpenRouter({
        script: ["in_progress"],
        refusedKeys: new Set(["revoked-key"]),
      });
      const runId = await world.createRun();
      await stepRescheduled(runId);
      await secretManager().updateSecret(world.secret.id, {
        apiKey: "revoked-key",
      });

      await stepRescheduled(runId);
      later(60 * 60_000);
      await stepRescheduled(runId);
      expect(await runRow(runId)).toMatchObject({ status: "running" });

      later(61 * 60_000);
      await stepUntilEnded(runId);

      expect(openRouter.posts).toBe(1);
      expect(openRouter.chat).not.toContain(MINER_MODEL);
      expect(openRouter.deleted).toEqual([]);
      expect(await batchesLeft()).toEqual([
        expect.objectContaining({ batchId: "batch-1" }),
      ]);
      // The run says why, as the Curator's failures do.
      expect(await runRow(runId)).toMatchObject({
        status: "done",
        sessionsFailed: 3,
        error: expect.any(String),
      });
    } finally {
      vi.useRealTimers();
    }
  });

  test("a key OpenRouter keeps refusing on polls holds the run for two hours, then its sessions fail and the batch's note stays", async ({
    makeOrganization,
    makeUser,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const world = await setup({
        makeOrganization,
        makeUser,
        makeSecret,
        makeLlmProviderApiKey,
      });
      const refusedKeys = new Set<string>();
      const openRouter = fakeOpenRouter({
        script: ["in_progress"],
        refusedKeys,
      });
      const runId = await world.createRun();
      await stepRescheduled(runId);
      refusedKeys.add(ACCOUNT);

      await stepRescheduled(runId);
      later(90 * 60_000);
      await stepRescheduled(runId);
      expect(await runRow(runId)).toMatchObject({ status: "running" });

      later(31 * 60_000);
      await stepUntilEnded(runId);

      expect(openRouter.posts).toBe(1);
      expect(openRouter.chat).not.toContain(MINER_MODEL);
      expect(await batchesLeft()).toEqual([
        expect.objectContaining({ batchId: "batch-1" }),
      ]);
      // The run says why, as the Curator's failures do.
      expect(await runRow(runId)).toMatchObject({
        status: "done",
        sessionsFailed: 3,
        error: expect.any(String),
      });
    } finally {
      vi.useRealTimers();
    }
  });

  test("a key that works again after more than two hours goes on with the batch it sent", async ({
    makeOrganization,
    makeUser,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const world = await setup({
        makeOrganization,
        makeUser,
        makeSecret,
        makeLlmProviderApiKey,
      });
      const openRouter = fakeOpenRouter({
        script: ["in_progress", "completed"],
      });
      const runId = await world.createRun();
      await stepRescheduled(runId);
      const read = vi
        .spyOn(secretManager(), "getSecret")
        .mockRejectedValue(new Error("Vault is down"));
      await stepRescheduled(runId);
      read.mockRestore();

      // No worker came back for longer than the limit; the key works now.
      later(3 * 60 * 60_000);
      await stepUntilEnded(runId);

      expect(openRouter.posts).toBe(1);
      expect(openRouter.deleted).toEqual(["batch-1"]);
      expect(await runRow(runId)).toMatchObject({
        status: "done",
        sessionsSucceeded: 3,
        error: null,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  test("a key refused once its batch is past its deadline keeps the batch: nothing is counted or sent again, and it is collected once the key works", async ({
    makeOrganization,
    makeUser,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const world = await setup({
        makeOrganization,
        makeUser,
        makeSecret,
        makeLlmProviderApiKey,
      });
      const refusedKeys = new Set<string>();
      const openRouter = fakeOpenRouter({
        script: ["in_progress", "completed"],
        refusedKeys,
      });
      const runId = await world.createRun();
      await stepRescheduled(runId);

      // The worker was away past the batch's day and its hour of grace.
      later(26 * 60 * 60_000);
      refusedKeys.add(ACCOUNT);
      await stepRescheduled(runId);
      expect(await minerRows()).toEqual([]);

      refusedKeys.delete(ACCOUNT);
      openRouter.finish("batch-1");
      await stepUntilEnded(runId);

      expect(openRouter.posts).toBe(1);
      expect(openRouter.chat).not.toContain(MINER_MODEL);
      expect(openRouter.deleted).toEqual(["batch-1"]);
      expect(await runRow(runId)).toMatchObject({
        status: "done",
        sessionsSucceeded: 3,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  test("a step stopped right after it gave the batches up still ends the run with why, though the key works again", async ({
    makeOrganization,
    makeUser,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const world = await setup({
      makeOrganization,
      makeUser,
      makeSecret,
      makeLlmProviderApiKey,
    });
    const openRouter = fakeOpenRouter({ script: ["in_progress"] });
    const runId = await world.createRun();
    await stepRescheduled(runId);
    await secretManager().updateSecret(world.secret.id, {
      apiKey: "another-account",
    });

    // The worker stops right after the save that gives the batches up.
    const { claimToken: claim, state: saved } = await runRow(runId);
    const batch = MinerBatchStateSchema.safeParse(saved);
    if (!claim || !batch.success) throw new Error("no batch stage");
    const state = batch.data;
    const crash = new Error("the worker stopped");
    await expect(
      advanceMinerBatch({
        organizationId: world.organization.id,
        lease: { id: runId, claim },
        state,
        save: async (counted) => {
          await DreamerRunModel.saveState({
            id: runId,
            claim,
            state,
            records: [],
            counted,
          });
          if (
            state.minerBatch.slots.every((s) => s.status === "failed_closed")
          ) {
            throw crash;
          }
        },
        heartbeat: async () => {},
        signal: new AbortController().signal,
      }),
    ).rejects.toBe(crash);

    await secretManager().updateSecret(world.secret.id, { apiKey: ACCOUNT });
    await stepUntilEnded(runId);

    expect(openRouter.posts).toBe(1);
    expect(openRouter.chat).not.toContain(MINER_MODEL);
    expect(await runRow(runId)).toMatchObject({
      status: "done",
      sessionsFailed: 3,
      error: expect.any(String),
    });
  });

  test("a key whose secret cannot be read for a while: the run waits, then goes on with the batch it sent", async ({
    makeOrganization,
    makeUser,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const world = await setup({
      makeOrganization,
      makeUser,
      makeSecret,
      makeLlmProviderApiKey,
    });
    const openRouter = fakeOpenRouter({
      script: ["in_progress", "completed"],
    });
    const runId = await world.createRun();
    await stepRescheduled(runId);

    const read = vi
      .spyOn(secretManager(), "getSecret")
      .mockRejectedValue(new Error("Vault is down"));
    await stepRescheduled(runId);
    await stepRescheduled(runId);
    expect(read).toHaveBeenCalled();
    expect(await runRow(runId)).toMatchObject({ status: "running" });
    read.mockRestore();
    await stepUntilEnded(runId);

    expect(openRouter.posts).toBe(1);
    expect(openRouter.chat).not.toContain(MINER_MODEL);
    expect(openRouter.deleted).toEqual(["batch-1"]);
    expect(await batchesLeft()).toEqual([]);
    expect(await runRow(runId)).toMatchObject({
      status: "done",
      sessionsSucceeded: 3,
    });
  });
});

describe("the Miner in batches, finding a send with no clear answer", () => {
  for (const status of [408, 429]) {
    test(`a send answered ${status} may be stored: it is found among the listed batches`, async ({
      makeOrganization,
      makeUser,
      makeSecret,
      makeLlmProviderApiKey,
    }) => {
      const world = await setup({
        makeOrganization,
        makeUser,
        makeSecret,
        makeLlmProviderApiKey,
      });
      const openRouter = fakeOpenRouter({ postStatus: status });
      const runId = await world.createRun();

      await stepUntilEnded(runId);

      expect(openRouter.posts).toBe(1);
      expect(openRouter.chat).not.toContain(MINER_MODEL);
      expect(openRouter.deleted).toEqual(["batch-1"]);
      expect(await batchesLeft()).toEqual([]);
      expect(await runRow(runId)).toMatchObject({
        status: "done",
        sessionsSucceeded: 3,
      });
    });
  }

  test("a listed batch that does not say its size is taken once its results show it is ours", async ({
    makeOrganization,
    makeUser,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const world = await setup({
      makeOrganization,
      makeUser,
      makeSecret,
      makeLlmProviderApiKey,
    });
    const openRouter = fakeOpenRouter({
      post: "stored_lost",
      noRequestCounts: true,
    });
    const runId = await world.createRun();
    await stepRescheduled(runId);
    openRouter.finish("batch-1");

    await stepUntilEnded(runId);

    expect(openRouter.posts).toBe(1);
    expect(openRouter.deleted).toEqual(["batch-1"]);
    expect(await batchesLeft()).toEqual([]);
    expect(await runRow(runId)).toMatchObject({
      status: "done",
      sessionsSucceeded: 3,
    });
  });

  test("a running batch that does not say its size is never taken on its model and time alone", async ({
    makeOrganization,
    makeUser,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const world = await setup({
      makeOrganization,
      makeUser,
      makeSecret,
      makeLlmProviderApiKey,
    });
    const openRouter = fakeOpenRouter({
      post: "lost",
      rival: { status: "in_progress" },
      noRequestCounts: true,
    });
    const runId = await world.createRun();

    await stepUntilEnded(runId);

    expect(openRouter.posts).toBe(1);
    expect(openRouter.deleted).toEqual([]);
    expect(await runRow(runId)).toMatchObject({
      status: "done",
      sessionsFailed: 3,
    });
  });

  test("a list that cannot be read to its end never shows a send was not stored: its note stays", async ({
    makeOrganization,
    makeUser,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const world = await setup({
        makeOrganization,
        makeUser,
        makeSecret,
        makeLlmProviderApiKey,
      });
      fakeOpenRouter({ post: "lost", listEndless: true });
      const runId = await world.createRun();
      await stepUntilEnded(runId);
      expect(await runRow(runId)).toMatchObject({ sessionsFailed: 3 });

      later(60 * 60_000);
      await stepRescheduled(runId);

      expect(await batchesLeft()).toEqual([
        expect.objectContaining({ batchId: null }),
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  test("batches turned off mid-run: what failed in the batch goes to the Miner's own calls, not to a new batch", async ({
    makeOrganization,
    makeUser,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const world = await setup({
      makeOrganization,
      makeUser,
      makeSecret,
      makeLlmProviderApiKey,
    });
    const openRouter = fakeOpenRouter({
      script: ["in_progress", "completed"],
      answer: ({ index }) => (index === 0 ? FAILED : ok(MINED)),
    });
    const runId = await world.createRun();
    await stepRescheduled(runId);
    await DreamerSettingsModel.put({
      organizationId: world.organization.id,
      minerLlmApiKeyId: world.key.id,
      minerModelId: world.miner.id,
      runLlmApiKeyId: null,
      runModelId: null,
      grouperModelId: null,
      minerBatch: false,
      thresholds: (await getDreamerSettings(world.organization.id))
        .defaultThresholds,
    });

    await stepUntilEnded(runId);

    expect(openRouter.posts).toBe(1);
    expect(openRouter.chat).toContain(MINER_MODEL);
    expect(await recordedSessions()).toEqual(SESSIONS);
    expect(await runRow(runId)).toMatchObject({
      status: "done",
      sessionsSucceeded: 3,
    });
  });
});

describe("the Miner in batches, with results it cannot read in full", () => {
  test("a finished batch whose results do not come is waited for to its deadline, then its sessions fail: its answers are never taken as none", async ({
    makeOrganization,
    makeUser,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const world = await setup({
        makeOrganization,
        makeUser,
        makeSecret,
        makeLlmProviderApiKey,
      });
      const openRouter = fakeOpenRouter({ resultsNeverReady: true });
      const runId = await world.createRun();
      for (let k = 0; k < 8; k++) await stepRescheduled(runId);
      expect(await runRow(runId)).toMatchObject({ status: "running" });

      later(26 * 60 * 60_000);
      await stepUntilEnded(runId);

      expect(openRouter.posts).toBe(1);
      expect(openRouter.chat).not.toContain(MINER_MODEL);
      expect(await minerRows()).toEqual([]);
      expect(await runRow(runId)).toMatchObject({
        status: "done",
        sessionsFailed: 3,
      });
      // The run says why its sessions were not reviewed.
      expect((await runRow(runId)).error).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  test("result pages that break off are read again later; past the deadline the batch is left unread: nothing counted as failed or sent again", async ({
    makeOrganization,
    makeUser,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const world = await setup({
        makeOrganization,
        makeUser,
        makeSecret,
        makeLlmProviderApiKey,
      });
      const openRouter = fakeOpenRouter({ resultsIncomplete: true });
      const runId = await world.createRun();
      await stepRescheduled(runId);
      await stepRescheduled(runId);
      await stepRescheduled(runId);
      expect(await runRow(runId)).toMatchObject({ status: "running" });
      expect(await minerRows()).toEqual([]);

      later(26 * 60 * 60_000);
      await stepUntilEnded(runId);

      expect(openRouter.posts).toBe(1);
      expect(openRouter.chat).not.toContain(MINER_MODEL);
      expect(await minerRows()).toEqual([]);
      expect(await runRow(runId)).toMatchObject({
        status: "done",
        sessionsFailed: 3,
      });
    } finally {
      vi.useRealTimers();
    }
  });
});
