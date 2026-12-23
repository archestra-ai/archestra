// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise

import { generateKeyPairSync } from "node:crypto";
import {
  ADMIN_ROLE_NAME,
  ARCHESTRA_MCP_CATALOG_ID,
  GOOGLE_DRIVE_MCP_URL,
} from "@archestra/shared";
import type { ElicitResult } from "@modelcontextprotocol/sdk/types.js";
import { delay, http, HttpResponse } from "msw";
import mcpClient from "@/clients/mcp-client";
import type { McpElicitationHandler } from "@/clients/mcp-elicitation";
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
import { MCP_CLIENT_CAPABILITIES_META_KEY } from "@/routes/mcp-gateway/protocol";
import oauthRoutes from "@/routes/oauth";
import helperRoutes from "@/routes/openappa-helpers/openappa-helpers.routes";
import {
  OAUTH_CALLBACK_PATH,
  OPENAPPA_HELPERS_PREFIX,
} from "@/routes/route-paths";
import { describeToolsForCaller } from "@/services/mcp-install-tool-descriptions";
import { afterEach, expect, test } from "@/test";
import { setupTestCacheManager } from "@/test/cache-manager";
import { useMswServer } from "@/test/msw";
import { bindOrganizationCredential } from "@/test/openappa-credentials";
import { seedDriveCalls, syncDriveCatalog } from "@/test/openappa-google-drive";
import { agentOwner, type User } from "@/types";
import { openappaBatteriesService } from "./batteries";
import {
  DRIVE_CHECKS,
  WORKSPACE_BATTERY,
  WORKSPACE_DIRECTORY,
} from "./battery-target";
import { openappaDeclarations } from "./declarations";
import { driveDenialNote, isBatteryDriveTool } from "./google-workspace";

const [DRIVE_ACCOUNT, DRIVE_SEARCH, FILE_READERS, DRIVE_READERS] = DRIVE_CHECKS;
const issuer = "https://accounts.google.com";
const tokenUrl = "https://oauth2.googleapis.com/token";
const directory = "https://admin.googleapis.com/admin/directory/v1";
const driveApi = "https://www.googleapis.com/drive/v3";
const driveScopes =
  "https://www.googleapis.com/auth/drive.readonly https://www.googleapis.com/auth/drive.file";
const enabled = config.openappa.enabled;
const sandbox = config.daggerRuntime.enabled;
const server = useMswServer();
setupTestCacheManager();

afterEach(async () => {
  config.openappa.enabled = enabled;
  config.daggerRuntime.enabled = sandbox;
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
  config.daggerRuntime.enabled = false;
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
  let staffed = true;
  let hired = false;
  // A company so large that its list does not end while Guardrails waits.
  let vast = false;
  // The Directory's answer once the organization has used up its quota.
  let limited = false;
  // Google can save a new file and still answer with an error.
  let failing = false;
  const crew = Array.from({ length: 40 }, (_, at) => `crew-${at}@corp.example`);
  const crowd = Array.from({ length: 150 }, (_, at) => `c${at}@corp.example`);
  const lookups: string[] = [];
  let permission = "alice-permission";
  const subjects: unknown[] = [];
  const created: unknown[] = [];
  // The newest version of the partner's text file. Google Docs have none.
  let version = "v1";
  // Drive MCP asks a person before it changes a file that outsiders can open.
  let confirms = false;
  const queries: unknown[] = [];
  let found: object[] = [];
  const reader = (emailAddress: string, role = "reader") => ({
    type: "user",
    role,
    emailAddress,
  });
  const domain = (role = "reader") => ({
    type: "domain",
    role,
    domain: "Corp.example",
  });
  // Who can read each Drive file. A status is Drive's refusal to list them.
  const sharing: Record<string, object[] | number> = {
    mine: [reader("Alice@corp.example")],
    coworker: [reader(alice.email), reader(bob.email)],
    staff: [
      reader(alice.email),
      { type: "group", role: "writer", emailAddress: "staff@corp.example" },
    ],
    company: [domain()],
    commented: [domain("commenter")],
    wiki: [domain("writer")],
    locked: [domain("commenter")],
    shortcut: [domain()],
    guests: [
      { type: "group", role: "reader", emailAddress: "team@corp.example" },
    ],
    outside: [reader(alice.email), reader("guest@outside.example")],
    partner: [reader(alice.email), reader("guest@outside.example")],
    // Nobody can only view this one, yet.
    editors: [reader(alice.email, "writer"), reader(bob.email, "writer")],
    crew: [
      { type: "group", role: "reader", emailAddress: "crew@corp.example" },
    ],
    crowd: [
      { type: "group", role: "reader", emailAddress: "crowd@corp.example" },
    ],
    "other-company": [
      { type: "domain", role: "reader", domain: "outside.example" },
    ],
    link: [
      reader(alice.email),
      { type: "anyone", role: "reader", allowFileDiscovery: false },
    ],
    website: [{ type: "anyone", role: "reader", allowFileDiscovery: true }],
    published: [
      reader(alice.email),
      { type: "anyone", role: "reader", view: "published" },
    ],
    left: [
      reader(alice.email),
      { ...reader("guest@outside.example"), deleted: true },
    ],
    hidden: 403,
    missing: 404,
    F: [reader(alice.email)],
    G: [reader(bob.email)],
  };
  // The choices each file's labels hold. A file outside this list has none;
  // null is a file whose labels Drive does not show to Alice.
  const labels: Record<string, string[] | null> = {
    company: ["General"],
    salaries: ["Confidential"],
    plans: ["General", "Restricted"],
    merger: ["Restricted", "Secret"],
    unlabelled: null,
    supplier: null,
    leaver: null,
  };
  for (const file of Object.keys(labels)) sharing[file] = [domain()];
  const owners: Record<string, string> = {
    supplier: "x@outside.example",
    leaver: "leaver@sub.example",
  };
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
    http.get(`${directory}/users`, async ({ request }) => {
      if (vast) await delay("infinite");
      const query = new URL(request.url).searchParams;
      if (query.get("customer") !== "C123")
        return new HttpResponse(null, { status: 403 });
      if (!staffed) return HttpResponse.json({ kind: "admin#directory#users" });
      const active = { customerId: "C123", suspended: false };
      return HttpResponse.json({
        kind: "admin#directory#users",
        ...(query.get("pageToken") === "next"
          ? { users: [{ ...active, id: "2", primaryEmail: bob.email }] }
          : {
              nextPageToken: "next",
              users: [
                { ...active, id: "1", primaryEmail: alice.email },
                ...(hired
                  ? crowd.map((primaryEmail) => ({
                      ...active,
                      id: primaryEmail,
                      primaryEmail,
                    }))
                  : []),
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
      if (limited && params.address !== alice.email)
        return HttpResponse.json(
          { error: { code: 403, errors: [{ reason: "quotaExceeded" }] } },
          { status: 403 },
        );
      // This colleague left. The company's second domain is still the company.
      if (params.address === "leaver@sub.example")
        return HttpResponse.json({
          primaryEmail: params.address,
          customerId: "C123",
          id: "leaver",
          suspended: true,
        });
      if (!String(params.address).endsWith("@corp.example"))
        return new HttpResponse(null, { status: 403 });
      lookups.push(String(params.address));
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
        members: /^crew|^crowd/.test(String(params.address))
          ? (params.address === "crew@corp.example" ? crew : crowd).map(
              (email) => ({ type: "USER", email }),
            )
          : params.address === "staff@corp.example"
            ? [
                { type: "USER", email: alice.email },
                { type: "USER", email: bob.email },
              ]
            : params.address === "team@corp.example"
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
    http.get(`${driveApi}/files`, ({ request }) => {
      queries.push(new URL(request.url).searchParams.get("q"));
      return HttpResponse.json({ kind: "drive#fileList", files: found });
    }),
    http.get(`${driveApi}/files/:id/permissions`, ({ params, request }) => {
      // The check runs before the executor, so it renews Alice's grant itself.
      const bearer = request.headers.get("authorization");
      if (bearer !== "Bearer alice-refreshed" && bearer !== "Bearer bob")
        return new HttpResponse(null, { status: 401 });
      // Only Alice can open F.
      const closed = bearer === "Bearer bob" && params.id === "F";
      const permissions = closed ? 404 : (sharing[String(params.id)] ?? 404);
      return typeof permissions === "number"
        ? new HttpResponse(null, { status: permissions })
        : HttpResponse.json({ kind: "drive#permissionList", permissions });
    }),
    http.get(`${driveApi}/files/:id/listLabels`, ({ params, request }) => {
      const choices = labels[String(params.id)] ?? [];
      // One label on each page: a rule must not miss the later ones.
      const at = Number(new URL(request.url).searchParams.get("pageToken"));
      return HttpResponse.json({
        kind: "drive#labelList",
        ...(at + 1 < choices.length && { nextPageToken: String(at + 1) }),
        labels: choices.slice(at, at + 1).map((choice) => ({
          id: choice === "Secret" ? "Secrecy" : "Level",
          fields: { F1: { valueType: "selection", selection: [choice] } },
        })),
      });
    }),
    http.get(`${driveApi}/files/:id/export`, ({ params, request }) =>
      request.headers.get("authorization") === "Bearer alice-refreshed" &&
      new URL(request.url).searchParams.get("mimeType") === "text/plain"
        ? HttpResponse.text(`\uFEFFWhat viewers of ${params.id} see`)
        : new HttpResponse(null, { status: 400 }),
    ),
    http.get(`${driveApi}/files/:id`, ({ params }) => {
      const id = String(params.id);
      if (sharing[id] === 404 || !sharing[id])
        return new HttpResponse(null, { status: 404 });
      return HttpResponse.json({
        ...(id === "partner"
          ? { mimeType: "text/plain", headRevisionId: version }
          : {
              mimeType: `application/vnd.google-apps.${id === "shortcut" ? id : "document"}`,
            }),
        name: `Title of ${id}`,
        webViewLink: `https://docs.google.com/${id}`,
        copyRequiresWriterPermission: id === "locked",
        owners: [{ emailAddress: owners[id] ?? alice.email }],
        parents: { mine: ["coworker"], link: ["company"] }[id],
        capabilities: {
          canAddChildren: id === "coworker",
          canReadLabels: labels[id] !== null,
        },
      });
    }),
    ...[
      "https://www.googleapis.com/upload/drive/v3/files",
      `${driveApi}/files`,
      `${driveApi}/files/:id/copy`,
    ].map((url) =>
      http.post(url, async ({ request }) => {
        const { pathname, searchParams } = new URL(request.url);
        created.push({
          pathname,
          bearer: request.headers.get("authorization"),
          privately: searchParams.get("ignoreDefaultVisibility"),
          body: await request.text(),
        });
        if (failing)
          return HttpResponse.json(
            { error: { code: 503, message: "Backend Error" } },
            { status: 503 },
          );
        return HttpResponse.json({
          id: "new",
          webViewLink: "https://drive.example/new",
          name: "the file's private title",
        });
      }),
    ),
    http.get(
      GOOGLE_DRIVE_MCP_URL,
      () => new HttpResponse(null, { status: 405 }),
    ),
    http.post(GOOGLE_DRIVE_MCP_URL, async ({ request }) => {
      const message = (await request.json()) as {
        id?: number;
        method: string;
        params?: {
          name: string;
          arguments: { fileId: string };
          inputResponses?: Record<string, unknown>;
          _meta?: Record<string, { elicitation?: object }>;
        };
      };
      if (message.id === undefined)
        return new HttpResponse(null, { status: 202 });
      if (message.method === "tools/call") {
        const bearer = request.headers.get("authorization");
        const file = message.params?.arguments.fileId;
        if (
          confirms &&
          message.params?.name === "upload_file_revision" &&
          !message.params.inputResponses
        )
          return message.params?._meta?.[MCP_CLIENT_CAPABILITIES_META_KEY]
            ?.elicitation
            ? HttpResponse.json({
                jsonrpc: "2.0",
                id: message.id,
                result: {
                  resultType: "input_required",
                  inputRequests: {
                    approval: {
                      method: "elicitation/create",
                      params: {
                        mode: "form",
                        message: "Change a file that is shared externally?",
                        requestedSchema: { type: "object", properties: {} },
                      },
                    },
                  },
                },
              })
            : HttpResponse.json(
                {
                  jsonrpc: "2.0",
                  id: message.id,
                  error: {
                    code: -32021,
                    message: "This action requires user confirmation",
                    data: {
                      requiredCapabilities: { elicitation: { form: {} } },
                    },
                  },
                },
                { status: 400 },
              );
        calls.push(`${message.params?.name}(${file}): ${bearer}`);
        if (message.params?.name === "upload_file_revision") {
          version = `saved-${version}`;
          return HttpResponse.json({
            jsonrpc: "2.0",
            id: message.id,
            result: {
              content: [{ type: "text", text: "a private title" }],
              structuredContent: { id: version, fileEtag: "e" },
            },
          });
        }
        if (message.params?.name === "update_file")
          return HttpResponse.json({
            jsonrpc: "2.0",
            id: message.id,
            result: {
              content: [{ type: "text", text: "a private title" }],
              structuredContent: { id: file, etag: "v2", title: "private" },
            },
          });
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
    hint?: string,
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
        kind: name === WORKSPACE_BATTERY ? "audience" : "annotation",
        name,
        declaration: {
          templates: [
            "full-members",
            "group/<group-address>",
            "file/<file-id>",
          ],
          ...(hint && { hint }),
        },
        artifact,
      },
    });
    expect(response.statusCode, response.body).toBe(200);
    return response.json().answer;
  };
  // Each tool has one check, as in the battery.
  const checkOf = (tool: string) =>
    tool === "search_files"
      ? DRIVE_SEARCH
      : /^(read|download|upload|update)_/.test(tool)
        ? FILE_READERS
        : /^(create|copy)_/.test(tool)
          ? DRIVE_READERS
          : DRIVE_ACCOUNT;
  const account = async (principal?: string, prefix = "drive_prod") =>
    consult(
      FILE_READERS,
      {
        args: {
          name: `mcp/${prefix}/read_file_content`,
          arguments: { fileId: "F" },
        },
      },
      principal,
    );

  const readers = async (
    tool: string,
    args: object,
    principal: string | undefined = alice.email,
    hint?: string,
  ) =>
    consult(
      checkOf(tool),
      { args: { name: `mcp/drive_prod/${tool}`, arguments: args } },
      principal,
      hint,
    );
  const reading = (
    tool: string,
    args: object,
    hint?: string,
    principal = alice.email,
  ) =>
    consult(
      checkOf(tool),
      { args: { name: `mcp/drive_prod/${tool}`, arguments: args } },
      principal,
      hint,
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
    const write = tools.find((t) => t.rawName === "trash_file");
    const checked = tools.filter((t) =>
      [
        "create_file",
        "copy_file",
        "update_file",
        "upload_file_revision",
        "download_file_content",
        "search_files",
      ].includes(t.rawName ?? ""),
    );
    if (!read || !write || checked.length !== 6)
      throw new Error("Incomplete Drive catalog");
    for (const tool of [read, write, ...checked])
      await AgentToolModel.create(agent.id, tool.id);
    const note = (
      userId: string | undefined,
      tool = read.name,
      args: object = { fileId: "F" },
    ) => driveDenialNote({ organizationId, userId, tool, args });
    expect(await note(alice.id)).toMatch(
      /already connected there, uninstall it\. Then select Connect my account/,
    );
    // A write that the battery checks needs the same connection.
    expect(await note(alice.id, "drive_prod__create_file")).not.toBeNull();
    expect((await readers("create_file", { title: "T" })).requires).toEqual({
      history: [],
      attention: ["blocked"],
    });
    // Reconnecting cannot lift a blocked write, another server's tool, or a caller with no account.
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
    // An empty company would let private data into every company folder.
    staffed = false;
    await expect(
      consult(WORKSPACE_BATTERY, { selector: "full-members" }),
    ).rejects.toThrow("could not verify");
    staffed = true;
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
    // Only a target that Alice alone reads takes data that is private or untrusted.
    // `internal` names the members of Archestra, who can be fewer than the company.
    const company = "@google-workspace:full-members";
    const file = (id: string) => `@google-workspace:file/${id}`;
    const needs = (audience: string) => ({
      ...(audience !== "self" && { trust: "trusted" }),
      audience: { contains: audience === "public" ? audience : [audience] },
      history: [],
      attention: [],
    });
    for (const [target, audience, named] of [
      ["mine", "self"],
      ["left", "self"],
      ["coworker", company, true],
      ["staff", company, true],
      ["company", company],
      ["guests", "public", true],
      ["outside", "public", true],
      ["other-company", "public", true],
      ["link", "public", true],
      // Its list does not say who reads the published copy, or is not shown.
      ["published", "public"],
      ["hidden", "public"],
      ["missing", "public"],
    ] as const) {
      const into = await readers("create_file", {
        title: "T",
        parentId: target,
      });
      expect(into.requires, target).toEqual(needs(audience));
      // A new version reaches the people who can open the file already.
      const over = await readers("upload_file_revision", { fileId: target });
      expect(over.requires, target).toEqual(
        needs(named ? file(target) : audience),
      );
    }
    const people = async (fileId: string, principal: string | undefined) =>
      (
        await consult(
          WORKSPACE_BATTERY,
          { selector: `file/${fileId}` },
          principal,
        )
      ).members;
    for (const [fileId, others] of [
      ["mine", []],
      ["coworker", [bob.email]],
      ["staff", [bob.email]],
      ["outside", ["guest@outside.example"]],
      // Nobody knows who is behind a group, a domain or a link outside the company.
      ["guests", ["google-workspace:group-team@corp.example"]],
      ["other-company", ["google-workspace:domain-outside.example"]],
      ["link", [bob.email, "google-workspace:link-link"]],
      // Where Drive does not say who can open a file, only Alice surely can.
      ["hidden", []],
      ["missing", []],
      ["website", []],
    ] as const)
      expect(await people(fileId, alice.email), fileId).toEqual(
        [alice.email, ...others].sort(),
      );
    // A member who disconnected Drive keeps a session that works, and shares nothing.
    expect(await people("outside", admin.email)).toEqual([admin.email]);
    // The list is the caller's own, so nobody can ask without a principal.
    await expect(people("outside", undefined)).rejects.toThrow(
      "could not verify",
    );
    // A new file with no folder goes to Alice's own Drive.
    expect(await readers("create_file", { title: "T" })).toEqual({
      delta: {},
      requires: needs("self"),
      emits: ["google-workspace.changed"],
    });
    // A move reaches the readers of both places and carries the file's content.
    expect(
      await readers("update_file", { fileId: "mine", parentId: "company" }),
    ).toMatchObject({
      requires: needs(company),
      forwards: { audience: ["self"] },
    });
    // Those who can edit the folder also see the comments, which viewers of the file do not.
    for (const [parentId, source] of [
      ["company", company],
      ["wiki", "self"],
    ])
      expect(
        (await readers("update_file", { fileId: "company", parentId }))
          .forwards,
      ).toEqual({ audience: [source] });
    // A copy with no folder lands beside the original, or in My Drive when Alice cannot write there.
    expect(await readers("copy_file", { fileId: "mine" })).toMatchObject({
      requires: needs(company),
      forwards: { audience: ["self"] },
    });
    expect(await readers("copy_file", { fileId: "link" })).toMatchObject({
      requires: needs("self"),
      forwards: { audience: [company] },
    });
    // A read enters at the people who can already open the file.
    for (const [fileId, audience] of [
      ["mine", ["self"]],
      ["coworker", [file("coworker")]],
      ["staff", [file("staff")]],
      ["outside", [file("outside")]],
      ["company", [company]],
      ["link", [file("link")]],
      ["website", "public"],
      ["other-company", [file("other-company")]],
      ["published", ["self"]],
      // Drive lists a file's sharing to its editors only.
      ["hidden", ["self"]],
      ["missing", ["self"]],
      ["shortcut", ["self"]],
      // Its owner lets only editors copy it.
      ["locked", ["self"]],
    ] as const)
      for (const tool of ["read_file_content", "download_file_content"])
        expect(await reading(tool, { fileId }), `${tool} ${fileId}`).toEqual({
          delta: { audience },
          requires: { history: [], attention: [] },
          emits: [],
        });
    for (const [tool, args, audience] of [
      // Viewers do not see comments, and only editors open an old revision.
      ["read_file_content", { includeComments: true }, ["self"]],
      ["read_file_content", { includeComments: false }, [company]],
      ["download_file_content", { revisionId: "1" }, ["self"]],
      // Viewers do not see pending suggestions, which some formats include.
      ["download_file_content", { exportMimeType: "text/html" }, [company]],
      ["download_file_content", { exportMimeType: "text/markdown" }, ["self"]],
      ["get_file_metadata", {}, ["self"]],
      ["get_file_permissions", {}, ["self"]],
      ["list_file_revisions", {}, ["self"]],
    ] as const)
      expect(
        (await reading(tool, { fileId: "company", ...args })).delta,
        tool,
      ).toEqual({ audience });
    expect(
      (
        await reading("read_file_content", {
          fileId: "commented",
          includeComments: true,
        })
      ).delta,
    ).toEqual({ audience: [company] });
    // Bob can only view this one, so he sees no comments or suggestions in it.
    for (const [tool, args] of [
      ["read_file_content", { includeComments: true }],
      ["download_file_content", { exportMimeType: "text/markdown" }],
    ] as const)
      expect(
        (await reading(tool, { fileId: "coworker", ...args })).delta,
      ).toEqual({ audience: ["self"] });
    // A viewer who is added later can open the file, but not these parts of it.
    for (const [tool, args, audience] of [
      ["read_file_content", {}, [file("editors")]],
      ["read_file_content", { includeComments: true }, ["self"]],
      ["download_file_content", { exportMimeType: "text/markdown" }, ["self"]],
    ] as const)
      expect(
        (await reading(tool, { fileId: "editors", ...args })).delta,
      ).toEqual({ audience });
    // Guardrails waits a few seconds for an answer, so a check asks the
    // Directory once about each person. For a big group it also reads the
    // company's list, which saves lookups, and does not wait for its end.
    for (const [fileId, members, most, size] of [
      ["crew", crew, crew.length, "small"],
      ["crowd", crowd, crowd.length - 1, "small"],
      ["crowd", crowd, crowd.length, "vast"],
    ] as const) {
      hired = fileId === "crowd";
      vast = size === "vast";
      const before = lookups.length;
      expect(
        (await reading("read_file_content", { fileId })).delta,
        fileId,
      ).toEqual({ audience: [file(fileId)] });
      const asked = lookups
        .slice(before)
        .filter((address) => address !== alice.email);
      expect(asked.length, fileId).toBeLessThanOrEqual(most);
      expect(await people(fileId, alice.email)).toEqual(
        [alice.email, ...members].sort(),
      );
    }
    hired = vast = false;
    // A search that only looks up a name shows nothing that Drive holds.
    const named = {
      query: "title = 'Partner update'",
      excludeContentSnippets: true,
    };
    expect(await reading("search_files", named)).toEqual({
      delta: {},
      requires: { history: [], attention: [] },
      emits: [],
    });
    for (const search of [
      { query: "x" },
      { ...named, excludeContentSnippets: false },
      { ...named, query: "fullText contains 'Partner'" },
    ])
      expect((await reading("search_files", search)).delta).toEqual({
        trust: "suspicious",
        audience: ["self"],
      });
    // Without a connection, the same lookup is an ordinary search, and blocked.
    expect(
      await consult(DRIVE_SEARCH, {
        args: { name: "mcp/drive_prod/search_files", arguments: named },
      }),
    ).toEqual({
      delta: { trust: "suspicious", audience: ["self"] },
      requires: { history: [], attention: ["blocked"] },
      emits: [],
    });

    // The organization's label rules only make those answers stricter.
    const rules = `
      label Level/General: company
      label Level/Confidential: self
      label Level/Restricted: review
      label Secrecy: blocked
    `;
    const review = "google-workspace-review";
    for (const [fileId, audience, attention] of [
      ["mine", ["self"], []],
      ["company", [company], []],
      ["website", "public", []],
      ["salaries", ["self"], []],
      ["plans", ["self"], [review]],
      ["merger", ["self"], ["blocked"]],
      // Alice's own company could have put any label on this one.
      ["unlabelled", ["self"], ["blocked"]],
      ["supplier", ["self"], []],
      ["leaver", ["self"], ["blocked"]],
      ["outside", [file("outside")], []],
    ] as const)
      expect(
        await reading("read_file_content", { fileId }, rules),
        fileId,
      ).toEqual({
        delta: { audience },
        requires: { history: [], attention },
        emits: [],
      });
    // A Directory that refuses to answer does not make anyone an outsider.
    limited = true;
    await expect(
      reading("read_file_content", { fileId: "supplier" }, rules),
    ).rejects.toThrow("could not verify");
    limited = false;
    // A label follows its file into every tool that names it.
    expect(
      (await reading("get_file_metadata", { fileId: "merger" }, rules)).requires
        .attention,
    ).toEqual(["blocked"]);
    expect(
      await readers(
        "copy_file",
        { fileId: "salaries", parentId: "company" },
        alice.email,
        rules,
      ),
    ).toMatchObject({
      requires: needs(company),
      forwards: { audience: ["self"] },
    });
    expect(
      (
        await readers(
          "update_file",
          { fileId: "plans", title: "T" },
          alice.email,
          rules,
        )
      ).requires.attention,
    ).toEqual([review]);
    expect(await note(alice.id, read.name, { fileId: "merger" })).toMatch(
      /blocks this Google Drive file because of its sensitivity label/,
    );
    expect(await note(alice.id, read.name, { fileId: "company" })).toBeNull();
    // The check answers only for its own tools, their known arguments and a member.
    for (const answer of [
      await consult(
        DRIVE_READERS,
        {
          args: {
            name: "mcp/drive_prod/update_file",
            arguments: { fileId: "mine" },
          },
        },
        alice.email,
      ),
      await readers("trash_file", { fileId: "mine" }),
      await readers("update_file", { fileId: "mine", writersCanShare: true }),
      await readers("create_file", { title: "T" }, "guest@outside.example"),
    ])
      expect(answer.requires.attention).toEqual(["blocked"]);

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
    expect(textOf(unreleased)).toContain("only calls that Guardrails released");
    const lookup = (fileId: string) => ({
      tool: "read_file_content",
      args: { fileId },
    });
    await seedDriveCalls({
      organizationId,
      userId: alice.id,
      sessionId: chat.id,
      calls: { lookup: lookup("F") },
    });
    await seedDriveCalls({
      organizationId,
      userId: bob.id,
      sessionId: `user:${bob.id}|external`,
      calls: { lookup: lookup("F"), own: lookup("G") },
    });
    for (const fileId of ["F", "G"])
      await reading("read_file_content", { fileId }, undefined, bob.email);
    expect((await call(alice, read.name, "another-file")).isError).toBe(true);
    const first = await call(alice);
    expect(first.content).toEqual([{ type: "text", text: "private file F" }]);
    const denied = await call(bob);
    expect(denied.isError).toBe(true);
    expect(denied.content).toEqual([{ type: "text", text: "File not found" }]);
    expect((await call(bob, write.name)).isError).toBe(true);

    let writes = 0;
    const released = async (
      tool: string,
      args: Record<string, unknown>,
      before?: () => void,
      elicitationHandler?: McpElicitationHandler,
    ) => {
      const callId = `write-${++writes}`;
      await seedDriveCalls({
        organizationId,
        userId: alice.id,
        sessionId: chat.id,
        calls: { [callId]: { tool, args } },
      });
      before?.();
      return mcpClient.executeToolCallForOwner(
        { id: "inner", name: `drive_prod__${tool}`, arguments: args },
        agentOwner(agent.id),
        {
          organizationId,
          userId: alice.id,
          tokenId: "token",
          isOrganizationToken: false,
          teamId: null,
          llmToolCallId: callId,
          llmSessionId: chat.id,
        },
        elicitationHandler && { elicitationHandler },
      );
    };
    // New files skip Drive MCP, whose files can open to the whole company.
    const draft = { title: "T", parentId: "mine", textContent: "héllo" };
    await readers("create_file", { ...draft, contentMimeType: "text/plain" });
    const made = await released("create_file", {
      contentMimeType: "text/plain",
      ...draft,
    });
    // Clients refuse an answer without the structured content Drive MCP declares.
    expect(made).toMatchObject({
      isError: false,
      structuredContent: { id: "new", viewUrl: "https://drive.example/new" },
    });
    // The policy labels the result as if it held no Drive data.
    expect(made.content).toEqual([
      {
        type: "text",
        text: '{"id":"new","viewUrl":"https://drive.example/new"}',
      },
    ]);
    await readers("copy_file", { fileId: "link", title: "Copy" });
    expect(
      await released("copy_file", { fileId: "link", title: "Copy" }),
    ).toMatchObject({ isError: false });
    expect(created).toEqual([
      {
        pathname: "/upload/drive/v3/files",
        bearer: "Bearer alice-refreshed",
        privately: "true",
        body: expect.stringContaining(
          `{"name":"T","parents":["mine"],"mimeType":"application/vnd.google-apps.document"}`,
        ),
      },
      {
        pathname: "/drive/v3/files/link/copy",
        bearer: "Bearer alice-refreshed",
        privately: "true",
        body: '{"name":"Copy","parents":["root"]}',
      },
    ]);
    expect(created[0]).toMatchObject({
      body: expect.stringContaining(Buffer.from("héllo").toString("base64")),
    });
    // After Google's own error nobody knows whether the file exists.
    failing = true;
    const lost = await released("copy_file", { fileId: "link", title: "Copy" });
    expect(lost.isError).toBe(true);
    expect(textOf(lost)).toContain("it may exist");
    failing = false;
    created.pop();
    const rename = { fileId: "mine", title: "New" };
    await readers("update_file", rename);
    expect(await released("update_file", rename)).toMatchObject({
      isError: false,
      content: [{ type: "text", text: '{"id":"mine","etag":"v2"}' }],
      structuredContent: { id: "mine", etag: "v2" },
    });
    // A folder that was shared after the check does not take the write.
    const shared = await released("update_file", rename, () => {
      sharing.mine = sharing.outside;
    });
    expect(shared.isError).toBe(true);
    expect(textOf(shared)).toContain("Nothing was written. The people who can");
    // A later check of the same call cannot vouch for the earlier release.
    await readers("update_file", rename);
    expect((await released("update_file", rename)).isError).toBe(true);
    // A file shared with a guest takes a change while the same people can open it.
    const kickoff = {
      fileId: "partner",
      textContent: "The call is on Tuesday",
    };
    const save = async () => {
      await readers("upload_file_revision", kickoff);
      return released("upload_file_revision", kickoff);
    };
    const readPartner = async () => {
      await reading("read_file_content", { fileId: "partner" });
      await released("read_file_content", { fileId: "partner" });
    };
    await readPartner();
    // Two saves in a row build on each other.
    for (const id of ["saved-v1", "saved-saved-v1"])
      expect(await save()).toMatchObject({
        isError: false,
        content: [{ type: "text", text: `{"id":"${id}","fileEtag":"e"}` }],
      });
    // The guest edits the file. A save would now undo that, so Claude reads again first.
    version = "guest";
    const outdated = await save();
    expect(outdated.isError).toBe(true);
    expect(textOf(outdated)).toContain(
      "Nothing was written. This Google Drive file changed after",
    );
    // An older version does not show the session what the guest changed.
    const old = { fileId: "partner", revisionId: "saved-v1" };
    await reading("download_file_content", old);
    await released("download_file_content", old);
    expect((await save()).isError).toBe(true);
    await readPartner();
    expect((await save()).isError).toBe(false);
    // Drive MCP asks the member first, who can take minutes to answer.
    confirms = true;
    const confirmed = async (answer: ElicitResult, meanwhile?: () => void) => {
      await readers("upload_file_revision", kickoff);
      return released("upload_file_revision", kickoff, undefined, async () => {
        meanwhile?.();
        return answer;
      });
    };
    const sent = calls.length;
    const accept: ElicitResult = {
      action: "accept",
      content: { approval_choice: "ALLOW_ONCE" },
    };
    for (const answer of [
      { action: "decline" },
      { action: "accept", content: { approval_choice: "DENY_ONCE" } },
    ] satisfies ElicitResult[]) {
      const declined = await confirmed(answer);
      expect(declined.isError).toBe(true);
      expect(textOf(declined)).toContain(
        "Nothing was written. The user did not confirm",
      );
    }
    const edited = await confirmed(accept, () => {
      version = "guest-again";
    });
    expect(edited.isError).toBe(true);
    expect(textOf(edited)).toContain("changed after you read it");
    await readPartner();
    const partners = sharing.partner;
    const widened = await confirmed(accept, () => {
      sharing.partner = [
        reader(alice.email),
        reader("guest@outside.example"),
        reader("late@outside.example"),
      ];
    });
    expect(widened.isError).toBe(true);
    expect(textOf(widened)).toContain(
      "Nothing was written. The people who can",
    );
    sharing.partner = partners;
    // Not one of them reached Drive MCP as a change.
    expect(calls.slice(sent)).toEqual([
      "read_file_content(partner): Bearer alice-refreshed",
    ]);
    expect((await confirmed(accept)).isError).toBe(false);
    confirms = false;
    await readers("upload_file_revision", kickoff);
    const grown = await released("upload_file_revision", kickoff, () => {
      sharing.partner = [
        reader(alice.email),
        reader("guest@outside.example"),
        reader("other@outside.example"),
      ];
    });
    expect(grown.isError).toBe(true);
    expect(textOf(grown)).toContain("Nothing was written. The people who can");
    // Guardrails also gets no list that differs from the one the check just saw.
    await expect(people("partner", alice.email)).rejects.toThrow(
      "could not verify",
    );
    const unchecked = await released("create_file", { title: "Unchecked" });
    expect(textOf(unchecked)).toContain("Too much time passed");
    expect(created).toHaveLength(2);
    // A read that Guardrails labelled for the company must still be the company's.
    const handbook = { fileId: "company" };
    const unread = async (
      tool: string,
      args: Record<string, unknown>,
      before?: () => void,
    ) => {
      const refused = await released(tool, args, before);
      expect(refused.isError).toBe(true);
      expect(textOf(refused)).toContain("Nothing was read.");
      return textOf(refused);
    };
    await reading("read_file_content", handbook);
    const published = sharing.company;
    expect(
      await unread("read_file_content", handbook, () => {
        sharing.company = [reader(alice.email)];
      }),
    ).toContain("The people who can");
    // A later check that finds the file private cannot vouch for that release.
    await reading("read_file_content", handbook);
    await unread("read_file_content", handbook);
    sharing.company = published;
    // The company gets what its viewers see. Drive MCP would add pending suggestions.
    const viewed = {
      fileContent: "What viewers of company see",
      title: "Title of company",
      viewUrl: "https://docs.google.com/company",
    };
    const before = calls.length;
    expect(await released("read_file_content", handbook)).toMatchObject({
      isError: false,
      content: [{ type: "text", text: JSON.stringify(viewed) }],
      structuredContent: viewed,
    });
    expect(calls).toHaveLength(before);
    // Commenters see suggestions too, so Drive MCP can answer.
    await reading("read_file_content", { fileId: "commented" });
    await released("read_file_content", { fileId: "commented" });
    expect(calls).toHaveLength(before + 1);
    await reading("read_file_content", { fileId: "coworker" }, rules);
    expect(
      await unread("read_file_content", { fileId: "coworker" }, () => {
        labels.coworker = ["Restricted"];
      }),
    ).toContain("The label on");
    // A lookup by name returns the ID of the one file that Alice knows by it.
    const known = { id: "partner", name: "Partner update", viewedByMe: true };
    const planted = { id: "planted", name: "Partner update" };
    for (const [files, ids] of [
      [[known], ["partner"]],
      [[planted, known], ["partner"]],
      [[known, { ...known, id: "old", name: "Partner update 1" }], ["partner"]],
      [[planted], []],
      [[], []],
      [[known, { id: "copy", name: "partner update", ownedByMe: true }], null],
    ] as const) {
      found = [...files];
      await reading("search_files", named, rules);
      const answer = await released("search_files", named);
      expect(answer.isError).toBe(!ids);
      if (ids) {
        const structuredContent = { files: ids.map((id) => ({ id })) };
        expect(answer).toMatchObject({
          content: [{ type: "text", text: JSON.stringify(structuredContent) }],
          structuredContent,
        });
      } else expect(textOf(answer)).toContain("More than one file");
    }
    expect(new Set(queries)).toEqual(
      new Set(["name = 'Partner update' and trashed = false"]),
    );
    // A slow call of the battery is not moved to the background.
    for (const [tool, checked] of [
      ["drive_prod__upload_file_revision", true],
      ["drive_prod__unknown", false],
      ["other__upload_file_revision", false],
      ["upload_file_revision", false],
    ] as const)
      expect(await isBatteryDriveTool(organizationId, tool)).toBe(checked);
    // Claude reads how to do that before Google's own advice to search widely.
    const described = await describeToolsForCaller({
      tools,
      agentId: agent.id,
      tokenAuth: { organizationId, userId: alice.id },
    });
    const changed = described.filter(
      ({ description }, at) => description !== tools[at].description,
    );
    expect(changed.map(({ rawName }) => rawName).sort()).toEqual([
      "download_file_content",
      "get_file_metadata",
      "read_file_content",
      "search_files",
    ]);
    for (const { rawName, description } of changed)
      expect(description).toMatch(new RegExp(`^[^\\n]+\\n\\n${rawName}$`));
    // A list quotes files without a check of each label, so it shows no text.
    const search = { query: "merger" };
    await reading("search_files", search, rules);
    expect(await unread("search_files", search)).toContain(
      "Set excludeContentSnippets to true",
    );
    const titles = { ...search, excludeContentSnippets: true };
    await reading("search_files", titles, rules);
    await released("search_files", titles);
    expect(
      await unread("read_file_content", { fileId: "unchecked" }),
    ).toContain("Too much time passed");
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
    ).rejects.toThrow(/only calls that Guardrails released/);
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
      "update_file(mine): Bearer alice-refreshed",
      "read_file_content(partner): Bearer alice-refreshed",
      "upload_file_revision(partner): Bearer alice-refreshed",
      "upload_file_revision(partner): Bearer alice-refreshed",
      "download_file_content(partner): Bearer alice-refreshed",
      "read_file_content(partner): Bearer alice-refreshed",
      "upload_file_revision(partner): Bearer alice-refreshed",
      "read_file_content(partner): Bearer alice-refreshed",
      "upload_file_revision(partner): Bearer alice-refreshed",
      "read_file_content(commented): Bearer alice-refreshed",
      "search_files(undefined): Bearer alice-refreshed",
      "read_file_content(G): Bearer bob",
    ]);
  } finally {
    await app.close();
  }
});
