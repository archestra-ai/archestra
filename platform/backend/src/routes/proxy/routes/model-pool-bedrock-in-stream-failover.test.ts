/**
 * A Bedrock pool member that accepts a streaming request (HTTP 200) and then
 * reports its failure inside the stream, as an AWS event stream exception
 * message. Before any of the model's output, the request moves to the next
 * member and the client reads one stream, from the member that answered.
 * After output, the client gets the exception, and the member sits out for
 * the requests that follow.
 *
 * The real routes, pool logic and Bedrock client run; only Bedrock's HTTP
 * endpoints are stubbed, with the binary frames Bedrock sends.
 */
import { EventStreamCodec } from "@smithy/eventstream-codec";
import { fromUtf8, toUtf8 } from "@smithy/util-utf8";
import type { LightMyRequestResponse } from "fastify";
import { HttpResponse, http } from "msw";
import config from "@/config";
import db, { schema } from "@/database";
import { createFastifyInstance } from "@/fastify-instance";
import { ModelPoolModel, VirtualApiKeyModel } from "@/models";
import { accessGrants, expect, test } from "@/test";
import { setupTestCacheManager } from "@/test/cache-manager";
import { useMswServer } from "@/test/msw";
import anthropicProxyRoutes from "./anthropic";
import bedrockProxyRoutes from "./bedrock";

const server = useMswServer();
setupTestCacheManager();

const POOL = "pooled-model";
const MEMBER_MODEL = "anthropic.claude-sonnet-4-6";
const codec = new EventStreamCodec(toUtf8, fromUtf8);

/**
 * The API the client calls. A Converse client reaches a Bedrock member through
 * ConverseStream. An Anthropic Messages client reaches Claude on Bedrock
 * through InvokeModelWithResponseStream, whose frames wrap Anthropic's events.
 */
/**
 * How the client asks: Converse, Anthropic Messages, or InvokeModel with a
 * response stream. The last two reach Bedrock as the same InvokeModel stream.
 */
type Api = "converse" | "messages" | "invoke";
/** One AWS event stream message, encoded. */
type Frame = Uint8Array;

interface Member {
  keyId: string;
  /** What the member's endpoint answers a streaming call with. */
  frames: Frame[];
  hits: number;
}

const poolTest = test.extend<{
  pool: {
    /** A pool of two Bedrock members, the first one first. */
    deploy: (api: Api) => Promise<[Member, Member]>;
    /** `model` defaults to the pool; a member's own model skips the pool. */
    ask: (model?: string) => Promise<LightMyRequestResponse>;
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
    const original = { ...config.llm.bedrock };
    config.llm.bedrock.iamAuthEnabled = false;
    const org = await makeOrganization();
    const agent = await makeAgent({
      organizationId: org.id,
      agentType: "agent",
    });
    const app = createFastifyInstance();
    await app.register(bedrockProxyRoutes);
    await app.register(anthropicProxyRoutes);
    let token = "";
    let api: Api = "converse";

    const deploy = async (deployed: Api) => {
      api = deployed;
      const members: Member[] = [];
      for (const index of [1, 2]) {
        const origin = `https://bedrock-member-${index}.example.test`;
        const key = await makeLlmProviderApiKey(
          org.id,
          (await makeSecret({ secret: { apiKey: `bedrock-member-${index}` } }))
            .id,
          { provider: "bedrock", baseUrl: origin },
        );
        const member: Member = {
          keyId: key.id,
          frames: healthy[api](`from member ${index}`),
          hits: 0,
        };
        members.push(member);
        server.use(
          http.post(`${origin}/model/:modelId/:operation`, () => {
            member.hits++;
            return new HttpResponse(Buffer.concat(member.frames), {
              headers: { "content-type": "application/vnd.amazon.eventstream" },
            });
          }),
        );
      }
      const virtual = await VirtualApiKeyModel.create({
        organizationId: org.id,
        name: "pool client",
        ...accessGrants("org"),
        providerApiKeys: [
          { provider: "bedrock", providerApiKeyId: members[0].keyId },
        ],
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

    const ask = (model = POOL) =>
      app.inject({
        method: "POST",
        url:
          api === "converse"
            ? `/v1/bedrock/${agent.id}/model/${model}/converse-stream`
            : api === "invoke"
              ? `/v1/bedrock/${agent.id}/model/${model}/invoke-with-response-stream`
              : `/v1/anthropic/${agent.id}/v1/messages`,
        headers: {
          authorization: `Bearer ${token}`,
          "anthropic-version": "2023-06-01",
        },
        payload:
          api === "converse"
            ? {
                messages: [{ role: "user", content: [{ text: "hello" }] }],
                inferenceConfig: { maxTokens: 64 },
              }
            : {
                ...(api === "invoke"
                  ? { anthropic_version: "bedrock-2023-05-31" }
                  : { model, stream: true }),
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
      Object.assign(config.llm.bedrock, original);
      await app.close();
    }
  },
});

/**
 * The exceptions a ConverseStream response can carry that another member
 * could be spared, with what the pool logs for each.
 */
const memberFailures = [
  { exception: "throttlingException", reason: "rate_limited (429)" },
  { exception: "modelStreamErrorException", reason: "server_error (502)" },
  { exception: "internalServerException", reason: "server_error (500)" },
  { exception: "serviceUnavailableException", reason: "server_error (503)" },
];

poolTest.for(memberFailures)(
  "converse: $exception before any output moves the request to the next member",
  async ({ exception, reason }, { pool }) => {
    const [first, second] = await pool.deploy("converse");
    first.frames = [...opening.converse, exceptionFrame(exception)];

    const response = await pool.ask();

    expect(response.statusCode, response.body).toBe(200);
    expect(response.headers["x-archestra-attempts"]).toBe("2");
    expect(response.headers["x-archestra-provider-key"]).toBe(second.keyId);
    // One stream, the answering member's: a single opening, no trace of the
    // failed attempt, and the answer.
    expect(eventStream(response)).toEqual(
      eventStream(healthy.converse("from member 2")),
    );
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

poolTest(
  "converse: an exception after output reaches the client as that exception, and the member sits out",
  async ({ pool }) => {
    const [first, second] = await pool.deploy("converse");
    first.frames = [
      ...opening.converse,
      ...partial.converse,
      exceptionFrame("throttlingException"),
    ];

    const response = await pool.ask();

    // The client already has the first member's output; it gets that
    // member's failure, not a second answer.
    expect(response.statusCode, response.body).toBe(200);
    expect(eventStream(response)).toEqual([
      ...eventStream([...opening.converse, ...partial.converse]),
      {
        exception: "throttlingException",
        body: { message: expect.stringContaining(FAILURE_MESSAGE) },
      },
    ]);
    expect(second.hits).toBe(0);
    expect(await pool.attempts()).toEqual([
      { key: first.keyId, outcome: "failed", reason: "rate_limited (429)" },
    ]);

    const next = await pool.ask();
    expect(next.statusCode, next.body).toBe(200);
    expect(eventStream(next)).toEqual(
      eventStream(healthy.converse("from member 2")),
    );
    expect([first.hits, second.hits]).toEqual([1, 1]);
  },
);

poolTest.for(["before", "after"] as const)(
  "converse: a validation exception %s output does not move the request or bench the member",
  async (when, { pool }) => {
    const [first, second] = await pool.deploy("converse");
    first.frames = [
      ...opening.converse,
      ...(when === "after" ? partial.converse : []),
      exceptionFrame("validationException"),
    ];

    const response = await pool.ask();

    // Before any output the failure is still the response's status; after it,
    // it is the stream's last message.
    if (when === "before") {
      expect(response.statusCode, response.body).toBe(400);
      expect(response.body).toContain(FAILURE_MESSAGE);
    } else {
      expect(eventStream(response).at(-1)).toMatchObject({
        exception: "validationException",
      });
    }
    expect(second.hits).toBe(0);
    const rows = await pool.attempts();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ key: first.keyId, outcome: "failed" });

    await pool.ask();
    expect([first.hits, second.hits]).toEqual([2, 0]);
  },
);

poolTest(
  "converse: a healthy stream reaches the client whole and in order",
  async ({ pool }) => {
    const [first, second] = await pool.deploy("converse");

    const response = await pool.ask();

    expect(response.statusCode, response.body).toBe(200);
    expect(response.headers["x-archestra-attempts"]).toBe("1");
    expect(eventStream(response)).toEqual(
      eventStream(healthy.converse("from member 1")),
    );
    expect([first.hits, second.hits]).toEqual([1, 0]);
    expect(await pool.attempts()).toEqual([
      { key: first.keyId, outcome: "answered", reason: null },
    ]);
  },
);

poolTest(
  "converse without a pool: an exception inside the stream reaches the client as that exception",
  async ({ pool }) => {
    const [first, second] = await pool.deploy("converse");
    first.frames = [
      ...opening.converse,
      ...partial.converse,
      exceptionFrame("modelStreamErrorException"),
    ];

    // The member's own model, not the pool's name: one connection, no pool.
    const response = await pool.ask(MEMBER_MODEL);

    expect(response.statusCode, response.body).toBe(200);
    expect(eventStream(response)).toEqual([
      ...eventStream([...opening.converse, ...partial.converse]),
      {
        exception: "modelStreamErrorException",
        body: { message: expect.stringContaining(FAILURE_MESSAGE) },
      },
    ]);
    expect([first.hits, second.hits]).toEqual([1, 0]);
    const rows = await db.select().from(schema.interactionsTable);
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows[0].response)).toContain(FAILURE_MESSAGE);

    // Nothing was benched: there is no pool to bench it in.
    await pool.ask(MEMBER_MODEL);
    expect([first.hits, second.hits]).toEqual([2, 0]);
  },
);

poolTest(
  "messages on Bedrock: a throttling exception before any output moves the request to the next member",
  async ({ pool }) => {
    const [first, second] = await pool.deploy("messages");
    first.frames = [...opening.messages, exceptionFrame("throttlingException")];

    const response = await pool.ask();

    expect(response.statusCode, response.body).toBe(200);
    expect(response.headers["x-archestra-attempts"]).toBe("2");
    expect(response.body.split('"type":"message_start"')).toHaveLength(2);
    expect(response.body).not.toContain("member 1");
    expect(response.body).not.toContain(FAILURE_MESSAGE);
    expect(response.body).toContain("from member 2");
    expect(await pool.attempts()).toEqual([
      {
        key: first.keyId,
        outcome: "failed_over",
        reason: "rate_limited (429)",
      },
      { key: second.keyId, outcome: "answered", reason: null },
    ]);

    const next = await pool.ask();
    expect(next.statusCode, next.body).toBe(200);
    expect(next.headers["x-archestra-attempts"]).toBe("1");
    expect([first.hits, second.hits]).toEqual([1, 2]);
  },
);

poolTest(
  "messages on Bedrock: a throttling exception after output stays with the request, and the member sits out",
  async ({ pool }) => {
    const [first, second] = await pool.deploy("messages");
    first.frames = [
      ...opening.messages,
      ...partial.messages,
      exceptionFrame("throttlingException"),
    ];

    const response = await pool.ask();

    expect(response.statusCode, response.body).toBe(200);
    expect(response.body).toContain("partial from member 1");
    expect(response.body).not.toContain("from member 2");
    expect(response.body).toContain(FAILURE_MESSAGE);
    expect(second.hits).toBe(0);
    expect(await pool.attempts()).toEqual([
      { key: first.keyId, outcome: "failed", reason: "rate_limited (429)" },
    ]);

    const next = await pool.ask();
    expect(next.statusCode, next.body).toBe(200);
    expect(next.body).toContain("from member 2");
    expect([first.hits, second.hits]).toEqual([1, 1]);
  },
);

poolTest(
  "invoke with a response stream: an exception inside the stream reaches the client as that exception",
  async ({ pool }) => {
    const [first, second] = await pool.deploy("invoke");
    first.frames = [
      ...opening.invoke,
      ...partial.invoke,
      exceptionFrame("throttlingException"),
    ];

    const response = await pool.ask(MEMBER_MODEL);

    // Every byte is an event stream message: the chunks, then the exception.
    expect(response.statusCode, response.body).toBe(200);
    const messages = eventStream(response);
    expect(messages.slice(0, -1).map((message) => message.event)).toEqual(
      [...opening.invoke, ...partial.invoke].map(() => "chunk"),
    );
    expect(messages.at(-1)).toEqual({
      exception: "throttlingException",
      body: { message: expect.stringContaining(FAILURE_MESSAGE) },
    });
    expect([first.hits, second.hits]).toEqual([1, 0]);
  },
);

// === Internal helpers ===

/**
 * Worded like a broken connection, which a failure without a status is
 * classified by: an exception is classified by what it is, never by this.
 */
const FAILURE_MESSAGE =
  "Synthetic failure inside the stream: connection reset, timed out";

/** A ConverseStream event, or with `chunk` an InvokeModel stream's. */
function eventFrame(type: string, body: unknown): Frame {
  return codec.encode({
    headers: {
      ":event-type": { type: "string", value: type },
      ":content-type": { type: "string", value: "application/json" },
      ":message-type": { type: "string", value: "event" },
    },
    body: fromUtf8(JSON.stringify(body)),
  });
}

/** A modeled exception, as both APIs frame one inside a stream. */
function exceptionFrame(type: string): Frame {
  return codec.encode({
    headers: {
      ":exception-type": { type: "string", value: type },
      ":content-type": { type: "string", value: "application/json" },
      ":message-type": { type: "string", value: "exception" },
    },
    body: fromUtf8(JSON.stringify({ message: FAILURE_MESSAGE })),
  });
}

/** An Anthropic event in an InvokeModelWithResponseStream `chunk`. */
function chunkFrame(event: unknown): Frame {
  return eventFrame("chunk", {
    bytes: Buffer.from(JSON.stringify(event)).toString("base64"),
  });
}

const textDelta = (text: string) => ({
  converse: eventFrame("contentBlockDelta", {
    contentBlockIndex: 0,
    delta: { text },
  }),
  messages: chunkFrame({
    type: "content_block_delta",
    index: 0,
    delta: { type: "text_delta", text },
  }),
});

/** What a stream sends before any of the model's output. */
const opening: Record<Api, Frame[]> = withInvoke({
  converse: [eventFrame("messageStart", { role: "assistant" })],
  messages: [
    chunkFrame({
      type: "message_start",
      message: {
        id: "msg_synthetic",
        type: "message",
        role: "assistant",
        model: MEMBER_MODEL,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 3, output_tokens: 0 },
      },
    }),
  ],
});

/** The first of the model's output, with no end to it. */
const partial: Record<Api, Frame[]> = withInvoke({
  converse: [textDelta("partial from member 1").converse],
  messages: [
    chunkFrame({
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "" },
    }),
    textDelta("partial from member 1").messages,
  ],
});

const healthy: Record<Api, (text: string) => Frame[]> = withInvoke({
  converse: (text) => [
    ...opening.converse,
    textDelta(text).converse,
    eventFrame("contentBlockStop", { contentBlockIndex: 0 }),
    eventFrame("messageStop", { stopReason: "end_turn" }),
    eventFrame("metadata", {
      usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 },
      metrics: { latencyMs: 1 },
    }),
  ],
  messages: (text) => [
    ...opening.messages,
    chunkFrame({
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "" },
    }),
    textDelta(text).messages,
    chunkFrame({ type: "content_block_stop", index: 0 }),
    chunkFrame({
      type: "message_delta",
      delta: { stop_reason: "end_turn", stop_sequence: null },
      usage: { output_tokens: 2 },
    }),
    chunkFrame({ type: "message_stop" }),
  ],
});

/**
 * The messages of an event stream, a response's or a member's: each event
 * or exception by name, with its body. Transport padding is left out.
 */
function eventStream(
  source: LightMyRequestResponse | Frame[],
): Array<Record<string, unknown>> {
  const bytes = Array.isArray(source)
    ? Buffer.concat(source)
    : source.rawPayload;
  const messages = [];
  for (let start = 0; start < bytes.length;) {
    const size = bytes.readUInt32BE(start);
    const message = codec.decode(bytes.subarray(start, start + size));
    const { p: _padding, ...body } = JSON.parse(toUtf8(message.body));
    messages.push(
      message.headers[":message-type"]?.value === "exception"
        ? { exception: message.headers[":exception-type"]?.value, body }
        : { event: message.headers[":event-type"]?.value, body },
    );
    start += size;
  }
  return messages;
}

/** An InvokeModel response stream is the stream a Messages client is fed from. */
function withInvoke<T>(by: { converse: T; messages: T }): Record<Api, T> {
  return { ...by, invoke: by.messages };
}
