import {
  ARCHESTRA_MCP_SERVER_NAME,
  MCP_SERVER_TOOL_NAME_SEPARATOR,
} from "@archestra/shared";
import ModelModel from "@/models/model";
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

const discoveredModel = async (modelId: string) => {
  const model = await ModelModel.ensureModelExists(modelId, "openai");
  if (!model) throw new Error("Expected a newly discovered model");
  return model;
};

describe("LLM model tools", () => {
  let adminContext: ArchestraContext;
  let memberContext: ArchestraContext;

  beforeEach(async ({ makeAgent, makeUser, makeOrganization, makeMember }) => {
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
  });

  test("an admin sets a model's custom context length", async () => {
    const model = await discoveredModel("tool-test-context");

    const result = await call(
      "update_llm_model",
      { id: model.id, changes: { customContextLength: 32000 } },
      adminContext,
    );

    expect(result.isError).toBe(false);
    expect(await ModelModel.findById(model.id)).toMatchObject({
      customContextLength: 32000,
    });
  });

  test("an admin removes an unconfigured model a request discovered", async () => {
    const model = await discoveredModel("tool-test-bogus");

    const result = await call(
      "delete_llm_model",
      { id: model.id },
      adminContext,
    );

    expect(result.structuredContent).toEqual({ success: true, id: model.id });
    expect(await ModelModel.findById(model.id)).toBeNull();
  });

  test("a member can neither change nor remove a model", async () => {
    const model = await discoveredModel("tool-test-protected");

    for (const [tool, args] of [
      ["update_llm_model", { id: model.id, changes: { ignored: true } }],
      ["delete_llm_model", { id: model.id }],
    ] as const) {
      expect((await call(tool, args, memberContext)).isError, tool).toBe(true);
    }
    expect(await ModelModel.findById(model.id)).toMatchObject({
      ignored: false,
    });
  });
});
