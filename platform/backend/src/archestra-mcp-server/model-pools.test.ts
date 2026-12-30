import {
  ARCHESTRA_MCP_SERVER_NAME,
  MCP_SERVER_TOOL_NAME_SEPARATOR,
} from "@archestra/shared";
import { LlmProviderApiKeyModelLinkModel, ModelModel } from "@/models";
import ModelPoolModel from "@/models/model-pool";
import { beforeEach, describe, expect, test } from "@/test";
import { type ArchestraContext, executeArchestraTool } from ".";

const toolName = (shortName: string) =>
  `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}${shortName}`;

const text = (result: { content: unknown[] }) =>
  (result.content[0] as { text: string }).text;

describe("model pool tools", () => {
  let organizationId: string;
  let adminContext: ArchestraContext;
  let memberContext: ArchestraContext;
  let memberUserId: string;

  beforeEach(async ({ makeAgent, makeUser, makeOrganization, makeMember }) => {
    const org = await makeOrganization();
    organizationId = org.id;
    const admin = await makeUser();
    const member = await makeUser();
    memberUserId = member.id;
    await makeMember(admin.id, org.id, { role: "admin" });
    await makeMember(member.id, org.id, { role: "member" });
    const agent = await makeAgent({ organizationId: org.id });
    const base = {
      agent: { id: agent.id, name: agent.name },
      organizationId: org.id,
    };
    adminContext = { ...base, userId: admin.id };
    memberContext = { ...base, userId: member.id };
  });

  const call = (
    tool: string,
    args: Record<string, unknown>,
    context: ArchestraContext = adminContext,
  ) => executeArchestraTool(toolName(tool), args, context);

  test("an admin creates, lists, replaces and deletes a pool", async ({
    makeLlmProviderApiKey,
  }) => {
    const first = await makeLlmProviderApiKey(organizationId, null, {
      provider: "zhipuai",
    });
    const second = await makeLlmProviderApiKey(organizationId, null, {
      provider: "bedrock",
    });

    const created = await call("create_model_pool", {
      name: "glm-5",
      members: [{ providerApiKeyId: first.id, modelId: "glm-5" }],
    });
    expect(created.isError, text(created)).toBe(false);
    const id = (created.structuredContent as { id: string }).id;

    const listed = await call("list_model_pools", {});
    expect(listed.structuredContent).toMatchObject({
      pools: [{ id, name: "glm-5" }],
    });

    const updated = await call("update_model_pool", {
      id,
      name: "glm-5",
      members: [
        { providerApiKeyId: second.id, modelId: "zai.glm-5", priority: 2 },
      ],
    });
    expect(updated.structuredContent).toMatchObject({
      members: [{ providerApiKeyId: second.id, priority: 2 }],
    });

    expect((await call("delete_model_pool", { id })).isError).toBe(false);
    expect(await ModelPoolModel.list(organizationId)).toEqual([]);
  });

  test("a reserved name, a second pool of one name and another user's personal key are refused", async ({
    makeLlmProviderApiKey,
  }) => {
    const shared = await makeLlmProviderApiKey(organizationId, null, {
      provider: "zhipuai",
    });
    const someoneElses = await makeLlmProviderApiKey(organizationId, null, {
      provider: "zhipuai",
      userId: memberUserId,
    });
    const members = [{ providerApiKeyId: shared.id, modelId: "glm-5" }];
    await call("create_model_pool", { name: "glm-5", members });

    const reserved = await call("create_model_pool", {
      name: "auto:fast",
      members,
    });
    const duplicate = await call("create_model_pool", {
      name: "glm-5",
      members,
    });
    const foreignKey = await call("create_model_pool", {
      name: "other",
      members: [{ providerApiKeyId: someoneElses.id, modelId: "glm-5" }],
    });

    expect(text(reserved)).toContain("reserved for auto routers");
    expect(text(duplicate)).toContain("already exists");
    expect(text(foreignKey)).toContain("belongs to another user");
    expect(await ModelPoolModel.list(organizationId)).toHaveLength(1);
  });

  test("a member reads pools and changes none", async () => {
    expect((await call("list_model_pools", {}, memberContext)).isError).toBe(
      false,
    );
    for (const [tool, args] of [
      ["create_model_pool", { name: "p", members: [] }],
      ["delete_model_pool", { id: crypto.randomUUID() }],
    ] as const) {
      expect((await call(tool, args, memberContext)).isError, tool).toBe(true);
    }
  });

  test("refuses a member whose Azure key lists other deployments, and keeps one a pool already has", async ({
    makeLlmProviderApiKey,
  }) => {
    const key = await makeLlmProviderApiKey(organizationId, null, {
      provider: "azure",
      baseUrl: "https://lab-resource.openai.azure.com/openai",
      name: "azure-lab",
    });
    const live = await ModelModel.upsert({
      externalId: "azure/gpt-live",
      provider: "azure",
      modelId: "gpt-live",
      inputModalities: ["text"],
      outputModalities: ["text"],
      lastSyncedAt: new Date(),
    });
    await LlmProviderApiKeyModelLinkModel.linkModelsToApiKey(key.id, [live.id]);

    const refused = await call("create_model_pool", {
      name: "gpt-ha",
      members: [{ providerApiKeyId: key.id, modelId: "gpt-retired" }],
    });
    expect(refused.isError).toBe(true);
    expect(text(refused)).toContain(
      'Provider key "azure-lab" has no model named "gpt-retired"',
    );
    expect(await ModelPoolModel.list(organizationId)).toEqual([]);

    const pool = await ModelPoolModel.create({
      organizationId,
      input: {
        name: "gpt-ha",
        members: [
          {
            providerApiKeyId: key.id,
            modelId: "gpt-retired",
            priority: 1,
            weight: 1,
            enabled: true,
          },
        ],
      },
    });
    const updated = await call("update_model_pool", {
      id: pool.id,
      name: "gpt-ha",
      members: [
        { providerApiKeyId: key.id, modelId: "gpt-retired" },
        { providerApiKeyId: key.id, modelId: "gpt-live", priority: 2 },
      ],
    });
    expect(updated.isError, text(updated)).toBe(false);
    expect(updated.structuredContent).toMatchObject({
      members: [
        { modelId: "gpt-retired", notListed: true },
        { modelId: "gpt-live", notListed: false },
      ],
    });
    expect(
      (await call("list_model_pools", {})).structuredContent,
    ).toMatchObject({
      pools: [
        {
          members: [
            { modelId: "gpt-retired", notListed: true },
            { modelId: "gpt-live", notListed: false },
          ],
        },
      ],
    });
  });

  test("a pool that does not exist reads as not found", async () => {
    const result = await call("delete_model_pool", { id: crypto.randomUUID() });

    expect(text(result)).toContain("Model pool not found");
  });
});
