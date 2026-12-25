import {
  ARCHESTRA_MCP_SERVER_NAME,
  MCP_SERVER_TOOL_NAME_SEPARATOR,
} from "@archestra/shared";
import VirtualApiKeyModel from "@/models/virtual-api-key";
import { readVirtualKeyValue } from "@/services/connection-setup";
import { beforeEach, describe, expect, test } from "@/test";
import { type ArchestraContext, executeArchestraTool } from ".";

const toolName = (shortName: string) =>
  `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}${shortName}`;

const text = (result: { content: unknown[] }) =>
  (result.content[0] as { text: string }).text;

describe("virtual key tools", () => {
  let adminContext: ArchestraContext;
  let memberContext: ArchestraContext;
  let providerKey: { id: string; provider: string };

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
      const secret = await makeSecret({ secret: { apiKey: "sk-test" } });
      providerKey = await makeLlmProviderApiKey(org.id, secret.id, {
        provider: "openai",
      });
    },
  );

  const call = (
    tool: string,
    args: Record<string, unknown>,
    context: ArchestraContext = adminContext,
  ) => executeArchestraTool(toolName(tool), args, context);

  test("an admin creates, reads, changes and deletes a key, and its value never appears", async () => {
    const created = await call("create_virtual_key", {
      name: "CI",
      providerApiKeys: [
        { provider: providerKey.provider, providerApiKeyId: providerKey.id },
      ],
    });
    expect(created.isError, text(created)).toBe(false);
    const id = (created.structuredContent as { id: string }).id;
    const value = await readVirtualKeyValue(id);
    expect(value).toBeTruthy();

    const read = await call("get_virtual_key", { id });
    const listed = await call("list_virtual_keys", {});
    for (const result of [created, read, listed]) {
      expect(JSON.stringify(result)).not.toContain(value as string);
      expect(JSON.stringify(result)).not.toContain("secretId");
    }
    expect(read.structuredContent).toMatchObject({
      id,
      name: "CI",
      providerApiKeys: [{ providerApiKeyId: providerKey.id }],
    });

    const updated = await call("update_virtual_key", {
      id,
      key: {
        name: "CI renamed",
        providerApiKeys: [
          { provider: providerKey.provider, providerApiKeyId: providerKey.id },
        ],
      },
    });
    expect(updated.structuredContent).toMatchObject({ name: "CI renamed" });

    expect((await call("delete_virtual_key", { id })).isError).toBe(false);
    expect(await VirtualApiKeyModel.findAccessContextById(id)).toBeNull();
  });

  test("a key that maps nothing is refused", async () => {
    const result = await call("create_virtual_key", { name: "Empty" });

    expect(result.isError).toBe(true);
  });

  test("a member sees no admin's key and can change none", async () => {
    const id = (
      (
        await call("create_virtual_key", {
          name: "Admin only",
          providerApiKeys: [
            {
              provider: providerKey.provider,
              providerApiKeyId: providerKey.id,
            },
          ],
        })
      ).structuredContent as { id: string }
    ).id;

    expect(
      (await call("list_virtual_keys", {}, memberContext)).structuredContent,
    ).toMatchObject({ keys: [] });
    for (const [tool, args] of [
      ["get_virtual_key", { id }],
      ["update_virtual_key", { id, key: { name: "Taken" } }],
      ["delete_virtual_key", { id }],
    ] as const) {
      expect((await call(tool, args, memberContext)).isError, tool).toBe(true);
    }
    expect(await VirtualApiKeyModel.findAccessContextById(id)).not.toBeNull();
  });
});
