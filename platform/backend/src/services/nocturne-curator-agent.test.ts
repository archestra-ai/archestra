import { execFileSync } from "node:child_process";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import type * as Wire from "@archestra/nocturne-rs/wire";
import { asc, eq, sql } from "drizzle-orm";
import { delay, HttpResponse, http } from "msw";
import { createDirectLLMModel } from "@/clients/llm-client";
import db, { schema } from "@/database";
import NocturneRunModel from "@/models/nocturne-run";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "@/test";
import { useMswServer } from "@/test/msw";
import {
  type CuratorScopeInput,
  resolveCuratorAgentBinary,
  runCuratorAgent,
  startCuratorRelay,
} from "./nocturne-curator-agent";
import type {
  AskedTurn,
  CuratorHostTools,
  CuratorTurnStore,
  HostToolCall,
  StoredTurn,
} from "./nocturne-curator-ipc";
import type { NocturneModelParams } from "./nocturne-llm";

const BASE_URL = "https://llm.test/v1";
const MODEL = "curator-model";
const server = useMswServer();

/** The run every turn is for: it admits each provider attempt and counts it. */
let run: NocturneModelParams["run"];

beforeEach(async ({ makeOrganization }) => {
  const { id } = await NocturneRunModel.create({
    organizationId: (await makeOrganization()).id,
    startedByUserId: null,
    pipelineVersion: "test",
  });
  const claimed = await NocturneRunModel.claim(id);
  if (!claimed) throw new Error("the run was not claimed");
  run = { id, claim: claimed.claim, stage: "curator" };
});

let binaryPath: string;
let fixture: { dir: string; repo: string; commit: string };

beforeAll(async () => {
  // Fails, never skips: these are the gate for the agent's relay.
  binaryPath = resolveCuratorAgentBinary();
  fixture = await makeFixtureRepo();
});

afterAll(async () => {
  await rm(fixture.dir, { recursive: true, force: true });
});

describe("runCuratorAgent", () => {
  test("a provider 500 then an answer: two awaited redacted rows", async () => {
    const provider = serveAnswers(
      () => HttpResponse.json({ error: { message: "down" } }, { status: 500 }),
      () =>
        toolCalls([
          call("call-1", "finish_curation", {
            skipped: [
              {
                insight_id: "i-1",
                category: "already_covered",
                detail: "already documented",
              },
            ],
          }),
        ]),
    );

    const result = await runCuratorAgent(runParams(stubHostTools()));

    expect(result).toEqual({
      ok: true,
      output: {
        skipped: [
          {
            insight_id: "i-1",
            category: "already_covered",
            detail: "already documented",
          },
        ],
      },
    });
    expect(provider.bodies).toHaveLength(2);
    const rows = await curatorRows();
    expect(rows.map(({ failed }) => failed)).toEqual([true, false]);
  });

  test("a multi-turn tool loop: repo tools, a host tool, one row per provider attempt", async () => {
    const resolveArgs: Wire.ResolveTargetArgs = {
      target: { kind: "repo_file", rel_path: "AGENTS.md" },
      citations: ["p1"],
    };
    const provider = serveAnswers(
      () =>
        toolCalls([
          call("call-1", "read_file", { path: "README.md" }),
          call("call-2", "git_log", {}),
        ]),
      () => toolCalls([call("call-3", "resolve_target", resolveArgs)]),
      () =>
        toolCalls([
          call("call-4", "finish_curation", {
            skipped: [
              {
                insight_id: "i-1",
                category: "no_matching_sink",
                detail: "no target",
              },
            ],
          }),
        ]),
    );
    const hostTools = stubHostTools();

    const result = await runCuratorAgent(runParams(hostTools));

    expect(result).toEqual({
      ok: true,
      output: {
        skipped: [
          {
            insight_id: "i-1",
            category: "no_matching_sink",
            detail: "no target",
          },
        ],
      },
    });
    expect(hostTools.resolveCalls).toEqual([
      { args: resolveArgs, call: { toolCallId: "call-3", turn: 1 } },
    ]);
    // The repo tools ran in the checkout, and their results reached the model.
    const toolResults = provider.bodies[1].messages.filter(
      (message) => message.role === "tool",
    );
    expect(toolResults.map((message) => message.tool_call_id)).toEqual([
      "call-1",
      "call-2",
    ]);
    expect(String(toolResults[0].content)).toContain(FIXTURE_SECRET);
    expect(String(toolResults[1].content)).toContain(SECOND_COMMIT);
    // Every earlier assistant turn went back to the provider intact.
    const lastAssistantCalls = provider.bodies[2].messages
      .filter((message) => message.role === "assistant")
      .map((message) =>
        (message.tool_calls as Array<{ id: string }>).map(({ id }) => id),
      );
    expect(lastAssistantCalls).toEqual([["call-1", "call-2"], ["call-3"]]);

    const rows = await curatorRows();
    expect(rows).toHaveLength(provider.bodies.length);
    expect(rows.every(({ failed }) => failed === false)).toBe(true);
    for (const row of rows) {
      expect(JSON.stringify([row.request, row.response])).not.toContain(
        FIXTURE_SECRET,
      );
    }
  });

  test("an agent killed after a committed host-tool turn fails typed, with no further model call", async () => {
    const provider = serveAnswers(() =>
      toolCalls([
        call("call-1", "resolve_target", {
          target: { kind: "repo_file", rel_path: "AGENTS.md" },
          citations: [],
        }),
      ]),
    );
    const controller = new AbortController();
    const hostTools = stubHostTools(() => controller.abort());

    const result = await runCuratorAgent({
      ...runParams(hostTools),
      abortSignal: controller.signal,
    });

    // Its one turn was answered: the next one, asked or not, is where it stopped.
    expect(result).toEqual({
      ok: false,
      failure: { kind: "aborted" },
      at: expect.objectContaining({ ordinal: 1, beforeAnsweredTurn: false }),
    });
    expect(hostTools.resolveCalls).toHaveLength(1);
    expect(provider.bodies).toHaveLength(1);
    expect(await curatorRows()).toHaveLength(1);
  });

  test("an abort during a model call fails typed as aborted, its attempt still logged", async () => {
    const controller = new AbortController();
    const provider = serveAnswers(async () => {
      controller.abort();
      // Held open: the abort, not this answer, ends the call.
      await delay(10_000);
      return toolCalls([call("call-1", "finish_curation", { skipped: [] })]);
    });

    const result = await runCuratorAgent({
      ...runParams(stubHostTools()),
      abortSignal: controller.signal,
    });

    expect(result).toEqual({
      ok: false,
      failure: { kind: "aborted" },
      at: { ordinal: 0, purpose: "agent", beforeAnsweredTurn: true },
    });
    expect(provider.bodies).toHaveLength(1);
    expect((await curatorRows()).map(({ failed }) => failed)).toEqual([true]);
  });

  test("on an Anthropic route the agent's turns mark the system prompt and the last message", async () => {
    const provider = serveAnswers(
      () => toolCalls([call("call-1", "read_file", { path: "README.md" })]),
      () =>
        toolCalls([
          call("call-2", "finish_curation", {
            skipped: [
              {
                insight_id: "i-1",
                category: "already_covered",
                detail: "already documented",
              },
            ],
          }),
        ]),
    );

    const result = await runCuratorAgent(
      runParams(
        stubHostTools(),
        chatParams({
          provider: "openrouter",
          modelName: "anthropic/claude-sonnet-4.5",
        }),
      ),
    );

    expect(result).toMatchObject({ ok: true });
    expect(provider.bodies).toHaveLength(2);
    for (const body of provider.bodies) {
      const marked = markedMessages(body);
      expect(body.messages[0]).toMatchObject({ role: "system" });
      expect(marked).toEqual(
        marked.map((_, i) => i === 0 || i === marked.length - 1),
      );
    }
  });

  test("stdout outside the contract is rejected", async () => {
    const script = path.join(fixture.dir, "extra-field-agent.sh");
    await writeFile(
      script,
      `#!/bin/sh\ncat >/dev/null\necho '{"skipped":[],"proposals":[]}'\n`,
    );
    await chmod(script, 0o755);

    const result = await runCuratorAgent({
      ...runParams(stubHostTools()),
      binaryPath: script,
    });

    // It asked no turn: no call was in flight.
    expect(result).toEqual({
      ok: false,
      failure: { kind: "invalid_output" },
      at: { ordinal: 0, purpose: null, beforeAnsweredTurn: true },
    });
  });
});

describe("startCuratorRelay", () => {
  test("a frame with a wrong token is refused before any model or host call", async () => {
    const provider = serveAnswers();
    const hostTools = stubHostTools();
    const relay = await startRelay({ hostTools });
    try {
      const reply = await sendFrame(relay.socketPath, {
        token: `${relay.token}x`,
        lane: "main",
        hostTool: "resolve_target",
        args: { target: { kind: "personal_rule" }, citations: [] },
        toolCallId: "call-1",
      });

      expect(reply).toHaveProperty("error");
      expect(relay.failure()).toEqual({ kind: "foreign_frame" });
      expect(relay.failed.aborted).toBe(true);
      expect(hostTools.resolveCalls).toEqual([]);
      expect(provider.bodies).toEqual([]);
      expect(await curatorRows()).toEqual([]);
    } finally {
      await relay.close();
    }
  });
});

describe("startCuratorRelay, cache breakpoints", () => {
  const anthropic = {
    provider: "openrouter" as const,
    modelName: "anthropic/claude-sonnet-4.5",
  };
  const conversation = [
    { role: "system", content: "You curate." },
    { role: "user", content: "the brief" },
    { role: "user", content: "the newest message" },
  ];

  test.each([
    {
      route: anthropic,
      lane: "main",
      purpose: "agent",
      cache: "system_and_last",
      marked: [true, false, true],
    },
    {
      route: anthropic,
      lane: "main",
      purpose: "compaction",
      cache: "none",
      marked: [false, false, false],
    },
    // The frame decides, not the purpose.
    {
      route: anthropic,
      lane: "main",
      purpose: "agent",
      cache: "none",
      marked: [false, false, false],
    },
    {
      route: anthropic,
      lane: "main",
      purpose: "compaction",
      cache: "system_and_last",
      marked: [true, false, true],
    },
    {
      route: anthropic,
      lane: "main",
      purpose: "agent",
      cache: "system",
      marked: [true, false, false],
    },
    {
      route: {
        provider: "openrouter" as const,
        modelName: "openai/gpt-5-mini",
      },
      lane: "main",
      purpose: "agent",
      cache: "system_and_last",
      marked: [false, false, false],
    },
    {
      route: { provider: "openai" as const, modelName: MODEL },
      lane: "main",
      purpose: "agent",
      cache: "system_and_last",
      marked: [false, false, false],
    },
  ])(
    "$route.modelName, $purpose frame with cache $cache: markers $marked",
    async ({ route, purpose, cache, marked }) => {
      const provider = serveAnswers(() => summaryAnswer("done", "stop"));
      const relay = await startRelay({ route });
      try {
        await sendFrame(relay.socketPath, {
          token: relay.token,
          lane: "main",
          purpose,
          cache,
          messages: conversation,
          tools: [],
        });

        expect(relay.failure()).toBeUndefined();
        const [body] = provider.bodies;
        expect(body.messages.map(({ role }) => role)).toEqual([
          "system",
          "user",
          "user",
        ]);
        expect(markedMessages(body)).toEqual(marked);
      } finally {
        await relay.close();
      }
    },
  );

  test.each([{ cache: "conversation" }, {}])(
    "a frame with cache %o is refused before any model call",
    async (field) => {
      const provider = serveAnswers();
      const relay = await startRelay({ route: anthropic });
      try {
        const reply = await sendFrame(relay.socketPath, {
          token: relay.token,
          purpose: "agent",
          ...field,
          messages: conversation,
          tools: [],
        });

        expect(reply).toHaveProperty("error");
        expect(relay.failure()).toEqual({
          kind: "protocol",
          detail: "invalid model turn frame",
        });
        expect(provider.bodies).toEqual([]);
      } finally {
        await relay.close();
      }
    },
  );
});

describe("startCuratorRelay, turn by turn", () => {
  test("the provider's own messages of a turn stay with the relay and go back to the provider", async () => {
    const provider = serveAnswers(
      () => toolCalls([call("call-1", "read_file", { path: "README.md" })]),
      () => toolCalls([call("call-2", "finish_curation", { skipped: [] })]),
    );
    const relay = await startRelay();
    const opening = [
      { role: "system", content: "You curate." },
      { role: "user", content: "the brief" },
    ];
    try {
      const first = await sendFrame(relay.socketPath, {
        token: relay.token,
        lane: "main",
        purpose: "agent",
        cache: "system_and_last",
        messages: opening,
        tools: [],
      });
      expect(first).not.toHaveProperty("providerMeta");
      const second = await sendFrame(relay.socketPath, {
        token: relay.token,
        lane: "main",
        purpose: "agent",
        cache: "system_and_last",
        messages: [
          ...opening,
          {
            role: "assistant",
            content: "",
            toolCalls: [
              {
                id: "call-1",
                name: "read_file",
                arguments: { path: "README.md" },
              },
            ],
          },
          {
            role: "tool",
            toolCallId: "call-1",
            name: "read_file",
            content: "# app",
            isError: false,
          },
        ],
        tools: [],
      });

      expect(second).toMatchObject({
        toolCalls: [{ id: "call-2", name: "finish_curation" }],
      });
      expect(provider.bodies[1].messages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            role: "assistant",
            tool_calls: [expect.objectContaining({ id: "call-1" })],
          }),
        ]),
      );
      expect(relay.failure()).toBeUndefined();
    } finally {
      await relay.close();
    }
  });

  test("turns are kept by ordinal: a compaction neither overwrites earlier turns nor, failing, ends the scope; a restart replays all of it", async () => {
    const provider = serveAnswers(
      () => toolCalls([call("call-1", "read_file", { path: "README.md" })]),
      // The summary call: the provider refuses it.
      () => HttpResponse.json({ error: { message: "no" } }, { status: 400 }),
      () => toolCalls([call("call-2", "finish_curation", { skipped: [] })]),
    );
    const { stored, store } = keepingStore();
    const opening = [
      { role: "system", content: "You curate." },
      { role: "user", content: "the brief" },
    ];
    const afterRead = [
      ...opening,
      {
        role: "assistant",
        content: "",
        toolCalls: [
          { id: "call-1", name: "read_file", arguments: { path: "README.md" } },
        ],
      },
      {
        role: "tool",
        toolCallId: "call-1",
        name: "read_file",
        content: "# app",
        isError: false,
      },
    ];
    const conversation = (token: string) => [
      {
        token,
        lane: "main",
        purpose: "agent",
        cache: "system_and_last",
        messages: opening,
        tools: [],
      },
      {
        token,
        lane: "main",
        purpose: "compaction",
        cache: "none",
        messages: [...afterRead, { role: "user", content: "summarize" }],
        tools: [],
      },
      {
        token,
        lane: "main",
        purpose: "agent",
        cache: "system_and_last",
        messages: afterRead,
        tools: [],
      },
    ];
    const replies = async () => {
      const relay = await startRelay({ turns: store });
      try {
        const out: unknown[] = [];
        for (const frame of conversation(relay.token)) {
          out.push(await sendFrame(relay.socketPath, frame));
        }
        expect(relay.failure()).toBeUndefined();
        return out;
      } finally {
        await relay.close();
      }
    };

    const first = await replies();
    expect(first[1]).toHaveProperty("error");
    expect(first[2]).toMatchObject({
      toolCalls: [{ id: "call-2", name: "finish_curation" }],
    });
    expect([...stored.keys()]).toEqual([0, 1, 2]);
    // Each turn is kept with what it added after the last answer, a summary
    // too: a summary that is taken replaces the history it read.
    const readResult = {
      role: "tool",
      toolCallId: "call-1",
      name: "read_file",
      content: "# app",
      isError: false,
    };
    expect([...stored.values()].map(({ asked }) => asked)).toEqual([
      {
        lane: "main",
        purpose: "agent",
        input: [{ role: "user", content: "the brief" }],
      },
      {
        lane: "main",
        purpose: "compaction",
        input: [readResult, { role: "user", content: "summarize" }],
      },
      { lane: "main", purpose: "agent", input: [readResult] },
    ]);
    expect(stored.get(1)?.turn).toEqual({
      kind: "failed",
      reason: "model_failed",
    });

    // Started again, the agent gets every turn back, the failed summary
    // included, and the provider is not asked again.
    const again = await replies();
    expect(again).toEqual(first);
    expect(provider.bodies).toHaveLength(3);
  });

  test("a turn after a compaction is a new ordinal: the turns before it stay kept", async () => {
    serveAnswers(
      () => toolCalls([call("call-1", "read_file", { path: "README.md" })]),
      () =>
        HttpResponse.json({
          id: "chatcmpl-test",
          object: "chat.completion",
          created: 0,
          model: MODEL,
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: "<summary>read</summary>",
              },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }),
      () => toolCalls([call("call-2", "finish_curation", { skipped: [] })]),
    );
    const recorded: number[] = [];
    const relay = await startRelay({
      record: async (ordinal) => {
        recorded.push(ordinal);
      },
    });
    try {
      const opening = [{ role: "user", content: "the brief" }];
      await sendFrame(relay.socketPath, {
        token: relay.token,
        lane: "main",
        purpose: "agent",
        cache: "system_and_last",
        messages: opening,
        tools: [],
      });
      await sendFrame(relay.socketPath, {
        token: relay.token,
        lane: "main",
        purpose: "compaction",
        cache: "none",
        messages: [...opening, { role: "user", content: "summarize" }],
        tools: [],
      });
      const after = await sendFrame(relay.socketPath, {
        token: relay.token,
        lane: "main",
        purpose: "agent",
        cache: "system_and_last",
        messages: [
          { role: "user", content: "summary: read" },
          { role: "user", content: "continue" },
        ],
        tools: [],
      });

      expect(after).toMatchObject({ toolCalls: [{ id: "call-2" }] });
      expect(recorded).toEqual([0, 1, 2]);
      expect(relay.failure()).toBeUndefined();
    } finally {
      await relay.close();
    }
  });

  test("a summary cut at its output limit is kept failed with what the provider billed for it, which the run counts", async () => {
    serveAnswers(() => summaryAnswer("<summary>cut", "length"));
    const stored: StoredTurn[] = [];
    const relay = await startRelay({
      record: async (_, __, turn) => {
        stored.push(turn);
      },
    });
    try {
      const reply = await sendFrame(relay.socketPath, {
        token: relay.token,
        lane: "main",
        purpose: "compaction",
        cache: "none",
        messages: [{ role: "user", content: "summarize" }],
        tools: [],
      });

      expect(reply).toHaveProperty("error");
      expect(relay.failure()).toBeUndefined();
      expect(stored).toEqual([
        {
          kind: "failed",
          reason: "truncated",
          usage: expect.objectContaining({ inputTokens: 10, outputTokens: 5 }),
        },
      ]);
      const [counted] = await db
        .select({
          callsDone: schema.nocturneRunsTable.callsDone,
          stageTokens: schema.nocturneRunsTable.stageTokens,
        })
        .from(schema.nocturneRunsTable)
        .where(eq(schema.nocturneRunsTable.id, run.id));
      expect(counted).toEqual({
        callsDone: 1,
        stageTokens: { curator: { input: 10, output: 5 } },
      });
    } finally {
      await relay.close();
    }
  });

  test("a summary whose log row cannot be written fails the run as not kept, not as a failed summary", async () => {
    serveAnswers(() => summaryAnswer("<summary>read</summary>", "stop"));
    await db.execute(sql`
      create function nocturne_test_refuse_row() returns trigger
      language plpgsql as $$ begin raise exception 'refused'; end $$
    `);
    await db.execute(sql`
      create trigger nocturne_test_refuse_row before insert on interactions
      for each row execute function nocturne_test_refuse_row()
    `);
    const relay = await startRelay({ record: async () => {} });
    try {
      const reply = await sendFrame(relay.socketPath, {
        token: relay.token,
        lane: "main",
        purpose: "compaction",
        cache: "none",
        messages: [{ role: "user", content: "summarize" }],
        tools: [],
      });

      expect(reply).toHaveProperty("error");
      expect(relay.failure()).toMatchObject({ kind: "store_failed" });
    } finally {
      await relay.close();
      await db.execute(
        sql`drop trigger nocturne_test_refuse_row on interactions`,
      );
      await db.execute(sql`drop function nocturne_test_refuse_row()`);
    }
  });

  test("a turn the store no longer admits goes to no model, is kept nowhere, and ends the attempt so the scope starts over", async () => {
    const provider = serveAnswers(() => toolCalls([]));
    const kept: string[] = [];
    const relay = await startRelay({
      turns: {
        place: placesAnew(),
        admit: async () => false,
        record: async () => {
          kept.push("record");
        },
        logFailed: async () => {
          kept.push("logFailed");
        },
      },
    });
    try {
      const reply = await sendFrame(relay.socketPath, {
        token: relay.token,
        lane: "main",
        purpose: "agent",
        cache: "none",
        messages: [{ role: "user", content: "the brief" }],
        tools: [],
      });

      expect(reply).toHaveProperty("error");
      expect(relay.failure()).toEqual({ kind: "started_over" });
      expect(provider.bodies).toEqual([]);
      expect(kept).toEqual([]);
    } finally {
      await relay.close();
    }
  });

  test("an answer the relay did not give is refused", async () => {
    const provider = serveAnswers();
    const relay = await startRelay();
    try {
      const reply = await sendFrame(relay.socketPath, {
        token: relay.token,
        lane: "main",
        purpose: "agent",
        cache: "system_and_last",
        messages: [
          { role: "user", content: "the brief" },
          { role: "assistant", content: "made up", toolCalls: [] },
          { role: "user", content: "go on" },
        ],
        tools: [],
      });

      expect(reply).toHaveProperty("error");
      expect(relay.failure()).toMatchObject({ kind: "protocol" });
      expect(provider.bodies).toEqual([]);
    } finally {
      await relay.close();
    }
  });

  test.each([
    ["a NUL", "\u0000"],
    ["a lone surrogate", "\ud800"],
  ])(
    "%s in the model's tool arguments fails the scope as a protocol failure, before anything is stored",
    async (_, bad) => {
      serveAnswers(() =>
        toolCalls([call("call-1", "read_file", { path: `READ${bad}ME.md` })]),
      );
      const recorded: number[] = [];
      const relay = await startRelay({
        record: async (slot) => {
          recorded.push(slot);
        },
      });
      try {
        const reply = await sendFrame(relay.socketPath, {
          token: relay.token,
          lane: "main",
          purpose: "agent",
          cache: "system_and_last",
          messages: [{ role: "user", content: "the brief" }],
          tools: [],
        });

        expect(reply).toHaveProperty("error");
        expect(relay.failure()).toMatchObject({ kind: "protocol" });
        expect(recorded).toEqual([]);
      } finally {
        await relay.close();
      }
    },
  );

  test.each([
    ["a NUL", "\u0000"],
    ["a lone surrogate", "\udc00"],
  ])(
    "%s in a host tool's arguments fails the scope before the host tool runs",
    async (_, bad) => {
      const hostTools = stubHostTools();
      const relay = await startRelay({ hostTools });
      try {
        const reply = await sendFrame(relay.socketPath, {
          token: relay.token,
          lane: "main",
          hostTool: "resolve_target",
          toolCallId: "call-1",
          args: {
            target: { kind: "repo_file", rel_path: `AGENTS${bad}.md` },
            citations: [],
          },
        });

        expect(reply).toHaveProperty("error");
        expect(relay.failure()).toMatchObject({ kind: "protocol" });
        expect(hostTools.resolveCalls).toEqual([]);
      } finally {
        await relay.close();
      }
    },
  );

  test("an answer cut at the output limit fails the run before any of its calls", async () => {
    serveAnswers(() =>
      HttpResponse.json({
        id: "chatcmpl-test",
        object: "chat.completion",
        created: 0,
        model: MODEL,
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: null,
              tool_calls: [call("call-1", "read_file", { path: "READ" })],
            },
            finish_reason: "length",
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }),
    );
    const relay = await startRelay();
    try {
      const reply = await sendFrame(relay.socketPath, {
        token: relay.token,
        lane: "main",
        purpose: "agent",
        cache: "system_and_last",
        messages: [{ role: "user", content: "the brief" }],
        tools: [],
      });

      expect(reply).toHaveProperty("error");
      expect(reply).not.toHaveProperty("toolCalls");
      expect(relay.failure()).toEqual({ kind: "truncated" });
      const [row] = await curatorRows();
      expect(row.response).toMatchObject({
        choices: [expect.objectContaining({ finish_reason: "length" })],
      });
    } finally {
      await relay.close();
    }
  });
});

describe("startCuratorRelay, where a failure happened", () => {
  const agentFrame = (token: string, messages: unknown[]) => ({
    token,
    lane: "main",
    purpose: "agent",
    cache: "system_and_last",
    messages,
    tools: [],
  });
  const brief = [{ role: "user", content: "the brief" }];
  const afterRead = [
    ...brief,
    {
      role: "assistant",
      content: "",
      toolCalls: [
        { id: "call-1", name: "read_file", arguments: { path: "README.md" } },
      ],
    },
    {
      role: "tool",
      toolCallId: "call-1",
      name: "read_file",
      content: "# app",
      isError: false,
    },
  ];

  test("a model call that fails is of its own turn; a turn replayed after a restart counts as answered", async () => {
    const provider = serveAnswers(
      () => toolCalls([call("call-1", "read_file", { path: "README.md" })]),
      () => HttpResponse.json({ error: { message: "no" } }, { status: 400 }),
    );
    const { store: turns } = keepingStore();
    const first = await startRelay({ turns });
    try {
      await sendFrame(first.socketPath, agentFrame(first.token, brief));
    } finally {
      await first.close();
    }

    // Started again: the first turn comes from the store, the second fails.
    const relay = await startRelay({ turns });
    try {
      await sendFrame(relay.socketPath, agentFrame(relay.token, brief));
      const reply = await sendFrame(
        relay.socketPath,
        agentFrame(relay.token, afterRead),
      );

      expect(reply).toHaveProperty("error");
      expect(relay.failure()).toMatchObject({ kind: "model_failed" });
      expect(relay.failedAt()).toEqual({
        ordinal: 1,
        purpose: "agent",
        beforeAnsweredTurn: false,
      });
      expect(provider.bodies).toHaveLength(2);
    } finally {
      await relay.close();
    }
  });

  test("each lane acts on its own turns, and a subagent's failed model call ends only the subagent, replayed too", async () => {
    const target = { kind: "repo_file", rel_path: "AGENTS.md" } as const;
    const provider = serveAnswers(
      () => toolCalls([call("call-1", "spawn_subagent", { task: "one" })]),
      () => toolCalls([call("call-1", "resolve_target", { target })]),
      () => HttpResponse.json({ error: { message: "no" } }, { status: 400 }),
    );
    const { store } = keepingStore();
    const attempt = async () => {
      const hostTools = stubHostTools();
      const relay = await startRelay({ turns: store, hostTools });
      const ask = (lane: string) =>
        sendFrame(relay.socketPath, {
          ...agentFrame(relay.token, brief),
          lane,
        });
      const replies = [
        await ask("main"),
        await ask("main.1"),
        await ask("main.2"),
      ];
      for (const lane of ["main.1", "main"]) {
        await sendFrame(relay.socketPath, {
          token: relay.token,
          lane,
          hostTool: "resolve_target",
          toolCallId: "call-1",
          args: { target, citations: [] },
        });
      }
      expect(relay.failure()).toBeUndefined();
      await relay.close();
      return {
        replies,
        turns: hostTools.resolveCalls.map((asked) => asked.call.turn),
      };
    };

    const first = await attempt();
    expect(first.replies[1]).toHaveProperty("toolCalls");
    expect(first.replies[2]).toHaveProperty("error");
    expect(first.turns).toEqual([1, 0]);
    expect(await attempt()).toEqual(first);
    expect(provider.bodies).toHaveLength(3);
  });

  test("a first turn that fails failed before any answered turn", async () => {
    serveAnswers(() =>
      HttpResponse.json({ error: { message: "no" } }, { status: 400 }),
    );
    const relay = await startRelay();
    try {
      await sendFrame(relay.socketPath, agentFrame(relay.token, brief));

      expect(relay.failure()).toMatchObject({ kind: "model_failed" });
      expect(relay.failedAt()).toEqual({
        ordinal: 0,
        purpose: "agent",
        beforeAnsweredTurn: true,
      });
    } finally {
      await relay.close();
    }
  });

  test("a summary request that fails the scope is of a compaction turn", async () => {
    const provider = serveAnswers();
    const relay = await startRelay();
    try {
      await sendFrame(relay.socketPath, {
        token: relay.token,
        lane: "main",
        purpose: "compaction",
        cache: "none",
        messages: [...afterRead, { role: "user", content: "summarize" }],
        tools: [],
      });

      // The relay never gave the answer it quotes.
      expect(relay.failure()).toMatchObject({ kind: "protocol" });
      expect(relay.failedAt()).toEqual({
        ordinal: 0,
        purpose: "compaction",
        beforeAnsweredTurn: true,
      });
      expect(provider.bodies).toEqual([]);
    } finally {
      await relay.close();
    }
  });

  test("a host tool that fails is of the answered agent turn it acts on", async () => {
    serveAnswers(() =>
      toolCalls([
        call("call-1", "resolve_target", {
          target: { kind: "repo_file", rel_path: "AGENTS.md" },
          citations: [],
        }),
      ]),
    );
    const relay = await startRelay({
      hostTools: {
        resolveTarget: async () => {
          throw new TypeError("the sink broke");
        },
        submitProposal: async () => {
          throw new TypeError("not in this test");
        },
      },
    });
    try {
      await sendFrame(relay.socketPath, agentFrame(relay.token, brief));
      await sendFrame(relay.socketPath, {
        token: relay.token,
        lane: "main",
        hostTool: "resolve_target",
        toolCallId: "call-1",
        args: {
          target: { kind: "repo_file", rel_path: "AGENTS.md" },
          citations: [],
        },
      });

      expect(relay.failure()).toMatchObject({
        kind: "host_tool_failed",
        tool: "resolve_target",
      });
      expect(relay.failedAt()).toEqual({
        ordinal: 0,
        purpose: "agent",
        beforeAnsweredTurn: false,
      });
    } finally {
      await relay.close();
    }
  });
});

// === helpers ===

const FIXTURE_SECRET = "run the integration tests with make test-db";
const SECOND_COMMIT = "document the test database";

async function makeFixtureRepo() {
  const dir = await mkdtemp(path.join(tmpdir(), "curator-fixture-"));
  const repo = path.join(dir, "repo");
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-C",
        repo,
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@t",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      { encoding: "utf8" },
    ).trim();
  execFileSync("git", ["init", "-q", repo]);
  await writeFile(path.join(repo, "README.md"), "# app\n");
  git("add", ".");
  git("commit", "-q", "-m", "initial commit");
  await writeFile(path.join(repo, "README.md"), `# app\n\n${FIXTURE_SECRET}\n`);
  git("commit", "-q", "-am", SECOND_COMMIT);
  return { dir, repo, commit: git("rev-parse", "HEAD") };
}

function scopeInput(): CuratorScopeInput {
  return {
    canonical_repo: "github.com/acme/app",
    commit_sha: fixture.commit,
    repo_root: fixture.repo,
    evidence_dir: null,
    corpus_stats: { n: 4 },
    insights: [{ insight_id: "i-1", summary: "tests need a database" }],
    budgets: { rule_lines: 3 },
    rejected_feedback: [],
    dismissed_insight_keys: [],
    merged_proposals: [],
    run_proposals: [],
    pending_proposals: [],
    repo_skill_names: [],
    org_instructions: null,
    personal_instructions: null,
    system_prompt: "You curate.",
    model: MODEL,
    max_turns: 6,
    timeout_secs: 60,
    context_window_tokens: null,
  };
}

/** Turns numbered as they come, none of them kept. */
function placesAnew(): CuratorTurnStore["place"] {
  let next = 0;
  return async () => ({ kind: "placed", ordinal: next++ });
}

/** A store that keeps every turn in memory and gives it back by its place. */
function keepingStore() {
  const stored = new Map<
    number,
    { hash: string; turn: StoredTurn; asked: AskedTurn }
  >();
  const anew = placesAnew();
  const store: CuratorTurnStore = {
    place: async (at, hash) => {
      const lane = [...stored].filter(
        ([, { asked }]) => asked.lane === at.lane,
      );
      const [ordinal, kept] = lane[at.nth] ?? [];
      return ordinal !== undefined && kept?.hash === hash
        ? { kind: "placed", ordinal, kept: kept.turn }
        : anew(at, hash);
    },
    admit: async () => true,
    record: async (ordinal, hash, turn, asked) => {
      stored.set(ordinal, { hash, turn, asked });
    },
    logFailed: async () => {},
  };
  return { stored, store };
}

/** A relay of `chatParams(route)`; given `record`, it keeps turns there and replays none. */
function startRelay(
  params: {
    route?: Parameters<typeof chatParams>[0];
    hostTools?: CuratorHostTools;
    record?: CuratorTurnStore["record"];
    turns?: CuratorTurnStore;
  } = {},
) {
  return startCuratorRelay({
    chat: chatParams(params.route),
    hostTools: params.hostTools ?? stubHostTools(),
    turns:
      params.turns ??
      (params.record && {
        place: placesAnew(),
        admit: async () => true,
        record: params.record,
        logFailed: async () => {},
      }),
    abortSignal: new AbortController().signal,
  });
}

function chatParams(
  route: { provider: "openai" | "openrouter"; modelName: string } = {
    provider: "openai",
    modelName: MODEL,
  },
) {
  return {
    source: "dreamer:run" as const,
    run,
    provider: route.provider,
    model: createDirectLLMModel({
      provider: route.provider,
      apiKey: "test-key",
      modelName: route.modelName,
      baseUrl: BASE_URL,
    }),
    modelName: route.modelName,
    route: {
      kind: "direct" as const,
      baseUrl: BASE_URL,
      maxOutputTokens: undefined,
    },
  };
}

function runParams(
  hostTools: CuratorHostTools,
  chat: ReturnType<typeof chatParams> = chatParams(),
) {
  return {
    binaryPath,
    isolation: "process" as const,
    input: scopeInput(),
    chat,
    hostTools,
  };
}

/** Whether each message of a provider body carries a cache marker. */
function markedMessages(body: ProviderBody) {
  return body.messages.map((message) =>
    JSON.stringify(message).includes('"cache_control"'),
  );
}

/** Host tools that abstain and remember what they were asked. */
function stubHostTools(onResolve?: () => void) {
  const resolveCalls: Array<{
    args: Wire.ResolveTargetArgs;
    call: HostToolCall;
  }> = [];
  return {
    resolveCalls,
    async resolveTarget(args: Wire.ResolveTargetArgs, call: HostToolCall) {
      resolveCalls.push({ args, call });
      onResolve?.();
      return { status: "abstain" as const, reason: "no such target" };
    },
    async submitProposal() {
      return { status: "rejected" as const, reason: "not in this test" };
    },
  };
}

type ProviderBody = { messages: Array<Record<string, unknown>> };

function serveAnswers(...answers: Array<() => Response | Promise<Response>>) {
  const bodies: ProviderBody[] = [];
  server.use(
    http.post(`${BASE_URL}/chat/completions`, async ({ request }) => {
      bodies.push((await request.json()) as ProviderBody);
      const answer = answers[bodies.length - 1];
      if (!answer) throw new Error("unexpected provider request");
      return answer();
    }),
  );
  return { bodies };
}

function call(id: string, name: string, args: unknown) {
  return {
    id,
    type: "function",
    function: { name, arguments: JSON.stringify(args) },
  };
}

/** A summary call's answer: `content`, ended for `finishReason`. */
function summaryAnswer(content: string, finishReason: string) {
  return HttpResponse.json({
    id: "chatcmpl-test",
    object: "chat.completion",
    created: 0,
    model: MODEL,
    choices: [
      {
        index: 0,
        message: { role: "assistant", content },
        finish_reason: finishReason,
      },
    ],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  });
}

function toolCalls(calls: Array<ReturnType<typeof call>>) {
  return HttpResponse.json({
    id: "chatcmpl-test",
    object: "chat.completion",
    created: 0,
    model: MODEL,
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: null, tool_calls: calls },
        finish_reason: "tool_calls",
      },
    ],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  });
}

async function curatorRows() {
  return db
    .select()
    .from(schema.interactionsTable)
    .where(eq(schema.interactionsTable.source, "dreamer:run"))
    .orderBy(asc(schema.interactionsTable.id));
}

function sendFrame(socketPath: string, frame: unknown): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath);
    let reply = "";
    socket.on("connect", () => socket.write(`${JSON.stringify(frame)}\n`));
    socket.on("data", (chunk) => {
      reply += chunk.toString("utf8");
    });
    socket.on("end", () => resolve(JSON.parse(reply)));
    socket.on("error", reject);
  });
}
