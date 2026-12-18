import Fastify from "fastify";
import { GoogleAuth, OAuth2Client } from "google-auth-library";
import { HttpResponse, http } from "msw";
import { onTestFinished, vi } from "vitest";
import { attestToolDescription } from "@/archestra-mcp-server/tool-attestation";
import config from "@/config";
import { createFastifyInstance } from "@/fastify-instance";
import { ModelModel } from "@/models";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import { setupTestCacheManager } from "@/test/cache-manager";
import { makePassthroughCredential } from "@/test/llm-proxy-credentials";
import { useMswServer } from "@/test/msw";
import geminiProxyRoutes from "./gemini";

const server = useMswServer();
const VERTEX_URL =
  "https://us-central1-aiplatform.googleapis.com/v1beta1/projects/vertex-test-project/locations/us-central1/publishers/google/models/:method";
const GEMINI_API = "https://gemini-api.test";

describe("Gemini pass-through on Vertex AI", () => {
  setupTestCacheManager();
  const original = {
    vertexAi: { ...config.llm.gemini.vertexAi },
    baseUrl: config.llm.gemini.baseUrl,
  };

  beforeEach(async () => {
    await ModelModel.create({
      externalId: "gemini/gemini-2.5-pro",
      provider: "gemini",
      modelId: "gemini-2.5-pro",
      inputModalities: ["text"],
      outputModalities: ["text"],
    });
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

  test("refuses other Gemini API methods instead of forwarding them without a credential", async ({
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
        url: "/v1/gemini/v1beta/models/gemini-2.5-pro:embedContent",
        headers: {
          "content-type": "application/json",
          "x-goog-api-key": credential,
        },
        payload: { content: { parts: [{ text: "refund" }] } },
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
