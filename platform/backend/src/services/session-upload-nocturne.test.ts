import { gzipSync } from "node:zlib";
import { minerVersion } from "@archestra/nocturne-rs";
import { eq } from "drizzle-orm";
import { HttpResponse, http, passthrough } from "msw";
import { onTestFinished, vi } from "vitest";
import config from "@/config";
import db, { schema } from "@/database";
import {
  LlmProviderApiKeyModelLinkModel,
  ModelModel,
  OrganizationModel,
} from "@/models";
import CodingSessionModel from "@/models/coding-session";
import NocturneRecordModel from "@/models/nocturne-record";
import NocturneRunModel from "@/models/nocturne-run";
import NocturneSettingsModel from "@/models/nocturne-settings";
import { nocturneTransaction } from "@/models/nocturne-write";
import {
  signedInDevice,
  sha256,
} from "@/routes/session-upload/session-upload.test-helpers";
import { encodeOpenAiCodexCredential } from "@/services/openai-codex-credentials";
import { test as baseTest, describe, expect } from "@/test";
import type { TestAccess } from "@/test/access-grants";
import {
  type FakeDecisionReply,
  startFakeDecisionServer,
} from "@/test/fake-decision-server";
import { useMswServer } from "@/test/msw";
import { publishOver } from "@/test/nocturne-evidence";
import { nocturnePromptHash } from "@/test/nocturne-prompt-hash";
import { nocturneProposalBody } from "@/test/nocturne-proposal-body";
import type { NocturneCitation } from "@/types/nocturne";
import { nocturneService } from "./nocturne";
import { NocturneDecisionsUnavailable } from "./nocturne-decisions";
import { nocturneDecisionSpec } from "./nocturne-pipeline/core";
import { askOf, resolveModel } from "./nocturne-pipeline/run/calls";
import {
  applyMinerAnswers,
  mineSession,
  minerRequests,
} from "./session-upload-nocturne";

const BASE_URL = "https://llm.test/v1";
const MODEL = "nocturne-model";
const server = useMswServer();

/** `owner`: what `setup` makes on its default route. */
const test = baseTest.extend<{ owner: Awaited<ReturnType<typeof setup>> }>({
  owner: async (
    { makeOrganization, makeUser, makeSecret, makeLlmProviderApiKey },
    use,
  ) => {
    await use(
      await setup({
        makeOrganization,
        makeUser,
        makeSecret,
        makeLlmProviderApiKey,
      }),
    );
  },
});

describe("mineSession", () => {
  test("reviews an uploaded session into a nocturne record, and an unchanged piece costs no call again", async ({
    owner,
  }) => {
    const { organizationId, userId, deviceId } = owner;
    const model = serveModel(
      '{"tasks": [{"id": "", "did": "built the page", "steps": "ran the tests"}]}',
    );
    const id = await upload({ organizationId, userId, deviceId, prompts: 3 });

    await mine(id);
    await mine(id);

    expect(model.prompts).toHaveLength(1);
    const [record] = await db.select().from(schema.nocturneRecordsTable);
    expect(record).toMatchObject({
      organizationId,
      userId,
      sessionId: "s1",
      repo: "git@example.com:org/demo.git",
      project: "demo",
      day: "2026-12-01",
      title: "prompt 0",
      promptsReviewed: 3,
      minerVersion: minerVersion(),
      friction: 0,
      tasks: [
        {
          id: "t0",
          did: "built the page",
          skill: null,
          steps: "ran the tests",
        },
      ],
    });

    // Logs show each call of the Miner, with its model but not its text.
    await vi.waitFor(async () => {
      const calls = await db
        .select()
        .from(schema.interactionsTable)
        .where(eq(schema.interactionsTable.source, "dreamer:miner"));
      expect(calls).toHaveLength(1);
      expect(calls[0].model).toBe(MODEL);
      expect(JSON.stringify(calls[0].request)).not.toContain("prompt 0");
      expect(JSON.stringify(calls[0].response)).not.toContain("built the page");
    });
  });

  test("the Miner's instructions are its system prompt, the only part marked for the provider's cache", async ({
    makeOrganization,
    makeUser,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const { organizationId, userId, deviceId } = await setup(
      { makeOrganization, makeUser, makeSecret, makeLlmProviderApiKey },
      { provider: "openrouter", modelId: "anthropic/claude-sonnet-4.5" },
    );
    const model = serveModel('{"tasks": []}');
    const first = await upload({
      organizationId,
      userId,
      deviceId,
      prompts: 3,
    });
    await mine(first);
    // The session grew: a second call, on other data.
    const second = await upload({
      organizationId,
      userId,
      deviceId,
      prompts: 5,
    });
    await mine(second);

    expect(model.bodies).toHaveLength(2);
    const [a, b] = model.bodies.map(({ messages }) => messages);
    for (const messages of [a, b]) {
      expect(messages.map(({ role }) => role)).toEqual(["system", "user"]);
      const marked = messages.map((m) =>
        JSON.stringify(m).includes("cache_control"),
      );
      expect(marked).toEqual([true, false]);
      expect(textOf(messages[1])).not.toContain(textOf(messages[0]));
    }
    // Every call sends the same instructions, so the cached prefix is read back.
    expect(textOf(a[0])).toBe(textOf(b[0]));
    expect(textOf(a[1])).not.toBe(textOf(b[1]));
  });

  test("a piece that grew is reviewed on from its last review, and keeps the ids it gave", async ({
    owner,
  }) => {
    let answer = '{"tasks": [{"id": "", "did": "built the page"}]}';
    const model = serveModelBy(() => answer);
    const id = await upload({ ...owner, prompts: 3 });
    await mine(id);

    // The answer keeps `t0`: only a review that goes on from the record
    // knows it, so a fresh one would have given it a new id.
    answer =
      '{"tasks": [{"id": "t0", "did": "built the page"}, {"id": "", "did": "fixed the test"}]}';
    await upload({ ...owner, prompts: 12 });
    await mine(id);

    expect(model.prompts).toHaveLength(2);
    const [record] = await db.select().from(schema.nocturneRecordsTable);
    expect(record.promptsReviewed).toBe(12);
    expect(record.tasks.map(({ id, did }) => ({ id, did }))).toEqual([
      { id: "t0", did: "built the page" },
      { id: "t1", did: "fixed the test" },
    ]);
    expect(await checkpointOf(id)).toMatchObject({
      miner_version: minerVersion(),
      events: 12,
    });
  });

  test("a piece whose start changed is reviewed again from scratch, under ids its record never gave", async ({
    owner,
  }) => {
    let answer = '{"tasks": [{"id": "", "did": "built the page"}]}';
    const model = serveModelBy(() => answer);
    const id = await upload({ ...owner, prompts: 3 });
    await mine(id);

    // A fresh review has no record to go on from: `t0` is a new entry, and
    // gets the next id the piece never gave.
    answer = '{"tasks": [{"id": "t0", "did": "wrote the docs"}]}';
    await upload({ ...owner, prompts: 3, text: (n) => `another ${n}` });
    await mine(id);

    expect(model.prompts).toHaveLength(2);
    const [record] = await db.select().from(schema.nocturneRecordsTable);
    expect(record.tasks.map(({ id, did }) => ({ id, did }))).toEqual([
      { id: "t1", did: "wrote the docs" },
    ]);
    // The Miner's own record, which the next review goes on from, agrees.
    const [session] = await db
      .select({ minerState: schema.codingSessionsTable.minerState })
      .from(schema.codingSessionsTable)
      .where(eq(schema.codingSessionsTable.id, id));
    expect(session.minerState?.pieces.s1.record).toMatchObject({
      tasks: [{ id: "t1" }],
      next_ids: { task: 2 },
    });
  });

  test("a piece another Miner reviewed is reviewed again from scratch", async ({
    owner,
  }) => {
    const model = serveModel(
      '{"tasks": [{"id": "", "did": "built the page"}]}',
    );
    const id = await upload({ ...owner, prompts: 3 });
    await mine(id);
    const [session] = await db
      .select({ minerState: schema.codingSessionsTable.minerState })
      .from(schema.codingSessionsTable)
      .where(eq(schema.codingSessionsTable.id, id));
    const state = session.minerState;
    if (!state?.pieces.s1.checkpoint) throw new Error("no checkpoint");
    state.pieces.s1.checkpoint.miner_version = "an older miner";
    await CodingSessionModel.saveMinerState({ id, minerState: state });

    await mine(id);

    expect(model.prompts).toHaveLength(2);
    expect(await checkpointOf(id)).toMatchObject({
      miner_version: minerVersion(),
    });
    // The same task in the same words keeps its id.
    const [record] = await db.select().from(schema.nocturneRecordsTable);
    expect(record.tasks.map(({ id }) => id)).toEqual(["t0"]);
  });

  test("a piece that fell below the Miner's thresholds loses the Miner's record, with no call and no tombstone", async ({
    owner,
  }) => {
    const model = serveModel(
      '{"tasks": [{"id": "", "did": "built the page"}]}',
    );
    const id = await upload({ ...owner, prompts: 3 });
    await mine(id);

    await upload({ ...owner, prompts: 1, text: () => "something else" });
    await mine(id);

    expect(model.prompts).toHaveLength(1);
    expect(await db.select().from(schema.nocturneRecordsTable)).toEqual([]);
    expect(await db.select().from(schema.nocturneTombstonesTable)).toEqual([]);
  });

  test("keeps no record of a session the Miner finds private, and never reviews it again", async ({
    owner,
  }) => {
    const model = serveModel('{"skip": "medical"}');
    const id = await upload({ ...owner, prompts: 3 });

    await mine(id);
    await upload({ ...owner, prompts: 12 });
    await mine(id);

    expect(model.prompts).toHaveLength(1);
    expect(await db.select().from(schema.nocturneRecordsTable)).toEqual([]);
    const [session] = await db
      .select({ minerState: schema.codingSessionsTable.minerState })
      .from(schema.codingSessionsTable)
      .where(eq(schema.codingSessionsTable.id, id));
    expect(session.minerState).toMatchObject({
      pieces: { s1: { skipped: "medical" } },
    });
  });

  test("reviews each piece between two compactions as a session of its own", async ({
    owner,
  }) => {
    // Prompts are labeled by their place in the whole session: U4 is the
    // second prompt of the second piece, U0 the first of the first.
    const model = serveModel(
      '{"tasks": [{"id": "", "did": "built the page", "from": ["U0", "U4"]}]}',
    );
    const id = await upload({ ...owner, prompts: 6, compactAfter: 3 });

    await mine(id);

    expect(model.prompts).toHaveLength(2);
    const records = await db
      .select({
        sessionId: schema.nocturneRecordsTable.sessionId,
        promptsReviewed: schema.nocturneRecordsTable.promptsReviewed,
        promptHashes: schema.nocturneRecordsTable.promptHashes,
        tasks: schema.nocturneRecordsTable.tasks,
      })
      .from(schema.nocturneRecordsTable);
    expect(
      records.map(({ sessionId, promptsReviewed }) => ({
        sessionId,
        promptsReviewed,
      })),
    ).toEqual(
      expect.arrayContaining([
        { sessionId: "s1", promptsReviewed: 3 },
        { sessionId: "s1-c1", promptsReviewed: 3 },
      ]),
    );
    expect(records).toHaveLength(2);
    // Each piece keeps the label it shows, as the hash of that prompt.
    const bySession = new Map(records.map((r) => [r.sessionId, r]));
    const first = bySession.get("s1");
    const second = bySession.get("s1-c1");
    expect(first?.tasks[0].promptHashes).toEqual([first?.promptHashes?.[0]]);
    expect(second?.tasks[0].promptHashes).toEqual([second?.promptHashes?.[1]]);
  });

  test("a piece the Miner finds private after it had a record is retracted: the proposals citing it lose it, and one citing only it goes", async ({
    owner,
    makeUser,
  }) => {
    let answer = '{"tasks": [{"id": "", "did": "built the page"}]}';
    const model = serveModelBy(() => answer);
    const id = await upload({ ...owner, prompts: 3 });
    await mine(id);
    const other = await makeUser();
    const cite = (userId: string, pieceKey: string): NocturneCitation => ({
      pieceKey,
      userId,
      canonicalRepo: "example.com/org/demo",
      day: "2026-12-01",
    });
    const onlyHers = await proposal(owner.organizationId, [
      cite(owner.userId, "s1"),
    ]);
    const shared = await proposal(owner.organizationId, [
      cite(owner.userId, "s1"),
      cite(other.id, "s9"),
    ]);
    await db.insert(schema.nocturneLabelsTable).values({
      organizationId: owner.organizationId,
      targetType: "proposal",
      targetId: onlyHers,
      label: "good",
      pieces: [{ userId: owner.userId, pieceKey: "s1" }],
    });

    answer = '{"skip": "medical"}';
    await upload({ ...owner, prompts: 12 });
    await mine(id);

    expect(model.prompts).toHaveLength(2);
    expect(await db.select().from(schema.nocturneRecordsTable)).toEqual([]);
    expect(
      await db
        .select({
          pieceKey: schema.nocturneTombstonesTable.pieceKey,
          reason: schema.nocturneTombstonesTable.reason,
        })
        .from(schema.nocturneTombstonesTable),
    ).toEqual([{ pieceKey: "s1", reason: "skipped" }]);
    expect(await checkpointOf(id)).toBeNull();
    const proposals = await db
      .select({
        id: schema.nocturneProposalsTable.id,
        citations: schema.nocturneProposalsTable.citations,
      })
      .from(schema.nocturneProposalsTable);
    expect(proposals).toEqual([
      { id: shared, citations: [cite(other.id, "s9")] },
    ]);
    expect(await db.select().from(schema.nocturneLabelsTable)).toEqual([]);
  });

  test("a session its person deleted is never published again, nor sent to the model", async ({
    owner,
  }) => {
    const model = serveModel(
      '{"tasks": [{"id": "", "did": "built the page"}]}',
    );
    const caller = {
      organizationId: owner.organizationId,
      userId: owner.userId,
    };
    const piece = { ...caller, pieceKey: "s1" };
    const record = {
      repo: "git@example.com:org/demo.git",
      project: "demo",
      day: "2026-12-01",
      title: "the page",
      promptsReviewed: 3,
      minerVersion: "cli",
      tasks: [{ id: "t0", did: "built the page", skill: null, steps: "" }],
      problems: [],
      friction: 0,
      promptHashes: [0, 1, 2].map((position) =>
        nocturnePromptHash({
          sessionId: "s1",
          position,
          text: `prompt ${position}`,
        }),
      ),
    };
    expect(await publishOver({ piece, record })).toBe("created");
    const [stored] = await db.select().from(schema.nocturneRecordsTable);
    await nocturneService.deleteRecord({ caller, id: stored.id });

    expect(await publishOver({ piece, record })).toBe("tombstoned");
    const id = await upload({ ...owner, prompts: 3 });
    await mine(id);

    expect(model.prompts).toEqual([]);
    expect(await db.select().from(schema.nocturneRecordsTable)).toEqual([]);
  });

  test("a piece no longer in the session loses its record, and leaves no tombstone", async ({
    owner,
  }) => {
    serveModel('{"tasks": [{"id": "", "did": "built the page"}]}');
    const id = await upload({ ...owner, prompts: 6, compactAfter: 3 });
    await mine(id);

    // Sent again without the compaction: one piece of six prompts.
    await upload({ ...owner, prompts: 6 });
    await mine(id);

    expect(
      await db
        .select({
          sessionId: schema.nocturneRecordsTable.sessionId,
          promptsReviewed: schema.nocturneRecordsTable.promptsReviewed,
        })
        .from(schema.nocturneRecordsTable),
    ).toEqual([{ sessionId: "s1", promptsReviewed: 6 }]);
    expect(await db.select().from(schema.nocturneTombstonesTable)).toEqual([]);
    const [session] = await db
      .select({ minerState: schema.codingSessionsTable.minerState })
      .from(schema.codingSessionsTable)
      .where(eq(schema.codingSessionsTable.id, id));
    expect(Object.keys(session.minerState?.pieces ?? {})).toEqual(["s1"]);
  });

  test("prompts of a retracted piece never reach the Miner again, however the session is cut anew", async ({
    owner,
  }) => {
    const model = serveModel(
      '{"tasks": [{"id": "", "did": "built the page"}]}',
    );
    const id = await upload({ ...owner, prompts: 6, compactAfter: 3 });
    await mine(id);
    expect(model.prompts).toHaveLength(2);
    const [second] = await db
      .select({ id: schema.nocturneRecordsTable.id })
      .from(schema.nocturneRecordsTable)
      .where(eq(schema.nocturneRecordsTable.sessionId, "s1-c1"));
    await nocturneService.deleteRecord({
      caller: { organizationId: owner.organizationId, userId: owner.userId },
      id: second.id,
    });

    // Sent again without the compaction: one piece of all six prompts,
    // three of them retracted.
    await upload({ ...owner, prompts: 6 });
    await mine(id);
    // And grown: still holding the retracted prompts.
    await upload({ ...owner, prompts: 8 });
    await mine(id);

    expect(model.prompts).toHaveLength(2);
    expect(
      await db
        .select({
          sessionId: schema.nocturneRecordsTable.sessionId,
          promptsReviewed: schema.nocturneRecordsTable.promptsReviewed,
        })
        .from(schema.nocturneRecordsTable),
    ).toEqual([{ sessionId: "s1", promptsReviewed: 3 }]);
  });

  test("prompts a piece withdrew as it grew never reach the Miner, though its record knew fewer", async ({
    owner,
  }) => {
    let answer = '{"tasks": [{"id": "", "did": "built the page"}]}';
    const model = serveModelBy(() => answer);
    const id = await upload({ ...owner, prompts: 3 });
    await mine(id);

    // Grown to six prompts, and now private.
    answer = '{"skip": "medical"}';
    await upload({ ...owner, prompts: 6 });
    await mine(id);
    expect(model.prompts).toHaveLength(2);

    // Cut anew: the second piece holds only prompts the skip withdrew.
    answer = '{"tasks": [{"id": "", "did": "built the page"}]}';
    await upload({ ...owner, prompts: 6, compactAfter: 3 });
    await mine(id);

    expect(model.prompts).toHaveLength(2);
    expect(await db.select().from(schema.nocturneRecordsTable)).toEqual([]);
  });

  test("a prompt typed again in another piece is not withdrawn with the first", async ({
    owner,
  }) => {
    const answers = [
      '{"skip": "medical"}',
      '{"tasks": [{"id": "", "did": "built the page"}]}',
    ];
    const model = serveModelBy(() => answers.shift() ?? "");
    const id = await upload({
      ...owner,
      prompts: 6,
      compactAfter: 3,
      text: () => "continue",
    });

    await mine(id);

    expect(model.prompts).toHaveLength(2);
    expect(
      await db
        .select({ sessionId: schema.nocturneRecordsTable.sessionId })
        .from(schema.nocturneRecordsTable),
    ).toEqual([{ sessionId: "s1-c1" }]);
  });

  test("a session with a tombstone whose prompts are unknown is not reviewed, however it is cut", async ({
    owner,
  }) => {
    const model = serveModel(
      '{"tasks": [{"id": "", "did": "built the page"}]}',
    );
    // A piece an older version tombstoned, without its prompts.
    await db.insert(schema.nocturneTombstonesTable).values({
      organizationId: owner.organizationId,
      userId: owner.userId,
      pieceKey: "s1-c1",
      reason: "deleted",
    });

    // Under the same names, the boundary may have moved: prompt 3 would be
    // in the first piece now.
    const id = await upload({ ...owner, prompts: 6, compactAfter: 4 });
    await mine(id);
    // Cut as it was, or not at all.
    await upload({ ...owner, prompts: 6, compactAfter: 3 });
    await mine(id);
    await upload({ ...owner, prompts: 7 });
    await mine(id);

    expect(model.prompts).toEqual([]);
    expect(await db.select().from(schema.nocturneRecordsTable)).toEqual([]);
  });

  test("a piece whose day is not a date is never sent to the model", async ({
    owner,
  }) => {
    const model = serveModel(
      '{"tasks": [{"id": "", "did": "built the page"}]}',
    );
    // Readable as a time, so the piece is long enough to review, but no day.
    const id = await upload({
      ...owner,
      prompts: 3,
      timestamp: (minutes) =>
        `2026-02-31T10:${String(minutes).padStart(2, "0")}:00.000Z`,
    });

    await mine(id);

    expect(model.prompts).toEqual([]);
    expect(await db.select().from(schema.nocturneRecordsTable)).toEqual([]);
  });
  test("reviews a session with a ChatGPT subscription key on its Codex backend", async ({
    makeOrganization,
    makeUser,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const owner = await setup({
      makeOrganization,
      makeUser,
      makeSecret,
      makeLlmProviderApiKey,
      apiKey: encodeOpenAiCodexCredential({
        refreshToken: "refresh-token",
        accessToken: "access-token",
        accessTokenExpiresAtMs: Date.now() + 3_600_000,
        accountId: "account-1",
      }),
    });
    const codex = serveCodex(
      '{"tasks": [{"id": "", "did": "built the page"}]}',
    );
    const id = await upload({ ...owner, prompts: 3 });

    await mine(id);

    const [record] = await db.select().from(schema.nocturneRecordsTable);
    expect(record.tasks).toMatchObject([{ did: "built the page" }]);
    expect(codex.calls).toHaveLength(1);
    const [{ body, headers }] = codex.calls;
    expect(headers.get("authorization")).toBe("Bearer access-token");
    expect(headers.get("chatgpt-account-id")).toBe("account-1");
    expect(body).toMatchObject({ model: MODEL, stream: true, store: false });
    expect(
      body,
      "the Codex backend refuses max_output_tokens",
    ).not.toHaveProperty("max_output_tokens");
    expect(
      body.input[0].role,
      "the system prompt goes as a developer message",
    ).toBe("developer");
  });
});

describe("mineSession with a decision model", () => {
  test("with no usable decision key, makes no decision call and mines as before", async ({
    owner,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    // A person's own key never answers for the organization's runs.
    const decisions = await serveDecisions(
      owner,
      { makeSecret, makeLlmProviderApiKey },
      () => ANSWERS.lowSignal,
      { personalKeyOf: owner.userId },
    );
    const model = serveModel(
      '{"tasks": [{"id": "", "did": "built the page"}]}',
    );
    const tooShort = await upload({ ...owner, prompts: 1 });
    await mine(tooShort);
    expect(model.prompts, "below the thresholds, as without triage").toEqual(
      [],
    );

    await upload({ ...owner, prompts: 3 });
    await mine(tooShort);

    expect(decisions.requests).toEqual([]);
    expect(model.prompts).toHaveLength(1);
    const [record] = await db.select().from(schema.nocturneRecordsTable);
    expect(record.triage).toBeNull();
  });

  test("triages a piece once, mines it when it has friction, and keeps the triage on its record", async ({
    owner,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const decisions = await serveDecisions(
      owner,
      { makeSecret, makeLlmProviderApiKey },
      () => ANSWERS.friction,
    );
    const model = serveModel(
      '{"tasks": [{"id": "", "did": "built the page"}]}',
    );
    const id = await upload({ ...owner, prompts: 3 });

    await mine(id);
    await mine(id);

    expect(decisions.requests).toHaveLength(1);
    expect(model.prompts).toHaveLength(1);
    // The triage reads what the Miner reads.
    const asked = decisions.requests[0].body as {
      state: { transcript: string };
    };
    expect(asked.state.transcript).toBe(model.prompts[0]);
    const [record] = await db.select().from(schema.nocturneRecordsTable);
    expect(record.tasks).toMatchObject([{ did: "built the page" }]);
    expect(record.triage).toMatchObject({
      provider: "jev",
      model: "jev-1.16.0",
      skipThreshold: 0.25,
      outcome: { kind: "mine" },
      probabilities: { friction: 0.9, chore: 0.1, setup: 0, sensitive: 0.01 },
      cost: { inputTokens: 100, outputTokens: 0 },
    });
    expect(await decisionTokens(owner.organizationId)).toEqual({
      input: 100,
      output: 0,
    });
  });

  test("a batch's requests and the answers applied to them reuse the triage", async ({
    owner,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const decisions = await serveDecisions(
      owner,
      { makeSecret, makeLlmProviderApiKey },
      () => ANSWERS.friction,
    );
    const id = await upload({ ...owner, prompts: 3 });
    const lease = await runLease(owner.organizationId);

    const planned = await minerRequests(id, lease, NEVER);
    const replanned = await minerRequests(id, lease, NEVER);
    const [request] = replanned.requests;
    const applied = await applyMinerAnswers({
      codingSessionId: id,
      answers: [
        {
          pieceKey: request.pieceKey,
          inputHash: request.inputHash,
          evidenceHash: request.evidenceHash,
          text: '{"tasks": [{"id": "", "did": "built the page"}]}',
        },
      ],
      lease,
      signal: NEVER,
    });

    expect(planned.requests).toEqual(replanned.requests);
    expect(applied.get(request.pieceKey)).toBe("applied");
    expect(decisions.requests).toHaveLength(1);
    const [record] = await db.select().from(schema.nocturneRecordsTable);
    expect(record.triage?.outcome).toEqual({ kind: "mine" });
  });

  test("a piece likely private is skipped as the Miner skips one, though it has no signal either", async ({
    owner,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    await serveDecisions(owner, { makeSecret, makeLlmProviderApiKey }, () => ({
      ...ANSWERS.lowSignal,
      sensitive: 0.7,
    }));
    const model = serveModel('{"tasks": []}');
    const id = await upload({ ...owner, prompts: 3 });

    await mine(id);

    expect(model.prompts).toEqual([]);
    expect(await db.select().from(schema.nocturneRecordsTable)).toEqual([]);
    const pieces = await piecesOf(id);
    expect(pieces.s1).toEqual({
      checkpoint: null,
      record: null,
      skipped: "private",
    });
  });

  test("a piece with neither friction nor a chore gets an empty record, with no Miner call, still in the corpus", async ({
    owner,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    await serveDecisions(
      owner,
      { makeSecret, makeLlmProviderApiKey },
      () => ANSWERS.lowSignal,
    );
    const model = serveModel('{"tasks": []}');
    // One prompt: with triage, the length floor gives way to the triage.
    const id = await upload({ ...owner, prompts: 1 });

    await mine(id);
    await mine(id);

    expect(model.prompts).toEqual([]);
    const [record] = await db.select().from(schema.nocturneRecordsTable);
    expect(record).toMatchObject({ tasks: [], problems: [] });
    expect(record.triage?.outcome).toEqual({ kind: "low_signal" });
    const window = await NocturneRecordModel.findCorpusWindow({
      organizationId: owner.organizationId,
      since: "2026-01-01",
    });
    expect(window).toMatchObject([{ skipped: false, skills: [] }]);

    // A record kept before loads were counted gets them, still unmined.
    const { loads } = record;
    expect(loads).not.toBeNull();
    await nocturneTransaction((tx) =>
      tx.update(schema.nocturneRecordsTable).set({ loads: null }),
    );
    await mine(id);
    expect(model.prompts).toEqual([]);
    expect(await db.select().from(schema.nocturneRecordsTable)).toMatchObject([
      { loads },
    ]);
  });

  test("a piece longer than triage reads is mined unasked", async ({
    owner,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const decisions = await serveDecisions(
      owner,
      { makeSecret, makeLlmProviderApiKey },
      () => ANSWERS.lowSignal,
    );
    const model = serveModel(
      '{"tasks": [{"id": "", "did": "read the log"}], "used": ["a1b2c3"]}',
    );
    const id = await upload({
      ...owner,
      prompts: 3,
      text: (n) =>
        `prompt ${n} ${"ł".repeat(nocturneDecisionSpec().triage_max_chars / 2)}`,
    });

    await mine(id);

    expect(decisions.requests).toEqual([]);
    expect(model.prompts).toHaveLength(1);
    const [record] = await db.select().from(schema.nocturneRecordsTable);
    expect(record.tasks).toHaveLength(1);
    expect(record.loads?.used).toEqual(["a1b2c3"]);
    expect(record.triage).toMatchObject({
      outcome: { kind: "oversized" },
      probabilities: null,
    });
  });

  test("a grown piece with findings is mined again, never emptied, though its new part has no signal", async ({
    owner,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    let answers: TriageAnswers = ANSWERS.friction;
    const decisions = await serveDecisions(
      owner,
      { makeSecret, makeLlmProviderApiKey },
      () => answers,
    );
    const model = serveModel(
      '{"tasks": [{"id": "t0", "did": "built the page"}]}',
    );
    const id = await upload({ ...owner, prompts: 3 });
    await mine(id);

    answers = ANSWERS.lowSignal;
    await upload({ ...owner, prompts: 5 });
    await mine(id);

    expect(decisions.requests).toHaveLength(2);
    expect(model.prompts).toHaveLength(2);
    const [record] = await db.select().from(schema.nocturneRecordsTable);
    expect(record.tasks).toMatchObject([{ id: "t0", did: "built the page" }]);
  });

  test("a piece with findings that a new Miner reviews from scratch is mined, never emptied, though triage finds no signal", async ({
    owner,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    let answers: TriageAnswers = ANSWERS.friction;
    const decisions = await serveDecisions(
      owner,
      { makeSecret, makeLlmProviderApiKey },
      () => answers,
    );
    const model = serveModel(
      '{"tasks": [{"id": "", "did": "built the page"}]}',
    );
    const id = await upload({ ...owner, prompts: 3 });
    await mine(id);
    const [session] = await db
      .select({ minerState: schema.codingSessionsTable.minerState })
      .from(schema.codingSessionsTable)
      .where(eq(schema.codingSessionsTable.id, id));
    const state = session.minerState;
    if (!state?.pieces.s1.checkpoint) throw new Error("no checkpoint");
    state.pieces.s1.checkpoint.miner_version = "an older miner";
    await CodingSessionModel.saveMinerState({ id, minerState: state });

    answers = ANSWERS.lowSignal;
    await mine(id);

    expect(decisions.requests).toHaveLength(2);
    expect(model.prompts).toHaveLength(2);
    const [record] = await db.select().from(schema.nocturneRecordsTable);
    expect(record.tasks).toMatchObject([{ did: "built the page" }]);
  });

  test("a decision key whose secret cannot be read fails the session, keeping a piece mined below the ordinary thresholds", async ({
    owner,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    await serveDecisions(
      owner,
      { makeSecret, makeLlmProviderApiKey },
      () => ANSWERS.friction,
    );
    serveModel('{"tasks": [{"id": "", "did": "built the page"}]}');
    // One prompt: mined only because triage is on.
    const id = await upload({ ...owner, prompts: 1 });
    await mine(id);
    const before = await db.select().from(schema.nocturneRecordsTable);
    expect(before).toHaveLength(1);
    const piecesBefore = await piecesOf(id);

    await unreadableDecisionKey(owner, { makeSecret, makeLlmProviderApiKey });

    await expect(mine(id)).rejects.toThrow(NocturneDecisionsUnavailable);
    expect(await db.select().from(schema.nocturneRecordsTable)).toEqual(before);
    expect(await piecesOf(id)).toEqual(piecesBefore);
  });

  test("a decision key shared with a team only, not the whole organization, is never asked", async ({
    owner,
    makeSecret,
    makeLlmProviderApiKey,
    makeTeam,
  }) => {
    const team = await makeTeam(owner.organizationId, owner.userId);
    // Saved before its grant narrowed: each run checks it again.
    const decisions = await serveDecisions(
      owner,
      { makeSecret, makeLlmProviderApiKey },
      () => ANSWERS.lowSignal,
      { access: { teams: [team.id] } },
    );
    const model = serveModel(
      '{"tasks": [{"id": "", "did": "built the page"}]}',
    );
    const id = await upload({ ...owner, prompts: 3 });

    await mine(id);

    expect(decisions.requests).toEqual([]);
    expect(model.prompts).toHaveLength(1);
  });

  test("a stopped worker's batch planning makes no triage call", async ({
    owner,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const decisions = await serveDecisions(
      owner,
      { makeSecret, makeLlmProviderApiKey },
      () => ANSWERS.lowSignal,
    );
    const id = await upload({ ...owner, prompts: 3 });
    const lease = await runLease(owner.organizationId);

    await expect(
      minerRequests(id, lease, AbortSignal.abort()),
    ).rejects.toThrow();

    expect(decisions.requests).toEqual([]);
    expect(await db.select().from(schema.nocturneRecordsTable)).toEqual([]);
  });

  test("a malformed answer mines the piece", async ({
    owner,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    await serveDecisions(
      owner,
      { makeSecret, makeLlmProviderApiKey },
      // Out of range: never read as below the threshold.
      () => ({ ...ANSWERS.lowSignal, friction: 1.5 }),
    );
    const model = serveModel(
      '{"tasks": [{"id": "", "did": "built the page"}]}',
    );
    const id = await upload({ ...owner, prompts: 3 });

    await mine(id);

    expect(model.prompts).toHaveLength(1);
    const [record] = await db.select().from(schema.nocturneRecordsTable);
    expect(record.triage).toMatchObject({
      outcome: { kind: "unanswered", reason: "invalid_response" },
      probabilities: null,
    });
  });

  test("a rejected call mines the piece and keeps why", async ({
    owner,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    await serveDecisions(owner, { makeSecret, makeLlmProviderApiKey }, () => ({
      kind: "json",
      status: 400,
      body: {
        error: { code: 400, message: "Model test/missing does not exist" },
      },
    }));
    const model = serveModel(
      '{"tasks": [{"id": "", "did": "built the page"}]}',
    );
    const id = await upload({ ...owner, prompts: 3 });

    await mine(id);

    expect(model.prompts).toHaveLength(1);
    const [record] = await db.select().from(schema.nocturneRecordsTable);
    expect(record.triage).toMatchObject({
      outcome: {
        kind: "unanswered",
        reason: "http",
        status: 400,
        detail: "Model test/missing does not exist",
      },
      probabilities: null,
    });
  });
});

// === helpers ===

const NEVER = new AbortController().signal;

type TriageAnswers = {
  friction: number;
  chore: number;
  setup: number;
  sensitive: number;
};

const ANSWERS = {
  friction: { friction: 0.9, chore: 0.1, setup: 0, sensitive: 0.01 },
  lowSignal: { friction: 0.05, chore: 0.05, setup: 0, sensitive: 0.01 },
} satisfies Record<string, TriageAnswers>;

/**
 * The organization's decision key, a Jev key on a fake decision endpoint
 * answering each triage with `answer()` (or replying it as is); with `personalKeyOf`, a key of that
 * person instead, which Nocturne must not use.
 */
async function serveDecisions(
  owner: { organizationId: string },
  fixtures: {
    makeSecret: (input: {
      secret: Record<string, string>;
    }) => Promise<{ id: string }>;
    makeLlmProviderApiKey: (
      organizationId: string,
      secretId: string,
      input: {
        provider: "jev";
        baseUrl: string;
        userId?: string;
        access?: TestAccess;
      },
    ) => Promise<{ id: string }>;
  },
  answer: () => TriageAnswers | FakeDecisionReply,
  options: { personalKeyOf?: string; access?: TestAccess } = {},
) {
  const decisions = await startFakeDecisionServer(() => {
    const answered = answer();
    if ("kind" in answered) return answered;
    return {
      kind: "json",
      status: 200,
      body: {
        model: "jev-1.16.0",
        answers: Object.fromEntries(
          Object.entries(answered).map(([name, noul]) => [
            name,
            { type: "noul", noul },
          ]),
        ),
        usage: { input_tokens: 100, output_tokens: 0, cost: 0.000004 },
      },
    };
  });
  onTestFinished(decisions.close);
  // The fake is a real server: let MSW pass its requests through.
  server.use(
    http.all(
      ({ request }) => request.url.startsWith(decisions.origin),
      () => passthrough(),
    ),
  );
  // Each test its own secret: the decision breaker keys on it.
  const secret = await fixtures.makeSecret({
    secret: { apiKey: `jev-${crypto.randomUUID()}` },
  });
  const key = await fixtures.makeLlmProviderApiKey(
    owner.organizationId,
    secret.id,
    {
      provider: "jev",
      baseUrl: `${decisions.origin}/v1/systemone`,
      ...(options.personalKeyOf ? { userId: options.personalKeyOf } : {}),
      ...(options.access ? { access: options.access } : {}),
    },
  );
  await NocturneSettingsModel.putAdminSettings({
    organizationId: owner.organizationId,
    instructions: null,
    decisionLlmApiKeyId: key.id,
    decisionModelId: null,
  });
  return decisions;
}

/**
 * Point the organization's decisions at a Jev key whose secret cannot be
 * read: stored, but not decryptable, as after a botched key rotation.
 */
async function unreadableDecisionKey(
  owner: { organizationId: string },
  fixtures: {
    makeSecret: (input: {
      secret: Record<string, string>;
    }) => Promise<{ id: string }>;
    makeLlmProviderApiKey: (
      organizationId: string,
      secretId: string,
      input: { provider: "jev" },
    ) => Promise<{ id: string }>;
  },
) {
  const secret = await fixtures.makeSecret({
    secret: { apiKey: `jev-${crypto.randomUUID()}` },
  });
  await db
    .update(schema.secretsTable)
    .set({ secret: { __encrypted: "v1:not-a-ciphertext" } })
    .where(eq(schema.secretsTable.id, secret.id));
  const key = await fixtures.makeLlmProviderApiKey(
    owner.organizationId,
    secret.id,
    { provider: "jev" },
  );
  await NocturneSettingsModel.putAdminSettings({
    organizationId: owner.organizationId,
    instructions: null,
    decisionLlmApiKeyId: key.id,
    decisionModelId: null,
  });
}

/** A claimed run of the organization, as a batch plans its requests under. */
async function runLease(organizationId: string) {
  const run = await NocturneRunModel.create({
    organizationId,
    startedByUserId: null,
    pipelineVersion: "test",
  });
  const claimed = await NocturneRunModel.claim(run.id);
  if (!claimed) throw new Error("the run was not claimed");
  return { id: run.id, claim: claimed.claim };
}

async function piecesOf(codingSessionId: string) {
  const [session] = await db
    .select({ minerState: schema.codingSessionsTable.minerState })
    .from(schema.codingSessionsTable)
    .where(eq(schema.codingSessionsTable.id, codingSessionId));
  return session.minerState?.pieces ?? {};
}

/** The decision tokens the organization's runs counted, summed. */
async function decisionTokens(organizationId: string) {
  const runs = await db
    .select({ stageTokens: schema.nocturneRunsTable.stageTokens })
    .from(schema.nocturneRunsTable)
    .where(eq(schema.nocturneRunsTable.organizationId, organizationId));
  return runs.reduce(
    (sum, { stageTokens }) => ({
      input: sum.input + (stageTokens?.decision?.input ?? 0),
      output: sum.output + (stageTokens?.decision?.output ?? 0),
    }),
    { input: 0, output: 0 },
  );
}

/** The Miner's checkpoint of piece `s1` of the session. */
async function checkpointOf(codingSessionId: string) {
  const [session] = await db
    .select({ minerState: schema.codingSessionsTable.minerState })
    .from(schema.codingSessionsTable)
    .where(eq(schema.codingSessionsTable.id, codingSessionId));
  return session.minerState?.pieces.s1?.checkpoint ?? null;
}

async function mine(codingSessionId: string) {
  const [session] = await db
    .select({ organizationId: schema.codingSessionsTable.organizationId })
    .from(schema.codingSessionsTable)
    .where(eq(schema.codingSessionsTable.id, codingSessionId));
  // Mined for a run, as the job mines: every write is fenced by its claim.
  const run = await NocturneRunModel.create({
    organizationId: session.organizationId,
    startedByUserId: null,
    pipelineVersion: "test",
  });
  const claimed = await NocturneRunModel.claim(run.id);
  if (!claimed) throw new Error("the run was not claimed");
  await mineSession({
    codingSessionId,
    ask: askOf(
      await resolveModel(session.organizationId, "miner"),
      "dreamer:miner",
      { id: run.id, claim: claimed.claim, stage: "miner" },
    ),
    signal: new AbortController().signal,
    lease: { id: run.id, claim: claimed.claim },
  });
}

/** A proposal of a past run, resting on `citations`. */
async function proposal(
  organizationId: string,
  citations: NocturneCitation[],
): Promise<string> {
  const run = await NocturneRunModel.create({
    organizationId,
    startedByUserId: null,
    pipelineVersion: "test",
  });
  const [row] = await db
    .insert(schema.nocturneProposalsTable)
    .values({
      organizationId,
      runId: run.id,
      changeKind: "rule",
      scope: "personal",
      repo: null,
      target: "CLAUDE.md",
      body: nocturneProposalBody(),
      sessionsN: 1,
      sessionsM: 1,
      citations,
    })
    .returning({ id: schema.nocturneProposalsTable.id });
  return row.id;
}

/** The model, giving the same answer to every prompt. */
function serveModel(content: string) {
  return serveModelBy(() => content);
}

/** The model, answering each prompt with what `answer` says then. */
function serveModelBy(answer: () => string) {
  const prompts: string[] = [];
  const bodies: ProviderBody[] = [];
  server.use(
    http.post(`${BASE_URL}/chat/completions`, async ({ request }) => {
      const body = (await request.json()) as ProviderBody;
      bodies.push(body);
      prompts.push(textOf(body.messages.find(({ role }) => role === "user")));
      return HttpResponse.json({
        id: "chatcmpl-test",
        object: "chat.completion",
        created: 0,
        model: MODEL,
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: answer() },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      });
    }),
  );
  return { prompts, bodies };
}

type ProviderMessage = {
  role: string;
  content: string | Array<{ type: string; text?: string }>;
};
type ProviderBody = { messages: ProviderMessage[] };

/** A message's text, whether sent as a string or as text parts. */
function textOf(message: ProviderMessage | undefined): string {
  const content = message?.content ?? "";
  return typeof content === "string"
    ? content
    : content.map(({ text }) => text ?? "").join("");
}

/**
 * An organization with a default model, and a person with a connected client.
 * The model's key holds `apiKey`, a test key unless given.
 */
async function setup(
  fixtures: {
    makeOrganization: () => Promise<{ id: string }>;
    makeUser: () => Promise<{ id: string }>;
    makeSecret: (input: {
      secret: Record<string, string>;
    }) => Promise<{ id: string }>;
    makeLlmProviderApiKey: (
      organizationId: string,
      secretId: string,
      input: { provider: "openai" | "openrouter"; baseUrl: string },
    ) => Promise<{ id: string }>;
    apiKey?: string;
  },
  route: { provider: "openai" | "openrouter"; modelId: string } = {
    provider: "openai",
    modelId: MODEL,
  },
) {
  const organizationId = (await fixtures.makeOrganization()).id;
  const userId = (await fixtures.makeUser()).id;
  const secret = await fixtures.makeSecret({
    secret: { apiKey: fixtures.apiKey ?? "test-key" },
  });
  const key = await fixtures.makeLlmProviderApiKey(organizationId, secret.id, {
    provider: route.provider,
    baseUrl: BASE_URL,
  });
  const model = await ModelModel.create({
    provider: route.provider,
    modelId: route.modelId,
    externalId: `${route.provider}/${route.modelId}`,
    inputModalities: ["text"],
    outputModalities: ["text"],
    outputLength: 4096,
  });
  await LlmProviderApiKeyModelLinkModel.linkModelsToApiKey(key.id, [model.id]);
  await OrganizationModel.patch(organizationId, {
    defaultLlmApiKeyId: key.id,
    defaultModelId: model.id,
  });
  const { deviceId } = await signedInDevice({ organizationId, userId });
  return { organizationId, userId, deviceId };
}

/**
 * The Codex backend of a ChatGPT subscription, streaming the same answer to
 * every call.
 */
function serveCodex(content: string) {
  const calls: Array<{
    body: { input: Array<{ role: string }> } & Record<string, unknown>;
    headers: Headers;
  }> = [];
  server.use(
    http.post(
      `${config.llm.openai.codex.apiBaseUrl}/responses`,
      async ({ request }) => {
        calls.push({
          body: (await request.json()) as (typeof calls)[number]["body"],
          headers: request.headers,
        });
        const message = {
          type: "message",
          id: "msg_test",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: content, annotations: [] }],
        };
        const response = {
          id: "resp_test",
          object: "response",
          created_at: 1,
          model: MODEL,
          status: "completed",
          output: [message],
          usage: { input_tokens: 10, output_tokens: 5 },
        };
        const events = [
          {
            type: "response.created",
            response: { ...response, status: "in_progress", output: [] },
          },
          {
            type: "response.output_item.added",
            output_index: 0,
            item: { ...message, content: [] },
          },
          {
            type: "response.output_text.delta",
            item_id: "msg_test",
            output_index: 0,
            content_index: 0,
            delta: content,
          },
          { type: "response.output_item.done", output_index: 0, item: message },
          { type: "response.completed", response },
        ];
        return new HttpResponse(
          events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    ),
  );
  return { calls };
}

/**
 * Uploads session `s1` with `prompts` typed prompts, five minutes apart, and
 * a compaction after prompt `compactAfter`, if given.
 */
async function upload(params: {
  organizationId: string;
  userId: string;
  deviceId: string;
  prompts: number;
  compactAfter?: number;
  /** The timestamp of the message this many minutes in. */
  timestamp?: (minutes: number) => string;
  /** The text of prompt `n`. */
  text?: (n: number) => string;
}): Promise<string> {
  const at =
    params.timestamp ??
    ((minutes: number) =>
      new Date(Date.UTC(2026, 11, 1, 10, minutes)).toISOString());
  const lines = Array.from({ length: params.prompts }, (_, n) =>
    JSON.stringify({
      type: "user",
      timestamp: at(5 * n),
      message: {
        role: "user",
        content: params.text?.(n) ?? `prompt ${n}`,
      },
    }),
  );
  if (params.compactAfter !== undefined) {
    lines.splice(
      params.compactAfter,
      0,
      JSON.stringify({
        type: "user",
        timestamp: at(5 * params.compactAfter - 1),
        isCompactSummary: true,
        message: {
          role: "user",
          content: "This session is being continued from a previous one.",
        },
      }),
    );
  }
  const text = `${lines.join("\n")}\n`;
  const entry = {
    path: "s1.jsonl",
    size: Buffer.byteLength(text),
    sha256: sha256(text),
  };
  const owner = {
    organizationId: params.organizationId,
    userId: params.userId,
  };
  await CodingSessionModel.upsert({
    owner,
    desktopDeviceId: params.deviceId,
    clientId: "claude-code",
    sessionId: "s1",
    body: {
      repo: "git@example.com:org/demo.git",
      project: "demo",
      title: "",
      startedAt: null,
      endedAt: null,
      checkout: "",
      files: [entry],
    },
  });
  const session = await CodingSessionModel.find({
    owner,
    clientId: "claude-code",
    sessionId: "s1",
  });
  if (!session) throw new Error("the session was not stored");
  await CodingSessionModel.putFile({
    codingSessionId: session.id,
    ...entry,
    gzip: gzipSync(text),
  });
  return session.id;
}
