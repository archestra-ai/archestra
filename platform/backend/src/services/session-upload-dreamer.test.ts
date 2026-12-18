import { gzipSync } from "node:zlib";
import { minerVersion } from "@archestra/dreamer-rs";
import { eq } from "drizzle-orm";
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
import { dreamerPromptHash } from "@/models/dreamer-evidence";
import DreamerRunModel from "@/models/dreamer-run";
import {
  signedInDevice,
  sha256,
} from "@/routes/session-upload/session-upload.test-helpers";
import { encodeOpenAiCodexCredential } from "@/services/openai-codex-credentials";
import { describe, expect, test } from "@/test";
import { publishOver } from "@/test/dreamer-evidence";
import { dreamerProposalBody } from "@/test/dreamer-proposal-body";
import { useMswServer } from "@/test/msw";
import type { DreamerCitation } from "@/types/dreamer";
import { dreamerService } from "./dreamer";
import { askOf, resolveModel } from "./dreamer-pipeline/run/calls";
import { mineSession } from "./session-upload-dreamer";

const BASE_URL = "https://llm.test/v1";
const MODEL = "dreamer-model";
const server = useMswServer();

describe("mineSession", () => {
  test("reviews an uploaded session into a dreamer record, and an unchanged piece costs no call again", async ({
    makeOrganization,
    makeUser,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const { organizationId, userId, deviceId } = await setup({
      makeOrganization,
      makeUser,
      makeSecret,
      makeLlmProviderApiKey,
    });
    const model = serveModel(
      '{"tasks": [{"id": "", "did": "built the page", "steps": "ran the tests"}]}',
    );
    const id = await upload({ organizationId, userId, deviceId, prompts: 3 });

    await mine(id);
    await mine(id);

    expect(model.prompts).toHaveLength(1);
    const [record] = await db.select().from(schema.dreamerRecordsTable);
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
    });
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
    const [record] = await db.select().from(schema.dreamerRecordsTable);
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
    });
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
    const [record] = await db.select().from(schema.dreamerRecordsTable);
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
    });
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
    const [record] = await db.select().from(schema.dreamerRecordsTable);
    expect(record.tasks.map(({ id }) => id)).toEqual(["t0"]);
  });

  test("a piece that fell below the Miner's thresholds loses the Miner's record, with no call and no tombstone", async ({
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
    });
    const model = serveModel(
      '{"tasks": [{"id": "", "did": "built the page"}]}',
    );
    const id = await upload({ ...owner, prompts: 3 });
    await mine(id);

    await upload({ ...owner, prompts: 1, text: () => "something else" });
    await mine(id);

    expect(model.prompts).toHaveLength(1);
    expect(await db.select().from(schema.dreamerRecordsTable)).toEqual([]);
    expect(await db.select().from(schema.dreamerTombstonesTable)).toEqual([]);
  });

  test("keeps no record of a session the Miner finds private, and never reviews it again", async ({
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
    });
    const model = serveModel('{"skip": "medical"}');
    const id = await upload({ ...owner, prompts: 3 });

    await mine(id);
    await upload({ ...owner, prompts: 12 });
    await mine(id);

    expect(model.prompts).toHaveLength(1);
    expect(await db.select().from(schema.dreamerRecordsTable)).toEqual([]);
    const [session] = await db
      .select({ minerState: schema.codingSessionsTable.minerState })
      .from(schema.codingSessionsTable)
      .where(eq(schema.codingSessionsTable.id, id));
    expect(session.minerState).toMatchObject({
      pieces: { s1: { skipped: "medical" } },
    });
  });

  test("reviews each piece between two compactions as a session of its own", async ({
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
    });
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
        sessionId: schema.dreamerRecordsTable.sessionId,
        promptsReviewed: schema.dreamerRecordsTable.promptsReviewed,
        promptHashes: schema.dreamerRecordsTable.promptHashes,
        tasks: schema.dreamerRecordsTable.tasks,
      })
      .from(schema.dreamerRecordsTable);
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
    });
    let answer = '{"tasks": [{"id": "", "did": "built the page"}]}';
    const model = serveModelBy(() => answer);
    const id = await upload({ ...owner, prompts: 3 });
    await mine(id);
    const other = await makeUser();
    const cite = (userId: string, pieceKey: string): DreamerCitation => ({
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
    await db.insert(schema.dreamerLabelsTable).values({
      organizationId: owner.organizationId,
      targetType: "proposal",
      targetId: onlyHers,
      label: "good",
      scope: "personal",
      pieces: [{ userId: owner.userId, pieceKey: "s1" }],
    });

    answer = '{"skip": "medical"}';
    await upload({ ...owner, prompts: 12 });
    await mine(id);

    expect(model.prompts).toHaveLength(2);
    expect(await db.select().from(schema.dreamerRecordsTable)).toEqual([]);
    expect(
      await db
        .select({
          pieceKey: schema.dreamerTombstonesTable.pieceKey,
          reason: schema.dreamerTombstonesTable.reason,
        })
        .from(schema.dreamerTombstonesTable),
    ).toEqual([{ pieceKey: "s1", reason: "skipped" }]);
    expect(await checkpointOf(id)).toBeNull();
    const proposals = await db
      .select({
        id: schema.dreamerProposalsTable.id,
        citations: schema.dreamerProposalsTable.citations,
      })
      .from(schema.dreamerProposalsTable);
    expect(proposals).toEqual([
      { id: shared, citations: [cite(other.id, "s9")] },
    ]);
    expect(await db.select().from(schema.dreamerLabelsTable)).toEqual([]);
  });

  test("a session its person deleted is never published again, nor sent to the model", async ({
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
    });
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
        dreamerPromptHash({
          sessionId: "s1",
          position,
          text: `prompt ${position}`,
        }),
      ),
    };
    expect(await publishOver({ piece, record })).toBe("created");
    const [stored] = await db.select().from(schema.dreamerRecordsTable);
    await dreamerService.deleteRecord({ caller, id: stored.id });

    expect(await publishOver({ piece, record })).toBe("tombstoned");
    const id = await upload({ ...owner, prompts: 3 });
    await mine(id);

    expect(model.prompts).toEqual([]);
    expect(await db.select().from(schema.dreamerRecordsTable)).toEqual([]);
  });

  test("a piece no longer in the session loses its record, and leaves no tombstone", async ({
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
    });
    serveModel('{"tasks": [{"id": "", "did": "built the page"}]}');
    const id = await upload({ ...owner, prompts: 6, compactAfter: 3 });
    await mine(id);

    // Sent again without the compaction: one piece of six prompts.
    await upload({ ...owner, prompts: 6 });
    await mine(id);

    expect(
      await db
        .select({
          sessionId: schema.dreamerRecordsTable.sessionId,
          promptsReviewed: schema.dreamerRecordsTable.promptsReviewed,
        })
        .from(schema.dreamerRecordsTable),
    ).toEqual([{ sessionId: "s1", promptsReviewed: 6 }]);
    expect(await db.select().from(schema.dreamerTombstonesTable)).toEqual([]);
    const [session] = await db
      .select({ minerState: schema.codingSessionsTable.minerState })
      .from(schema.codingSessionsTable)
      .where(eq(schema.codingSessionsTable.id, id));
    expect(Object.keys(session.minerState?.pieces ?? {})).toEqual(["s1"]);
  });

  test("prompts of a retracted piece never reach the Miner again, however the session is cut anew", async ({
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
    });
    const model = serveModel(
      '{"tasks": [{"id": "", "did": "built the page"}]}',
    );
    const id = await upload({ ...owner, prompts: 6, compactAfter: 3 });
    await mine(id);
    expect(model.prompts).toHaveLength(2);
    const [second] = await db
      .select({ id: schema.dreamerRecordsTable.id })
      .from(schema.dreamerRecordsTable)
      .where(eq(schema.dreamerRecordsTable.sessionId, "s1-c1"));
    await dreamerService.deleteRecord({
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
          sessionId: schema.dreamerRecordsTable.sessionId,
          promptsReviewed: schema.dreamerRecordsTable.promptsReviewed,
        })
        .from(schema.dreamerRecordsTable),
    ).toEqual([{ sessionId: "s1", promptsReviewed: 3 }]);
  });

  test("prompts a piece withdrew as it grew never reach the Miner, though its record knew fewer", async ({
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
    });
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
    expect(await db.select().from(schema.dreamerRecordsTable)).toEqual([]);
  });

  test("a prompt typed again in another piece is not withdrawn with the first", async ({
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
    });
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
        .select({ sessionId: schema.dreamerRecordsTable.sessionId })
        .from(schema.dreamerRecordsTable),
    ).toEqual([{ sessionId: "s1-c1" }]);
  });

  test("a session with a tombstone whose prompts are unknown is not reviewed, however it is cut", async ({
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
    });
    const model = serveModel(
      '{"tasks": [{"id": "", "did": "built the page"}]}',
    );
    // A piece an older version tombstoned, without its prompts.
    await db.insert(schema.dreamerTombstonesTable).values({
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
    expect(await db.select().from(schema.dreamerRecordsTable)).toEqual([]);
  });

  test("a piece whose day is not a date is never sent to the model", async ({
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
    });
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
    expect(await db.select().from(schema.dreamerRecordsTable)).toEqual([]);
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

    const [record] = await db.select().from(schema.dreamerRecordsTable);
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

// === helpers ===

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
  const run = await DreamerRunModel.create({
    organizationId: session.organizationId,
    startedByUserId: null,
    pipelineVersion: "test",
  });
  const claimed = await DreamerRunModel.claim(run.id);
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
  citations: DreamerCitation[],
): Promise<string> {
  const run = await DreamerRunModel.create({
    organizationId,
    startedByUserId: null,
    pipelineVersion: "test",
  });
  const [row] = await db
    .insert(schema.dreamerProposalsTable)
    .values({
      organizationId,
      runId: run.id,
      changeKind: "rule",
      scope: "personal",
      repo: null,
      target: "CLAUDE.md",
      body: dreamerProposalBody(),
      sessionsN: 1,
      sessionsM: 1,
      citations,
    })
    .returning({ id: schema.dreamerProposalsTable.id });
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
