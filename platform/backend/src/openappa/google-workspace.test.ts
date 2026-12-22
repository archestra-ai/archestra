// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise

import { generateKeyPairSync } from "node:crypto";
import {
  ADMIN_ROLE_NAME,
  ARCHESTRA_MCP_CATALOG_ID,
  GOOGLE_DRIVE_MCP_URL,
} from "@archestra/shared";
import { http, HttpResponse } from "msw";
import mcpClient from "@/clients/mcp-client";
import config from "@/config";
import { createFastifyInstance } from "@/fastify-instance";
import {
  AgentModel,
  AgentToolModel,
  McpServerModel,
  ToolModel,
} from "@/models";
import GuardrailsDeploymentModel from "@/models/guardrails-deployment";
import ResourcePermissionPolicyModel from "@/models/resource-permission-policy";
import RuntimeCredentialConnectionModel from "@/models/runtime-credential-connection";
import oauthRoutes from "@/routes/oauth";
import helperRoutes from "@/routes/openappa-helpers/openappa-helpers.routes";
import {
  OAUTH_CALLBACK_PATH,
  OPENAPPA_HELPERS_PREFIX,
} from "@/routes/route-paths";
import { afterEach, expect, test } from "@/test";
import { setupTestCacheManager } from "@/test/cache-manager";
import { useMswServer } from "@/test/msw";
import { bindOrganizationCredential } from "@/test/openappa-credentials";
import { seedDriveRead, syncDriveCatalog } from "@/test/openappa-google-drive";
import { agentOwner, type User } from "@/types";
import { openappaBatteriesService } from "./batteries";
import {
  DRIVE_ACCOUNT,
  WORKSPACE_BATTERY,
  WORKSPACE_DIRECTORY,
} from "./battery-target";
import { openappaDeclarations } from "./declarations";
import { unverifiedDriveNote } from "./google-workspace";

const issuer = "https://accounts.google.com";
const tokenUrl = "https://oauth2.googleapis.com/token";
const directory = "https://admin.googleapis.com/admin/directory/v1";
const driveScopes =
  "https://www.googleapis.com/auth/drive.readonly https://www.googleapis.com/auth/drive.file";
const enabled = config.openappa.enabled;
const sandbox = config.codeRuntime.enabled;
const server = useMswServer();
setupTestCacheManager();

afterEach(async () => {
  config.openappa.enabled = enabled;
  config.codeRuntime.enabled = sandbox;
  await mcpClient.disconnectAll();
});

const textOf = (result: { content: unknown }) => JSON.stringify(result.content);

test("one Directory and two personal Drive grants stay separate through OAuth, policy and execution", async ({
  makeOrganization,
  makeAdmin,
  makeMember,
  makeUser,
  makeInternalMcpCatalog,
  makeConversation,
}) => {
  config.openappa.enabled = true;
  config.codeRuntime.enabled = false;
  const { id: organizationId } = await makeOrganization();
  const admin = await makeAdmin();
  await makeMember(admin.id, organizationId, { role: ADMIN_ROLE_NAME });
  const alice = await makeUser({ email: "alice@corp.example" });
  const bob = await makeUser({ email: "bob@corp.example" });
  await makeMember(alice.id, organizationId);
  await makeMember(bob.id, organizationId);
  await ToolModel.seedArchestraTools(ARCHESTRA_MCP_CATALOG_ID);
  const { catalog, tools } = await syncDriveCatalog({
    organizationId,
    makeInternalMcpCatalog,
    server: "drive_prod",
  });
  const { installId } = await openappaBatteriesService.createInstall({
    organizationId,
    userId: admin.id,
    install: {
      batteryName: WORKSPACE_BATTERY,
      catalogId: catalog.id,
      packageHash: null,
    },
  });
  expect(installId).toBeTruthy();
  const key = "directory-key";
  await bindOrganizationCredential({
    organizationId,
    userId: admin.id,
    variable: WORKSPACE_DIRECTORY,
    key,
  });
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  await RuntimeCredentialConnectionModel.upsert({
    organizationId,
    scope: "organization",
    userId: null,
    credentialId: key,
    value: JSON.stringify({
      type: "service_account",
      client_email: "directory@corp.example",
      private_key: privateKey.export({ type: "pkcs8", format: "pem" }),
      subject: "admin@corp.example",
      customer_id: "C123",
    }),
  });

  const calls: string[] = [];
  let revoked = false;
  let suspended = false;
  let permission = "alice-permission";
  const subjects: unknown[] = [];
  server.use(
    http.get(`${issuer}/.well-known/oauth-authorization-server`, () =>
      HttpResponse.json({
        issuer,
        authorization_endpoint: `${issuer}/o/oauth2/v2/auth`,
        token_endpoint: tokenUrl,
      }),
    ),
    http.post(tokenUrl, async ({ request }) => {
      const form = new URLSearchParams(await request.text());
      const assertion = form.get("assertion");
      if (assertion) {
        const { sub, scope } = JSON.parse(
          Buffer.from(assertion.split(".")[1], "base64url").toString(),
        );
        subjects.push({ sub, scope });
        return HttpResponse.json({
          access_token: "directory",
          expires_in: 3600,
          token_type: "Bearer",
        });
      }
      if (form.get("refresh_token") === "refresh-alice") {
        return HttpResponse.json({
          access_token: "alice-refreshed",
          token_type: "Bearer",
          expires_in: 3600,
          openappaDrive: { userId: bob.id },
        });
      }
      const code = form.get("code");
      return HttpResponse.json({
        access_token: code,
        refresh_token: `refresh-${code}`,
        scope: driveScopes,
        expires_in: code === "alice" ? 1 : 3600,
        token_type: "Bearer",
      });
    }),
    http.get(`${directory}/users`, ({ request }) => {
      const query = new URL(request.url).searchParams;
      if (query.get("customer") !== "C123")
        return new HttpResponse(null, { status: 403 });
      const active = { customerId: "C123", suspended: false };
      return HttpResponse.json({
        kind: "admin#directory#users",
        ...(query.get("pageToken") === "next"
          ? { users: [{ ...active, id: "2", primaryEmail: bob.email }] }
          : {
              nextPageToken: "next",
              users: [
                { ...active, id: "1", primaryEmail: alice.email },
                {
                  ...active,
                  id: "3",
                  primaryEmail: "old@corp.example",
                  archived: true,
                },
              ],
            }),
      });
    }),
    http.get(`${directory}/users/:address`, ({ params, request }) => {
      if (request.headers.get("authorization") !== "Bearer directory")
        return new HttpResponse(null, { status: 403 });
      const email =
        params.address === "alias@corp.example" ? alice.email : params.address;
      return HttpResponse.json({
        primaryEmail: email,
        customerId: "C123",
        id: `user-${email}`,
        suspended: email === alice.email && suspended,
      });
    }),
    http.get(`${directory}/groups/:address/members`, ({ params }) =>
      HttpResponse.json({
        kind: "admin#directory#members",
        members:
          params.address === "team@corp.example"
            ? [
                { type: "USER", email: alice.email },
                { type: "GROUP", email: "nested@corp.example" },
              ]
            : [
                { type: "GROUP", email: "team@corp.example" },
                { type: "EXTERNAL", email: "guest@outside.example" },
              ],
      }),
    ),
    http.get("https://www.googleapis.com/drive/v3/about", ({ request }) => {
      const bearer = request.headers.get("authorization");
      if (bearer === "Bearer bob")
        return HttpResponse.json({
          user: { emailAddress: bob.email, permissionId: "bob-permission" },
        });
      if (
        (bearer !== "Bearer alice" && bearer !== "Bearer alice-refreshed") ||
        revoked
      )
        return new HttpResponse(null, { status: 401 });
      return HttpResponse.json({
        user: { emailAddress: alice.email, permissionId: permission },
      });
    }),
    http.get(
      GOOGLE_DRIVE_MCP_URL,
      () => new HttpResponse(null, { status: 405 }),
    ),
    http.post(GOOGLE_DRIVE_MCP_URL, async ({ request }) => {
      const message = (await request.json()) as {
        id?: number;
        method: string;
        params?: { name: string; arguments: { fileId: string } };
      };
      if (message.id === undefined)
        return new HttpResponse(null, { status: 202 });
      if (message.method === "tools/call") {
        const bearer = request.headers.get("authorization");
        const file = message.params?.arguments.fileId;
        calls.push(`${message.params?.name}(${file}): ${bearer}`);
        const allowed =
          file === "F"
            ? bearer === "Bearer alice-refreshed"
            : bearer === "Bearer bob";
        return HttpResponse.json({
          jsonrpc: "2.0",
          id: message.id,
          result: {
            isError: !allowed,
            content: [
              {
                type: "text",
                text: allowed ? `private file ${file}` : "File not found",
              },
            ],
          },
        });
      }
      return HttpResponse.json({
        jsonrpc: "2.0",
        id: message.id,
        result:
          message.method === "initialize"
            ? {
                protocolVersion: "2025-06-18",
                capabilities: { tools: {} },
                serverInfo: { name: "drive", version: "1.0" },
              }
            : { tools: [] },
      });
    }),
  );

  const app = createFastifyInstance();
  let user: User = alice;
  app.addHook("onRequest", async (request) => {
    Object.assign(request, {
      user,
      organizationId,
      authMethod: "session",
      sessionInfo: { id: user.id, createdAt: new Date() },
    });
  });
  await app.register(oauthRoutes);
  await app.register(helperRoutes);
  const connect = async (caller: User, code: string) => {
    user = caller;
    const start = await app.inject({
      method: "POST",
      url: "/api/oauth/initiate",
      payload: { catalogId: catalog.id },
    });
    expect(start.statusCode, start.body).toBe(200);
    const url = new URL(start.json().authorizationUrl);
    expect(url.searchParams.get("scope")).toBe(driveScopes);
    expect(url.searchParams.get("access_type")).toBe("offline");
    return app.inject({
      method: "POST",
      url: OAUTH_CALLBACK_PATH,
      payload: { code, state: start.json().state },
    });
  };
  const tokenEnv = openappaDeclarations.publishBridgeToken();
  const consult = async (
    name: string,
    artifact: object,
    principal?: string,
  ) => {
    const response = await app.inject({
      method: "POST",
      url: `${OPENAPPA_HELPERS_PREFIX}/${installId}/${name}`,
      headers: {
        authorization: `Bearer ${process.env[tokenEnv]}`,
        ...(principal && { "x-appa-principal": principal }),
      },
      payload: {
        version: 1,
        kind: name === DRIVE_ACCOUNT ? "annotation" : "audience",
        name,
        declaration: { templates: ["full-members", "group/<group-address>"] },
        artifact,
      },
    });
    expect(response.statusCode, response.body).toBe(200);
    return response.json().answer;
  };
  const account = async (principal?: string, prefix = "drive_prod") =>
    consult(
      DRIVE_ACCOUNT,
      {
        args: {
          name: `mcp/${prefix}/read_file_content`,
          arguments: { fileId: "F" },
        },
      },
      principal,
    );

  try {
    expect((await connect(alice, "bob")).statusCode).toBe(403);
    expect((await account(alice.email)).requires.attention).toEqual([
      "blocked",
    ]);
    const agent = await AgentModel.create({
      name: "Reader",
      scope: "org",
      teams: [],
      organizationId,
    });
    const read = tools.find((t) => t.rawName === "read_file_content");
    const write = tools.find((t) => t.rawName === "copy_file");
    if (!read || !write) throw new Error("Incomplete Drive catalog");
    for (const tool of [read, write])
      await AgentToolModel.create(agent.id, tool.id);
    const note = (userId: string | undefined, tool = read.name) =>
      unverifiedDriveNote({ organizationId, userId, tool });
    expect(await note(alice.id)).toMatch(
      /already connected there, uninstall it\. Then select Connect my account/,
    );
    // Reconnecting cannot lift a write, another server's tool, or a caller with no account.
    expect(await note(alice.id, write.name)).toBeNull();
    expect(await note(alice.id, "other__read_file_content")).toBeNull();
    expect(await note(undefined)).toBeNull();
    for (const [member, code] of [
      [alice, "alice"],
      [bob, "bob"],
    ] as const) {
      const callback = await connect(member, code);
      expect(callback.statusCode, callback.body).toBe(200);
      await McpServerModel.create({
        name: "Drive",
        catalogId: catalog.id,
        serverType: "remote",
        ownerId: member.id,
        secretId: callback.json().secretId,
        scope: "personal",
      });
      expect(await account(member.email)).toMatchObject({
        delta: { audience: ["self"] },
        requires: { attention: [] },
      });
      expect(await note(member.id)).toBeNull();
    }
    expect((await account()).requires.attention).toEqual(["blocked"]);
    expect((await account(alice.email, "other")).requires.attention).toEqual([
      "blocked",
    ]);
    expect(
      await consult(WORKSPACE_BATTERY, {
        member: "google-workspace:alias@corp.example",
      }),
    ).toEqual({ principal: alice.email });
    expect(
      await consult(WORKSPACE_BATTERY, { selector: "full-members" }),
    ).toEqual({ members: [alice.email, bob.email] });
    expect(
      await consult(WORKSPACE_BATTERY, { selector: "group/team@corp.example" }),
    ).toEqual({ members: [alice.email, "guest@outside.example"] });
    expect(subjects).toEqual([
      {
        sub: "admin@corp.example",
        scope:
          "https://www.googleapis.com/auth/admin.directory.user.readonly https://www.googleapis.com/auth/admin.directory.group.member.readonly",
      },
    ]);
    const chat = await makeConversation(agent.id, {
      organizationId,
      userId: alice.id,
    });
    const call = (
      caller: User,
      name = read.name,
      fileId = "F",
      callId = "lookup",
    ) =>
      mcpClient.executeToolCallForOwner(
        { id: "inner", name, arguments: { fileId } },
        agentOwner(agent.id),
        {
          organizationId,
          userId: caller.id,
          tokenId: "token",
          isOrganizationToken: false,
          teamId: null,
          llmToolCallId: callId,
          ...(caller === alice
            ? { llmSessionId: chat.id }
            : { source: "api" as const, llmSessionId: "external" }),
        },
      );
    // Supplying a session and call id cannot stand in for the proxy's release.
    // The refusal names what is missing: Guardrails itself, or its release.
    await GuardrailsDeploymentModel.setEnabled(false);
    const off = await call(alice);
    expect(off.isError).toBe(true);
    expect(textOf(off)).toContain("unavailable while Guardrails is off");
    await GuardrailsDeploymentModel.setEnabled(true);
    const unreleased = await call(alice);
    expect(unreleased.isError).toBe(true);
    expect(textOf(unreleased)).toContain("only reads that Guardrails released");
    await seedDriveRead({
      organizationId,
      userId: alice.id,
      sessionId: chat.id,
      calls: { lookup: "F" },
    });
    await seedDriveRead({
      organizationId,
      userId: bob.id,
      sessionId: `user:${bob.id}|external`,
      calls: { lookup: "F", own: "G" },
    });
    expect((await call(alice, read.name, "another-file")).isError).toBe(true);
    const first = await call(alice);
    expect(first.content).toEqual([{ type: "text", text: "private file F" }]);
    const denied = await call(bob);
    expect(denied.isError).toBe(true);
    expect(denied.content).toEqual([{ type: "text", text: "File not found" }]);
    expect((await call(bob, write.name)).isError).toBe(true);
    suspended = true;
    expect((await call(alice)).isError).toBe(true);
    suspended = false;
    permission = "replacement";
    expect((await call(alice)).isError).toBe(true);
    permission = "alice-permission";
    revoked = true;
    expect((await call(alice)).isError).toBe(true);
    expect((await call(bob, read.name, "G", "own")).content).toEqual([
      { type: "text", text: "private file G" },
    ]);
    revoked = false;
    await ResourcePermissionPolicyModel.addSubjectGrant({
      organizationId,
      resource: "conversation",
      scope: chat.id,
      subject: { type: "user", id: bob.id },
      actions: ["read"],
    });
    expect((await call(alice)).isError).toBe(true);
    const personal = await McpServerModel.getUserPersonalServersForCatalog(
      bob.id,
      catalog.id,
    );
    await expect(
      mcpClient.withSkillsSession({
        caller: { kind: "caller", userId: bob.id },
        mcpServerId: personal[0].id,
        run: (client) =>
          client.callTool({ name: "copy_file", arguments: { fileId: "F" } }),
      }),
    ).rejects.toThrow(/only reads that Guardrails released/);
    await ToolModel.createToolIfNotExists({
      name: "drive_prod__unexpected",
      description: "New tool",
      parameters: {},
      catalogId: catalog.id,
    });
    expect((await call(bob)).isError).toBe(true);
    expect(calls).toEqual([
      "read_file_content(F): Bearer alice-refreshed",
      "read_file_content(F): Bearer bob",
      "read_file_content(G): Bearer bob",
    ]);
  } finally {
    await app.close();
  }
});
