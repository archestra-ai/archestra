import { hasArchestraTokenPrefix } from "@archestra/shared";
import { afterEach, beforeEach } from "vitest";
import {
  createFastifyInstance,
  type FastifyInstanceWithZod,
} from "@/fastify-instance";
import { SecretModel, VirtualApiKeyModel } from "@/models";
import { describe, expect, test } from "@/test";
import { setupTestCacheManager } from "@/test/cache-manager";
import type { Agent } from "@/types";
import deepseekProxyRoutes from "./routes/deepseek";
import groqProxyRoutes from "./routes/groq";
import openAiProxyRoutes from "./routes/openai";

/**
 * A virtual key can outlive the secret of the provider key it stands for. The
 * caller is then authenticated, but there is no key to send upstream.
 */
describe("LLM proxy with a virtual key whose provider key has no secret left", () => {
  setupTestCacheManager();

  let app: FastifyInstanceWithZod;
  let proxy: Agent;

  beforeEach(async () => {
    app = createFastifyInstance();
    await app.register(deepseekProxyRoutes);
    await app.register(groqProxyRoutes);
    await app.register(openAiProxyRoutes);
  });

  afterEach(async () => {
    await app.close();
  });

  test.for([
    // Handed the missing key to the SDK.
    { provider: "deepseek", label: "DeepSeek" },
    { provider: "openai", label: "OpenAI" },
    // Refused it, but with an error that carried no status.
    { provider: "groq", label: "Groq" },
  ] as const)(
    "$provider answers 401 and names the provider",
    async (
      { provider, label },
      { makeAgent, makeSecret, makeLlmProviderApiKey },
    ) => {
      proxy = await makeAgent({ agentType: "llm_proxy" });
      const secret = await makeSecret({ secret: { apiKey: "sk-test" } });
      const providerKey = await makeLlmProviderApiKey(
        proxy.organizationId,
        secret.id,
        { provider },
      );
      const { value: virtualKey } = await VirtualApiKeyModel.create({
        name: "outlives-its-secret",
        providerApiKeys: [{ provider, providerApiKeyId: providerKey.id }],
      });
      expect(hasArchestraTokenPrefix(virtualKey)).toBe(true);
      await SecretModel.delete(secret.id);

      const response = await app.inject({
        method: "POST",
        url: `/v1/${provider}/${proxy.id}/chat/completions`,
        headers: { authorization: `Bearer ${virtualKey}` },
        payload: {
          model: "test-model",
          messages: [{ role: "user", content: "hello" }],
        },
      });

      expect(response.statusCode, response.body).toBe(401);
      expect(response.json().error).toMatchObject({
        message: `API key required for ${label}`,
        type: "api_authentication_error",
      });
    },
  );
});
