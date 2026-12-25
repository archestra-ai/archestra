import {
  ARCHESTRA_MCP_SERVER_NAME,
  MCP_SERVER_TOOL_NAME_SEPARATOR,
} from "@archestra/shared";
import ManagedOauthClientModel from "@/models/managed-oauth-client";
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

describe("OAuth client tools", () => {
  let organizationId: string;
  let authorContext: ArchestraContext;
  let otherContext: ArchestraContext;
  let clientId: string;
  let clientSecret: string;

  beforeEach(async ({ makeAgent, makeUser, makeOrganization, makeMember }) => {
    const org = await makeOrganization();
    organizationId = org.id;
    const author = await makeUser();
    const other = await makeUser();
    await makeMember(author.id, org.id, { role: "member" });
    await makeMember(other.id, org.id, { role: "member" });
    const agent = await makeAgent({ organizationId: org.id });
    const base = {
      agent: { id: agent.id, name: agent.name },
      organizationId: org.id,
    };
    authorContext = { ...base, userId: author.id };
    otherContext = { ...base, userId: other.id };
    const created = await ManagedOauthClientModel.create({
      organizationId,
      authorId: author.id,
      name: "support bot",
      scopes: ["mcp"],
      grantType: "authorization_code",
      redirectUris: ["https://app.example.com/callback"],
    });
    clientId = created.oauthClient.id;
    clientSecret = created.clientSecret ?? "";
  });

  test("the author lists, reads, renames and deletes their client, and its secret never appears", async () => {
    const listed = await call("list_oauth_clients", {}, authorContext);
    const read = await call(
      "get_oauth_client",
      { id: clientId },
      authorContext,
    );
    expect(listed.structuredContent).toMatchObject({
      clients: [{ id: clientId, name: "support bot" }],
    });
    for (const result of [listed, read]) {
      if (clientSecret) {
        expect(JSON.stringify(result)).not.toContain(clientSecret);
      }
      expect(JSON.stringify(result)).not.toContain("clientSecret");
    }

    const renamed = await call(
      "update_oauth_client",
      {
        id: clientId,
        client: {
          name: "support assistant",
          scopes: ["mcp"],
          grantType: "authorization_code",
          redirectUris: ["https://app.example.com/callback"],
        },
      },
      authorContext,
    );
    expect(renamed.isError, JSON.stringify(renamed.content)).toBe(false);
    expect(renamed.structuredContent).toMatchObject({
      name: "support assistant",
    });

    expect(
      (await call("delete_oauth_client", { id: clientId }, authorContext))
        .structuredContent,
    ).toEqual({ success: true, id: clientId });
    expect(
      await ManagedOauthClientModel.findById({ id: clientId, organizationId }),
    ).toBeFalsy();
  });

  test("another member can neither read, change nor delete it", async () => {
    for (const [tool, args] of [
      ["get_oauth_client", { id: clientId }],
      [
        "update_oauth_client",
        {
          id: clientId,
          client: {
            name: "taken",
            scopes: ["mcp"],
            grantType: "authorization_code",
          },
        },
      ],
      ["delete_oauth_client", { id: clientId }],
    ] as const) {
      expect((await call(tool, args, otherContext)).isError, tool).toBe(true);
    }
    expect(
      await ManagedOauthClientModel.findById({ id: clientId, organizationId }),
    ).toMatchObject({ name: "support bot" });
  });
});
