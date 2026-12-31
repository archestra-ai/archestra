/**
 * A Gemini pool member that accepts a streaming request (HTTP 200) and then
 * reports its failure inside the stream, as the `error` object Google's APIs
 * answer a failed request with. Before any output, the request moves to the
 * next member and the client reads one stream, from the member that answered.
 * After output, the client gets the failure, and the member sits out for the
 * requests that follow. A blocked answer is an answer, not a failure.
 *
 * The real routes, pool logic and Google SDK run; only Gemini's HTTP endpoints
 * are stubbed.
 */
import type { LightMyRequestResponse } from "fastify";
import { HttpResponse, http } from "msw";
import config from "@/config";
import db, { schema } from "@/database";
import { createFastifyInstance } from "@/fastify-instance";
import { ModelPoolModel, VirtualApiKeyModel } from "@/models";
import { accessGrants, beforeEach, expect, test } from "@/test";
import { setupTestCacheManager } from "@/test/cache-manager";
import { useMswServer } from "@/test/msw";
import geminiProxyRoutes from "./gemini";

const server = useMswServer();
setupTestCacheManager();
beforeEach(() => {
  config.llm.gemini.vertexAi.enabled = false;
});

const POOL = "pooled-model";
const MEMBER_MODEL = "gemini-3.1-flash-lite";
const FAILURE_MESSAGE = "Synthetic failure inside the stream";

/**
 * What a member's endpoint sends, in order. A string is written as it is, in
 * a network write of its own; anything else is one `data:` event.
 */
type Part = string | Record<string, unknown>;

interface Member {
  keyId: string;
  parts: Part[];
  hits: number;
}

const poolTest = test.extend<{
  pool: {
    /** A pool of two Gemini members, the first one first. */
    deploy: () => Promise<[Member, Member]>;
    ask: () => Promise<LightMyRequestResponse>;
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
    await app.register(geminiProxyRoutes);
    let token = "";

    const deploy = async () => {
      const members: Member[] = [];
      for (const index of [1, 2]) {
        const origin = `https://gemini-member-${index}.example.test`;
        const key = await makeLlmProviderApiKey(
          org.id,
          (await makeSecret({ secret: { apiKey: `gemini-member-${index}` } }))
            .id,
          { provider: "gemini", baseUrl: origin },
        );
        const member: Member = {
          keyId: key.id,
          parts: healthy(`from member ${index}`),
          hits: 0,
        };
        members.push(member);
        server.use(
          http.post(`${origin}/v1beta/models/:operation`, () => {
            member.hits++;
            return streamed(member.parts);
          }),
        );
      }
      const virtual = await VirtualApiKeyModel.create({
        organizationId: org.id,
        name: "pool client",
        ...accessGrants("org"),
        providerApiKeys: [
          { provider: "gemini", providerApiKeyId: members[0].keyId },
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

    const ask = () =>
      app.inject({
        method: "POST",
        url: `/v1/gemini/${agent.id}/v1beta/models/${POOL}:streamGenerateContent?alt=sse`,
        headers: { "x-goog-api-key": token },
        payload: { contents: [{ role: "user", parts: [{ text: "hello" }] }] },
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
 * The two ways a failure arrives inside a stream that opened with HTTP 200:
 * as a `data:` event like the chunks around it, and as the bare JSON body of
 * an error response, with no event framing.
 */
const framings = ["an event", "a bare body"] as const;
type Framing = (typeof framings)[number];

/** Failures another member could be spared, with what the pool logs. */
const memberFailures = [
  { code: 429, status: "RESOURCE_EXHAUSTED", reason: "rate_limited (429)" },
  { code: 500, status: "INTERNAL", reason: "server_error (500)" },
  { code: 503, status: "UNAVAILABLE", reason: "server_error (503)" },
].flatMap((failure) => framings.map((framing) => ({ ...failure, framing })));

poolTest.for(memberFailures)(
  "$status as $framing before any output moves the request to the next member",
  async ({ code, status, reason, framing }, { pool }) => {
    const [first, second] = await pool.deploy();
    first.parts = [failure(framing, code, status)];

    const response = await pool.ask();

    expect(response.statusCode, response.body).toBe(200);
    expect(response.headers["x-archestra-attempts"]).toBe("2");
    expect(response.headers["x-archestra-provider-key"]).toBe(second.keyId);
    // One stream, the answering member's, with no trace of the failed attempt.
    expect(response.body).not.toContain(FAILURE_MESSAGE);
    expect(texts(response)).toEqual(["from member 2"]);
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

poolTest.for([
  ...framings,
  // How Vertex AI ends a stream that outlives its deadline, when the body
  // reaches the reader together with the chunk before it.
  "a bare body in the same network write as the chunk before it",
] as const)(
  "a failure as %s after output stays with the request, and the member sits out",
  async (framing, { pool }) => {
    const [first, second] = await pool.deploy();
    const output = partial("partial from member 1");
    first.parts =
      framing === "an event" || framing === "a bare body"
        ? [output, failure(framing, 503, "UNAVAILABLE")]
        : [
            `data: ${JSON.stringify(output)}\r\n\r\n${failure("a bare body", 503, "UNAVAILABLE")}\n`,
          ];

    const response = await pool.ask();

    // The client already has the first member's output; it gets that
    // member's failure, not a second answer.
    expect(response.statusCode, response.body).toBe(200);
    expect(texts(response)).toEqual(["partial from member 1"]);
    expect(response.body).toContain(FAILURE_MESSAGE);
    expect(second.hits).toBe(0);
    expect(await pool.attempts()).toEqual([
      { key: first.keyId, outcome: "failed", reason: "server_error (503)" },
    ]);

    const next = await pool.ask();
    expect(next.statusCode, next.body).toBe(200);
    expect(texts(next)).toEqual(["from member 2"]);
    expect([first.hits, second.hits]).toEqual([1, 1]);
  },
);

poolTest.for(
  framings.flatMap((framing) =>
    (["before", "after"] as const).map((when) => ({ framing, when })),
  ),
)(
  "an invalid request reported as $framing $when output does not move the request or bench the member",
  async ({ framing, when }, { pool }) => {
    const [first, second] = await pool.deploy();
    first.parts = [
      ...(when === "after" ? [partial("partial from member 1")] : []),
      failure(framing, 400, "INVALID_ARGUMENT"),
    ];

    const response = await pool.ask();

    if (when === "before") expect(response.statusCode).toBe(400);
    expect(response.body).toContain(FAILURE_MESSAGE);
    expect(response.body).not.toContain("from member 2");
    expect(second.hits).toBe(0);
    const rows = await pool.attempts();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ key: first.keyId, outcome: "failed" });

    await pool.ask();
    expect([first.hits, second.hits]).toEqual([2, 0]);
  },
);

/** Answers Gemini ends itself. They are the request's answer on any member. */
const blockedAnswers: Array<{ name: string; parts: Part[] }> = [
  {
    name: "a prompt blocked for safety",
    parts: [{ promptFeedback: { blockReason: "SAFETY" }, usageMetadata: {} }],
  },
  {
    name: "an answer cut off for safety",
    parts: [
      partial("partial from member 1"),
      {
        candidates: [
          {
            index: 0,
            content: { role: "model", parts: [] },
            finishReason: "SAFETY",
          },
        ],
        usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2 },
      },
    ],
  },
];

poolTest.for(blockedAnswers)(
  "$name does not move the request or bench the member",
  async ({ parts }, { pool }) => {
    const [first, second] = await pool.deploy();
    first.parts = parts;

    const response = await pool.ask();

    expect(response.statusCode, response.body).toBe(200);
    expect(response.headers["x-archestra-attempts"]).toBe("1");
    expect(response.body).toContain("SAFETY");
    expect(response.body).not.toContain("from member 2");
    expect(await pool.attempts()).toEqual([
      { key: first.keyId, outcome: "answered", reason: null },
    ]);

    await pool.ask();
    expect([first.hits, second.hits]).toEqual([2, 0]);
  },
);

poolTest(
  "a healthy stream reaches the client whole and in order",
  async ({ pool }) => {
    const [first, second] = await pool.deploy();
    first.parts = [
      partial("from "),
      partial("member "),
      ...healthy("1, whole"),
    ];

    const response = await pool.ask();

    expect(response.statusCode, response.body).toBe(200);
    expect(response.headers["x-archestra-attempts"]).toBe("1");
    expect(texts(response)).toEqual(["from ", "member ", "1, whole"]);
    expect(chunks(response).at(-1)).toMatchObject({
      candidates: [{ finishReason: "STOP" }],
      usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2 },
    });
    expect([first.hits, second.hits]).toEqual([1, 0]);
    expect(await pool.attempts()).toEqual([
      { key: first.keyId, outcome: "answered", reason: null },
    ]);
  },
);

// === Internal helpers ===

/** A chunk of the model's output, with no end to it. */
function partial(text: string): Part {
  return {
    candidates: [{ index: 0, content: { role: "model", parts: [{ text }] } }],
    modelVersion: MEMBER_MODEL,
  };
}

function healthy(text: string): Part[] {
  return [
    {
      candidates: [
        {
          index: 0,
          content: { role: "model", parts: [{ text }] },
          finishReason: "STOP",
        },
      ],
      modelVersion: MEMBER_MODEL,
      usageMetadata: {
        promptTokenCount: 3,
        candidatesTokenCount: 2,
        totalTokenCount: 5,
      },
    },
  ];
}

/** Google's error body (`google.rpc.Status` as JSON), in either framing. */
function failure(framing: Framing, code: number, status: string): Part {
  const body = { error: { code, message: FAILURE_MESSAGE, status } };
  return framing === "an event" ? body : JSON.stringify(body);
}

/** An HTTP 200 event stream that writes each part on its own. */
function streamed(parts: Part[]) {
  const encoder = new TextEncoder();
  return new HttpResponse(
    new ReadableStream<Uint8Array>({
      async start(controller) {
        for (const part of parts) {
          controller.enqueue(
            encoder.encode(
              typeof part === "string"
                ? part
                : `data: ${JSON.stringify(part)}\r\n\r\n`,
            ),
          );
          // Let the reader take this write before the next one is made.
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        controller.close();
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  );
}

/** The chunks the client read. */
function chunks(response: LightMyRequestResponse) {
  return response.body
    .split("\n")
    .filter((line) => line.startsWith("data: {"))
    .map((line) => JSON.parse(line.slice(6)) as Record<string, unknown>);
}

/** The text of each chunk of output the client read, in order. */
function texts(response: LightMyRequestResponse): string[] {
  return chunks(response).flatMap((chunk) =>
    (
      (chunk.candidates ?? []) as Array<{
        content?: { parts?: Array<{ text?: string }> };
      }>
    ).flatMap((candidate) =>
      (candidate.content?.parts ?? []).flatMap((part) =>
        part.text ? [part.text] : [],
      ),
    ),
  );
}
