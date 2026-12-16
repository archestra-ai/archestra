import { gzipSync } from "node:zlib";
import { eq } from "drizzle-orm";
import { HttpResponse, http } from "msw";
import { vi } from "vitest";
import db, { schema } from "@/database";
import {
  LlmProviderApiKeyModelLinkModel,
  ModelModel,
  OrganizationModel,
} from "@/models";
import CodingSessionModel from "@/models/coding-session";
import { dreamerEvidence } from "@/models/dreamer-evidence";
import DreamerRunModel from "@/models/dreamer-run";
import DreamerSettingsModel from "@/models/dreamer-settings";
import DreamerSetupModel from "@/models/dreamer-setup";
import {
  sha256,
  signedInDevice,
} from "@/routes/session-upload/session-upload.test-helpers";
import { TaskInterruptedByShutdownError } from "@/task-queue/task-interrupted-error";
import { describe, expect, test } from "@/test";
import { useMswServer } from "@/test/msw";
import { dreamerService } from "./dreamer";
import { handleDreamerRun, handleLegacyDreamerRun } from "./dreamer-job";
import { getDreamerSettings } from "./dreamer-settings";

const BASE_URL = "https://llm.test/v1";
/** The run's model (the Curator's); the Miner and the Grouper have their own. */
const MODEL = "dreamer-model";
const MINER_MODEL = "dreamer-miner-model";
const GROUPER_MODEL = "dreamer-grouper-model";
const REPO = "git@example.com:org/demo.git";
const OTHER_REPO = "git@example.com:org/other.git";

const server = useMswServer();

/**
 * The model, answering each prompt of the core by its kind: the Grouper
 * groups every entry it is shown, the Curator finds one lesson for a rule and
 * one for no change, and the rule writer writes the rule. `before` sees each
 * prompt first and may answer it instead.
 */
function serveModel(
  before?: (prompt: string, model: string) => string | undefined,
) {
  const prompts: string[] = [];
  const models: string[] = [];
  server.use(
    http.post(`${BASE_URL}/chat/completions`, async ({ request }) => {
      const body = (await request.json()) as {
        model: string;
        messages: Array<{ role: string; content: string }>;
      };
      const prompt =
        body.messages.find(({ role }) => role === "user")?.content ?? "";
      prompts.push(prompt);
      models.push(body.model);
      return HttpResponse.json({
        id: "chatcmpl-test",
        object: "chat.completion",
        created: 0,
        model: MODEL,
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content:
                before?.(prompt, body.model) ?? scripted(prompt, body.model),
            },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      });
    }),
  );
  return {
    prompts,
    /** The model each prompt went to, in order. */
    models,
    grouper: () => prompts.filter((_, k) => models[k] === GROUPER_MODEL),
  };
}

function scripted(prompt: string, model: string): string {
  if (model === GROUPER_MODEL) return GROUPED;
  if (prompt.startsWith("You decide what to change")) {
    const insights = prompt.slice(prompt.indexOf("\nINSIGHTS:\n\n"));
    const insight = /### (I\d+)/.exec(insights)?.[1];
    const cases = entryIds(insights);
    return JSON.stringify({
      lessons: [
        {
          insight,
          lesson: "Renew the deploy login before a release",
          cases,
          change: "rule",
          skill: "",
          fix: "",
          about: "every repo",
          why: "It came back in every release",
        },
        {
          insight,
          lesson: "Logins expire",
          cases: cases.slice(0, 1),
          change: "none",
          skill: "",
          fix: "",
          about: "every repo",
          why: "Nothing in the setup prevents it",
        },
      ],
    });
  }
  if (prompt.startsWith("You write one rule")) {
    return JSON.stringify({
      text: "Renew the deploy login before you start a release.",
      why: "The login expired in each release",
      none: "",
    });
  }
  throw new Error(`No scripted answer for: ${prompt.slice(0, 60)}`);
}

/** A chat completion of the model with `content`. */
function completion(content: string) {
  return HttpResponse.json({
    id: "chatcmpl-test",
    object: "chat.completion",
    created: 0,
    model: MODEL,
    choices: [
      {
        index: 0,
        message: { role: "assistant", content },
        finish_reason: "stop",
      },
    ],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  });
}

/** The user prompt of a chat completion request. */
async function promptOf(request: Request): Promise<string> {
  const body = (await request.clone().json()) as {
    messages: Array<{ role: string; content: string }>;
  };
  return body.messages.find(({ role }) => role === "user")?.content ?? "";
}

/** A Miner's record of one problem, whatever the session. */
const MINED = JSON.stringify({
  problems: [{ id: "", what: "The deploy login expired once more" }],
});

/**
 * The entry of every session of the tests: its record's one problem, as the
 * core names it (`<first 8 characters of the session>:p0`).
 */
const ENTRIES = [
  "aaaa1111",
  "bbbb2222",
  "cccc3333",
  "dddd4444",
  "dddd5555",
  "eeee6666",
  "ffff7777",
  "gggg8888",
  "hhhh9999",
  "iiii0000",
  "jjjj1111",
].map((session) => `${session}:p0`);

/**
 * The Grouper's one answer to every call: each entry into the first insight
 * of the lane, and one new insight of them all. The core keeps only what
 * the call may group: the entries it shows, a new insight only with entries
 * of two sessions, one of them new.
 */
const GROUPED = JSON.stringify({
  into: ENTRIES.map((id) => ({ id, insight: "G1" })),
  new: [{ what: "The deploy login expires", ids: ENTRIES }],
});

/** The entry ids of the lines `- <id> | ...` of a part of a prompt. */
function entryIds(text: string): string[] {
  return [...text.matchAll(/^- (\S+) \| /gm)].map((match) => match[1]);
}

type Fixtures = {
  makeOrganization: () => Promise<{ id: string }>;
  makeUser: (input?: { name?: string }) => Promise<{ id: string }>;
  makeSecret: (input: {
    secret: Record<string, string>;
  }) => Promise<{ id: string }>;
  makeLlmProviderApiKey: (
    organizationId: string,
    secretId: string | null,
    overrides: { provider: "openai"; baseUrl: string },
  ) => Promise<{ id: string }>;
};

/** An organization whose default model is the one above, and two people. */
async function setup(fixtures: Fixtures, options?: { model?: boolean }) {
  const organization = await fixtures.makeOrganization();
  const alice = await fixtures.makeUser({ name: "Alice" });
  const bob = await fixtures.makeUser({ name: "Bob" });
  if (options?.model !== false) {
    const secret = await fixtures.makeSecret({
      secret: { apiKey: "test-key" },
    });
    const key = await fixtures.makeLlmProviderApiKey(
      organization.id,
      secret.id,
      { provider: "openai", baseUrl: BASE_URL },
    );
    const model = await ModelModel.create({
      provider: "openai",
      modelId: MODEL,
      externalId: `openai/${MODEL}`,
      inputModalities: ["text"],
      outputModalities: ["text"],
      outputLength: 4096,
    });
    const [miner, grouper] = await Promise.all(
      [MINER_MODEL, GROUPER_MODEL].map((modelId) =>
        ModelModel.create({
          provider: "openai",
          modelId,
          externalId: `openai/${modelId}`,
          inputModalities: ["text"],
          outputModalities: ["text"],
          outputLength: 4096,
        }),
      ),
    );
    await LlmProviderApiKeyModelLinkModel.linkModelsToApiKey(key.id, [
      model.id,
      miner.id,
      grouper.id,
    ]);
    await OrganizationModel.patch(organization.id, {
      defaultLlmApiKeyId: key.id,
      defaultModelId: model.id,
    });
    // The run keeps the organization's model; the Miner and the Grouper
    // each have their own.
    await DreamerSettingsModel.put({
      organizationId: organization.id,
      minerLlmApiKeyId: key.id,
      minerModelId: miner.id,
      runLlmApiKeyId: null,
      runModelId: null,
      grouperModelId: grouper.id,
      minerBatch: false,
      thresholds: (await getDreamerSettings(organization.id)).defaultThresholds,
    });
  }
  await DreamerSetupModel.replace({
    organizationId: organization.id,
    userId: alice.id,
    setup: {
      ruleFiles: [
        { label: "~/.claude/CLAUDE.md (personal, every repo)", text: "" },
      ],
      skills: [],
      repoRoots: { demo: "~/code/demo" },
    },
  });

  const devices = new Map<string, string>();
  /**
   * A session the person uploaded, that day, with this many prompts five
   * minutes apart. With one prompt it is too short for the Miner to call.
   */
  const upload = async (params: {
    user: { id: string };
    sessionId: string;
    day: string;
    prompts?: number;
    repo?: string;
  }) => {
    let deviceId = devices.get(params.user.id);
    if (!deviceId) {
      deviceId = (
        await signedInDevice({
          organizationId: organization.id,
          userId: params.user.id,
        })
      ).deviceId;
      devices.set(params.user.id, deviceId);
    }
    const text = `${Array.from({ length: params.prompts ?? 1 }, (_, n) =>
      JSON.stringify({
        type: "user",
        timestamp: `${params.day}T10:${String(5 * n).padStart(2, "0")}:00Z`,
        message: { role: "user", content: `prompt ${n}` },
      }),
    ).join("\n")}\n`;
    const entry = {
      path: `${params.sessionId}.jsonl`,
      size: Buffer.byteLength(text),
      sha256: sha256(text),
    };
    const owner = { organizationId: organization.id, userId: params.user.id };
    await CodingSessionModel.upsert({
      owner,
      desktopDeviceId: deviceId,
      clientId: "claude-code",
      sessionId: params.sessionId,
      body: {
        repo: params.repo ?? REPO,
        project: "demo",
        title: "",
        startedAt: null,
        endedAt: new Date(`${params.day}T12:00:00Z`),
        checkout: "",
        files: [entry],
      },
    });
    const session = await CodingSessionModel.find({
      owner,
      clientId: "claude-code",
      sessionId: params.sessionId,
    });
    if (!session) throw new Error("the session was not stored");
    await CodingSessionModel.putFile({
      codingSessionId: session.id,
      ...entry,
      gzip: gzipSync(text),
    });
  };

  /** A session the person uploaded, with its record of one problem. */
  const record = async (params: {
    user: { id: string };
    sessionId: string;
    day: string;
    what: string;
    prompts?: number;
    repo?: string;
  }) => {
    await upload(params);
    await dreamerEvidence.publishRecords({
      organizationId: organization.id,
      userId: params.user.id,
      records: [
        {
          sessionId: params.sessionId,
          repo: params.repo ?? REPO,
          project: "demo",
          day: params.day,
          title: params.what,
          promptsReviewed: 3,
          minerVersion: "0.1.0",
          tasks: [],
          problems: [
            {
              id: "p0",
              what: params.what,
              quote: "the deploy login again",
              skill: null,
              needed: "Renew the login first",
            },
          ],
        },
      ],
    });
  };

  const run = async (
    context: { shutdownSignal?: AbortSignal } = {},
    sessionsLimit?: number,
  ) => {
    const { id } = await DreamerRunModel.create({
      organizationId: organization.id,
      startedByUserId: alice.id,
      pipelineVersion: "test",
      sessionsLimit,
    });
    await handleDreamerRun({ runId: id }, { taskId: "task", ...context });
    return id;
  };

  return { organization, alice, bob, upload, record, run };
}

/** The UTC day `days` before today, `YYYY-MM-DD`: the run's day is today. */
function daysAgo(days: number): string {
  return new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
}

async function runRow(id: string) {
  const [row] = await db
    .select()
    .from(schema.dreamerRunsTable)
    .where(eq(schema.dreamerRunsTable.id, id));
  return row;
}

async function threeSessions(world: Awaited<ReturnType<typeof setup>>) {
  await world.record({
    user: world.alice,
    sessionId: "aaaa1111-0001",
    day: daysAgo(16),
    what: "The deploy login expired",
  });
  await world.record({
    user: world.alice,
    sessionId: "bbbb2222-0002",
    day: daysAgo(15),
    what: "The deploy login expired again",
  });
  await world.record({
    user: world.bob,
    sessionId: "cccc3333-0003",
    day: daysAgo(14),
    what: "The deploy login expired in the release",
  });
}

describe("handleDreamerRun", () => {
  test("stores insights, lessons and proposals, and a second run adds to the same insight", async ({
    makeOrganization,
    makeUser,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const fixtures = {
      makeOrganization,
      makeUser,
      makeSecret,
      makeLlmProviderApiKey,
    };
    const world = await setup(fixtures);
    await threeSessions(world);
    serveModel();

    const first = await world.run();

    expect(await runRow(first)).toMatchObject({
      status: "done",
      error: null,
      finishedAt: expect.any(Date),
    });
    const insights = await db.select().from(schema.dreamerInsightsTable);
    expect(insights).toHaveLength(1);
    const [insight] = insights;
    expect(insight).toMatchObject({
      what: "The deploy login expires",
      createdRunId: first,
      updatedRunId: first,
    });
    const recordIds = new Map(
      (await db.select().from(schema.dreamerRecordsTable)).map((row) => [
        row.sessionId,
        row.id,
      ]),
    );
    const entriesOf = async (insightId: string) =>
      db
        .select()
        .from(schema.dreamerInsightEntriesTable)
        .where(eq(schema.dreamerInsightEntriesTable.insightId, insightId));
    expect(await entriesOf(insight.id)).toEqual(
      expect.arrayContaining(
        ["aaaa1111-0001", "bbbb2222-0002", "cccc3333-0003"].map((session) =>
          expect.objectContaining({
            recordId: recordIds.get(session),
            entryId: "p0",
            addedRunId: first,
          }),
        ),
      ),
    );

    // The rule: from three sessions of two people in one repo, so the team's,
    // in the repo's CLAUDE.md.
    const [proposal] = await db
      .select()
      .from(schema.dreamerProposalsTable)
      .where(eq(schema.dreamerProposalsTable.runId, first));
    expect(proposal).toMatchObject({
      changeKind: "rule",
      scope: "team",
      repo: REPO,
      target: "~/code/demo/CLAUDE.md",
      sessionsN: 3,
      sessionsM: 3,
      body: expect.objectContaining({
        text: "Renew the deploy login before you start a release.",
      }),
    });
    const [link] = await db
      .select()
      .from(schema.dreamerProposalLessonsTable)
      .where(eq(schema.dreamerProposalLessonsTable.proposalId, proposal.id));
    const lessons = await db.select().from(schema.dreamerLessonsTable);
    expect(lessons.find(({ id }) => id === link.lessonId)).toMatchObject({
      text: "Renew the deploy login before a release",
      changeKind: "rule",
      scope: "team",
      whyNone: null,
    });
    expect(
      await db
        .select({ insightId: schema.dreamerLessonInsightsTable.insightId })
        .from(schema.dreamerLessonInsightsTable)
        .where(eq(schema.dreamerLessonInsightsTable.lessonId, link.lessonId)),
    ).toEqual([{ insightId: insight.id }]);
    expect(
      await db
        .select()
        .from(schema.dreamerLessonEntriesTable)
        .where(eq(schema.dreamerLessonEntriesTable.lessonId, link.lessonId)),
    ).toHaveLength(3);
    // The lesson that gets no change is kept, with why.
    expect(lessons.find(({ id }) => id !== link.lessonId)).toMatchObject({
      text: "Logins expire",
      changeKind: "none",
      whyNone: "Nothing in the setup prevents it",
    });

    // A fourth session. The second run replays only it; its first answer
    // holds no JSON and is asked again.
    await world.record({
      user: world.bob,
      sessionId: "dddd4444-0004",
      day: daysAgo(13),
      what: "The deploy login expired on Friday",
    });
    let noJson = true;
    const model = serveModel((_, model) => {
      if (model !== GROUPER_MODEL || !noJson) return undefined;
      noJson = false;
      return "Sorry, I can't group these.";
    });

    const second = await world.run();

    expect(await runRow(second)).toMatchObject({ status: "done" });
    const grouped = model.grouper();
    expect(grouped).toHaveLength(2);
    const after = await db.select().from(schema.dreamerInsightsTable);
    expect(after).toEqual([
      expect.objectContaining({
        id: insight.id,
        createdRunId: first,
        updatedRunId: second,
      }),
    ]);
    expect(await entriesOf(insight.id)).toHaveLength(4);
    const [added] = await db
      .select()
      .from(schema.dreamerInsightEntriesTable)
      .where(eq(schema.dreamerInsightEntriesTable.addedRunId, second));
    expect(added).toMatchObject({ insightId: insight.id, entryId: "p0" });
    const [secondProposal] = await db
      .select()
      .from(schema.dreamerProposalsTable)
      .where(eq(schema.dreamerProposalsTable.runId, second));
    expect(secondProposal).toMatchObject({ sessionsN: 4, sessionsM: 4 });
  });

  test("a run takes each person's newest sessions, mines them first, reads only their records, and measures support against the whole window", async ({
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
    await threeSessions(world);
    // Bob's session from before the window: neither taken nor counted.
    await world.record({
      user: world.bob,
      sessionId: "eeee6666-0006",
      day: daysAgo(120),
      what: "The deploy login expired long ago",
    });
    const carol = await makeUser({ name: "Carol" });
    await world.record({
      user: carol,
      sessionId: "ffff7777-0007",
      day: daysAgo(12),
      what: "The deploy login expired for Carol",
    });
    // Alice's newest session: long enough to review, and not reviewed yet.
    await world.upload({
      user: world.alice,
      sessionId: "dddd5555-0005",
      day: daysAgo(13),
      prompts: 3,
    });
    const model = serveModel((_, model) =>
      model === MINER_MODEL ? MINED : undefined,
    );

    const id = await world.run({}, 1);

    const row = await runRow(id);
    expect(row).toMatchObject({
      status: "done",
      sessions: 3,
      sessionsMined: 3,
      // Bob's and Carol's newest have one prompt: too short for the Miner.
      sessionsSucceeded: 1,
      sessionsSkipped: 2,
      sessionsFailed: 0,
    });
    const calls = (name: string) =>
      model.models.filter((used) => used === name).length;
    expect(calls(MINER_MODEL)).toBe(1);
    expect(row.stageTokens).toEqual({
      miner: { input: 10, output: 5 },
      grouper: {
        input: 10 * calls(GROUPER_MODEL),
        output: 5 * calls(GROUPER_MODEL),
      },
      curator: { input: 10 * calls(MODEL), output: 5 * calls(MODEL) },
    });
    const records = new Map(
      (await db.select().from(schema.dreamerRecordsTable)).map((record) => [
        record.id,
        record.sessionId,
      ]),
    );
    const grouped = await db.select().from(schema.dreamerInsightEntriesTable);
    expect(grouped.map(({ recordId }) => records.get(recordId)).sort()).toEqual(
      ["cccc3333-0003", "dddd5555-0005", "ffff7777-0007"],
    );
    // Three cited pieces of the five of the window in the repo, though the
    // run took only three sessions.
    const [proposal] = await db.select().from(schema.dreamerProposalsTable);
    expect(proposal).toMatchObject({ sessionsN: 3, sessionsM: 5 });
  });

  test("an answer with no JSON twice fails the run, and stores nothing", async ({
    makeOrganization,
    makeUser,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const fixtures = {
      makeOrganization,
      makeUser,
      makeSecret,
      makeLlmProviderApiKey,
    };
    const world = await setup(fixtures);
    await threeSessions(world);
    serveModel(() => "I would rather not.");

    const id = await world.run();

    expect(await runRow(id)).toMatchObject({
      status: "failed",
      error: expect.stringMatching(
        /^The model answered grouper:\S+ twice with no JSON object$/,
      ),
    });
    expect(await db.select().from(schema.dreamerInsightsTable)).toEqual([]);
  });

  test("a run stopped by a shutdown resumes where it was", async ({
    makeOrganization,
    makeUser,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const fixtures = {
      makeOrganization,
      makeUser,
      makeSecret,
      makeLlmProviderApiKey,
    };
    const world = await setup(fixtures);
    await threeSessions(world);
    const shutdown = new AbortController();
    const model = serveModel((prompt) => {
      if (prompt.startsWith("You decide what to change")) shutdown.abort();
      return undefined;
    });

    const { id } = await DreamerRunModel.create({
      organizationId: world.organization.id,
      startedByUserId: null,
      pipelineVersion: "test",
    });
    await expect(
      handleDreamerRun(
        { runId: id },
        { taskId: "task", shutdownSignal: shutdown.signal },
      ),
    ).rejects.toBeInstanceOf(TaskInterruptedByShutdownError);
    expect(await runRow(id)).toMatchObject({
      status: "running",
      state: expect.objectContaining({ stage: "curator" }),
    });
    const grouperCalls = model.grouper().length;

    await handleDreamerRun({ runId: id }, { taskId: "task" });

    expect(await runRow(id)).toMatchObject({ status: "done" });
    expect(model.grouper()).toHaveLength(grouperCalls);
    expect(await db.select().from(schema.dreamerProposalsTable)).toHaveLength(
      1,
    );
  });

  test("a run whose piece is retracted while it curates starts again without it, and ends done", async ({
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
    await threeSessions(world);
    // Enough sessions for a rule without Bob's.
    await world.record({
      user: world.alice,
      sessionId: "dddd4444-0004",
      day: daysAgo(13),
      what: "The deploy login expired on Friday",
    });
    const [bobs] = await db
      .select()
      .from(schema.dreamerRecordsTable)
      .where(eq(schema.dreamerRecordsTable.userId, world.bob.id));
    let retracted = false;
    const retractBobs = async () => {
      retracted = true;
      await dreamerService.deleteRecord({
        caller: { organizationId: world.organization.id, userId: world.bob.id },
        id: bobs.id,
      });
    };
    let curatorCalls = 0;
    serveModel((prompt) => {
      if (prompt.startsWith("You decide what to change")) curatorCalls++;
      return undefined;
    });
    // Bob deletes his session while the Curator answers the first time.
    server.use(
      http.post(`${BASE_URL}/chat/completions`, async ({ request }) => {
        const body = (await request.clone().json()) as {
          messages: Array<{ role: string; content: string }>;
        };
        const prompt =
          body.messages.find(({ role }) => role === "user")?.content ?? "";
        if (!retracted && prompt.startsWith("You decide what to change")) {
          await retractBobs();
        }
        return undefined;
      }),
    );

    const id = await world.run();

    expect(await runRow(id)).toMatchObject({
      status: "done",
      claimToken: null,
    });
    expect(curatorCalls).toBe(2);
    const proposals = await db.select().from(schema.dreamerProposalsTable);
    expect(proposals.length).toBeGreaterThan(0);
    for (const { citations } of proposals) {
      expect(citations?.map(({ userId }) => userId)).not.toContain(
        world.bob.id,
      );
    }
    expect(
      await db
        .select()
        .from(schema.dreamerInsightEntriesTable)
        .where(eq(schema.dreamerInsightEntriesTable.recordId, bobs.id)),
    ).toEqual([]);
  });

  test("a worker whose run another worker took leaves it to that worker", async ({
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
    await threeSessions(world);
    const { id } = await DreamerRunModel.create({
      organizationId: world.organization.id,
      startedByUserId: null,
      pipelineVersion: "test",
    });
    let other: string | null = null;
    serveModel();
    // Another worker claims the run while the Curator answers.
    server.use(
      http.post(`${BASE_URL}/chat/completions`, async ({ request }) => {
        const body = (await request.clone().json()) as {
          messages: Array<{ role: string; content: string }>;
        };
        const prompt =
          body.messages.find(({ role }) => role === "user")?.content ?? "";
        if (!prompt.startsWith("You decide what to change")) return undefined;
        if (other === null) {
          const claimed = await DreamerRunModel.claim(id);
          other = claimed?.claim ?? null;
        }
        // The answer fails the run of the worker that lost it: it fails
        // nothing of the other's.
        return completion("No JSON here.");
      }),
    );

    await handleDreamerRun({ runId: id }, { taskId: "task" });

    expect(await runRow(id)).toMatchObject({
      status: "running",
      claimToken: other,
      error: null,
    });
    expect(await db.select().from(schema.dreamerProposalsTable)).toEqual([]);
  });

  test("a re-mine keeps every proposal that cites the piece, whatever its label, though the run then fails", async ({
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
    const sessionId = "aaaa1111-0001";
    await world.record({
      user: world.alice,
      sessionId,
      day: daysAgo(16),
      what: "The deploy login expired",
      prompts: 3,
    });
    const [record] = await db.select().from(schema.dreamerRecordsTable);
    const [insight] = await db
      .insert(schema.dreamerInsightsTable)
      .values({ organizationId: world.organization.id, what: "Logins expire" })
      .returning();
    await db.insert(schema.dreamerInsightEntriesTable).values({
      insightId: insight.id,
      recordId: record.id,
      entryId: "p0",
    });
    const citations = [
      {
        pieceKey: sessionId,
        userId: world.alice.id,
        canonicalRepo: "example.com/org/demo",
        day: "2026-12-01",
        contentHash: null,
      },
    ];
    const { id: earlierRun } = await DreamerRunModel.create({
      organizationId: world.organization.id,
      startedByUserId: null,
      pipelineVersion: "test",
    });
    const proposals = await db
      .insert(schema.dreamerProposalsTable)
      .values(
        ["accepted", "dismissed", "pending"].map((target) => ({
          organizationId: world.organization.id,
          runId: earlierRun,
          changeKind: "rule" as const,
          scope: "personal" as const,
          target,
          body: {},
          sessionsN: 1,
          sessionsM: 1,
          citations,
        })),
      )
      .returning({ id: schema.dreamerProposalsTable.id });
    await db.insert(schema.dreamerLabelsTable).values([
      {
        organizationId: world.organization.id,
        targetType: "proposal",
        targetId: proposals[0].id,
        label: "good",
      },
      {
        organizationId: world.organization.id,
        targetType: "proposal",
        targetId: proposals[1].id,
        label: "bad",
        feedback: "Not for this repo",
      },
    ]);
    // The Miner reads the session anew and words the problem differently;
    // the Grouper then fails the run.
    await db
      .update(schema.dreamerRunsTable)
      .set({ status: "done" })
      .where(eq(schema.dreamerRunsTable.id, earlierRun));
    serveModel((_, model) =>
      model === GROUPER_MODEL
        ? "No JSON here."
        : model === MINER_MODEL
          ? JSON.stringify({
              problems: [
                { id: "", what: "The deploy login expired mid-release" },
              ],
            })
          : undefined,
    );

    const id = await world.run();

    expect(await runRow(id)).toMatchObject({ status: "failed", state: null });
    const [remined] = await db.select().from(schema.dreamerRecordsTable);
    expect(remined.problems).toEqual([
      expect.objectContaining({
        id: "p1",
        what: "The deploy login expired mid-release",
      }),
    ]);
    // The old wording leaves its insight; the snapshots stay as written.
    expect(await db.select().from(schema.dreamerInsightsTable)).toEqual([]);
    expect(
      await db
        .select({ citations: schema.dreamerProposalsTable.citations })
        .from(schema.dreamerProposalsTable),
    ).toEqual(proposals.map(() => ({ citations })));
    expect(await db.select().from(schema.dreamerLabelsTable)).toHaveLength(2);
    // Alice still sees all three, with their labels; Bob none.
    const seen = (userId: string) =>
      dreamerService.listProposals({
        caller: { organizationId: world.organization.id, userId },
      });
    expect(
      (await seen(world.alice.id))
        .map(({ target, label }) => [target, label?.label ?? null])
        .sort(),
    ).toEqual([
      ["accepted", "good"],
      ["dismissed", "bad"],
      ["pending", null],
    ]);
    expect(await seen(world.bob.id)).toEqual([]);
  });

  test("a session its person deleted is not sent to the Miner again", async ({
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
    await world.record({
      user: world.alice,
      sessionId: "aaaa1111-0001",
      day: daysAgo(16),
      what: "The deploy login expired",
      prompts: 3,
    });
    const [record] = await db.select().from(schema.dreamerRecordsTable);
    await dreamerService.deleteRecord({
      caller: { organizationId: world.organization.id, userId: world.alice.id },
      id: record.id,
    });
    const model = serveModel();

    const id = await world.run();

    expect(await runRow(id)).toMatchObject({ status: "done" });
    expect(model.models).not.toContain(MINER_MODEL);
    expect(await db.select().from(schema.dreamerRecordsTable)).toEqual([]);
  });

  test("a run stopped while the Grouper's lanes run resumes from its lane plan, and asks no lane's answered call again", async ({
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
    await threeSessions(world);
    for (const [user, sessionId, days] of [
      [world.alice, "gggg8888-0008", 16],
      [world.bob, "hhhh9999-0009", 15],
      [world.bob, "iiii0000-0010", 14],
    ] as const) {
      await world.record({
        user,
        sessionId,
        day: daysAgo(days),
        what: "The other repo's build cache went stale",
        repo: OTHER_REPO,
      });
    }
    const { id } = await DreamerRunModel.create({
      organizationId: world.organization.id,
      startedByUserId: null,
      pipelineVersion: "test",
    });
    const shutdown = new AbortController();
    const model = serveModel();
    // Each lane has one call. The worker stops while the second lane waits
    // for its answer, once the first is done and saved.
    let grouperCalls = 0;
    server.use(
      http.post(`${BASE_URL}/chat/completions`, async ({ request }) => {
        const body = (await request.clone().json()) as { model: string };
        if (body.model !== GROUPER_MODEL || ++grouperCalls !== 2) {
          return undefined;
        }
        await vi.waitFor(
          async () => {
            const state = (await runRow(id)).state as {
              lanes: Record<string, object>;
            };
            const done = Object.values(state.lanes).filter(
              (lane) => "output" in lane,
            );
            expect(done).toHaveLength(1);
          },
          { timeout: 10_000, interval: 20 },
        );
        shutdown.abort();
        return undefined;
      }),
    );

    await expect(
      handleDreamerRun(
        { runId: id },
        { taskId: "task", shutdownSignal: shutdown.signal },
      ),
    ).rejects.toBeInstanceOf(TaskInterruptedByShutdownError);
    const stopped = (await runRow(id)).state as {
      stage: string;
      plan: { lanes: Array<{ id: string }> };
      lanes: Record<string, object>;
    };
    expect(stopped.stage).toBe("grouper");
    expect(stopped.plan.lanes.map((lane) => lane.id)).toEqual([
      "example.com/org/demo#e",
      "example.com/org/other#e",
    ]);
    const lanes = Object.values(stopped.lanes);
    expect(lanes.filter((lane) => "output" in lane)).toHaveLength(1);
    expect(lanes.filter((lane) => "state" in lane)).toHaveLength(1);

    await handleDreamerRun({ runId: id }, { taskId: "task" });

    expect(await runRow(id)).toMatchObject({ status: "done" });
    // Each lane's call, and the one the stop cut off once more.
    expect(model.grouper()).toHaveLength(3);
    expect(
      (await db.select().from(schema.dreamerInsightsTable))
        .map(({ what }) => what)
        .sort(),
    ).toEqual(["The deploy login expires", "The deploy login expires"]);
    const entries = await db.select().from(schema.dreamerInsightEntriesTable);
    expect(entries).toHaveLength(6);
  });

  test("insights over the prompt budget without an embedding model fail the run, and say what to set", async ({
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
    await world.record({
      user: world.alice,
      sessionId: "jjjj1111-0011",
      day: daysAgo(20),
      what: "The deploy login expired first",
    });
    const [record] = await db.select().from(schema.dreamerRecordsTable);
    // An active insight of the repo far past the Grouper's prompt budget.
    const [insight] = await db
      .insert(schema.dreamerInsightsTable)
      .values({
        organizationId: world.organization.id,
        what: "Logins expire. ".repeat(30_000),
      })
      .returning();
    await db.insert(schema.dreamerInsightEntriesTable).values({
      insightId: insight.id,
      recordId: record.id,
      entryId: "p0",
    });
    await threeSessions(world);
    const model = serveModel();

    const id = await world.run();

    expect(await runRow(id)).toMatchObject({
      status: "failed",
      error: expect.stringContaining("Choose an embedding model"),
      state: null,
    });
    expect(model.grouper()).toEqual([]);
  });

  test("a worker whose run went stale while it waited writes nothing more: the run stays failed", async ({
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
    await threeSessions(world);
    const { id } = await DreamerRunModel.create({
      organizationId: world.organization.id,
      startedByUserId: null,
      pipelineVersion: "test",
    });
    let swept: Awaited<ReturnType<typeof runRow>> | null = null;
    serveModel();
    // While the Curator answers, a new start finds the run stale.
    server.use(
      http.post(`${BASE_URL}/chat/completions`, async ({ request }) => {
        const prompt = await promptOf(request);
        if (swept === null && prompt.startsWith("You decide what to change")) {
          await DreamerRunModel.createIfIdle({
            organizationId: world.organization.id,
            startedByUserId: null,
            pipelineVersion: "test",
            staleAfterMs: -60_000,
          });
          swept = await runRow(id);
        }
        return undefined;
      }),
    );

    await handleDreamerRun({ runId: id }, { taskId: "task" });

    expect(swept).toMatchObject({
      status: "failed",
      error: "The run stopped without finishing",
      state: null,
      claimToken: null,
    });
    expect(await runRow(id)).toEqual(swept);
    expect(await db.select().from(schema.dreamerInsightsTable)).toEqual([]);
    expect(await db.select().from(schema.dreamerProposalsTable)).toEqual([]);
  });

  test("a dreamer_run task an older version queued goes on as a dreamer_run_v2 task", async ({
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
    const { id } = await DreamerRunModel.create({
      organizationId: world.organization.id,
      startedByUserId: null,
      pipelineVersion: "test",
    });

    await handleLegacyDreamerRun({ runId: id });

    expect(
      await db
        .select({
          taskType: schema.tasksTable.taskType,
          payload: schema.tasksTable.payload,
          status: schema.tasksTable.status,
        })
        .from(schema.tasksTable),
    ).toEqual([
      { taskType: "dreamer_run_v2", payload: { runId: id }, status: "pending" },
    ]);
    expect(await runRow(id)).toMatchObject({ status: "queued" });
  });

  test("without a default model the run fails and says what to set", async ({
    makeOrganization,
    makeUser,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const fixtures = {
      makeOrganization,
      makeUser,
      makeSecret,
      makeLlmProviderApiKey,
    };
    const world = await setup(fixtures, { model: false });
    await threeSessions(world);

    const id = await world.run();

    expect(await runRow(id)).toMatchObject({
      status: "failed",
      error: expect.stringContaining("default LLM API key and default model"),
    });
  });
});
