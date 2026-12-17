/**
 * The policy check's answer for a pull request that changes a named
 * environment's own policy file on a server's branch: a server's editor may
 * connect bundled batteries for the servers they may edit there, and
 * nothing else.
 */
import config from "@/config";
import EnvironmentModel from "@/models/environment";
import InternalMcpCatalogModel from "@/models/internal-mcp-catalog";
import OpenAppaEnvironmentCredentialBindingModel from "@/models/openappa-environment-credential-binding";
import RuntimeCredentialConnectionModel from "@/models/runtime-credential-connection";
import RuntimeCredentialDefinitionModel from "@/models/runtime-credential-definition";
import ToolModel from "@/models/tool";
import { catalogToolPrefixes } from "@/openappa/batteries";
import { afterEach, describe, expect, test } from "@/test";
import { connectionChangeBy } from "./openappa-github-sync";

const BEFORE = "[policy]\nversion = 2\n";
const connected = (server: string) =>
  `include = ["batteries/github/appa.toml"]\n${BEFORE}\n[aliases.mcp]\ngithub = ["${server}"]\n`;

describe("a server editor's change of the batteries an environment connects", () => {
  const openappa = { ...config.openappa };
  afterEach(() => {
    config.openappa = { ...openappa };
  });

  test("is allowed for the servers they may edit, refused for any other server or a credential they may not use, and left to the environment's policy editors when it changes anything else", async ({
    makeOrganization,
    makeUser,
    makeMember,
  }) => {
    config.openappa.enabled = true;
    const organizationId = (await makeOrganization()).id;
    const admin = await makeUser();
    await makeMember(admin.id, organizationId, { role: "admin" });
    const editor = await makeUser();
    await makeMember(editor.id, organizationId, { role: "member" });
    const launch = await EnvironmentModel.create({
      organizationId,
      name: "Launch",
    });
    const server = async (name: string, editable: boolean) => {
      const catalog = await InternalMcpCatalogModel.create(
        {
          name,
          serverType: "remote",
          serverUrl: `https://${name}.example.com/mcp`,
          scope: "org",
          environmentId: launch.id,
        },
        {
          organizationId,
          initialPermissionGrants: [
            {
              subject: { type: "user", id: editor.id },
              actions: editable ? ["read", "use", "update"] : ["read", "use"],
            },
          ],
        },
      );
      await ToolModel.createToolIfNotExists({
        name: `${name}__get_me`,
        description: "tool",
        parameters: {},
        catalogId: catalog.id,
      });
    };
    await server("acme_github", true);
    await server("ledger_github", false);
    const prefixes = await catalogToolPrefixes(organizationId);
    const check = (after: string, userId = editor.id, before = BEFORE) =>
      connectionChangeBy({
        organizationId,
        userId,
        key: launch.id,
        before,
        after,
        prefixes,
      });

    // Connecting it for their own server, and taking it off again.
    expect(await check(connected("acme_github"))).toEqual({ kind: "allowed" });
    expect(await check(BEFORE, editor.id, connected("acme_github"))).toEqual({
      kind: "allowed",
    });
    // A server they may not edit.
    expect(await check(connected("ledger_github"))).toMatchObject({
      kind: "refused",
      reason: expect.stringContaining("edit access"),
    });
    // Anything else in the file is the environment's policy editors' to change.
    expect(
      await check(
        `${connected("acme_github")}\n[[policy.tool]]\nname = "acme_github__get_me"\ndelta = {}\n`,
      ),
    ).toEqual({ kind: "other" });
    expect(await check(`${BEFORE}# a note\n`)).toEqual({ kind: "other" });
    // A name no server of the environment carries.
    expect(await check(connected("nobody"))).toEqual({ kind: "other" });

    // A credential already saved for the environment would be read by the
    // battery they connect: that takes use access to it.
    await RuntimeCredentialDefinitionModel.create({
      organizationId,
      createdBy: admin.id,
      definition: {
        key: "launch-token",
        name: "launch-token",
        kind: "secret",
        description: "",
        icon: null,
        allowPersonal: false,
        allowOrganization: true,
      },
    });
    await RuntimeCredentialConnectionModel.upsert({
      organizationId,
      scope: "organization",
      userId: null,
      credentialId: "launch-token",
      value: "launch-token-value",
    });
    await OpenAppaEnvironmentCredentialBindingModel.upsert({
      organizationId,
      environmentRef: launch.id,
      variable: "APPA_PROVIDER_GITHUB_TOKEN",
      credentialKey: "launch-token",
      updatedBy: admin.id,
    });
    expect(await check(connected("acme_github"))).toMatchObject({
      kind: "refused",
      reason: expect.stringContaining("launch-token"),
    });
    // Taking the battery off hands nothing over.
    expect(await check(BEFORE, editor.id, connected("acme_github"))).toEqual({
      kind: "allowed",
    });
  });
});
