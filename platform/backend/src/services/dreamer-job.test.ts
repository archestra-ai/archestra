import { gzipSync } from "node:zlib";
import { eq } from "drizzle-orm";
import { HttpResponse, http } from "msw";
import db, { schema } from "@/database";
import {
  LlmProviderApiKeyModelLinkModel,
  ModelModel,
  OrganizationModel,
} from "@/models";
import CodingSessionModel from "@/models/coding-session";
import { dreamerEvidence } from "@/models/dreamer-evidence";
import DreamerRunModel from "@/models/dreamer-run";
import DreamerSetupModel from "@/models/dreamer-setup";
import {
  sha256,
  signedInDevice,
} from "@/routes/session-upload/session-upload.test-helpers";
import { TaskInterruptedByShutdownError } from "@/task-queue/task-interrupted-error";
import { describe, expect, test } from "@/test";
import { useMswServer } from "@/test/msw";
import { dreamerService } from "./dreamer";
import { handleDreamerRun } from "./dreamer-job";

const BASE_URL = "https://llm.test/v1";
const MODEL = "dreamer-model";
const REPO = "git@example.com:org/demo.git";

const server = useMswServer();

/**
 * The model, answering each prompt of the core by its kind: the Grouper
 * groups every entry it is shown, the Curator finds one lesson for a rule and
 * one for no change, and the rule writer writes the rule. `before` sees each
 * prompt first and may answer it instead.
 */
function serveModel(before?: (prompt: string) => string | undefined) {
  const prompts: string[] = [];
  server.use(
    http.post(`${BASE_URL}/chat/completions`, async ({ request }) => {
      const body = (await request.json()) as {
        messages: Array<{ role: string; content: string }>;
      };
      const prompt =
        body.messages.find(({ role }) => role === "user")?.content ?? "";
      prompts.push(prompt);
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
              content: before?.(prompt) ?? scripted(prompt),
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
    grouper: () => prompts.filter(isGrouper),
  };
}

function scripted(prompt: string): string {
  if (isGrouper(prompt)) {
    const [, earlier = "", added = ""] =
      /EARLIER, IN NONE:\n([\s\S]*)\n\nNEW:\n([\s\S]*)$/.exec(prompt) ?? [];
    if (prompt.includes("INSIGHTS SO FAR:\n- G1 ")) {
      return JSON.stringify({
        into: entryIds(added).map((id) => ({ id, insight: "G1" })),
      });
    }
    return JSON.stringify({
      new: [
        {
          what: "The deploy login expires",
          ids: [...entryIds(earlier), ...entryIds(added)],
        },
      ],
    });
  }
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

function isGrouper(prompt: string) {
  return prompt.startsWith("You keep the list of INSIGHTS");
}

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
    await LlmProviderApiKeyModelLinkModel.linkModelsToApiKey(key.id, [
      model.id,
    ]);
    await OrganizationModel.patch(organization.id, {
      defaultLlmApiKeyId: key.id,
      defaultModelId: model.id,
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
        repo: REPO,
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
  }) => {
    await upload(params);
    await dreamerEvidence.publishRecords({
      organizationId: organization.id,
      userId: params.user.id,
      records: [
        {
          sessionId: params.sessionId,
          repo: REPO,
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
    day: "2026-12-01",
    what: "The deploy login expired",
  });
  await world.record({
    user: world.alice,
    sessionId: "bbbb2222-0002",
    day: "2026-12-02",
    what: "The deploy login expired again",
  });
  await world.record({
    user: world.bob,
    sessionId: "cccc3333-0003",
    day: "2026-12-03",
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
      day: "2026-12-04",
      what: "The deploy login expired on Friday",
    });
    let noJson = true;
    const model = serveModel((prompt) => {
      if (!isGrouper(prompt) || !noJson) return undefined;
      noJson = false;
      return "Sorry, I can't group these.";
    });

    const second = await world.run();

    expect(await runRow(second)).toMatchObject({ status: "done" });
    const grouped = model.grouper();
    expect(grouped).toHaveLength(2);
    for (const prompt of grouped) {
      expect(entryIds(prompt.slice(prompt.indexOf("\n\nNEW:\n")))).toEqual([
        "dddd4444:p0",
      ]);
    }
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

  test("a run takes each person's newest sessions, mines them first, and reads only their records", async ({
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
    // Alice's newest session: long enough to review, and not reviewed yet.
    await world.upload({
      user: world.alice,
      sessionId: "dddd5555-0005",
      day: "2026-12-04",
      prompts: 3,
    });
    const model = serveModel((prompt) =>
      prompt.startsWith("You review one coding agent session")
        ? JSON.stringify({
            problems: [
              {
                id: "",
                what: "The deploy login expired once more",
                quote: "the login again",
                skill: "",
                needed: "Renew the login first",
              },
            ],
          })
        : undefined,
    );

    const id = await world.run({}, 1);

    expect(await runRow(id)).toMatchObject({
      status: "done",
      sessions: 2,
      sessionsMined: 2,
    });
    const reviews = model.prompts.filter((prompt) =>
      prompt.startsWith("You review one coding agent session"),
    );
    expect(reviews).toHaveLength(1);
    const grouped = model.grouper().join("\n");
    expect(grouped).toContain("The deploy login expired once more");
    expect(grouped).toContain("The deploy login expired in the release");
    expect(grouped).not.toContain("The deploy login expired again");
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
      error: "The model answered grouper-0 twice with no JSON object",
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
      day: "2026-12-04",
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
        if (other === null && prompt.startsWith("You decide what to change")) {
          const claimed = await DreamerRunModel.claim(id);
          other = claimed?.claim ?? null;
        }
        return undefined;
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
      day: "2026-12-01",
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
    serveModel((prompt) =>
      isGrouper(prompt)
        ? "No JSON here."
        : prompt.includes("[User]: prompt 0")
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
      day: "2026-12-01",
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
    expect(model.prompts.filter((p) => p.includes("[User]: prompt 0"))).toEqual(
      [],
    );
    expect(await db.select().from(schema.dreamerRecordsTable)).toEqual([]);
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
