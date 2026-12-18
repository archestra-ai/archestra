import { eq } from "drizzle-orm";
import Fastify from "fastify";
import { GoogleAuth, OAuth2Client } from "google-auth-library";
import { HttpResponse, http } from "msw";
import { onTestFinished, vi } from "vitest";
import { attestToolDescription } from "@/archestra-mcp-server/tool-attestation";
import config from "@/config";
import db, { schema } from "@/database";
import { createFastifyInstance } from "@/fastify-instance";
import { ModelModel } from "@/models";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import { setupTestCacheManager } from "@/test/cache-manager";
import { makePassthroughCredential } from "@/test/llm-proxy-credentials";
import { useMswServer } from "@/test/msw";
import { drainBackgroundWork } from "@/utils/background-work";
import geminiProxyRoutes from "./gemini";

const server = useMswServer();
const VERTEX_URL =
  "https://us-central1-aiplatform.googleapis.com/v1beta1/projects/vertex-test-project/locations/us-central1/publishers/google/models/:method";
const VERTEX_V1 =
  "https://us-central1-aiplatform.googleapis.com/v1/projects/vertex-test-project/locations/us-central1/publishers/google/models";
const VEO_OPERATION =
  "projects/vertex-test-project/locations/us-central1/publishers/google/models/veo-3.0-generate-001/operations/0f2b6c1e-3c1d-4d8e-9a43-0c9f0c6f6e11";
const GEMINI_API = "https://gemini-api.test";

describe("Gemini pass-through on Vertex AI", () => {
  setupTestCacheManager();
  const original = {
    vertexAi: { ...config.llm.gemini.vertexAi },
    baseUrl: config.llm.gemini.baseUrl,
  };

  beforeEach(async () => {
    for (const modelId of [
      "gemini-2.5-pro",
      "gemini-embedding-001",
      "veo-3.0-generate-001",
    ]) {
      await ModelModel.create({
        externalId: `gemini/${modelId}`,
        provider: "gemini",
        modelId,
        inputModalities: ["text"],
        outputModalities: ["text"],
      });
    }
    Object.assign(config.llm.gemini.vertexAi, {
      enabled: true,
      project: "vertex-test-project",
      location: "us-central1",
      allowGlobalEndpoint: false,
      credentialsFile: "",
    });
    config.llm.gemini.baseUrl = GEMINI_API;
    // Only the Google credential lookup is faked; the SDK and its URLs are real.
    const auth = new OAuth2Client();
    auth.setCredentials({ access_token: "synthetic-vertex-token" });
    vi.spyOn(GoogleAuth.prototype, "getClient").mockResolvedValue(auth);
  });

  afterEach(() => {
    Object.assign(config.llm.gemini.vertexAi, original.vertexAi);
    config.llm.gemini.baseUrl = original.baseUrl;
    vi.restoreAllMocks();
  });

  async function setup(fixtures: {
    makeAgent: () => Promise<{ organizationId: string }>;
    makeUser: () => Promise<{ id: string }>;
    makeMember: (userId: string, organizationId: string) => Promise<unknown>;
  }) {
    const agent = await fixtures.makeAgent();
    const owner = await fixtures.makeUser();
    await fixtures.makeMember(owner.id, agent.organizationId);
    const credential = await makePassthroughCredential({
      organizationId: agent.organizationId,
      ownerId: owner.id,
    });
    const app = createFastifyInstance();
    await app.register(geminiProxyRoutes);
    return { app, credential };
  }

  test("counts tokens on Vertex AI, without the gateway's tool markers", async ({
    makeAgent,
    makeUser,
    makeMember,
  }) => {
    const sent: { method: string; auth: string | null; body: string }[] = [];
    server.use(
      http.post(VERTEX_URL, async ({ request, params }) => {
        sent.push({
          method: String(params.method),
          auth: request.headers.get("authorization"),
          body: await request.text(),
        });
        return HttpResponse.json({ totalTokens: 7 });
      }),
    );
    const { app, credential } = await setup({
      makeAgent,
      makeUser,
      makeMember,
    });
    const description = attestToolDescription({
      organizationId: "org-count-tokens",
      gatewayId: "44f56e01-7167-42c1-88ee-64b566fbc34d",
      advertisedName: "archestra__search_tools",
      kind: "b",
      description: "Search the catalog.",
    });

    try {
      const response = await app.inject({
        method: "POST",
        url: "/v1/gemini/v1beta/models/gemini-2.5-pro:countTokens",
        headers: {
          "content-type": "application/json",
          "x-goog-api-key": credential,
        },
        payload: {
          generateContentRequest: {
            contents: [{ role: "user", parts: [{ text: "Hello!" }] }],
            tools: [
              {
                functionDeclarations: [
                  { name: "archestra__search_tools", description },
                ],
              },
            ],
          },
        },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ totalTokens: 7 });
    } finally {
      await app.close();
    }
    expect(sent).toHaveLength(1);
    expect(sent[0].method).toBe("gemini-2.5-pro:countTokens");
    expect(sent[0].auth).toBe("Bearer synthetic-vertex-token");
    expect(sent[0].body).toContain("Hello!");
    expect(sent[0].body).toContain("archestra__search_tools");
    expect(sent[0].body).not.toContain("[[gwa1.");
  });

  test("embeds content on Vertex AI in the Gemini API's shape, and logs the tokens", async ({
    makeAgent,
    makeUser,
    makeMember,
  }) => {
    const texts: string[] = [];
    server.use(
      http.post(VERTEX_URL, async ({ request, params }) => {
        expect(String(params.method)).toBe("gemini-embedding-001:predict");
        const body = (await request.json()) as {
          instances: { content: string; task_type?: string }[];
        };
        texts.push(...body.instances.map((instance) => instance.content));
        expect(body.instances[0].task_type).toBe("RETRIEVAL_DOCUMENT");
        return HttpResponse.json({
          predictions: [
            {
              embeddings: {
                values: [texts.length, 0.5],
                statistics: { token_count: 3, truncated: false },
              },
            },
          ],
        });
      }),
    );
    const { app, credential } = await setup({
      makeAgent,
      makeUser,
      makeMember,
    });

    try {
      const single = await app.inject({
        method: "POST",
        url: "/v1/gemini/v1beta/models/gemini-embedding-001:embedContent",
        headers: {
          "content-type": "application/json",
          "x-goog-api-key": credential,
        },
        payload: {
          content: { parts: [{ text: "refund policy" }] },
          taskType: "RETRIEVAL_DOCUMENT",
        },
      });
      expect(single.statusCode, single.body).toBe(200);
      expect(single.json()).toEqual({ embedding: { values: [1, 0.5] } });

      const batch = await app.inject({
        method: "POST",
        url: "/v1/gemini/v1beta/models/gemini-embedding-001:batchEmbedContents",
        headers: {
          "content-type": "application/json",
          "x-goog-api-key": credential,
        },
        payload: {
          requests: ["shipping", "returns"].map((text) => ({
            model: "models/gemini-embedding-001",
            content: { parts: [{ text }] },
            taskType: "RETRIEVAL_DOCUMENT",
          })),
        },
      });
      expect(batch.statusCode, batch.body).toBe(200);
      expect(batch.json().embeddings).toHaveLength(2);
    } finally {
      await app.close();
    }
    expect(texts.sort()).toEqual(["refund policy", "returns", "shipping"]);
    await drainBackgroundWork();
    const rows = await passthroughRows();
    expect(rows.map((row) => [row.model, row.inputTokens])).toEqual(
      expect.arrayContaining([
        ["gemini-embedding-001", 3],
        ["gemini-embedding-001", 6],
      ]),
    );
  });

  test("starts a Veo video on Vertex AI and serves the Gemini SDK's poll of it", async ({
    makeAgent,
    makeUser,
    makeMember,
  }) => {
    const calls: { url: string; body: unknown }[] = [];
    server.use(
      http.post(
        `${VERTEX_V1}/veo-3.0-generate-001\\:predictLongRunning`,
        async ({ request }) => {
          calls.push({ url: request.url, body: await request.json() });
          return HttpResponse.json({ name: VEO_OPERATION });
        },
      ),
      http.post(
        `${VERTEX_V1}/veo-3.0-generate-001\\:fetchPredictOperation`,
        async ({ request }) => {
          calls.push({ url: request.url, body: await request.json() });
          return HttpResponse.json({
            name: VEO_OPERATION,
            done: true,
            response: {
              "@type":
                "type.googleapis.com/cloud.ai.large_models.vision.GenerateVideoResponse",
              videos: [{ bytesBase64Encoded: "AAAA", mimeType: "video/mp4" }],
            },
          });
        },
      ),
    );
    const { app, credential } = await setup({
      makeAgent,
      makeUser,
      makeMember,
    });
    const start = {
      instances: [{ prompt: "a lighthouse at dawn" }],
      parameters: { durationSeconds: 4, sampleCount: 1 },
    };

    try {
      const started = await app.inject({
        method: "POST",
        url: "/v1/gemini/v1beta/models/veo-3.0-generate-001:predictLongRunning",
        headers: {
          "content-type": "application/json",
          "x-goog-api-key": credential,
        },
        payload: start,
      });
      expect(started.statusCode, started.body).toBe(200);
      expect(started.json()).toEqual({ name: VEO_OPERATION });

      const polled = await app.inject({
        method: "GET",
        url: `/v1/gemini/v1beta/${VEO_OPERATION}`,
        headers: { "x-goog-api-key": credential },
      });
      expect(polled.statusCode, polled.body).toBe(200);
      expect(polled.json()).toMatchObject({
        done: true,
        response: {
          videos: [{ bytesBase64Encoded: "AAAA", mimeType: "video/mp4" }],
          generateVideoResponse: {
            generatedSamples: [
              { video: { encodedVideo: "AAAA", encoding: "video/mp4" } },
            ],
          },
        },
      });
    } finally {
      await app.close();
    }
    expect(calls).toEqual([
      { url: expect.stringContaining(":predictLongRunning"), body: start },
      {
        url: expect.stringContaining(":fetchPredictOperation"),
        body: { operationName: VEO_OPERATION },
      },
    ]);
  });

  test("reads no operation of another Google Cloud project", async ({
    makeAgent,
    makeUser,
    makeMember,
  }) => {
    // No handler: a request to Vertex AI fails the test.
    const { app, credential } = await setup({
      makeAgent,
      makeUser,
      makeMember,
    });

    try {
      const response = await app.inject({
        method: "GET",
        url: `/v1/gemini/v1beta/${VEO_OPERATION.replace("vertex-test-project", "someone-elses-project")}`,
        headers: { "x-goog-api-key": credential },
      });
      expect(response.statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });

  test("refuses Gemini API methods Vertex AI has not, instead of forwarding them without a credential", async ({
    makeAgent,
    makeUser,
    makeMember,
  }) => {
    // No handler: a request to the Gemini API or Vertex AI fails the test.
    const { app, credential } = await setup({
      makeAgent,
      makeUser,
      makeMember,
    });

    try {
      const response = await app.inject({
        method: "POST",
        url: "/v1/gemini/v1beta/cachedContents",
        headers: {
          "content-type": "application/json",
          "x-goog-api-key": credential,
        },
        payload: { model: "models/gemini-2.5-pro", contents: [] },
      });

      expect(response.statusCode).toBe(400);
      expect(response.json().error.status).toBe("FAILED_PRECONDITION");
    } finally {
      await app.close();
    }
  });

  test("still forwards a caller's own Gemini API key to the Gemini API", async ({
    makeAgent,
    makeUser,
    makeMember,
  }) => {
    // The pass-through proxy's own HTTP client is not intercepted: a real
    // local server stands in for the Gemini API.
    const keys: unknown[] = [];
    const upstream = Fastify();
    upstream.post("/v1beta/models/*", async (request) => {
      keys.push(request.headers["x-goog-api-key"]);
      return { totalTokens: 42 };
    });
    await upstream.listen({ port: 0 });
    const address = upstream.server.address();
    config.llm.gemini.baseUrl = `http://localhost:${typeof address === "string" ? 0 : address?.port}`;
    onTestFinished(() => upstream.close());
    const { app, credential } = await setup({
      makeAgent,
      makeUser,
      makeMember,
    });

    try {
      const response = await app.inject({
        method: "POST",
        url: "/v1/gemini/v1beta/models/gemini-2.5-pro:countTokens",
        headers: {
          "content-type": "application/json",
          "x-goog-api-key": "callers-own-gemini-key",
          "x-archestra-virtual-key": credential,
        },
        payload: { contents: [{ role: "user", parts: [{ text: "Hi" }] }] },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ totalTokens: 42 });
    } finally {
      await app.close();
    }
    expect(keys).toEqual(["callers-own-gemini-key"]);
  });
});

async function passthroughRows() {
  return db
    .select()
    .from(schema.interactionsTable)
    .where(eq(schema.interactionsTable.type, "gemini:passthrough"));
}
