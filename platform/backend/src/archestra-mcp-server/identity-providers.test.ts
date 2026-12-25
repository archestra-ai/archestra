import {
  ARCHESTRA_MCP_SERVER_NAME,
  MCP_SERVER_TOOL_NAME_SEPARATOR,
} from "@archestra/shared";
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

describe("identity provider tools", () => {
  let organizationId: string;
  let adminContext: ArchestraContext;
  let memberContext: ArchestraContext;

  beforeEach(async ({ makeAgent, makeUser, makeOrganization, makeMember }) => {
    const org = await makeOrganization();
    organizationId = org.id;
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

  test("an admin reads providers with their client secret removed", async ({
    makeIdentityProvider,
  }) => {
    const provider = await makeIdentityProvider(organizationId, {
      oidcConfig: {
        clientId: "archestra-client",
        clientSecret: "do-not-leak-this",
      },
    });

    const listed = await call("list_identity_providers", {}, adminContext);
    const read = await call(
      "get_identity_provider",
      { id: provider.id },
      adminContext,
    );

    expect(listed.structuredContent).toMatchObject({
      providers: [{ id: provider.id }],
    });
    expect(read.structuredContent).toMatchObject({
      id: provider.id,
      oidcConfig: { clientId: "archestra-client" },
      configuredSecretPaths: expect.arrayContaining([
        expect.stringContaining("clientSecret"),
      ]),
    });
    for (const result of [listed, read]) {
      expect(JSON.stringify(result)).not.toContain("do-not-leak-this");
    }
  });

  test("a provider of another organization reads as not found", async ({
    makeIdentityProvider,
    makeOrganization,
  }) => {
    const foreign = await makeIdentityProvider((await makeOrganization()).id);

    const result = await call(
      "get_identity_provider",
      { id: foreign.id },
      adminContext,
    );

    expect(result.isError).toBe(true);
  });

  test("a member without identityProvider:read is refused", async () => {
    const result = await call("list_identity_providers", {}, memberContext);

    expect(result.isError).toBe(true);
  });
});
