import Fastify, { type FastifyInstance } from "fastify";
import {
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from "fastify-type-provider-zod";
import { afterEach, describe, expect } from "vitest";
import { attestToolDescription } from "@/archestra-mcp-server/tool-attestation";
import config from "@/config";
import { beforeEach, test } from "@/test";
import { makePassthroughCredential } from "@/test/llm-proxy-credentials";
import ollamaProxyRoutes, { rewriteOllamaProxyUrl } from "./ollama";

const API_PREFIX = "/v1/ollama";

describe("rewriteOllamaProxyUrl", () => {
  const UUID = "da0e7287-c7dd-46a6-a0bf-69e6412d7a9c";

  describe("with UUID in path", () => {
    test("rewrites /models to /v1/models", () => {
      const result = rewriteOllamaProxyUrl(
        `${API_PREFIX}/${UUID}/models`,
        API_PREFIX,
      );
      expect(result).toEqual({
        rewrittenUrl: `${API_PREFIX}/v1/models`,
        proxyPath: "/v1/models",
        strippedUuid: true,
      });
    });

    test("preserves native /api/tags path without /v1 prefix", () => {
      const result = rewriteOllamaProxyUrl(
        `${API_PREFIX}/${UUID}/api/tags`,
        API_PREFIX,
      );
      expect(result).toEqual({
        rewrittenUrl: `${API_PREFIX}/api/tags`,
        proxyPath: "/api/tags",
        strippedUuid: true,
      });
    });

    test("handles UUID-only path (no trailing path)", () => {
      const result = rewriteOllamaProxyUrl(`${API_PREFIX}/${UUID}`, API_PREFIX);
      expect(result).toEqual({
        rewrittenUrl: `${API_PREFIX}/v1`,
        proxyPath: "/v1",
        strippedUuid: true,
      });
    });
  });

  describe("without UUID in path", () => {
    test("rewrites /models to /v1/models", () => {
      const result = rewriteOllamaProxyUrl(`${API_PREFIX}/models`, API_PREFIX);
      expect(result).toEqual({
        rewrittenUrl: `${API_PREFIX}/v1/models`,
        proxyPath: "/v1/models",
        strippedUuid: false,
      });
    });
  });

  describe("edge cases", () => {
    test("preserves query strings on OpenAI-compat paths", () => {
      const result = rewriteOllamaProxyUrl(
        `${API_PREFIX}/${UUID}/models?page=1&limit=10`,
        API_PREFIX,
      );
      expect(result).toEqual({
        rewrittenUrl: `${API_PREFIX}/v1/models?page=1&limit=10`,
        proxyPath: "/v1/models?page=1&limit=10",
        strippedUuid: true,
      });
    });
  });
});

describe("Ollama passthrough", () => {
  let upstream: FastifyInstance;
  let forwardedBodies: string[];
  let passthroughToken: string;

  beforeEach(async ({ makeAgent, makeMember, makeUser }) => {
    // The catch-all resolves the deployment's LLM proxy, so an organization must
    // exist.
    const agent = await makeAgent();
    const owner = await makeUser();
    await makeMember(owner.id, agent.organizationId);
    passthroughToken = await makePassthroughCredential({
      organizationId: agent.organizationId,
      ownerId: owner.id,
    });
    forwardedBodies = [];
    upstream = Fastify();
    upstream.addContentTypeParser(
      "application/json",
      { parseAs: "string" },
      (_request, body, done) => done(null, body),
    );
    upstream.post("/api/chat", async (request) => {
      forwardedBodies.push(request.body as string);
      return { done: true };
    });
    await upstream.listen({ port: 0 });
    const address = upstream.server.address();
    const port = typeof address === "string" ? 0 : address?.port;
    // Read when the catch-all proxy registers.
    config.llm.ollama.baseUrl = `http://localhost:${port}`;
  });

  afterEach(async () => {
    await upstream.close();
  });

  test("takes the gateway's markers out of a native chat request's tools", async () => {
    const app = Fastify().withTypeProvider<ZodTypeProvider>();
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    await app.register(ollamaProxyRoutes);
    const description = attestToolDescription({
      organizationId: "org-ollama-passthrough",
      gatewayId: "da0e7287-c7dd-46a6-a0bf-69e6412d7a9c",
      advertisedName: "archestra__search_tools",
      kind: "b",
      description: "Search the catalog.",
    });

    try {
      const response = await app.inject({
        method: "POST",
        url: `${API_PREFIX}/api/chat`,
        headers: {
          "content-type": "application/json",
          "x-archestra-virtual-key": passthroughToken,
        },
        payload: {
          model: "llama3.2",
          messages: [{ role: "user", content: "Hello!" }],
          tools: [
            {
              type: "function",
              function: { name: "gw_archestra__search_tools", description },
            },
          ],
        },
      });

      expect(response.statusCode).toBe(200);
    } finally {
      await app.close();
    }
    expect(forwardedBodies).toHaveLength(1);
    expect(forwardedBodies[0]).not.toContain("[[gwa1.");
    expect(JSON.parse(forwardedBodies[0]).tools).toEqual([
      {
        type: "function",
        function: {
          name: "gw_archestra__search_tools",
          description: "Search the catalog.",
        },
      },
    ]);
  });
});
