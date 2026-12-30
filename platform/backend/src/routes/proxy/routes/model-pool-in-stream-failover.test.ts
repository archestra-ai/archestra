/**
 * A pool member that accepts a streaming request (HTTP 200) and then reports
 * its failure inside the stream. Before any of the model's output, the request
 * moves to the next member and the client reads one stream, from the member
 * that answered. After output, the failure stays the request's, and the member
 * sits out for the requests that follow.
 *
 * The real routes, pool logic and provider SDKs run; only the providers' HTTP
 * endpoints are stubbed. Each wire's failure has the shape its provider sends.
 */
import type { LightMyRequestResponse } from "fastify";
import { HttpResponse, http } from "msw";
import db, { schema } from "@/database";
import { createFastifyInstance } from "@/fastify-instance";
import { ModelPoolModel, VirtualApiKeyModel } from "@/models";
import { accessGrants, expect, test } from "@/test";
import { setupTestCacheManager } from "@/test/cache-manager";
import { useMswServer } from "@/test/msw";
import anthropicProxyRoutes from "./anthropic";
import modelRouterRoutes from "./model-router";

const server = useMswServer();
setupTestCacheManager();

const POOL = "pooled-model";
const MEMBER_MODEL = "member-model";

type Wire = "chat" | "responses" | "anthropic";
/** One SSE frame: its event name, if the wire names events, and its data. */
type Frame = { event?: string; data: unknown };

interface Member {
  keyId: string;
  /** What the member's endpoint answers a call with. */
  frames: Frame[];
  hits: number;
}

const poolTest = test.extend<{
  pool: {
    /** A pool of two members on `wire`'s provider, the first one first. */
    deploy: (wire: Wire) => Promise<[Member, Member]>;
    ask: (stream?: boolean) => Promise<LightMyRequestResponse>;
    /** The request's attempts as logged, oldest first. */
    attempts: () => Promise<
      Array<{
        key: string | null;
        outcome: string | null;
        reason: string | null;
      }>
    >;
  };
}>({
  pool: async (
    { makeOrganization, makeAgent, makeSecret, makeLlmProviderApiKey },
    use,
  ) => {
    const org = await makeOrganization();
    const agent = await makeAgent({
      organizationId: org.id,
      agentType: "agent",
    });
    const app = createFastifyInstance();
    await app.register(anthropicProxyRoutes);
    await app.register(modelRouterRoutes);
    let token = "";
    let wire: Wire = "chat";

    const deploy = async (deployed: Wire) => {
      wire = deployed;
      const provider = wire === "anthropic" ? "anthropic" : "openai";
      const members: Member[] = [];
      for (const index of [1, 2]) {
        const origin = `https://member-${index}.example.test`;
        const key = await makeLlmProviderApiKey(
          org.id,
          (await makeSecret({ secret: { apiKey: `sk-member-${index}` } })).id,
          {
            provider,
            baseUrl: wire === "anthropic" ? origin : `${origin}/v1`,
          },
        );
        const member: Member = {
          keyId: key.id,
          frames: healthy[wire](`from member ${index}`),
          hits: 0,
        };
        members.push(member);
        const path = {
          chat: "/v1/chat/completions",
          responses: "/v1/responses",
          anthropic: "/v1/messages",
        }[wire];
        server.use(
          http.post(`${origin}${path}`, async ({ request }) => {
            member.hits++;
            const { stream } = (await request.json()) as { stream?: boolean };
            return stream
              ? sse(member.frames, wire === "chat")
              : HttpResponse.json(whole[wire](`from member ${index}`));
          }),
        );
      }
      const virtual = await VirtualApiKeyModel.create({
        organizationId: org.id,
        name: "pool client",
        ...accessGrants("org"),
        providerApiKeys: [{ provider, providerApiKeyId: members[0].keyId }],
      });
      const pool = await ModelPoolModel.create({
        organizationId: org.id,
        input: {
          name: POOL,
          // No waits between attempts: these tests are about where a request
          // goes, not when.
          retrySettings: { numRetries: 0 },
          members: members.map((member, index) => ({
            providerApiKeyId: member.keyId,
            modelId: MEMBER_MODEL,
            priority: index + 1,
            weight: 1,
            enabled: true,
          })),
        },
      });
      await ModelPoolModel.setPoolsForVirtualApiKey({
        organizationId: org.id,
        virtualApiKeyId: virtual.virtualKey.id,
        poolIds: [pool.id],
      });
      token = virtual.value;
      return members as [Member, Member];
    };

    const ask = (stream = true) =>
      app.inject({
        method: "POST",
        url: {
          chat: `/v1/model-router/${agent.id}/chat/completions`,
          responses: `/v1/model-router/${agent.id}/responses`,
          anthropic: `/v1/anthropic/${agent.id}/v1/messages`,
        }[wire],
        headers: {
          authorization: `Bearer ${token}`,
          "anthropic-version": "2023-06-01",
        },
        payload:
          wire === "responses"
            ? { model: POOL, stream, input: "hello" }
            : {
                model: POOL,
                stream,
                max_tokens: 64,
                messages: [{ role: "user", content: "hello" }],
              },
      });

    const attempts = async () =>
      (
        await db
          .select()
          .from(schema.interactionsTable)
          .orderBy(schema.interactionsTable.createdAt)
      ).map((row) => ({
        key: row.providerApiKeyId,
        outcome: row.attemptOutcome,
        reason: row.failureReason,
      }));

    try {
      await use({ deploy, ask, attempts });
    } finally {
      await app.close();
    }
  },
});

/**
 * A failure each wire's provider can report before the model wrote anything,
 * and that another member could be spared: `frames` follow the stream's
 * opening and end it.
 */
const failuresBeforeOutput: Array<{
  wire: Wire;
  name: string;
  frames: Frame[];
  reason: string;
}> = [
  {
    wire: "chat",
    name: "an error object in a chunk",
    frames: [
      {
        data: {
          error: {
            message: "Rate limit reached",
            type: "requests",
            code: "rate_limit_exceeded",
          },
        },
      },
    ],
    reason: "rate_limited (429)",
  },
  {
    wire: "responses",
    name: "response.failed",
    frames: [responseFailed("rate_limit_exceeded", [])],
    reason: "rate_limited (429)",
  },
  {
    wire: "responses",
    name: "OpenAI's error event",
    frames: [
      {
        event: "error",
        data: {
          type: "error",
          code: "server_error",
          message: "The server had an error",
          param: null,
          sequence_number: 2,
        },
      },
    ],
    reason: "server_error (500)",
  },
  {
    wire: "responses",
    name: "Azure's error event",
    frames: [
      {
        event: "error",
        data: {
          type: "error",
          error: {
            type: "too_many_requests",
            code: "no_capacity",
            message: "The system is currently experiencing high demand",
            param: null,
          },
        },
      },
    ],
    reason: "rate_limited (429)",
  },
  {
    wire: "anthropic",
    name: "an overloaded error event",
    frames: [anthropicError("overloaded_error")],
    reason: "server_error (529)",
  },
  {
    wire: "anthropic",
    name: "a rate limit error event",
    frames: [anthropicError("rate_limit_error")],
    reason: "rate_limited (429)",
  },
];

poolTest.for(failuresBeforeOutput)(
  "$wire: $name before any output moves the request to the next member",
  async ({ wire, frames, reason }, { pool }) => {
    const [first, second] = await pool.deploy(wire);
    first.frames = [...opening[wire], ...frames];

    const response = await pool.ask();

    expect(response.statusCode, response.body).toBe(200);
    expect(response.headers["x-archestra-attempts"]).toBe("2");
    expect(response.headers["x-archestra-provider-key"]).toBe(second.keyId);
    // One stream, the answering member's: a single opening, no trace of the
    // failed attempt, and the answer.
    expect(openings(wire, response.body)).toBe(1);
    expect(response.body).not.toContain("member 1");
    expect(response.body).not.toMatch(/rate.limit|overloaded|high demand/i);
    expect(response.body).toContain("from member 2");
    expect(await pool.attempts()).toEqual([
      { key: first.keyId, outcome: "failed_over", reason },
      { key: second.keyId, outcome: "answered", reason: null },
    ]);

    // The failed member sits out: the next request starts on the second.
    const next = await pool.ask();
    expect(next.statusCode, next.body).toBe(200);
    expect(next.headers["x-archestra-attempts"]).toBe("1");
    expect([first.hits, second.hits]).toEqual([1, 2]);
  },
);

/** The same failures once the model's output is on its way to the client. */
const failuresAfterOutput: Array<{ wire: Wire; frames: Frame[] }> = [
  { wire: "chat", frames: failuresBeforeOutput[0].frames },
  {
    wire: "responses",
    frames: [responseFailed("rate_limit_exceeded", [partialMessage()])],
  },
  { wire: "anthropic", frames: [anthropicError("rate_limit_error")] },
];

poolTest.for(failuresAfterOutput)(
  "$wire: a failure after output stays with the request, and the member sits out",
  async ({ wire, frames }, { pool }) => {
    const [first, second] = await pool.deploy(wire);
    first.frames = [...opening[wire], ...partial[wire], ...frames];

    const response = await pool.ask();

    // The client already has the first member's output; it gets that
    // member's failure, not a second answer.
    expect(response.statusCode, response.body).toBe(200);
    expect(response.body).toContain("partial from member 1");
    expect(response.body).not.toContain("from member 2");
    expect(response.body).toMatch(/rate.limit/i);
    expect(second.hits).toBe(0);
    expect(await pool.attempts()).toEqual([
      {
        key: first.keyId,
        outcome: "failed",
        reason: expect.stringMatching(/rate_limit/),
      },
    ]);

    const next = await pool.ask();
    expect(next.statusCode, next.body).toBe(200);
    expect(next.body).toContain("from member 2");
    expect([first.hits, second.hits]).toEqual([1, 1]);
  },
);

/** Failures that would recur on any member: the request stays where it is. */
const failuresOfTheRequest: Array<{ wire: Wire; frames: Frame[] }> = [
  {
    wire: "chat",
    frames: [
      {
        data: {
          error: {
            message: "The response was filtered",
            type: "invalid_request_error",
            code: "content_filter",
          },
        },
      },
    ],
  },
  { wire: "responses", frames: [responseFailed("invalid_prompt", [])] },
  { wire: "anthropic", frames: [anthropicError("invalid_request_error")] },
];

poolTest.for(failuresOfTheRequest)(
  "$wire: a failure of the request itself does not move it or bench the member",
  async ({ wire, frames }, { pool }) => {
    const [first, second] = await pool.deploy(wire);
    first.frames = [...opening[wire], ...frames];

    const response = await pool.ask();

    expect(response.body).not.toContain("from member 2");
    expect(second.hits).toBe(0);
    const rows = await pool.attempts();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ key: first.keyId, outcome: "failed" });

    await pool.ask();
    expect([first.hits, second.hits]).toEqual([2, 0]);
  },
);

poolTest.for(["chat", "responses", "anthropic"] as const)(
  "%s: a healthy stream reaches the client whole and in order",
  async (wire, { pool }) => {
    const [first, second] = await pool.deploy(wire);

    const response = await pool.ask();

    expect(response.statusCode, response.body).toBe(200);
    expect(response.headers["x-archestra-attempts"]).toBe("1");
    expect(openings(wire, response.body)).toBe(1);
    expect(response.body.indexOf(openingMark[wire])).toBeGreaterThanOrEqual(0);
    expect(response.body.indexOf(openingMark[wire])).toBeLessThan(
      response.body.indexOf("from member 1"),
    );
    expect([first.hits, second.hits]).toEqual([1, 0]);
    expect(await pool.attempts()).toEqual([
      { key: first.keyId, outcome: "answered", reason: null },
    ]);
  },
);

poolTest.for(["chat", "responses", "anthropic"] as const)(
  "%s: a request that does not stream is answered as before",
  async (wire, { pool }) => {
    const [first, second] = await pool.deploy(wire);

    const response = await pool.ask(false);

    expect(response.statusCode, response.body).toBe(200);
    expect(response.body).toContain("from member 1");
    expect([first.hits, second.hits]).toEqual([1, 0]);
  },
);

// === Internal helpers ===

/** What marks a stream's opening on each wire, once per answer. */
const openingMark: Record<Wire, string> = {
  chat: '"role":"assistant"',
  responses: '"type":"response.created"',
  anthropic: '"type":"message_start"',
};

function openings(wire: Wire, body: string): number {
  return body.split(openingMark[wire]).length - 1;
}

const chatChunk = (
  delta: Record<string, unknown>,
  finish: string | null = null,
): Frame => ({
  data: {
    id: "chatcmpl-stub",
    object: "chat.completion.chunk",
    created: 1,
    model: MEMBER_MODEL,
    choices: [{ index: 0, delta, finish_reason: finish }],
  },
});

function responseEnvelope(status: string, output: unknown[] = []) {
  return {
    id: "resp_stub",
    object: "response",
    created_at: 1,
    status,
    model: MEMBER_MODEL,
    output,
    usage: null,
    error: null,
    incomplete_details: null,
  };
}

function outputMessage(text: string, status: string) {
  return {
    id: "msg_stub",
    type: "message",
    role: "assistant",
    status,
    content: [{ type: "output_text", text, annotations: [] }],
  };
}

/** The failed response still lists what the member wrote, as Azure's does. */
function partialMessage() {
  return outputMessage("partial from member 1", "completed");
}

function responseFailed(code: string, output: unknown[]): Frame {
  return {
    event: "response.failed",
    data: {
      type: "response.failed",
      sequence_number: 9,
      response: {
        ...responseEnvelope("failed", output),
        error: { code, message: `Synthetic ${code.replaceAll("_", " ")}` },
      },
    },
  };
}

function anthropicError(type: string): Frame {
  return {
    event: "error",
    data: {
      type: "error",
      error: { type, message: `Synthetic ${type.replaceAll("_", " ")}` },
    },
  };
}

const anthropicMessage = (text: string | null) => ({
  id: "msg_stub",
  type: "message",
  role: "assistant",
  model: MEMBER_MODEL,
  content: text === null ? [] : [{ type: "text", text }],
  stop_reason: text === null ? null : "end_turn",
  stop_sequence: null,
  usage: { input_tokens: 7, output_tokens: text === null ? 0 : 4 },
});

/** What a member sends before any of the model's output. */
const opening: Record<Wire, Frame[]> = {
  chat: [chatChunk({ role: "assistant", content: "" })],
  responses: [
    {
      event: "response.created",
      data: {
        type: "response.created",
        sequence_number: 0,
        response: responseEnvelope("in_progress"),
      },
    },
    {
      event: "response.in_progress",
      data: {
        type: "response.in_progress",
        sequence_number: 1,
        response: responseEnvelope("in_progress"),
      },
    },
  ],
  anthropic: [
    {
      event: "message_start",
      data: { type: "message_start", message: anthropicMessage(null) },
    },
    { event: "ping", data: { type: "ping" } },
  ],
};

const responsesText = (text: string): Frame[] => [
  {
    event: "response.output_item.added",
    data: {
      type: "response.output_item.added",
      sequence_number: 2,
      output_index: 0,
      item: { ...outputMessage("", "in_progress"), content: [] },
    },
  },
  {
    event: "response.content_part.added",
    data: {
      type: "response.content_part.added",
      sequence_number: 3,
      item_id: "msg_stub",
      output_index: 0,
      content_index: 0,
      part: { type: "output_text", text: "", annotations: [] },
    },
  },
  {
    event: "response.output_text.delta",
    data: {
      type: "response.output_text.delta",
      sequence_number: 4,
      item_id: "msg_stub",
      output_index: 0,
      content_index: 0,
      delta: text,
    },
  },
];

const anthropicText = (text: string): Frame[] => [
  {
    event: "content_block_start",
    data: {
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "" },
    },
  },
  {
    event: "content_block_delta",
    data: {
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text },
    },
  },
];

/** The model's first output, as the first member wrote it before failing. */
const partial: Record<Wire, Frame[]> = {
  chat: [chatChunk({ content: "partial from member 1" })],
  responses: responsesText("partial from member 1"),
  anthropic: anthropicText("partial from member 1"),
};

/** A whole streamed answer saying `text`. */
const healthy: Record<Wire, (text: string) => Frame[]> = {
  chat: (text) => [
    ...opening.chat,
    chatChunk({ content: text }),
    chatChunk({}, "stop"),
  ],
  responses: (text) => [
    ...opening.responses,
    ...responsesText(text),
    {
      event: "response.output_text.done",
      data: {
        type: "response.output_text.done",
        sequence_number: 5,
        item_id: "msg_stub",
        output_index: 0,
        content_index: 0,
        text,
      },
    },
    {
      event: "response.output_item.done",
      data: {
        type: "response.output_item.done",
        sequence_number: 6,
        output_index: 0,
        item: outputMessage(text, "completed"),
      },
    },
    {
      event: "response.completed",
      data: {
        type: "response.completed",
        sequence_number: 7,
        response: {
          ...responseEnvelope("completed", [outputMessage(text, "completed")]),
          usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 },
        },
      },
    },
  ],
  anthropic: (text) => [
    ...opening.anthropic,
    ...anthropicText(text),
    {
      event: "content_block_stop",
      data: { type: "content_block_stop", index: 0 },
    },
    {
      event: "message_delta",
      data: {
        type: "message_delta",
        delta: { stop_reason: "end_turn", stop_sequence: null },
        usage: { output_tokens: 4 },
      },
    },
    { event: "message_stop", data: { type: "message_stop" } },
  ],
};

/** The same answer to a request that does not stream. */
const whole: Record<Wire, (text: string) => Record<string, unknown>> = {
  chat: (text) => ({
    id: "chatcmpl-stub",
    object: "chat.completion",
    created: 1,
    model: MEMBER_MODEL,
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: text },
        finish_reason: "stop",
      },
    ],
    usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
  }),
  responses: (text) => ({
    ...responseEnvelope("completed", [outputMessage(text, "completed")]),
    usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 },
  }),
  anthropic: (text) => anthropicMessage(text),
};

/**
 * An SSE response that sends one frame per read, so the client has each frame
 * before the next exists, as with a provider.
 */
function sse(frames: Frame[], done: boolean): Response {
  const encoder = new TextEncoder();
  const parts = [
    ...frames.map(({ event, data }) =>
      encoder.encode(
        `${event ? `event: ${event}\n` : ""}data: ${JSON.stringify(data)}\n\n`,
      ),
    ),
    ...(done ? [encoder.encode("data: [DONE]\n\n")] : []),
  ];
  return new HttpResponse(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        const part = parts.shift();
        if (part) controller.enqueue(part);
        else controller.close();
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  );
}
