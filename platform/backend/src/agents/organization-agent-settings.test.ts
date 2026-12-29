import { resolveRunLlmSelection } from "@/agents/a2a/llm-selection";
import {
  LlmProviderApiKeyModelLinkModel,
  ModelModel,
  ModelPoolModel,
  OrganizationModel,
} from "@/models";
import { resolveOrganizationDefaultModelPool } from "@/services/chat-model-pools";
import { describe, expect, test } from "@/test";
import { autoRouterId, configureAutoRouting } from "@/test/auto-routing";
import { resolveAgentLlmOrDefault } from "@/utils/llm-resolution";
import { updateAgentSettings } from "./organization-agent-settings";

const poolTest = test.extend<{
  pooled: {
    organizationId: string;
    userId: string;
    poolId: string;
    keyId: string;
    modelId: string;
  };
}>({
  pooled: async (
    {
      makeOrganization,
      makeUser,
      makeMember,
      makeSecret,
      makeLlmProviderApiKey,
    },
    use,
  ) => {
    const org = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, org.id, { role: "admin" });
    const secret = await makeSecret({ secret: { apiKey: "sk-test" } });
    const key = await makeLlmProviderApiKey(org.id, secret.id, {
      provider: "zhipuai",
    });
    const pool = await ModelPoolModel.create({
      organizationId: org.id,
      input: {
        name: "glm-5",
        members: [
          {
            providerApiKeyId: key.id,
            modelId: "glm-5",
            priority: 1,
            weight: 1,
            enabled: true,
          },
        ],
      },
    });
    await ModelModel.ensureModelExists("glm-5", "zhipuai");
    const model = await ModelModel.findByProviderAndModelId("zhipuai", "glm-5");
    if (model)
      await LlmProviderApiKeyModelLinkModel.linkModelsToApiKey(key.id, [
        model.id,
      ]);
    await use({
      organizationId: org.id,
      userId: user.id,
      poolId: pool.id,
      keyId: key.id,
      modelId: model?.id ?? "",
    });
  },
});

describe("updateAgentSettings with a model pool", () => {
  poolTest(
    "stores the pool with one of its members, and a key pick leaves it",
    async ({ pooled }) => {
      const { organizationId, userId, poolId } = pooled;
      await configureAutoRouting(organizationId);
      const routerId = await autoRouterId(organizationId);
      await OrganizationModel.patch(organizationId, {
        defaultAutoRouterId: routerId,
      });

      const saved = await updateAgentSettings({
        organizationId,
        userId,
        body: { defaultModelPoolId: poolId },
      });

      expect(saved).toMatchObject({
        defaultModelPoolId: poolId,
        defaultModelId: pooled.modelId,
        defaultLlmApiKeyId: pooled.keyId,
        // A pool replaces the auto router.
        defaultAutoRouterId: null,
      });

      const keyed = await updateAgentSettings({
        organizationId,
        userId,
        body: {
          defaultModelId: pooled.modelId,
          defaultLlmApiKeyId: pooled.keyId,
        },
      });
      expect(keyed.defaultModelPoolId).toBeNull();
    },
  );

  poolTest("an auto router leaves the pool", async ({ pooled }) => {
    const { organizationId, userId, poolId } = pooled;
    await updateAgentSettings({
      organizationId,
      userId,
      body: { defaultModelPoolId: poolId },
    });
    await configureAutoRouting(organizationId);
    const routerId = await autoRouterId(organizationId);

    const routed = await updateAgentSettings({
      organizationId,
      userId,
      body: { defaultAutoRouterId: routerId },
    });

    expect(routed).toMatchObject({
      defaultAutoRouterId: routerId,
      defaultModelPoolId: null,
    });
  });

  poolTest(
    "refuses a pool from another organization",
    async ({ pooled, makeOrganization }) => {
      const other = await makeOrganization();
      await expect(
        updateAgentSettings({
          organizationId: other.id,
          userId: pooled.userId,
          body: { defaultModelPoolId: pooled.poolId },
        }),
      ).rejects.toMatchObject({ statusCode: 404 });
    },
  );
});

describe("calls on an organization default pool", () => {
  poolTest(
    "built-in work, runs and new chats on the default name the pool",
    async ({ pooled }) => {
      const { organizationId, userId, poolId } = pooled;
      await updateAgentSettings({
        organizationId,
        userId,
        body: { defaultModelPoolId: poolId },
      });

      // Built-in work with no model of its own falls back to the default.
      const builtIn = await resolveAgentLlmOrDefault({
        agent: null,
        organizationId,
        userId,
      });
      expect(builtIn).toMatchObject({
        provider: "zhipuai",
        modelName: "glm-5",
        modelPoolId: poolId,
      });

      // An agent on the default runs on the pool.
      const run = await resolveRunLlmSelection({
        agent: {
          llmApiKeyId: null,
          modelId: null,
          autoRouterId: null,
          modelPoolId: null,
          runtime: null,
        },
        organizationId,
        userId,
      });
      expect(run).toMatchObject({
        modelId: pooled.modelId,
        chatApiKeyId: pooled.keyId,
        modelPoolId: poolId,
      });

      // An Agent Runtime agent runs one model from its pod: never the pool.
      const runtimeRun = await resolveRunLlmSelection({
        agent: {
          llmApiKeyId: null,
          modelId: null,
          autoRouterId: null,
          modelPoolId: null,
          runtime: { image: "runtime" },
        },
        organizationId,
        userId,
      });
      expect(runtimeRun.modelPoolId).toBeUndefined();
    },
  );

  poolTest(
    "a member who may use none of its members runs on the plain default",
    async ({ pooled, makeUser, makeMember }) => {
      const { organizationId, poolId } = pooled;
      await OrganizationModel.patch(organizationId, {
        defaultModelPoolId: poolId,
      });
      await ModelPoolModel.update({
        organizationId,
        id: poolId,
        input: {
          name: "glm-5",
          members: [
            {
              providerApiKeyId: pooled.keyId,
              modelId: "glm-5",
              priority: 1,
              weight: 1,
              enabled: false,
            },
          ],
        },
      });
      const member = await makeUser();
      await makeMember(member.id, organizationId);

      expect(
        await resolveOrganizationDefaultModelPool({
          organizationId,
          userId: member.id,
        }),
      ).toBeNull();
    },
  );

  poolTest(
    "a built-in agent set to a pool names it, so its calls fail over",
    async ({ pooled }) => {
      const selection = await resolveAgentLlmOrDefault({
        agent: {
          llmApiKeyId: pooled.keyId,
          modelId: pooled.modelId,
          modelPoolId: pooled.poolId,
        },
        organizationId: pooled.organizationId,
        userId: pooled.userId,
      });

      expect(selection).toMatchObject({
        provider: "zhipuai",
        modelName: "glm-5",
        chatApiKeyId: pooled.keyId,
        modelPoolId: pooled.poolId,
      });
    },
  );
});
