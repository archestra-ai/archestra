/**
 * Bedrock embeddings and CountTokens routes: a virtual key's Bedrock
 * connection reaches embedding models through InvokeModel, in the model
 * family's own body or in the OpenAI embeddings shape, and counts tokens with
 * CountTokens. Bedrock is faked at the network boundary, so the real adapter
 * and HTTP client run.
 */

import { eq } from "drizzle-orm";
import { HttpResponse, http } from "msw";
import db, { schema } from "@/database";
import { createFastifyInstance } from "@/fastify-instance";
import { VirtualApiKeyModel } from "@/models";
import {
  accessGrants,
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
} from "@/test";
import { useMswServer } from "@/test/msw";
import type { Agent } from "@/types";
import { drainBackgroundWork } from "@/utils/background-work";
import bedrockProxyRoutes from "./bedrock";

const RUNTIME = "https://bedrock-runtime.us-east-1.amazonaws.com";

describe("Bedrock embeddings and CountTokens routes", () => {
  const server = useMswServer();
  let app: Awaited<ReturnType<typeof createFastifyInstance>>;
  let agent: Agent;
  let virtualKey: string;
  let sent: { path: string; auth: string | null; body: unknown }[];

  beforeEach(async ({ makeAgent, makeSecret, makeLlmProviderApiKey }) => {
    sent = [];
    app = createFastifyInstance();
    await app.register(bedrockProxyRoutes);
    agent = await makeAgent({ agentType: "llm_proxy", isDefault: true });
    const secret = await makeSecret({ secret: { apiKey: "bedrock-key" } });
    const key = await makeLlmProviderApiKey(agent.organizationId, secret.id, {
      provider: "bedrock",
      baseUrl: RUNTIME,
    });
    ({ value: virtualKey } = await VirtualApiKeyModel.create({
      name: "bedrock-embeddings",
      organizationId: agent.organizationId,
      providerApiKeys: [{ provider: "bedrock", providerApiKeyId: key.id }],
      ...accessGrants("org"),
    }));
  });

  afterEach(async () => {
    await app.close();
  });

  /** Fakes one Bedrock endpoint, recording what reached it. */
  function bedrock(
    path: string,
    respond: (body: unknown) => {
      body: unknown;
      headers?: Record<string, string>;
    },
  ) {
    server.use(
      http.post(`${RUNTIME}${path}`, async ({ request }) => {
        const body = await request.json();
        sent.push({
          path: new URL(request.url).pathname,
          auth: request.headers.get("authorization"),
          body,
        });
        const reply = respond(body);
        return HttpResponse.json(reply.body as never, {
          headers: reply.headers,
        });
      }),
    );
  }

  function post(url: string, payload: unknown) {
    return app.inject({
      method: "POST",
      url,
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${virtualKey}`,
      },
      payload: payload as never,
    });
  }

  async function loggedInteractions() {
    await drainBackgroundWork();
    return db
      .select()
      .from(schema.interactionsTable)
      .where(eq(schema.interactionsTable.profileId, agent.id));
  }

  test.for([false, true])(
    "InvokeModel on an embedding model forwards the native body and returns Bedrock's response (agent path: %s)",
    async (withAgent) => {
      bedrock("/model/amazon.titan-embed-text-v2%3A0/invoke", () => ({
        body: { embedding: [0.1, 0.2, 0.3], inputTextTokenCount: 6 },
      }));
      const native = {
        inputText: "refund for a double charge",
        dimensions: 256,
      };

      const response = await post(
        `/v1/bedrock${withAgent ? `/${agent.id}` : ""}/model/amazon.titan-embed-text-v2:0/invoke`,
        native,
      );

      expect(response.statusCode, response.body).toBe(200);
      expect(response.json()).toEqual({
        embedding: [0.1, 0.2, 0.3],
        inputTextTokenCount: 6,
      });
      expect(sent).toEqual([
        {
          path: "/model/amazon.titan-embed-text-v2%3A0/invoke",
          auth: "Bearer bedrock-key",
          body: native,
        },
      ]);
      const [log] = await loggedInteractions();
      expect(log).toMatchObject({
        type: "bedrock:embeddings",
        model: "amazon.titan-embed-text-v2:0",
        inputTokens: 6,
      });
      expect(log.request).toEqual({
        model: "amazon.titan-embed-text-v2:0",
        input: ["refund for a double charge"],
      });
    },
  );

  test("the OpenAI /embeddings route translates to Cohere Embed and back", async () => {
    bedrock("/model/us.cohere.embed-v4%3A0/invoke", () => ({
      body: { embeddings: { float: [[0.1], [0.2]] }, texts: [] },
      headers: { "X-Amzn-Bedrock-Input-Token-Count": "4" },
    }));

    const response = await post("/v1/bedrock/embeddings", {
      model: "us.cohere.embed-v4:0",
      input: ["refund", "shipping"],
      dimensions: 256,
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({
      object: "list",
      data: [
        { object: "embedding", embedding: [0.1], index: 0 },
        { object: "embedding", embedding: [0.2], index: 1 },
      ],
      model: "us.cohere.embed-v4:0",
      usage: { prompt_tokens: 4, total_tokens: 4 },
    });
    expect(sent[0].body).toEqual({
      texts: ["refund", "shipping"],
      input_type: "search_document",
      embedding_types: ["float"],
      output_dimension: 256,
    });
    const [log] = await loggedInteractions();
    expect(log).toMatchObject({ type: "bedrock:embeddings", inputTokens: 4 });
  });

  test("the OpenAI /embeddings route calls Titan once per input", async () => {
    bedrock("/model/amazon.titan-embed-text-v2%3A0/invoke", (body) => ({
      body: {
        embedding: [(body as { inputText: string }).inputText.length],
        inputTextTokenCount: 2,
      },
    }));

    const response = await post("/v1/bedrock/embeddings", {
      model: "amazon.titan-embed-text-v2:0",
      input: ["ab", "abcd"],
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(
      response.json().data.map((d: { embedding: number[] }) => d.embedding),
    ).toEqual([[2], [4]]);
    expect(response.json().usage.prompt_tokens).toBe(4);
    expect(sent.map((s) => s.body)).toEqual(
      expect.arrayContaining([{ inputText: "ab" }, { inputText: "abcd" }]),
    );
  });

  test("the OpenAI /embeddings route refuses a model that is not an embedding model", async () => {
    const response = await post("/v1/bedrock/embeddings", {
      model: "us.anthropic.claude-haiku-4-5-20251001-v1:0",
      input: "hello",
    });

    expect(response.statusCode).toBe(400);
    expect(sent).toEqual([]);
  });

  test("CountTokens counts a Converse request on the foundation model", async () => {
    bedrock(
      "/model/anthropic.claude-haiku-4-5-20251001-v1%3A0/count-tokens",
      () => ({ body: { inputTokens: 29 } }),
    );
    const input = {
      converse: {
        messages: [{ role: "user", content: [{ text: "Reply: pong" }] }],
      },
    };

    const response = await post(
      `/v1/bedrock/${agent.id}/model/us.anthropic.claude-haiku-4-5-20251001-v1:0/count-tokens`,
      { input },
    );

    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toEqual({ inputTokens: 29 });
    expect(sent).toEqual([
      {
        path: "/model/anthropic.claude-haiku-4-5-20251001-v1%3A0/count-tokens",
        auth: "Bearer bedrock-key",
        body: { input },
      },
    ]);
    // Counting runs no model and is not logged.
    expect(await loggedInteractions()).toEqual([]);
  });

  test("CountTokens sends an InvokeModel body base64-encoded, as Bedrock requires", async () => {
    bedrock(
      "/model/anthropic.claude-haiku-4-5-20251001-v1%3A0/count-tokens",
      () => ({ body: { inputTokens: 12 } }),
    );
    const invokeBody = {
      anthropic_version: "bedrock-2023-05-31",
      max_tokens: 10,
      messages: [{ role: "user", content: "hello" }],
    };

    for (const body of [
      JSON.stringify(invokeBody),
      Buffer.from(JSON.stringify(invokeBody)).toString("base64"),
    ]) {
      const response = await post(
        "/v1/bedrock/model/anthropic.claude-haiku-4-5-20251001-v1:0/count-tokens",
        { input: { invokeModel: { body } } },
      );
      expect(response.statusCode, response.body).toBe(200);
    }

    for (const { body } of sent) {
      const encoded = (body as { input: { invokeModel: { body: string } } })
        .input.invokeModel.body;
      expect(JSON.parse(Buffer.from(encoded, "base64").toString())).toEqual(
        invokeBody,
      );
    }
  });

  test("CountTokens relays Bedrock's error", async () => {
    server.use(
      http.post(`${RUNTIME}/model/:model/count-tokens`, () =>
        HttpResponse.json(
          { message: "The provided model doesn't support counting tokens." },
          { status: 400 },
        ),
      ),
    );

    const response = await post(
      "/v1/bedrock/model/amazon.nova-lite-v1:0/count-tokens",
      { input: { converse: { messages: [] } } },
    );

    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({
      message: "The provided model doesn't support counting tokens.",
    });
  });
});
