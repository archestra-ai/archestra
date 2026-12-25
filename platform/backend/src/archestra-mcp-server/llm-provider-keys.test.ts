import {
  ARCHESTRA_MCP_SERVER_NAME,
  MCP_SERVER_TOOL_NAME_SEPARATOR,
} from "@archestra/shared";
import LlmProviderApiKeyModel from "@/models/llm-provider-api-key";
import { beforeEach, describe, expect, test } from "@/test";
import { type ArchestraContext, executeArchestraTool } from ".";

const call = (
  tool: string,
  args: Record<string, unknown>,
  context: ArchestraContext,
) =>
  executeArchestraTool(
    `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}${tool}`,
    args,
    context,
  );

describe("LLM provider key tools", () => {
  let adminContext: ArchestraContext;
  let memberContext: ArchestraContext;
  let keyId: string;

  beforeEach(
    async ({
      makeAgent,
      makeUser,
      makeOrganization,
      makeMember,
      makeSecret,
      makeLlmProviderApiKey,
    }) => {
      const org = await makeOrganization();
      const admin = await makeUser();
      const member = await makeUser();
      await makeMember(admin.id, org.id, { role: "admin" });
      await makeMember(member.id, org.id, { role: "member" });
      const agent = await makeAgent({ organizationId: org.id });
      const base = {
        agent: { id: agent.id, name: agent.name },
        organizationId: org.id,
      };
      adminContext = { ...base, userId: admin.id };
      memberContext = { ...base, userId: member.id };
      const secret = await makeSecret({ secret: { apiKey: "sk-tool-test" } });
      keyId = (
        await makeLlmProviderApiKey(org.id, secret.id, {
          provider: "openai",
          name: "Shared OpenAI",
        })
      ).id;
    },
  );

  test("an admin lists, reads, renames and deletes a key, and no secret appears", async () => {
    const listed = await call("list_llm_provider_keys", {}, adminContext);
    const read = await call(
      "get_llm_provider_key",
      { id: keyId },
      adminContext,
    );
    for (const result of [listed, read]) {
      expect(result.isError).toBe(false);
      expect(JSON.stringify(result)).not.toContain("sk-tool-test");
      expect(JSON.stringify(result)).not.toContain("secretId");
    }
    expect(read.structuredContent).toMatchObject({
      id: keyId,
      name: "Shared OpenAI",
    });

    const renamed = await call(
      "update_llm_provider_key",
      { id: keyId, name: "Team OpenAI" },
      adminContext,
    );
    expect(renamed.structuredContent).toMatchObject({ name: "Team OpenAI" });

    expect(
      (await call("delete_llm_provider_key", { id: keyId }, adminContext))
        .structuredContent,
    ).toEqual({ success: true, id: keyId });
    expect(await LlmProviderApiKeyModel.findById(keyId)).toBeFalsy();
  });

  test("a member can neither rename nor delete an organization key", async () => {
    for (const [tool, args] of [
      ["update_llm_provider_key", { id: keyId, name: "Mine now" }],
      ["delete_llm_provider_key", { id: keyId }],
    ] as const) {
      expect((await call(tool, args, memberContext)).isError, tool).toBe(true);
    }
    expect(await LlmProviderApiKeyModel.findById(keyId)).toMatchObject({
      name: "Shared OpenAI",
    });
  });

  test("a key of another organization reads as not found", async ({
    makeOrganization,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const foreignOrg = await makeOrganization();
    const secret = await makeSecret({ secret: { apiKey: "sk-foreign" } });
    const foreign = await makeLlmProviderApiKey(foreignOrg.id, secret.id, {
      provider: "openai",
    });

    const result = await call(
      "get_llm_provider_key",
      { id: foreign.id },
      adminContext,
    );

    expect(result.isError).toBe(true);
  });
});
