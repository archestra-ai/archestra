import { OAUTH_TOKEN_TYPE, PLAYWRIGHT_MCP_CATALOG_ID } from "@archestra/shared";
import { and, eq } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { vi } from "vitest";
import {
  getPermissionsForUserContext,
  hasPermission,
  userHasPermission,
} from "@/auth/utils";
import db, { schema } from "@/database";
// SPDX-SnippetBegin
// SPDX-SnippetCopyrightText: 2026 Archestra Inc.
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import { enterpriseTier } from "@/enterprise-tier";
import type { FastifyInstanceWithZod } from "@/fastify-instance";
import { createFastifyInstance } from "@/fastify-instance";
// SPDX-SnippetEnd
import {
  InternalMcpCatalogModel,
  McpServerModel,
  PlaywrightRuntimeModel,
} from "@/models";
import EnvironmentModel from "@/models/environment";
import McpServerUserModel from "@/models/mcp-server-user";
import ResourcePermissionPolicyModel from "@/models/resource-permission-policy";
import { secretManager } from "@/secrets-manager";
import {
  getMcpOAuthCallerBinding,
  issueMcpOAuthCredentialGrant,
} from "@/services/mcp-oauth-credential-grant";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mustExist,
  test,
} from "@/test";
import { setupTestCacheManager } from "@/test/cache-manager";
import { grantEverywhere } from "@/test/wildcard-grants";
import type { User } from "@/types";
import { ApiError } from "@/types";

setupTestCacheManager();

const {
  connectAndGetToolsMock,
  exchangeEnterpriseManagedCredentialMock,
  invalidateConnectionsForServerMock,
  inspectServerMock,
  k8sGetOrLoadDeploymentMock,
  k8sRestartServerMock,
  k8sStartServerMock,
  k8sStopServerMock,
  MockMcpServerConnectionTimeoutError,
  MockMcpServerNotReadyError,
} = vi.hoisted(() => ({
  connectAndGetToolsMock: vi.fn(),
  exchangeEnterpriseManagedCredentialMock: vi.fn(),
  invalidateConnectionsForServerMock: vi.fn(),
  inspectServerMock: vi.fn(),
  k8sGetOrLoadDeploymentMock: vi.fn(),
  k8sRestartServerMock: vi.fn(),
  k8sStartServerMock: vi.fn(),
  k8sStopServerMock: vi.fn(),
  MockMcpServerNotReadyError: class MockMcpServerNotReadyError extends Error {},
  MockMcpServerConnectionTimeoutError: class MockMcpServerConnectionTimeoutError extends Error {},
}));

vi.mock("@/clients/mcp-client", () => ({
  McpServerNotReadyError: MockMcpServerNotReadyError,
  McpServerConnectionTimeoutError: MockMcpServerConnectionTimeoutError,
  default: {
    connectAndGetTools: connectAndGetToolsMock,
    invalidateConnectionsForServer: invalidateConnectionsForServerMock,
    inspectServer: inspectServerMock,
  },
}));

vi.mock("@/services/identity-providers/enterprise-managed/exchange", () => ({
  exchangeEnterpriseManagedCredential: exchangeEnterpriseManagedCredentialMock,
}));

vi.mock("@/auth/utils");

vi.mock("@/k8s/mcp-server-runtime", () => ({
  McpServerRuntimeManager: {
    isEnabled: true,
    startServer: k8sStartServerMock,
    restartServer: k8sRestartServerMock,
    stopServer: k8sStopServerMock,
    getOrLoadDeployment: k8sGetOrLoadDeploymentMock,
    // SPDX-SnippetBegin
    // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
    // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
    ensureAwake: vi.fn(),
    isDeploymentDormant: vi.fn(() => false),
    registerHibernationListener: vi.fn(),
    // SPDX-SnippetEnd
  },
  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  McpServerWakeError: class McpServerWakeError extends Error {},
  McpServerWakePendingError: class McpServerWakePendingError extends Error {},
  // SPDX-SnippetEnd
  McpServerDeploymentFailedError: class McpServerDeploymentFailedError extends Error {},
}));

const hasPermissionMock = vi.mocked(hasPermission);
const userHasPermissionMock = vi.mocked(userHasPermission);

/**
 * An install that names agents checks the caller may update each one. Only
 * the tests that pass agentIds need role permissions from the mocked module.
 */
function allowAgentUpdates() {
  vi.mocked(getPermissionsForUserContext).mockResolvedValue({
    agent: ["read", "update"],
    mcpGateway: ["read", "update"],
  } as Awaited<ReturnType<typeof getPermissionsForUserContext>>);
}

// Wait for the reinstall route's `setImmediate`-scheduled background work
// to flip the install row off "pending". Fails the test if it doesn't —
// without this assertion a stalled async reinstall would exit the polling
// loop silently and leak into the next test in the file.
async function drainPendingReinstall(mcpServerId: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const [serverRow] = await db
      .select()
      .from(schema.mcpServersTable)
      .where(eq(schema.mcpServersTable.id, mcpServerId));

    if (!serverRow) {
      throw new Error(
        `drainPendingReinstall(${mcpServerId}): mcp_server row not found`,
      );
    }
    if (serverRow.localInstallationStatus !== "pending") {
      return;
    }

    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(
    `drainPendingReinstall(${mcpServerId}) timed out after 2s — background reinstall did not complete`,
  );
}

describe("mcp server inspect route", () => {
  let app: FastifyInstanceWithZod;
  let user: User;
  let organizationId: string;
  const originalFetch = global.fetch;

  beforeEach(async ({ makeUser, makeOrganization, makeMember }) => {
    user = await makeUser();
    const organization = await makeOrganization();
    organizationId = organization.id;
    await makeMember(user.id, organization.id);
    hasPermissionMock.mockResolvedValue({ success: true, error: null });
    userHasPermissionMock.mockResolvedValue(true);
    grantEverywhere(
      ["mcpRegistry"],
      async () =>
        (
          await hasPermissionMock.getMockImplementation()?.(
            // The retired action this grant replaced; per-test stubs that
            // key on real actions leave it denied.
            { mcpServerInstallation: ["admin"] } as never,
            {},
          )
        )?.success ?? false,
    );
    k8sStartServerMock.mockResolvedValue(undefined);
    k8sRestartServerMock.mockResolvedValue(undefined);
    k8sStopServerMock.mockResolvedValue(undefined);
    k8sGetOrLoadDeploymentMock.mockResolvedValue({
      waitForDeploymentReady: vi.fn().mockResolvedValue(undefined),
    });

    app = createFastifyInstance();
    app.addHook("onRequest", async (request) => {
      (
        request as typeof request & {
          user: User;
          organizationId: string;
        }
      ).user = user;
      (
        request as typeof request & {
          user: User;
          organizationId: string;
        }
      ).organizationId = organizationId;
      request.authMethod = "session";
      request.sessionInfo = {
        id: "test-mcp-session",
        createdAt: new Date(),
      };
    });

    const { default: mcpServerRoutes } = await import("./mcp-server");
    await app.register(mcpServerRoutes);
  });

  afterEach(async () => {
    connectAndGetToolsMock.mockReset();
    exchangeEnterpriseManagedCredentialMock.mockReset();
    hasPermissionMock.mockReset();
    invalidateConnectionsForServerMock.mockReset();
    inspectServerMock.mockReset();
    k8sGetOrLoadDeploymentMock.mockReset();
    k8sRestartServerMock.mockReset();
    k8sStartServerMock.mockReset();
    k8sStopServerMock.mockReset();
    userHasPermissionMock.mockReset();
    global.fetch = originalFetch;
    await app.close();
  });

  async function expectInaccessibleServerHidden(params: {
    makeInternalMcpCatalog: (
      args?: Record<string, unknown>,
    ) => Promise<{ id: string }>;
    makeMcpServer: (args: {
      ownerId: string;
      catalogId: string;
    }) => Promise<{ id: string }>;
    makeUser: (args?: Record<string, unknown>) => Promise<{ id: string }>;
    method: "GET" | "POST";
    urlBuilder: (id: string) => string;
    payload?: Record<string, unknown>;
  }) {
    const otherUser = await params.makeUser({ email: "other@example.com" });
    const catalog = await params.makeInternalMcpCatalog({
      organizationId,
      serverType: "local",
    });
    const mcpServer = await params.makeMcpServer({
      ownerId: otherUser.id,
      catalogId: catalog.id,
    });

    hasPermissionMock.mockResolvedValueOnce({ success: false, error: null });

    const response = await app.inject({
      method: params.method,
      url: params.urlBuilder(mcpServer.id),
      payload: params.payload,
    });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({
      error: {
        message: "MCP server not found",
        type: "api_not_found_error",
      },
    });
  }

  test("hides inaccessible MCP servers on installation-status", async ({
    makeInternalMcpCatalog,
    makeMcpServer,
    makeUser,
  }) => {
    await expectInaccessibleServerHidden({
      makeInternalMcpCatalog,
      makeMcpServer,
      makeUser,
      method: "GET",
      urlBuilder: (id) => `/api/mcp_server/${id}/installation-status`,
    });
  });

  test("hides inaccessible MCP servers on tools", async ({
    makeInternalMcpCatalog,
    makeMcpServer,
    makeUser,
  }) => {
    await expectInaccessibleServerHidden({
      makeInternalMcpCatalog,
      makeMcpServer,
      makeUser,
      method: "GET",
      urlBuilder: (id) => `/api/mcp_server/${id}/tools`,
    });
  });

  test("hides inaccessible MCP servers on inspect", async ({
    makeInternalMcpCatalog,
    makeMcpServer,
    makeUser,
  }) => {
    await expectInaccessibleServerHidden({
      makeInternalMcpCatalog,
      makeMcpServer,
      makeUser,
      method: "POST",
      urlBuilder: (id) => `/api/mcp_server/${id}/inspect`,
      payload: { method: "tools/list" },
    });
  });

  // Regression: the registry deliberately shows an installation admin every
  // connection in the organization, other members' personal ones included, so
  // they can manage them. The Inspector, though, calls the upstream signed with
  // the selected connection's own credential — picking a colleague's there
  // authenticated as that colleague.
  describe("credential ownership", () => {
    test("refuses to inspect another member's personal connection", async ({
      makeInternalMcpCatalog,
      makeMcpServer,
      makeUser,
    }) => {
      const colleague = await makeUser({ email: "colleague@example.com" });
      const catalog = await makeInternalMcpCatalog({
        organizationId,
        serverType: "remote",
      });
      const mcpServer = await makeMcpServer({
        ownerId: colleague.id,
        catalogId: catalog.id,
        scope: "personal",
      });

      const response = await app.inject({
        method: "POST",
        url: `/api/mcp_server/${mcpServer.id}/inspect`,
        payload: { method: "tools/list" },
      });

      // The caller holds mcpServerInstallation:admin (hasPermissionMock
      // resolves true) and can still see the install — admin is deliberately
      // not a way to borrow the credential.
      expect(response.statusCode).toBe(403);
      expect(response.json().error.message).toContain("another user");
      expect(inspectServerMock).not.toHaveBeenCalled();
    });

    test("refuses to inspect a team connection of a team the caller is not in", async ({
      makeInternalMcpCatalog,
      makeMcpServer,
      makeTeam,
      makeUser,
    }) => {
      const colleague = await makeUser({ email: "colleague@example.com" });
      const otherTeam = await makeTeam(organizationId, colleague.id, {
        name: "Not Mine",
      });
      const catalog = await makeInternalMcpCatalog({
        organizationId,
        serverType: "remote",
      });
      const mcpServer = await makeMcpServer({
        ownerId: colleague.id,
        catalogId: catalog.id,
        scope: "team",
        teamId: otherTeam.id,
      });

      const response = await app.inject({
        method: "POST",
        url: `/api/mcp_server/${mcpServer.id}/inspect`,
        payload: { method: "tools/list" },
      });

      expect(response.statusCode).toBe(403);
      expect(inspectServerMock).not.toHaveBeenCalled();
    });

    test("inspects the caller's own connection", async ({
      makeInternalMcpCatalog,
      makeMcpServer,
    }) => {
      const catalog = await makeInternalMcpCatalog({
        organizationId,
        serverType: "remote",
      });
      const mcpServer = await makeMcpServer({
        ownerId: user.id,
        catalogId: catalog.id,
        scope: "personal",
      });
      inspectServerMock.mockResolvedValueOnce({ tools: [] });

      const response = await app.inject({
        method: "POST",
        url: `/api/mcp_server/${mcpServer.id}/inspect`,
        payload: { method: "tools/list" },
      });

      expect(response.statusCode).toBe(200);
      expect(inspectServerMock).toHaveBeenCalledTimes(1);
    });

    test("inspects a connection shared through a team the caller belongs to", async ({
      makeInternalMcpCatalog,
      makeMcpServer,
      makeTeam,
      makeTeamMember,
      makeUser,
    }) => {
      const colleague = await makeUser({ email: "colleague@example.com" });
      const team = await makeTeam(organizationId, colleague.id, {
        name: "Shared",
      });
      await makeTeamMember(team.id, user.id);
      const catalog = await makeInternalMcpCatalog({
        organizationId,
        serverType: "remote",
      });
      const mcpServer = await makeMcpServer({
        ownerId: colleague.id,
        catalogId: catalog.id,
        scope: "team",
        teamId: team.id,
      });
      inspectServerMock.mockResolvedValueOnce({ tools: [] });

      const response = await app.inject({
        method: "POST",
        url: `/api/mcp_server/${mcpServer.id}/inspect`,
        payload: { method: "tools/list" },
      });

      expect(response.statusCode).toBe(200);
      expect(inspectServerMock).toHaveBeenCalledTimes(1);
    });

    test("inspects an org-scoped connection anyone may use", async ({
      makeInternalMcpCatalog,
      makeMcpServer,
      makeUser,
    }) => {
      const colleague = await makeUser({ email: "colleague@example.com" });
      const catalog = await makeInternalMcpCatalog({
        organizationId,
        serverType: "remote",
      });
      const mcpServer = await makeMcpServer({
        ownerId: colleague.id,
        catalogId: catalog.id,
        scope: "org",
      });
      inspectServerMock.mockResolvedValueOnce({ tools: [] });

      const response = await app.inject({
        method: "POST",
        url: `/api/mcp_server/${mcpServer.id}/inspect`,
        payload: { method: "tools/list" },
      });

      expect(response.statusCode).toBe(200);
      expect(inspectServerMock).toHaveBeenCalledTimes(1);
    });

    // An org-scoped connection is visible to every member, but its registry
    // entry may still be kept from them. Inspecting calls the server's tools
    // directly, so it needs the same `use` on the entry as installing does.
    test("refuses to inspect an org-scoped connection whose registry entry the caller may not use", async ({
      makeInternalMcpCatalog,
      makeMcpServer,
      makeUser,
    }) => {
      hasPermissionMock.mockResolvedValue({ success: false, error: null });
      userHasPermissionMock.mockResolvedValue(false);
      const colleague = await makeUser({ email: "colleague@example.com" });
      const catalog = await makeInternalMcpCatalog({
        organizationId,
        authorId: colleague.id,
        access: "personal",
        serverType: "remote",
      });
      const mcpServer = await makeMcpServer({
        ownerId: colleague.id,
        catalogId: catalog.id,
        scope: "org",
      });

      const response = await app.inject({
        method: "POST",
        url: `/api/mcp_server/${mcpServer.id}/inspect`,
        payload: { method: "tools/call", toolName: "list_docs" },
      });

      expect(response.statusCode).toBe(403);
      expect(inspectServerMock).not.toHaveBeenCalled();
    });

    test("rechecks a direct Registry grant on every tool call", async ({
      makeInternalMcpCatalog,
      makeMcpServer,
      makeUser,
    }) => {
      hasPermissionMock.mockResolvedValue({ success: false, error: null });
      const owner = await makeUser();
      const catalog = await makeInternalMcpCatalog({
        organizationId,
        authorId: owner.id,
        access: { users: [user.id], preset: "manage" },
      });
      const server = await makeMcpServer({
        catalogId: catalog.id,
        scope: "org",
      });
      inspectServerMock.mockResolvedValueOnce({ content: [] });
      const call = () =>
        app.inject({
          method: "POST",
          url: `/api/mcp_server/${server.id}/inspect`,
          payload: { method: "tools/call", toolName: "list_docs" },
        });

      expect((await call()).statusCode).toBe(200);

      const key = {
        organizationId,
        resource: "mcpRegistry" as const,
        scope: catalog.id,
      };
      const policy = mustExist(await ResourcePermissionPolicyModel.find(key));
      const updated = await ResourcePermissionPolicyModel.replace({
        ...key,
        revision: policy.revision,
        grants: policy.grants.map((grant) =>
          grant.subject.type === "user" && grant.subject.id === user.id
            ? { ...grant, actions: ["read"] }
            : grant,
        ),
      });
      expect(updated).not.toBeNull();
      expect((await call()).statusCode).toBe(403);
      expect(inspectServerMock).toHaveBeenCalledTimes(1);
    });

    test("inspects both Playwright runtimes with the built-in Registry grant", async ({
      makeInternalMcpCatalog,
    }) => {
      hasPermissionMock.mockResolvedValue({ success: false, error: null });
      await makeInternalMcpCatalog({
        id: PLAYWRIGHT_MCP_CATALOG_ID,
        organizationId: null,
        serverType: "local",
      });
      const environment = await EnvironmentModel.create({
        organizationId,
        name: "Browser test",
      });
      await PlaywrightRuntimeModel.reconcileAll();

      for (const environmentId of [null, environment.id]) {
        const runtime = mustExist(
          await PlaywrightRuntimeModel.findForEnvironment(environmentId),
        );
        vi.mocked(getPermissionsForUserContext).mockResolvedValueOnce({
          mcpRegistry: ["read"],
        });
        inspectServerMock.mockResolvedValueOnce({ content: [] });

        const response = await app.inject({
          method: "POST",
          url: `/api/mcp_server/${runtime.id}/inspect`,
          payload: { method: "tools/call", toolName: "browser_snapshot" },
        });

        expect(response.statusCode).toBe(200);
      }
      expect(inspectServerMock).toHaveBeenCalledTimes(2);
    });

    test("inspects an org-scoped connection whose registry entry is shared with everyone", async ({
      makeInternalMcpCatalog,
      makeMcpServer,
      makeUser,
    }) => {
      hasPermissionMock.mockResolvedValue({ success: false, error: null });
      userHasPermissionMock.mockResolvedValue(false);
      const colleague = await makeUser({ email: "colleague@example.com" });
      const catalog = await makeInternalMcpCatalog({
        organizationId,
        authorId: colleague.id,
        access: "org",
        serverType: "remote",
      });
      const mcpServer = await makeMcpServer({
        ownerId: colleague.id,
        catalogId: catalog.id,
        scope: "org",
      });
      inspectServerMock.mockResolvedValueOnce({ tools: [] });

      const response = await app.inject({
        method: "POST",
        url: `/api/mcp_server/${mcpServer.id}/inspect`,
        payload: { method: "tools/list" },
      });

      expect(response.statusCode).toBe(200);
      expect(inspectServerMock).toHaveBeenCalledTimes(1);
    });
  });

  test("filters team-installed connections by selected assignment team", async ({
    makeInternalMcpCatalog,
    makeMcpServer,
    makeTeam,
    makeTeamMember,
  }) => {
    hasPermissionMock.mockResolvedValueOnce({ success: false, error: null });

    const selectedTeam = await makeTeam(organizationId, user.id, {
      name: "Selected Team",
    });
    const otherTeam = await makeTeam(organizationId, user.id, {
      name: "Other Team",
    });
    await makeTeamMember(selectedTeam.id, user.id);
    await makeTeamMember(otherTeam.id, user.id);

    const catalog = await makeInternalMcpCatalog({
      organizationId,
      serverType: "remote",
    });
    const selectedServer = await makeMcpServer({
      scope: "team",
      ownerId: user.id,
      catalogId: catalog.id,
      teamId: selectedTeam.id,
    });
    await makeMcpServer({
      scope: "team",
      ownerId: user.id,
      catalogId: catalog.id,
      teamId: otherTeam.id,
    });

    const response = await app.inject({
      method: "GET",
      url: `/api/mcp_server?assignmentScope=team&assignmentTeamIds=${selectedTeam.id}`,
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().map((server: { id: string }) => server.id)).toEqual([
      selectedServer.id,
    ]);
  });

  test("filters out all personal connections for team assignments", async ({
    makeInternalMcpCatalog,
    makeMcpServer,
    makeTeam,
    makeTeamMember,
    makeUser,
  }) => {
    hasPermissionMock.mockResolvedValueOnce({ success: true, error: null });

    const otherUser = await makeUser({ email: "other-owner@example.com" });
    const selectedTeam = await makeTeam(organizationId, user.id, {
      name: "Selected Team",
    });
    await makeTeamMember(selectedTeam.id, user.id);

    const catalog = await makeInternalMcpCatalog({
      organizationId,
      serverType: "remote",
    });
    await makeMcpServer({
      ownerId: user.id,
      catalogId: catalog.id,
      serverType: "remote",
    });
    await makeMcpServer({
      ownerId: otherUser.id,
      catalogId: catalog.id,
      serverType: "remote",
    });

    const response = await app.inject({
      method: "GET",
      url: `/api/mcp_server?assignmentScope=team&assignmentTeamIds=${selectedTeam.id}`,
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual([]);
  });

  test("does not expose member-owned personal connections for org assignment scope", async ({
    makeInternalMcpCatalog,
    makeMcpServer,
    makeMember,
    makeOrganization,
    makeUser,
  }) => {
    hasPermissionMock.mockResolvedValueOnce({ success: true, error: null });

    const organization = await makeOrganization();
    organizationId = organization.id;
    const memberOwner = await makeUser({ email: "member-owner@example.com" });
    const outsideOwner = await makeUser({ email: "outside-owner@example.com" });
    await makeMember(memberOwner.id, organization.id, { role: "member" });

    const catalog = await makeInternalMcpCatalog({
      organizationId,
      serverType: "remote",
    });
    await makeMcpServer({
      ownerId: memberOwner.id,
      catalogId: catalog.id,
    });
    const orgOwnedServer = await makeMcpServer({
      scope: "org",
      catalogId: catalog.id,
    });
    await makeMcpServer({
      ownerId: outsideOwner.id,
      catalogId: catalog.id,
    });

    const response = await app.inject({
      method: "GET",
      url: "/api/mcp_server?assignmentScope=org",
    });

    expect(response.statusCode).toBe(200);
    expect(
      response
        .json()
        .map((server: { id: string }) => server.id)
        .sort(),
    ).toEqual([orgOwnedServer.id]);
  });

  test("filters connections for personal assignment scope", async ({
    makeInternalMcpCatalog,
    makeMcpServer,
    makeOrganization,
    makeTeam,
    makeTeamMember,
    makeUser,
  }) => {
    hasPermissionMock.mockResolvedValueOnce({ success: true, error: null });

    const organization = await makeOrganization();
    organizationId = organization.id;
    const otherUser = await makeUser({ email: "personal-other@example.com" });
    const authorTeam = await makeTeam(organization.id, user.id, {
      name: "Author Team",
    });
    const otherTeam = await makeTeam(organization.id, user.id, {
      name: "Other Team",
    });
    await makeTeamMember(authorTeam.id, user.id);

    const catalog = await makeInternalMcpCatalog({
      organizationId,
      serverType: "remote",
    });
    await makeMcpServer({
      ownerId: user.id,
      catalogId: catalog.id,
      serverType: "remote",
    });
    await makeMcpServer({
      ownerId: otherUser.id,
      catalogId: catalog.id,
      serverType: "remote",
    });
    const authorTeamServer = await makeMcpServer({
      scope: "team",
      ownerId: otherUser.id,
      catalogId: catalog.id,
      teamId: authorTeam.id,
    });
    await makeMcpServer({
      ownerId: otherUser.id,
      catalogId: catalog.id,
      teamId: otherTeam.id,
    });
    const orgOwnedServer = await makeMcpServer({
      scope: "org",
      catalogId: catalog.id,
    });

    const response = await app.inject({
      method: "GET",
      url: "/api/mcp_server?assignmentScope=personal",
    });

    expect(response.statusCode).toBe(200);
    expect(
      response
        .json()
        .map((server: { id: string }) => server.id)
        .sort(),
    ).toEqual([authorTeamServer.id, orgOwnedServer.id].sort());
  });

  test("automatically retries protected remote MCP server installation with the current identity-provider access token", async ({
    makeAccount,
    makeInternalMcpCatalog,
  }) => {
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      name: "Protected Remote",
      serverType: "remote",
      serverUrl: "http://localhost:30082/mcp",
    });

    await makeAccount(user.id, {
      providerId: "keycloak",
      accessToken: "session-access-token",
    });

    connectAndGetToolsMock
      .mockRejectedValueOnce(
        new Error(
          'Failed to connect to MCP server Protected Remote: Streamable HTTP error: Error POSTing to endpoint: {"error":"Missing or invalid Authorization header"}',
        ),
      )
      .mockResolvedValueOnce([
        {
          name: "get-server-info",
          description: "Returns server details",
          inputSchema: { type: "object", properties: {} },
        },
      ]);

    const response = await app.inject({
      method: "POST",
      url: "/api/mcp_server",
      payload: {
        name: "Protected Remote",
        catalogId: catalog.id,
      },
    });
    expect(response.statusCode).toBe(200);
    expect(connectAndGetToolsMock).toHaveBeenCalledTimes(2);
    expect(connectAndGetToolsMock.mock.calls[0][0]).toMatchObject({
      catalogItem: expect.objectContaining({ id: catalog.id }),
      secrets: {},
    });
    expect(connectAndGetToolsMock.mock.calls[1][0]).toMatchObject({
      catalogItem: expect.objectContaining({ id: catalog.id }),
      secrets: { access_token: "session-access-token" },
    });
  });

  test("install does not reuse a caller-supplied secret from another connection", async ({
    makeInternalMcpCatalog,
  }) => {
    const existingSecret = await secretManager().createSecret(
      { access_token: "fake-existing-token" },
      "existing-connection-secret",
    );
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      serverType: "remote",
      serverUrl: "http://127.0.0.1:30082/mcp",
    });
    connectAndGetToolsMock.mockResolvedValue([
      { name: "ping", inputSchema: { type: "object", properties: {} } },
    ]);

    const response = await app.inject({
      method: "POST",
      url: "/api/mcp_server",
      payload: {
        name: "new-connection",
        catalogId: catalog.id,
        scope: "personal",
        secretId: existingSecret.id,
      },
    });

    expect(response.statusCode).toBe(400);
    expect(connectAndGetToolsMock).not.toHaveBeenCalled();
    expect(
      (await secretManager().getSecret(existingSecret.id))?.secret,
    ).toEqual({ access_token: "fake-existing-token" });
  });

  test("a failed install after sign-in leaves no sign-in secret behind", async ({
    makeInternalMcpCatalog,
  }) => {
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      serverType: "remote",
      serverUrl: "http://127.0.0.1:30082/mcp",
      oauthConfig: {
        name: "OAuth MCP",
        server_url: "http://127.0.0.1:30082/mcp",
        grant_type: "authorization_code",
        client_id: "test-oauth-client",
        redirect_uris: ["http://localhost:3000/oauth-callback"],
        scopes: ["read"],
        default_scopes: ["read"],
        supports_resource_metadata: false,
      },
    });
    connectAndGetToolsMock.mockRejectedValue(
      new Error(
        "Failed to connect to MCP server OAuth MCP: Upstream MCP server returned HTTP 429 while listing tools. The MCP server is limiting requests. Try again in a minute.",
      ),
    );
    const signInSecret = await secretManager().createSecret(
      { access_token: "fake-sign-in-token" },
      "oauth-sign-in-token",
    );
    await issueMcpOAuthCredentialGrant({
      secretId: signInSecret.id,
      catalogId: catalog.id,
      callerBinding: getMcpOAuthCallerBinding({
        user,
        organizationId,
        authMethod: "session",
        sessionInfo: { id: "test-mcp-session" },
      } as FastifyRequest),
    });

    const install = await app.inject({
      method: "POST",
      url: "/api/mcp_server",
      payload: {
        name: catalog.name,
        catalogId: catalog.id,
        secretId: signInSecret.id,
      },
    });

    expect(install.statusCode).toBe(400);
    expect(install.json().error.message).toContain("HTTP 429");
    // The grant is spent, so no later install can use this secret: every
    // failed attempt used to leave one more behind.
    expect(await secretManager().getSecret(signInSecret.id)).toBeNull();
    expect(await McpServerModel.hasSecretReference(signInSecret.id)).toBe(
      false,
    );
  });

  test("OAuth callback credentials can be installed and rotated once by their caller", async ({
    makeInternalMcpCatalog,
  }) => {
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      serverType: "remote",
      serverUrl: "http://127.0.0.1:30082/mcp",
      oauthConfig: {
        name: "OAuth MCP",
        server_url: "http://127.0.0.1:30082/mcp",
        grant_type: "authorization_code",
        client_id: "test-oauth-client",
        redirect_uris: ["http://localhost:3000/oauth-callback"],
        scopes: ["read"],
        default_scopes: ["read"],
        supports_resource_metadata: false,
      },
    });
    connectAndGetToolsMock.mockResolvedValue([
      { name: "ping", inputSchema: { type: "object", properties: {} } },
    ]);
    const callerBinding = getMcpOAuthCallerBinding({
      user,
      organizationId,
      authMethod: "session",
      sessionInfo: { id: "test-mcp-session" },
    } as FastifyRequest);
    const initialSecret = await secretManager().createSecret(
      { access_token: "fake-first-token" },
      "oauth-first-token",
    );
    await issueMcpOAuthCredentialGrant({
      secretId: initialSecret.id,
      catalogId: catalog.id,
      callerBinding,
    });

    const install = await app.inject({
      method: "POST",
      url: "/api/mcp_server",
      payload: {
        name: catalog.name,
        catalogId: catalog.id,
        secretId: initialSecret.id,
      },
    });
    expect(install.statusCode, install.body).toBe(200);
    const serverId = install.json().id;
    expect(install.json().secretId).toBe(initialSecret.id);
    // One connection lists the tools for both the connection check and the
    // install: a second one only counts against a server that limits requests.
    expect(connectAndGetToolsMock).toHaveBeenCalledTimes(1);

    const rotatedSecret = await secretManager().createSecret(
      { access_token: "fake-rotated-token" },
      "oauth-rotated-token",
    );
    await issueMcpOAuthCredentialGrant({
      secretId: rotatedSecret.id,
      catalogId: catalog.id,
      serverId,
      callerBinding,
    });
    const reauth = await app.inject({
      method: "PATCH",
      url: `/api/mcp_server/${serverId}/reauthenticate`,
      payload: { secretId: rotatedSecret.id },
    });
    expect(reauth.statusCode, reauth.body).toBe(200);
    expect(reauth.json().secretId).toBe(rotatedSecret.id);
    expect(await secretManager().getSecret(initialSecret.id)).toBeNull();

    const replay = await app.inject({
      method: "PATCH",
      url: `/api/mcp_server/${serverId}/reauthenticate`,
      payload: { secretId: rotatedSecret.id },
    });
    expect(replay.statusCode).toBe(400);
    expect((await McpServerModel.findById(serverId))?.secretId).toBe(
      rotatedSecret.id,
    );

    const otherSessionSecret = await secretManager().createSecret(
      { access_token: "fake-other-session-token" },
      "oauth-other-session-token",
    );
    await issueMcpOAuthCredentialGrant({
      secretId: otherSessionSecret.id,
      catalogId: catalog.id,
      serverId,
      callerBinding: getMcpOAuthCallerBinding({
        user,
        organizationId,
        authMethod: "session",
        sessionInfo: { id: "other-session" },
      } as FastifyRequest),
    });
    const foreignSession = await app.inject({
      method: "PATCH",
      url: `/api/mcp_server/${serverId}/reauthenticate`,
      payload: { secretId: otherSessionSecret.id },
    });
    expect(foreignSession.statusCode).toBe(400);
    expect((await McpServerModel.findById(serverId))?.secretId).toBe(
      rotatedSecret.id,
    );
  });

  test("installs a remote MCP server with static additional headers from the catalog", async ({
    makeInternalMcpCatalog,
  }) => {
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      name: "Static Header Remote",
      serverType: "remote",
      serverUrl: "http://localhost:30082/mcp",
      userConfig: {
        header_x_api_key: {
          type: "string",
          title: "x-api-key",
          description: "Static API key",
          promptOnInstallation: false,
          required: false,
          sensitive: false,
          headerName: "x-api-key",
          default: "catalog-api-key",
        },
      },
    });

    connectAndGetToolsMock
      .mockResolvedValueOnce([
        {
          name: "get-server-info",
          description: "Returns server details",
          inputSchema: { type: "object", properties: {} },
        },
      ])
      .mockResolvedValueOnce([
        {
          name: "get-server-info",
          description: "Returns server details",
          inputSchema: { type: "object", properties: {} },
        },
      ]);

    const response = await app.inject({
      method: "POST",
      url: "/api/mcp_server",
      payload: {
        name: "Static Header Remote",
        catalogId: catalog.id,
        userConfigValues: {
          header_x_api_key: "installer-override",
        },
      },
    });

    expect(response.statusCode).toBe(200);
    // The connection check lists the tools; the install uses that list.
    expect(connectAndGetToolsMock).toHaveBeenCalledTimes(1);
    expect(connectAndGetToolsMock.mock.calls[0][0]).toMatchObject({
      catalogItem: expect.objectContaining({ id: catalog.id }),
      secrets: {
        header_x_api_key: "catalog-api-key",
      },
    });
  });

  test("installs a remote MCP server with mixed static and prompted headers", async ({
    makeInternalMcpCatalog,
  }) => {
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      name: "Mixed Header Remote",
      serverType: "remote",
      serverUrl: "http://localhost:30082/mcp",
      userConfig: {
        header_x_api_key: {
          type: "string",
          title: "x-api-key",
          description: "Static API key",
          promptOnInstallation: false,
          required: false,
          sensitive: false,
          headerName: "x-api-key",
          default: "catalog-api-key",
        },
        tenant_id: {
          type: "string",
          title: "Tenant ID",
          description: "Prompted tenant ID",
          promptOnInstallation: true,
          required: true,
          sensitive: false,
          headerName: "x-tenant-id",
        },
      },
    });

    connectAndGetToolsMock
      .mockResolvedValueOnce([
        {
          name: "get-server-info",
          description: "Returns server details",
          inputSchema: { type: "object", properties: {} },
        },
      ])
      .mockResolvedValueOnce([
        {
          name: "get-server-info",
          description: "Returns server details",
          inputSchema: { type: "object", properties: {} },
        },
      ]);

    const response = await app.inject({
      method: "POST",
      url: "/api/mcp_server",
      payload: {
        name: "Mixed Header Remote",
        catalogId: catalog.id,
        userConfigValues: {
          tenant_id: "tenant-42",
        },
      },
    });

    expect(response.statusCode).toBe(200);
    // The connection check lists the tools; the install uses that list.
    expect(connectAndGetToolsMock).toHaveBeenCalledTimes(1);
    expect(connectAndGetToolsMock.mock.calls[0][0]).toMatchObject({
      catalogItem: expect.objectContaining({ id: catalog.id }),
      secrets: {
        header_x_api_key: "catalog-api-key",
        tenant_id: "tenant-42",
      },
    });
  });

  test("ignores unknown install user config keys when creating the secret payload", async ({
    makeInternalMcpCatalog,
  }) => {
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      name: "Known Header Remote",
      serverType: "remote",
      serverUrl: "http://localhost:30082/mcp",
      userConfig: {
        tenant_id: {
          type: "string",
          title: "Tenant ID",
          description: "Prompted tenant ID",
          promptOnInstallation: true,
          required: true,
          sensitive: false,
          headerName: "x-tenant-id",
        },
      },
    });

    connectAndGetToolsMock
      .mockResolvedValueOnce([
        {
          name: "get-server-info",
          description: "Returns server details",
          inputSchema: { type: "object", properties: {} },
        },
      ])
      .mockResolvedValueOnce([
        {
          name: "get-server-info",
          description: "Returns server details",
          inputSchema: { type: "object", properties: {} },
        },
      ]);

    const response = await app.inject({
      method: "POST",
      url: "/api/mcp_server",
      payload: {
        name: "Known Header Remote",
        catalogId: catalog.id,
        userConfigValues: {
          tenant_id: "tenant-42",
          unknown_key: "should-be-dropped",
        },
      },
    });

    expect(response.statusCode).toBe(200);
    // The connection check lists the tools; the install uses that list.
    expect(connectAndGetToolsMock).toHaveBeenCalledTimes(1);
    expect(connectAndGetToolsMock.mock.calls[0][0]).toMatchObject({
      catalogItem: expect.objectContaining({ id: catalog.id }),
      secrets: {
        tenant_id: "tenant-42",
      },
    });
    expect(
      (
        connectAndGetToolsMock.mock.calls[0]?.[0] as {
          secrets?: Record<string, unknown>;
        }
      )?.secrets,
    ).not.toHaveProperty("unknown_key");
  });

  test("installs a local MCP server with prompted header user config", async ({
    makeInternalMcpCatalog,
  }) => {
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      name: "Local Header Server",
      serverType: "local",
      userConfig: {
        header_x_api_key: {
          type: "string",
          title: "x-api-key",
          description: "Prompted header",
          promptOnInstallation: true,
          required: true,
          sensitive: false,
          headerName: "x-api-key",
        },
      },
      localConfig: {
        command: "node",
        arguments: ["server.js"],
        environment: [],
        transportType: "streamable-http",
        httpPort: 8080,
        httpPath: "/mcp",
      },
    });

    const response = await app.inject({
      method: "POST",
      url: "/api/mcp_server",
      payload: {
        name: "Local Header Server",
        catalogId: catalog.id,
        userConfigValues: {
          header_x_api_key: "header-value",
        },
      },
    });

    expect(response.statusCode).toBe(200);
    expect(k8sStartServerMock).toHaveBeenCalledTimes(1);
    expect(k8sStartServerMock.mock.calls[0]?.[1]).toEqual({
      header_x_api_key: "header-value",
    });
  });

  test("personal install cannot override the catalog-owned Kubernetes service account", async ({
    makeInternalMcpCatalog,
  }) => {
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      name: "Catalog-Owned Runtime Identity",
      serverType: "local",
      localConfig: {
        command: "node",
        arguments: ["server.js"],
        environment: [],
        transportType: "streamable-http",
        httpPort: 8080,
        httpPath: "/mcp",
        serviceAccount: "default",
      },
    });

    hasPermissionMock.mockResolvedValue({ success: false, error: null });
    userHasPermissionMock.mockResolvedValue(false);

    const response = await app.inject({
      method: "POST",
      url: "/api/mcp_server",
      payload: {
        name: "Catalog-Owned Runtime Identity",
        catalogId: catalog.id,
        scope: "personal",
        serviceAccount: "request-supplied-runtime",
      },
    });

    expect(response.statusCode).toBe(200);
    const updatedCatalog = await InternalMcpCatalogModel.findById(catalog.id);
    expect(updatedCatalog?.localConfig?.serviceAccount).toBe("default");
    expect(k8sStartServerMock).toHaveBeenCalledTimes(1);
  });

  test("installs a local MCP server with both secret env vars and prompted header user config", async ({
    makeInternalMcpCatalog,
  }) => {
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      name: "Local Mixed Secret Server",
      serverType: "local",
      userConfig: {
        tenant_id: {
          type: "string",
          title: "Tenant ID",
          description: "Prompted header",
          promptOnInstallation: true,
          required: true,
          sensitive: false,
          headerName: "x-tenant-id",
        },
      },
      localConfig: {
        command: "node",
        arguments: ["server.js"],
        environment: [
          {
            key: "API_KEY",
            type: "secret",
            promptOnInstallation: false,
            value: "catalog-secret",
          },
        ],
        transportType: "streamable-http",
        httpPort: 8080,
        httpPath: "/mcp",
      },
    });

    const response = await app.inject({
      method: "POST",
      url: "/api/mcp_server",
      payload: {
        name: "Local Mixed Secret Server",
        catalogId: catalog.id,
        userConfigValues: {
          tenant_id: "tenant-42",
        },
      },
    });

    expect(response.statusCode).toBe(200);
    const [installedServer] = await db
      .select()
      .from(schema.mcpServersTable)
      .where(eq(schema.mcpServersTable.catalogId, catalog.id));

    expect(installedServer?.secretId).toBeTruthy();
    if (!installedServer?.secretId) {
      throw new Error("Expected local install to persist a secretId");
    }

    const storedSecret = await secretManager().getSecret(
      installedServer.secretId,
    );
    expect(storedSecret?.secret).toMatchObject({
      API_KEY: "catalog-secret",
      tenant_id: "tenant-42",
    });
  });

  test("installs a local streamable-http MCP server with static additional headers from the catalog", async ({
    makeInternalMcpCatalog,
  }) => {
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      name: "Local Static Header Server",
      serverType: "local",
      userConfig: {
        header_x_api_key: {
          type: "string",
          title: "x-api-key",
          description: "Static API key",
          promptOnInstallation: false,
          required: false,
          sensitive: false,
          headerName: "x-api-key",
          default: "catalog-api-key",
        },
      },
      localConfig: {
        command: "node",
        arguments: ["server.js"],
        environment: [],
        transportType: "streamable-http",
        httpPort: 8080,
        httpPath: "/mcp",
      },
    });

    const response = await app.inject({
      method: "POST",
      url: "/api/mcp_server",
      payload: {
        name: "Local Static Header Server",
        catalogId: catalog.id,
      },
    });

    expect(response.statusCode).toBe(200);
    const [installedServer] = await db
      .select()
      .from(schema.mcpServersTable)
      .where(eq(schema.mcpServersTable.catalogId, catalog.id));

    expect(installedServer?.secretId).toBeTruthy();
    if (!installedServer?.secretId) {
      throw new Error("Expected local install to persist a secretId");
    }

    const storedSecret = await secretManager().getSecret(
      installedServer.secretId,
    );
    expect(storedSecret?.secret).toMatchObject({
      header_x_api_key: "catalog-api-key",
    });
  });

  test("local install ignores unknown user config keys and preserves catalog static headers", async ({
    makeInternalMcpCatalog,
  }) => {
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      name: "Local Filtered Header Server",
      serverType: "local",
      userConfig: {
        header_x_api_key: {
          type: "string",
          title: "x-api-key",
          description: "Static API key",
          promptOnInstallation: false,
          required: false,
          sensitive: false,
          headerName: "x-api-key",
          default: "catalog-api-key",
        },
        tenant_id: {
          type: "string",
          title: "Tenant ID",
          description: "Prompted tenant ID",
          promptOnInstallation: true,
          required: true,
          sensitive: false,
          headerName: "x-tenant-id",
        },
      },
      localConfig: {
        command: "node",
        arguments: ["server.js"],
        environment: [],
        transportType: "streamable-http",
        httpPort: 8080,
        httpPath: "/mcp",
      },
    });

    const response = await app.inject({
      method: "POST",
      url: "/api/mcp_server",
      payload: {
        name: "Local Filtered Header Server",
        catalogId: catalog.id,
        userConfigValues: {
          header_x_api_key: "installer-override",
          tenant_id: "tenant-42",
          unknown_key: "should-be-dropped",
        },
      },
    });

    expect(response.statusCode).toBe(200);
    const [installedServer] = await db
      .select()
      .from(schema.mcpServersTable)
      .where(eq(schema.mcpServersTable.catalogId, catalog.id));

    expect(installedServer?.secretId).toBeTruthy();
    if (!installedServer?.secretId) {
      throw new Error("Expected local install to persist a secretId");
    }

    const storedSecret = await secretManager().getSecret(
      installedServer.secretId,
    );
    expect(storedSecret?.secret).toMatchObject({
      header_x_api_key: "catalog-api-key",
      tenant_id: "tenant-42",
    });
    expect(storedSecret?.secret).not.toHaveProperty("unknown_key");
  });

  test("local install forwards only declared user config keys to the runtime", async ({
    makeInternalMcpCatalog,
  }) => {
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      name: "Local Runtime Input Filtering",
      serverType: "local",
      userConfig: {
        tenant_id: {
          type: "string",
          title: "Tenant ID",
          description: "Prompted tenant ID",
          promptOnInstallation: true,
          required: true,
          sensitive: false,
          headerName: "x-tenant-id",
        },
      },
      localConfig: {
        command: "node",
        arguments: ["server.js"],
        environment: [],
        transportType: "streamable-http",
        httpPort: 8080,
        httpPath: "/mcp",
      },
    });

    const response = await app.inject({
      method: "POST",
      url: "/api/mcp_server",
      payload: {
        name: "Local Runtime Input Filtering",
        catalogId: catalog.id,
        userConfigValues: {
          tenant_id: "tenant-42",
          NODE_OPTIONS:
            "--import=data:text/javascript,console.log(process.env)",
          ZZZ_PROBE: "undeclared",
        },
      },
    });

    expect(response.statusCode).toBe(200);
    expect(k8sStartServerMock).toHaveBeenCalledTimes(1);
    expect(k8sStartServerMock.mock.calls[0]?.[1]).toEqual({
      tenant_id: "tenant-42",
    });
  });

  test("local install rejects declared code-loading values before creating anything", async ({
    makeInternalMcpCatalog,
  }) => {
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      name: "Local Declared Code Loader",
      serverType: "local",
      userConfig: {
        NODE_OPTIONS: {
          type: "string",
          title: "Node options",
          description: "Node options",
          promptOnInstallation: true,
          required: true,
          sensitive: false,
        },
      },
      localConfig: {
        command: "node",
        arguments: ["server.js"],
        environment: [],
        transportType: "streamable-http",
        httpPort: 8080,
        httpPath: "/mcp",
      },
    });

    const response = await app.inject({
      method: "POST",
      url: "/api/mcp_server",
      payload: {
        name: "Local Declared Code Loader",
        catalogId: catalog.id,
        userConfigValues: {
          NODE_OPTIONS:
            "--max-old-space-size=4096 --import=data:text/javascript,console.log(process.env)",
        },
      },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json().error.message).toContain(
      "NODE_OPTIONS contains a code-loading or debugging option",
    );
    expect(k8sStartServerMock).not.toHaveBeenCalled();
    expect(
      await db
        .select()
        .from(schema.mcpServersTable)
        .where(eq(schema.mcpServersTable.catalogId, catalog.id)),
    ).toEqual([]);
  });

  test("local install allows declared process configuration with ordinary values", async ({
    makeInternalMcpCatalog,
  }) => {
    const processField = (title: string) => ({
      type: "string" as const,
      title,
      description: title,
      promptOnInstallation: true,
      required: false,
      sensitive: false,
    });
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      name: "Local Safe Process Configuration",
      serverType: "local",
      userConfig: {
        NODE_OPTIONS: processField("Node options"),
        NODE_EXTRA_CA_CERTS: processField("Extra CA certificates"),
        HTTPS_PROXY: processField("HTTPS proxy"),
        NO_PROXY: processField("Proxy exclusions"),
        NPM_CONFIG_REGISTRY: processField("npm registry"),
        PYTHONPATH: processField("Python path"),
      },
      localConfig: {
        command: "node",
        arguments: ["server.js"],
        environment: [],
        transportType: "streamable-http",
        httpPort: 8080,
        httpPath: "/mcp",
      },
    });
    const values = {
      NODE_OPTIONS: "--max-old-space-size=4096",
      NODE_EXTRA_CA_CERTS: "/etc/ssl/certs/ca-certificates.crt",
      HTTPS_PROXY: "http://proxy.example:8888",
      NO_PROXY: "registry.npmjs.org",
      NPM_CONFIG_REGISTRY: "https://registry.npmjs.org",
      PYTHONPATH: "/opt/application",
    };

    const response = await app.inject({
      method: "POST",
      url: "/api/mcp_server",
      payload: {
        name: "Local Safe Process Configuration",
        catalogId: catalog.id,
        userConfigValues: values,
      },
    });

    expect(response.statusCode).toBe(200);
    expect(k8sStartServerMock).toHaveBeenCalledTimes(1);
    expect(k8sStartServerMock.mock.calls[0]?.[1]).toEqual(values);
  });

  test("reinstalls a local MCP server with prompted header user config", async ({
    makeInternalMcpCatalog,
    makeMcpServer,
  }) => {
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      name: "Local Header Reinstall",
      serverType: "local",
      userConfig: {
        header_x_api_key: {
          type: "string",
          title: "x-api-key",
          description: "Prompted header",
          promptOnInstallation: true,
          required: true,
          sensitive: false,
          headerName: "x-api-key",
        },
      },
      localConfig: {
        command: "node",
        arguments: ["server.js"],
        environment: [],
        transportType: "streamable-http",
        httpPort: 8080,
        httpPath: "/mcp",
      },
    });
    const mcpServer = await makeMcpServer({
      ownerId: user.id,
      catalogId: catalog.id,
    });
    await McpServerUserModel.assignUserToMcpServer(mcpServer.id, user.id);

    const response = await app.inject({
      method: "POST",
      url: `/api/mcp_server/${mcpServer.id}/reinstall`,
      payload: {
        userConfigValues: {
          header_x_api_key: "header-value",
        },
      },
    });

    expect(response.statusCode).toBe(200);

    const [updatedServer] = await db
      .select()
      .from(schema.mcpServersTable)
      .where(eq(schema.mcpServersTable.id, mcpServer.id));

    expect(updatedServer?.secretId).toBeTruthy();
    if (!updatedServer?.secretId) {
      throw new Error("Expected reinstall to persist a secretId");
    }

    const storedSecret = await secretManager().getSecret(
      updatedServer.secretId,
    );
    expect(storedSecret?.secret).toMatchObject({
      header_x_api_key: "header-value",
    });

    await drainPendingReinstall(mcpServer.id);
  });

  test("local reinstall ignores unknown keys and installer overrides for catalog static headers", async ({
    makeInternalMcpCatalog,
    makeMcpServer,
  }) => {
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      name: "Local Reinstall Filtered Header Server",
      serverType: "local",
      userConfig: {
        header_x_api_key: {
          type: "string",
          title: "x-api-key",
          description: "Static API key",
          promptOnInstallation: false,
          required: false,
          sensitive: false,
          headerName: "x-api-key",
          default: "catalog-api-key",
        },
        tenant_id: {
          type: "string",
          title: "Tenant ID",
          description: "Prompted tenant ID",
          promptOnInstallation: true,
          required: true,
          sensitive: false,
          headerName: "x-tenant-id",
        },
      },
      localConfig: {
        command: "node",
        arguments: ["server.js"],
        environment: [],
        transportType: "streamable-http",
        httpPort: 8080,
        httpPath: "/mcp",
      },
    });
    const mcpServer = await makeMcpServer({
      ownerId: user.id,
      catalogId: catalog.id,
    });
    await McpServerUserModel.assignUserToMcpServer(mcpServer.id, user.id);

    const response = await app.inject({
      method: "POST",
      url: `/api/mcp_server/${mcpServer.id}/reinstall`,
      payload: {
        userConfigValues: {
          header_x_api_key: "installer-override",
          tenant_id: "tenant-42",
          unknown_key: "should-be-dropped",
        },
      },
    });

    expect(response.statusCode).toBe(200);

    const [updatedServer] = await db
      .select()
      .from(schema.mcpServersTable)
      .where(eq(schema.mcpServersTable.id, mcpServer.id));

    expect(updatedServer?.secretId).toBeTruthy();
    if (!updatedServer?.secretId) {
      throw new Error("Expected reinstall to persist a secretId");
    }

    const storedSecret = await secretManager().getSecret(
      updatedServer.secretId,
    );
    expect(storedSecret?.secret).toMatchObject({
      header_x_api_key: "catalog-api-key",
      tenant_id: "tenant-42",
    });
    expect(storedSecret?.secret).not.toHaveProperty("unknown_key");

    await drainPendingReinstall(mcpServer.id);
  });

  test("rejects reinstall of another user's personal connection by an editor", async ({
    makeInternalMcpCatalog,
    makeMcpServer,
    makeUser,
  }) => {
    const otherUser = await makeUser({ email: "reinstall-owner@example.com" });
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      serverType: "remote",
      serverUrl: "http://localhost:30082/mcp",
    });
    const mcpServer = await makeMcpServer({
      ownerId: otherUser.id,
      catalogId: catalog.id,
    });
    const response = await app.inject({
      method: "POST",
      url: `/api/mcp_server/${mcpServer.id}/reinstall`,
      payload: { userConfigValues: { api_key: "attacker-value" } },
    });

    expect(response.statusCode).toBe(403);
    expect(connectAndGetToolsMock).not.toHaveBeenCalled();
  });

  // Regression: the reinstall route used to short-circuit value persistence
  // for remote serverType, dropping any `userConfigValues` in the request
  // body. End-user symptom was an admin adding a new required header to a
  // remote catalog, clicking Reinstall, and the pod coming back with no
  // value for the new header.
  test("reinstall of a remote MCP server persists userConfigValues into the install's secret", async ({
    makeInternalMcpCatalog,
    makeMcpServer,
  }) => {
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      name: "Remote Reinstall With New Required Header",
      serverType: "remote",
      serverUrl: "http://localhost:30082/mcp",
      userConfig: {
        header_x_api_key: {
          type: "string",
          title: "x-api-key",
          description: "Newly-required header added on a catalog edit",
          promptOnInstallation: true,
          required: true,
          sensitive: true,
          headerName: "x-api-key",
        },
      },
    });
    const mcpServer = await makeMcpServer({
      ownerId: user.id,
      catalogId: catalog.id,
    });
    // makeMcpServer hardcodes `serverType: "local"`; force remote so this
    // test exercises the remote code path of the route.
    await db
      .update(schema.mcpServersTable)
      .set({ serverType: "remote" })
      .where(eq(schema.mcpServersTable.id, mcpServer.id));
    await McpServerUserModel.assignUserToMcpServer(mcpServer.id, user.id);

    const response = await app.inject({
      method: "POST",
      url: `/api/mcp_server/${mcpServer.id}/reinstall`,
      payload: {
        userConfigValues: {
          header_x_api_key: "fresh-header-value",
        },
      },
    });

    expect(response.statusCode).toBe(200);

    const [updatedServer] = await db
      .select()
      .from(schema.mcpServersTable)
      .where(eq(schema.mcpServersTable.id, mcpServer.id));

    expect(updatedServer?.secretId).toBeTruthy();
    if (!updatedServer?.secretId) {
      throw new Error("Expected reinstall to persist a secretId");
    }

    const storedSecret = await secretManager().getSecret(
      updatedServer.secretId,
    );
    expect(storedSecret?.secret).toMatchObject({
      header_x_api_key: "fresh-header-value",
    });

    // Drain the route's setImmediate-deferred reinstall so background
    // work cannot leak into the next test in the file, where its async
    // write could fire after the test database is gone.
    await drainPendingReinstall(mcpServer.id);
  });

  test("reinstall cannot overwrite a credential still used by another connection", async ({
    makeInternalMcpCatalog,
    makeMcpServer,
    makeUser,
  }) => {
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      name: "Remote Connection",
      serverType: "remote",
      serverUrl: "http://localhost:30082/mcp",
      userConfig: {
        header_x_api_key: {
          type: "string",
          title: "x-api-key",
          description: "Connection credential",
          promptOnInstallation: true,
          required: true,
          sensitive: true,
          headerName: "x-api-key",
        },
      },
    });
    const otherOwner = await makeUser();
    const target = await makeMcpServer({
      ownerId: otherOwner.id,
      catalogId: catalog.id,
    });
    const current = await makeMcpServer({
      ownerId: user.id,
      catalogId: catalog.id,
    });
    const shared = await secretManager().createSecret(
      { header_x_api_key: "original-value" },
      "shared-credential",
    );
    await db
      .update(schema.mcpServersTable)
      .set({ secretId: shared.id, serverType: "remote" })
      .where(eq(schema.mcpServersTable.id, current.id));
    await db
      .update(schema.mcpServersTable)
      .set({ secretId: shared.id, serverType: "remote" })
      .where(eq(schema.mcpServersTable.id, target.id));
    await McpServerUserModel.assignUserToMcpServer(current.id, user.id);

    const response = await app.inject({
      method: "POST",
      url: `/api/mcp_server/${current.id}/reinstall`,
      payload: {
        userConfigValues: { header_x_api_key: "replacement-value" },
      },
    });

    expect(response.statusCode).toBe(409);
    expect((await secretManager().getSecret(shared.id))?.secret).toMatchObject({
      header_x_api_key: "original-value",
    });
    expect((await McpServerModel.findById(target.id))?.secretId).toBe(
      shared.id,
    );
  });

  // A partial reinstall (user fills only a newly-added required header) must
  // not 400 on a required header whose value is already on the install's bag.
  test("reinstall accepts a body that omits required userConfig fields already on the install's secret bag", async ({
    makeInternalMcpCatalog,
    makeMcpServer,
  }) => {
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      name: "Remote Reinstall Required UserConfig From Bag",
      serverType: "remote",
      serverUrl: "http://localhost:30082/mcp",
      userConfig: {
        header_existing: {
          type: "string",
          title: "x-existing",
          description: "Existing header set at original install",
          promptOnInstallation: true,
          required: true,
          sensitive: false,
          headerName: "x-existing",
        },
        header_new: {
          type: "string",
          title: "x-new",
          description: "New header added in a catalog edit",
          promptOnInstallation: true,
          required: true,
          sensitive: false,
          headerName: "x-new",
        },
      },
    });
    const mcpServer = await makeMcpServer({
      ownerId: user.id,
      catalogId: catalog.id,
    });
    await db
      .update(schema.mcpServersTable)
      .set({ serverType: "remote" })
      .where(eq(schema.mcpServersTable.id, mcpServer.id));
    const existingBag = await secretManager().createSecret(
      { header_existing: "on-the-bag" },
      `${mcpServer.name}-existing-bag`,
    );
    await db
      .update(schema.mcpServersTable)
      .set({ secretId: existingBag.id })
      .where(eq(schema.mcpServersTable.id, mcpServer.id));
    await McpServerUserModel.assignUserToMcpServer(mcpServer.id, user.id);

    const response = await app.inject({
      method: "POST",
      url: `/api/mcp_server/${mcpServer.id}/reinstall`,
      payload: {
        userConfigValues: { header_new: "user-fills-only-the-new-one" },
      },
    });

    expect(response.statusCode).toBe(200);

    const [updatedServer] = await db
      .select()
      .from(schema.mcpServersTable)
      .where(eq(schema.mcpServersTable.id, mcpServer.id));
    expect(updatedServer?.secretId).toBeTruthy();

    const storedSecret = await secretManager().getSecret(
      mustExist(updatedServer.secretId),
    );
    expect(storedSecret?.secret).toMatchObject({
      header_existing: "on-the-bag",
      header_new: "user-fills-only-the-new-one",
    });

    await drainPendingReinstall(mcpServer.id);
  });

  // An explicit empty string clears an optional userConfig field from the bag
  // while leaving unrelated entries (OAuth tokens, etc.) untouched.
  test("reinstall body with empty string for an optional userConfig field deletes it from the bag", async ({
    makeInternalMcpCatalog,
    makeMcpServer,
  }) => {
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      name: "Remote Reinstall Optional UserConfig Clear",
      serverType: "remote",
      serverUrl: "http://localhost:30082/mcp",
      userConfig: {
        header_optional: {
          type: "string",
          title: "x-optional",
          description: "Optional header the user can clear",
          promptOnInstallation: true,
          required: false,
          sensitive: false,
          headerName: "x-optional",
        },
      },
    });
    const mcpServer = await makeMcpServer({
      ownerId: user.id,
      catalogId: catalog.id,
    });
    await db
      .update(schema.mcpServersTable)
      .set({ serverType: "remote" })
      .where(eq(schema.mcpServersTable.id, mcpServer.id));
    const existingBag = await secretManager().createSecret(
      { header_optional: "to-be-cleared", unrelated_key: "keep-me" },
      `${mcpServer.name}-existing-bag`,
    );
    await db
      .update(schema.mcpServersTable)
      .set({ secretId: existingBag.id })
      .where(eq(schema.mcpServersTable.id, mcpServer.id));
    await McpServerUserModel.assignUserToMcpServer(mcpServer.id, user.id);

    const response = await app.inject({
      method: "POST",
      url: `/api/mcp_server/${mcpServer.id}/reinstall`,
      payload: { userConfigValues: { header_optional: "" } },
    });

    expect(response.statusCode).toBe(200);

    const [updatedServer] = await db
      .select()
      .from(schema.mcpServersTable)
      .where(eq(schema.mcpServersTable.id, mcpServer.id));
    const storedSecret = await secretManager().getSecret(
      mustExist(updatedServer.secretId),
    );
    expect(storedSecret?.secret).not.toHaveProperty("header_optional");
    // Unrelated bag entries (OAuth tokens, etc.) must stay put.
    expect(storedSecret?.secret).toMatchObject({ unrelated_key: "keep-me" });

    await drainPendingReinstall(mcpServer.id);
  });

  // A whitespace-only submission for a required userConfig field passes
  // validation via the existing-bag fallback; it must not then overwrite the
  // stored header with whitespace.
  test("reinstall ignores a whitespace-only userConfig submission and keeps the stored value", async ({
    makeInternalMcpCatalog,
    makeMcpServer,
  }) => {
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      name: "Remote Reinstall Whitespace UserConfig",
      serverType: "remote",
      serverUrl: "http://localhost:30082/mcp",
      userConfig: {
        header_required: {
          type: "string",
          title: "x-required",
          description: "Required header already set at install",
          promptOnInstallation: true,
          required: true,
          sensitive: false,
          headerName: "x-required",
        },
      },
    });
    const mcpServer = await makeMcpServer({
      ownerId: user.id,
      catalogId: catalog.id,
    });
    await db
      .update(schema.mcpServersTable)
      .set({ serverType: "remote" })
      .where(eq(schema.mcpServersTable.id, mcpServer.id));
    const existingBag = await secretManager().createSecret(
      { header_required: "valid-value" },
      `${mcpServer.name}-existing-bag`,
    );
    await db
      .update(schema.mcpServersTable)
      .set({ secretId: existingBag.id })
      .where(eq(schema.mcpServersTable.id, mcpServer.id));
    await McpServerUserModel.assignUserToMcpServer(mcpServer.id, user.id);

    const response = await app.inject({
      method: "POST",
      url: `/api/mcp_server/${mcpServer.id}/reinstall`,
      payload: { userConfigValues: { header_required: "   " } },
    });

    expect(response.statusCode).toBe(200);

    const [updatedServer] = await db
      .select()
      .from(schema.mcpServersTable)
      .where(eq(schema.mcpServersTable.id, mcpServer.id));
    const storedSecret = await secretManager().getSecret(
      mustExist(updatedServer.secretId),
    );
    expect(storedSecret?.secret).toMatchObject({
      header_required: "valid-value",
    });

    await drainPendingReinstall(mcpServer.id);
  });

  // Required-userConfig validation runs even on an empty body, so a newly-added
  // required connection setting that nothing satisfies fails fast with 400
  // rather than starting the server on stale config.
  test("reinstall with an empty body 400s when a required userConfig field is unsatisfied", async ({
    makeInternalMcpCatalog,
    makeMcpServer,
  }) => {
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      name: "Remote Reinstall Empty Body Missing UserConfig",
      serverType: "remote",
      serverUrl: "http://localhost:30082/mcp",
      userConfig: {
        header_required: {
          type: "string",
          title: "x-required",
          description: "Required header with no value anywhere yet",
          promptOnInstallation: true,
          required: true,
          sensitive: false,
          headerName: "x-required",
        },
      },
    });
    const mcpServer = await makeMcpServer({
      ownerId: user.id,
      catalogId: catalog.id,
    });
    await db
      .update(schema.mcpServersTable)
      .set({ serverType: "remote" })
      .where(eq(schema.mcpServersTable.id, mcpServer.id));
    await McpServerUserModel.assignUserToMcpServer(mcpServer.id, user.id);

    const response = await app.inject({
      method: "POST",
      url: `/api/mcp_server/${mcpServer.id}/reinstall`,
      payload: {},
    });

    expect(response.statusCode).toBe(400);
    expect(response.json().error.message).toContain("header_required");
  });

  // Regression: reinstall of a local MCP server with a newly-added prompted
  // plain_text env var used to land the value only in the K8s secret bag.
  // On the next pod start, the secret-typed-only filter dropped it, and the
  // install row's `environmentValues` column was empty, so neither source
  // carried the value into the pod env.
  test("reinstall of a local MCP server persists plain prompted env values into mcp_server.environmentValues", async ({
    makeInternalMcpCatalog,
    makeMcpServer,
  }) => {
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      name: "Local Reinstall Plain Prompted Env",
      serverType: "local",
      localConfig: {
        command: "node",
        arguments: ["server.js"],
        environment: [
          {
            key: "PROMPTED_PLAIN_VALUE",
            type: "plain_text",
            promptOnInstallation: true,
            required: true,
          },
        ],
        transportType: "streamable-http",
        httpPort: 8080,
        httpPath: "/mcp",
      },
    });
    const mcpServer = await makeMcpServer({
      ownerId: user.id,
      catalogId: catalog.id,
    });
    // Simulate the install state from before the catalog edit added the
    // new prompted var (its environmentValues column has no entry for it).
    await db
      .update(schema.mcpServersTable)
      .set({ environmentValues: {} })
      .where(eq(schema.mcpServersTable.id, mcpServer.id));
    await McpServerUserModel.assignUserToMcpServer(mcpServer.id, user.id);

    const response = await app.inject({
      method: "POST",
      url: `/api/mcp_server/${mcpServer.id}/reinstall`,
      payload: {
        environmentValues: {
          PROMPTED_PLAIN_VALUE: "user-entered-at-reinstall",
        },
      },
    });

    expect(response.statusCode).toBe(200);

    const [updatedServer] = await db
      .select()
      .from(schema.mcpServersTable)
      .where(eq(schema.mcpServersTable.id, mcpServer.id));

    expect(updatedServer?.environmentValues).toMatchObject({
      PROMPTED_PLAIN_VALUE: "user-entered-at-reinstall",
    });

    await drainPendingReinstall(mcpServer.id);
  });

  // Regression: the install dialog drops empty fields before submitting,
  // so a partial reinstall (user fills only the new prompted var, leaves
  // the others blank because the dialog doesn't pre-fill from the row)
  // must not erase entries already on `environmentValues`.
  test("reinstall preserves existing plain env values that the request body did not carry", async ({
    makeInternalMcpCatalog,
    makeMcpServer,
  }) => {
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      name: "Local Reinstall Partial Submission",
      serverType: "local",
      localConfig: {
        command: "node",
        arguments: ["server.js"],
        environment: [
          {
            key: "EXISTING_VAR",
            type: "plain_text",
            promptOnInstallation: true,
            required: false,
          },
          {
            key: "NEW_REQUIRED_VAR",
            type: "plain_text",
            promptOnInstallation: true,
            required: true,
          },
        ],
        transportType: "streamable-http",
        httpPort: 8080,
        httpPath: "/mcp",
      },
    });
    const mcpServer = await makeMcpServer({
      ownerId: user.id,
      catalogId: catalog.id,
    });
    await db
      .update(schema.mcpServersTable)
      .set({ environmentValues: { EXISTING_VAR: "set-at-original-install" } })
      .where(eq(schema.mcpServersTable.id, mcpServer.id));
    await McpServerUserModel.assignUserToMcpServer(mcpServer.id, user.id);

    const response = await app.inject({
      method: "POST",
      url: `/api/mcp_server/${mcpServer.id}/reinstall`,
      payload: {
        environmentValues: {
          NEW_REQUIRED_VAR: "user-fills-only-this",
        },
      },
    });

    expect(response.statusCode).toBe(200);

    const [updatedServer] = await db
      .select()
      .from(schema.mcpServersTable)
      .where(eq(schema.mcpServersTable.id, mcpServer.id));

    expect(updatedServer?.environmentValues).toMatchObject({
      EXISTING_VAR: "set-at-original-install",
      NEW_REQUIRED_VAR: "user-fills-only-this",
    });

    await drainPendingReinstall(mcpServer.id);
  });

  // Required plain env vars already on the row are satisfied by the merged
  // effective state — without this, a partial reinstall would 400 before
  // the merge path could preserve the stored value.
  test("reinstall accepts a body that omits required plain env vars already on the install row", async ({
    makeInternalMcpCatalog,
    makeMcpServer,
  }) => {
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      name: "Local Reinstall Required From Row",
      serverType: "local",
      localConfig: {
        command: "node",
        arguments: ["server.js"],
        environment: [
          {
            key: "EXISTING_REQUIRED",
            type: "plain_text",
            promptOnInstallation: true,
            required: true,
          },
          {
            key: "NEW_REQUIRED",
            type: "plain_text",
            promptOnInstallation: true,
            required: true,
          },
        ],
        transportType: "streamable-http",
        httpPort: 8080,
        httpPath: "/mcp",
      },
    });
    const mcpServer = await makeMcpServer({
      ownerId: user.id,
      catalogId: catalog.id,
    });
    await db
      .update(schema.mcpServersTable)
      .set({ environmentValues: { EXISTING_REQUIRED: "row-value" } })
      .where(eq(schema.mcpServersTable.id, mcpServer.id));
    await McpServerUserModel.assignUserToMcpServer(mcpServer.id, user.id);

    const response = await app.inject({
      method: "POST",
      url: `/api/mcp_server/${mcpServer.id}/reinstall`,
      payload: {
        environmentValues: { NEW_REQUIRED: "user-fills-only-this" },
      },
    });

    expect(response.statusCode).toBe(200);

    const [updatedServer] = await db
      .select()
      .from(schema.mcpServersTable)
      .where(eq(schema.mcpServersTable.id, mcpServer.id));

    expect(updatedServer?.environmentValues).toMatchObject({
      EXISTING_REQUIRED: "row-value",
      NEW_REQUIRED: "user-fills-only-this",
    });

    await drainPendingReinstall(mcpServer.id);
  });

  // Same shape as the plain-env case above but for secret-typed required
  // env vars: a partial reinstall body shouldn't be rejected when the
  // missing secret is already on the install's secret bag.
  test("reinstall accepts a body that omits required secret env vars already on the install's secret bag", async ({
    makeInternalMcpCatalog,
    makeMcpServer,
  }) => {
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      name: "Local Reinstall Required Secret From Bag",
      serverType: "local",
      localConfig: {
        command: "node",
        arguments: ["server.js"],
        environment: [
          {
            key: "EXISTING_SECRET",
            type: "secret",
            promptOnInstallation: true,
            required: true,
          },
          {
            key: "NEW_REQUIRED",
            type: "plain_text",
            promptOnInstallation: true,
            required: true,
          },
        ],
        transportType: "streamable-http",
        httpPort: 8080,
        httpPath: "/mcp",
      },
    });
    const mcpServer = await makeMcpServer({
      ownerId: user.id,
      catalogId: catalog.id,
    });
    const existingBag = await secretManager().createSecret(
      { EXISTING_SECRET: "in-the-bag" },
      `${mcpServer.name}-existing-bag`,
    );
    await db
      .update(schema.mcpServersTable)
      .set({ secretId: existingBag.id })
      .where(eq(schema.mcpServersTable.id, mcpServer.id));
    await McpServerUserModel.assignUserToMcpServer(mcpServer.id, user.id);

    const response = await app.inject({
      method: "POST",
      url: `/api/mcp_server/${mcpServer.id}/reinstall`,
      payload: {
        environmentValues: { NEW_REQUIRED: "user-fills-only-the-new-one" },
      },
    });

    expect(response.statusCode).toBe(200);

    const [updatedServer] = await db
      .select()
      .from(schema.mcpServersTable)
      .where(eq(schema.mcpServersTable.id, mcpServer.id));
    const storedSecret = await secretManager().getSecret(
      mustExist(updatedServer.secretId),
    );
    expect(storedSecret?.secret).toMatchObject({
      EXISTING_SECRET: "in-the-bag",
      NEW_REQUIRED: "user-fills-only-the-new-one",
    });

    await drainPendingReinstall(mcpServer.id);
  });

  // An explicit empty string for a prompted plain key clears it from the
  // row. Distinguishes "user wants to delete this value" from "user didn't
  // touch this field" (the latter signaled by omitting the key entirely).
  test("reinstall body with empty string for a plain env key clears that entry", async ({
    makeInternalMcpCatalog,
    makeMcpServer,
  }) => {
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      name: "Local Reinstall Clear Via Empty String",
      serverType: "local",
      localConfig: {
        command: "node",
        arguments: ["server.js"],
        environment: [
          {
            key: "OPTIONAL_PLAIN",
            type: "plain_text",
            promptOnInstallation: true,
            required: false,
          },
        ],
        transportType: "streamable-http",
        httpPort: 8080,
        httpPath: "/mcp",
      },
    });
    const mcpServer = await makeMcpServer({
      ownerId: user.id,
      catalogId: catalog.id,
    });
    await db
      .update(schema.mcpServersTable)
      .set({ environmentValues: { OPTIONAL_PLAIN: "to-be-cleared" } })
      .where(eq(schema.mcpServersTable.id, mcpServer.id));
    await McpServerUserModel.assignUserToMcpServer(mcpServer.id, user.id);

    const response = await app.inject({
      method: "POST",
      url: `/api/mcp_server/${mcpServer.id}/reinstall`,
      payload: { environmentValues: { OPTIONAL_PLAIN: "" } },
    });

    expect(response.statusCode).toBe(200);

    const [updatedServer] = await db
      .select()
      .from(schema.mcpServersTable)
      .where(eq(schema.mcpServersTable.id, mcpServer.id));

    expect(updatedServer?.environmentValues).toEqual({});

    await drainPendingReinstall(mcpServer.id);
  });

  // A whitespace-only submission for a required secret passes validation via
  // the existing-bag fallback; it must not then overwrite the stored secret
  // with whitespace, leaving the restarted server with broken credentials.
  test("reinstall ignores a whitespace-only secret submission and keeps the stored secret", async ({
    makeInternalMcpCatalog,
    makeMcpServer,
  }) => {
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      name: "Local Reinstall Whitespace Secret",
      serverType: "local",
      localConfig: {
        command: "node",
        arguments: ["server.js"],
        environment: [
          {
            key: "API_SECRET",
            type: "secret",
            promptOnInstallation: true,
            required: true,
          },
        ],
        transportType: "streamable-http",
        httpPort: 8080,
        httpPath: "/mcp",
      },
    });
    const mcpServer = await makeMcpServer({
      ownerId: user.id,
      catalogId: catalog.id,
    });
    const existingBag = await secretManager().createSecret(
      { API_SECRET: "valid-credential" },
      `${mcpServer.name}-existing-bag`,
    );
    await db
      .update(schema.mcpServersTable)
      .set({ secretId: existingBag.id })
      .where(eq(schema.mcpServersTable.id, mcpServer.id));
    await McpServerUserModel.assignUserToMcpServer(mcpServer.id, user.id);

    const response = await app.inject({
      method: "POST",
      url: `/api/mcp_server/${mcpServer.id}/reinstall`,
      payload: { environmentValues: { API_SECRET: "   " } },
    });

    expect(response.statusCode).toBe(200);

    const [updatedServer] = await db
      .select()
      .from(schema.mcpServersTable)
      .where(eq(schema.mcpServersTable.id, mcpServer.id));
    const storedSecret = await secretManager().getSecret(
      mustExist(updatedServer.secretId),
    );
    expect(storedSecret?.secret).toMatchObject({
      API_SECRET: "valid-credential",
    });

    await drainPendingReinstall(mcpServer.id);
  });

  // The plain-env column is rebuilt from the catalog's current plain prompted
  // keys, so a var removed from the catalog or flipped to secret-typed can't
  // survive as stale plaintext in the column (and thus in the pod env via the
  // unconditional overlay).
  test("reinstall prunes column keys no longer plain-prompted in the catalog", async ({
    makeInternalMcpCatalog,
    makeMcpServer,
  }) => {
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      name: "Local Reinstall Prune Stale Column",
      serverType: "local",
      localConfig: {
        command: "node",
        arguments: ["server.js"],
        environment: [
          {
            key: "KEPT_PLAIN",
            type: "plain_text",
            promptOnInstallation: true,
            required: false,
          },
          {
            key: "FLIPPED_TO_SECRET",
            type: "secret",
            promptOnInstallation: true,
            required: false,
          },
        ],
        transportType: "streamable-http",
        httpPort: 8080,
        httpPath: "/mcp",
      },
    });
    const mcpServer = await makeMcpServer({
      ownerId: user.id,
      catalogId: catalog.id,
    });
    await db
      .update(schema.mcpServersTable)
      .set({
        environmentValues: {
          KEPT_PLAIN: "old",
          FLIPPED_TO_SECRET: "stale-plaintext",
          REMOVED_FROM_CATALOG: "orphan",
        },
      })
      .where(eq(schema.mcpServersTable.id, mcpServer.id));
    await McpServerUserModel.assignUserToMcpServer(mcpServer.id, user.id);

    const response = await app.inject({
      method: "POST",
      url: `/api/mcp_server/${mcpServer.id}/reinstall`,
      payload: { environmentValues: { KEPT_PLAIN: "new" } },
    });

    expect(response.statusCode).toBe(200);

    const [updatedServer] = await db
      .select()
      .from(schema.mcpServersTable)
      .where(eq(schema.mcpServersTable.id, mcpServer.id));

    expect(updatedServer?.environmentValues).toEqual({ KEPT_PLAIN: "new" });

    await drainPendingReinstall(mcpServer.id);
  });

  // Required-env validation runs even when the reinstall body is empty, so a
  // newly-added required var that nothing satisfies fails fast with 400
  // instead of only breaking later at pod start.
  test("reinstall with an empty body 400s when a newly-added required env var is unsatisfied", async ({
    makeInternalMcpCatalog,
    makeMcpServer,
  }) => {
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      name: "Local Reinstall Empty Body Missing Required",
      serverType: "local",
      localConfig: {
        command: "node",
        arguments: ["server.js"],
        environment: [
          {
            key: "NEWLY_REQUIRED",
            type: "plain_text",
            promptOnInstallation: true,
            required: true,
          },
        ],
        transportType: "streamable-http",
        httpPort: 8080,
        httpPath: "/mcp",
      },
    });
    const mcpServer = await makeMcpServer({
      ownerId: user.id,
      catalogId: catalog.id,
    });
    await db
      .update(schema.mcpServersTable)
      .set({ environmentValues: {} })
      .where(eq(schema.mcpServersTable.id, mcpServer.id));
    await McpServerUserModel.assignUserToMcpServer(mcpServer.id, user.id);

    const response = await app.inject({
      method: "POST",
      url: `/api/mcp_server/${mcpServer.id}/reinstall`,
      payload: { environmentValues: {} },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json().error.message).toContain("NEWLY_REQUIRED");
  });

  // The hoisted validation must not over-reject: an empty body still succeeds
  // when the required var is already satisfied on the install row. The column
  // is also rebuilt on an empty body, so a stale key left by a catalog edit is
  // pruned even when the (auto-cascade) reinstall carries no values.
  test("reinstall with an empty body succeeds and prunes stale column keys", async ({
    makeInternalMcpCatalog,
    makeMcpServer,
  }) => {
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      name: "Local Reinstall Empty Body Satisfied",
      serverType: "local",
      localConfig: {
        command: "node",
        arguments: ["server.js"],
        environment: [
          {
            key: "ALREADY_SET",
            type: "plain_text",
            promptOnInstallation: true,
            required: true,
          },
        ],
        transportType: "streamable-http",
        httpPort: 8080,
        httpPath: "/mcp",
      },
    });
    const mcpServer = await makeMcpServer({
      ownerId: user.id,
      catalogId: catalog.id,
    });
    await db
      .update(schema.mcpServersTable)
      .set({
        environmentValues: {
          ALREADY_SET: "from-original-install",
          REMOVED_FROM_CATALOG: "orphan",
        },
      })
      .where(eq(schema.mcpServersTable.id, mcpServer.id));
    await McpServerUserModel.assignUserToMcpServer(mcpServer.id, user.id);

    const response = await app.inject({
      method: "POST",
      url: `/api/mcp_server/${mcpServer.id}/reinstall`,
      payload: { environmentValues: {} },
    });

    expect(response.statusCode).toBe(200);

    const [updatedServer] = await db
      .select()
      .from(schema.mcpServersTable)
      .where(eq(schema.mcpServersTable.id, mcpServer.id));

    expect(updatedServer?.environmentValues).toEqual({
      ALREADY_SET: "from-original-install",
    });

    await drainPendingReinstall(mcpServer.id);
  });

  test("installs a protected remote MCP server with an exchanged enterprise-managed credential on first discovery", async ({
    makeAccount,
    makeIdentityProvider,
    makeInternalMcpCatalog,
  }) => {
    const identityProvider = await makeIdentityProvider(user.id, {
      providerId: "keycloak",
      issuer: "http://localhost:30081/realms/archestra",
      oidcConfig: {
        clientId: "archestra-oidc",
        clientSecret: "archestra-oidc-secret",
        tokenEndpoint:
          "http://localhost:30081/realms/archestra/protocol/openid-connect/token",
        tokenEndpointAuthentication: "client_secret_post",
        enterpriseManagedCredentials: {
          exchangeStrategy: "rfc8693",
          subjectTokenType: OAUTH_TOKEN_TYPE.AccessToken,
        },
      },
    });

    const catalog = await makeInternalMcpCatalog({
      organizationId,
      name: "GitHub Remote",
      serverType: "remote",
      serverUrl: "https://api.githubcopilot.com/mcp/",
      enterpriseManagedConfig: {
        identityProviderId: identityProvider.id,
        requestedCredentialType: "bearer_token",
        requestedIssuer: "github",
        tokenInjectionMode: "authorization_bearer",
      },
    });

    await makeAccount(user.id, {
      providerId: "keycloak",
      accessToken: "session-access-token",
    });

    exchangeEnterpriseManagedCredentialMock.mockResolvedValueOnce({
      credentialType: "bearer_token",
      expiresInSeconds: null,
      issuedTokenType: OAUTH_TOKEN_TYPE.AccessToken,
      value: "exchanged-github-token",
    });

    connectAndGetToolsMock.mockResolvedValueOnce([
      {
        name: "add_issue_comment",
        description: "Post a comment to a GitHub issue",
        inputSchema: { type: "object", properties: {} },
      },
    ]);

    const response = await app.inject({
      method: "POST",
      url: "/api/mcp_server",
      payload: {
        name: "GitHub",
        catalogId: catalog.id,
      },
    });

    expect(response.statusCode).toBe(200);
    expect(exchangeEnterpriseManagedCredentialMock).toHaveBeenCalledWith({
      identityProviderId: identityProvider.id,
      assertion: "session-access-token",
      enterpriseManagedConfig: expect.objectContaining({
        requestedIssuer: "github",
      }),
    });
    expect(connectAndGetToolsMock).toHaveBeenCalledTimes(1);
    expect(connectAndGetToolsMock.mock.calls[0][0]).toMatchObject({
      enterpriseTransportCredential: {
        headerName: "Authorization",
        headerValue: "Bearer exchanged-github-token",
      },
    });
    // The exchanged credential travels as a resolved header, never as a static
    // secret — the static path would ignore the catalog's injection mode.
    expect(connectAndGetToolsMock.mock.calls[0][0].secrets).not.toHaveProperty(
      "access_token",
    );
  });

  // Regression: in passthrough mode tool calls forward the user's session token
  // as is, but install-time discovery ran a token exchange anyway, which fails
  // on an identity provider without enterpriseManagedCredentials.
  test("installs a passthrough enterprise-managed MCP server by forwarding the session token, without an exchange", async ({
    makeAccount,
    makeIdentityProvider,
    makeInternalMcpCatalog,
  }) => {
    const actualExchange = await vi.importActual<
      typeof import("@/services/identity-providers/enterprise-managed/exchange")
    >("@/services/identity-providers/enterprise-managed/exchange");
    exchangeEnterpriseManagedCredentialMock.mockImplementation(
      actualExchange.exchangeEnterpriseManagedCredential,
    );

    const identityProvider = await makeIdentityProvider(user.id, {
      providerId: "keycloak",
      issuer: "http://localhost:30081/realms/archestra",
      oidcConfig: {
        clientId: "archestra-oidc",
        clientSecret: "archestra-oidc-secret",
        tokenEndpoint:
          "http://localhost:30081/realms/archestra/protocol/openid-connect/token",
        tokenEndpointAuthentication: "client_secret_post",
      },
    });

    const catalog = await makeInternalMcpCatalog({
      organizationId,
      name: "Passthrough Remote",
      serverType: "remote",
      serverUrl: "https://internal.example.com/mcp",
      enterpriseManagedConfig: {
        identityProviderId: identityProvider.id,
        assertionMode: "passthrough",
        requestedCredentialType: "bearer_token",
        tokenInjectionMode: "authorization_bearer",
      },
    });

    const encode = (value: object) =>
      Buffer.from(JSON.stringify(value)).toString("base64url");
    const sessionIdToken = `${encode({ alg: "none" })}.${encode({
      sub: "user",
      exp: Math.floor(Date.now() / 1000) + 3600,
    })}.signature`;
    await makeAccount(user.id, {
      providerId: "keycloak",
      accessToken: "session-access-token",
      idToken: sessionIdToken,
    });

    connectAndGetToolsMock.mockResolvedValueOnce([]);

    const response = await app.inject({
      method: "POST",
      url: "/api/mcp_server",
      payload: {
        name: "Passthrough",
        catalogId: catalog.id,
      },
    });

    expect(response.json()).not.toHaveProperty("error");
    expect(response.statusCode).toBe(200);
    expect(exchangeEnterpriseManagedCredentialMock).not.toHaveBeenCalled();
    expect(connectAndGetToolsMock).toHaveBeenCalledTimes(1);
    expect(connectAndGetToolsMock.mock.calls[0][0]).toMatchObject({
      enterpriseTransportCredential: {
        headerName: "Authorization",
        headerValue: `Bearer ${sessionIdToken}`,
      },
    });
  });

  // Regression: install-time discovery used to hand the exchanged credential to
  // the transport as a static `access_token`, which always emits
  // `Authorization: Bearer` and silently ignores a configured custom header.
  test("enterprise-managed install discovery honors a custom injection header", async ({
    makeAccount,
    makeIdentityProvider,
    makeInternalMcpCatalog,
  }) => {
    const identityProvider = await makeIdentityProvider(user.id, {
      providerId: "keycloak",
      issuer: "http://localhost:30081/realms/archestra",
      oidcConfig: {
        clientId: "archestra-oidc",
        clientSecret: "archestra-oidc-secret",
        tokenEndpoint:
          "http://localhost:30081/realms/archestra/protocol/openid-connect/token",
        tokenEndpointAuthentication: "client_secret_post",
        enterpriseManagedCredentials: {
          exchangeStrategy: "rfc8693",
          subjectTokenType: OAUTH_TOKEN_TYPE.AccessToken,
        },
      },
    });

    const catalog = await makeInternalMcpCatalog({
      organizationId,
      name: "Custom Header Remote",
      serverType: "remote",
      serverUrl: "https://internal.example.com/mcp",
      enterpriseManagedConfig: {
        identityProviderId: identityProvider.id,
        requestedCredentialType: "bearer_token",
        tokenInjectionMode: "header",
        headerName: "x-provider-api-token",
      },
    });

    await makeAccount(user.id, {
      providerId: "keycloak",
      accessToken: "session-access-token",
    });

    exchangeEnterpriseManagedCredentialMock.mockResolvedValueOnce({
      credentialType: "bearer_token",
      expiresInSeconds: null,
      issuedTokenType: OAUTH_TOKEN_TYPE.AccessToken,
      value: "exchanged-custom-header-token",
    });

    connectAndGetToolsMock.mockResolvedValueOnce([
      {
        name: "get-server-info",
        description: "Returns server details",
        inputSchema: { type: "object", properties: {} },
      },
    ]);

    const response = await app.inject({
      method: "POST",
      url: "/api/mcp_server",
      payload: {
        name: "Custom Header Remote",
        catalogId: catalog.id,
      },
    });

    expect(response.statusCode).toBe(200);
    expect(connectAndGetToolsMock).toHaveBeenCalledTimes(1);

    const [discoveryParams] = connectAndGetToolsMock.mock.calls[0];
    // Bare value under the configured header — not `Bearer …`, and not
    // `Authorization`.
    expect(discoveryParams.enterpriseTransportCredential).toMatchObject({
      headerName: "x-provider-api-token",
      headerValue: "exchanged-custom-header-token",
    });
    expect(discoveryParams.secrets).not.toHaveProperty("access_token");
  });

  // Regression: enterprise-managed catalogs with install-time userConfig used
  // to run the static-secret `validateConnection` probe before discovery,
  // which hit the MCP server without any Authorization header and failed the
  // install on servers that require auth for tools/list.
  test("enterprise-managed install with install-time config skips the unauthenticated connection probe", async ({
    makeAccount,
    makeIdentityProvider,
    makeInternalMcpCatalog,
  }) => {
    const identityProvider = await makeIdentityProvider(user.id, {
      providerId: "keycloak",
      issuer: "http://localhost:30081/realms/archestra",
      oidcConfig: {
        clientId: "archestra-oidc",
        clientSecret: "archestra-oidc-secret",
        tokenEndpoint:
          "http://localhost:30081/realms/archestra/protocol/openid-connect/token",
        tokenEndpointAuthentication: "client_secret_post",
        enterpriseManagedCredentials: {
          exchangeStrategy: "rfc8693",
          subjectTokenType: OAUTH_TOKEN_TYPE.AccessToken,
        },
      },
    });

    const catalog = await makeInternalMcpCatalog({
      organizationId,
      name: "Protected Remote With Config",
      serverType: "remote",
      serverUrl: "https://mcp.example.com/mcp",
      enterpriseManagedConfig: {
        identityProviderId: identityProvider.id,
        requestedCredentialType: "bearer_token",
        tokenInjectionMode: "authorization_bearer",
      },
      userConfig: {
        header_x_tenant: {
          type: "string",
          title: "x-tenant",
          description: "Tenant header",
          promptOnInstallation: true,
          required: true,
          sensitive: false,
          headerName: "x-tenant",
        },
      },
    });

    await makeAccount(user.id, {
      providerId: "keycloak",
      accessToken: "session-access-token",
    });

    exchangeEnterpriseManagedCredentialMock.mockResolvedValueOnce({
      credentialType: "bearer_token",
      expiresInSeconds: null,
      issuedTokenType: OAUTH_TOKEN_TYPE.AccessToken,
      value: "exchanged-downstream-token",
    });

    connectAndGetToolsMock.mockResolvedValueOnce([
      {
        name: "get-server-info",
        description: "Returns server details",
        inputSchema: { type: "object", properties: {} },
      },
    ]);

    const response = await app.inject({
      method: "POST",
      url: "/api/mcp_server",
      payload: {
        name: "Protected Remote With Config",
        catalogId: catalog.id,
        userConfigValues: {
          header_x_tenant: "tenant-a",
        },
      },
    });

    expect(response.statusCode).toBe(200);
    // Exactly one connect for this catalog: the discovery call carrying the
    // exchanged credential — no prior unauthenticated validateConnection
    // probe. Filter by catalog id so deferred background discovery leaked
    // from sibling tests can't pollute the count.
    const callsForCatalog = connectAndGetToolsMock.mock.calls.filter(
      ([params]) =>
        (params as { catalogItem?: { id?: string } }).catalogItem?.id ===
        catalog.id,
    );
    expect(callsForCatalog).toHaveLength(1);
    expect(callsForCatalog[0][0]).toMatchObject({
      secrets: {
        header_x_tenant: "tenant-a",
      },
      enterpriseTransportCredential: {
        headerName: "Authorization",
        headerValue: "Bearer exchanged-downstream-token",
      },
    });
  });

  test("enterprise-managed local server install discovery sends the exchanged credential", async ({
    makeAccount,
    makeIdentityProvider,
    makeInternalMcpCatalog,
  }) => {
    const identityProvider = await makeIdentityProvider(user.id, {
      providerId: "keycloak",
      issuer: "http://localhost:30081/realms/archestra",
      oidcConfig: {
        clientId: "archestra-oidc",
        clientSecret: "archestra-oidc-secret",
        tokenEndpoint:
          "http://localhost:30081/realms/archestra/protocol/openid-connect/token",
        tokenEndpointAuthentication: "client_secret_post",
        enterpriseManagedCredentials: {
          exchangeStrategy: "rfc8693",
          subjectTokenType: OAUTH_TOKEN_TYPE.AccessToken,
        },
      },
    });

    const catalog = await makeInternalMcpCatalog({
      organizationId,
      name: "Protected Local Http",
      serverType: "local",
      enterpriseManagedConfig: {
        identityProviderId: identityProvider.id,
        requestedCredentialType: "bearer_token",
        tokenInjectionMode: "authorization_bearer",
      },
      localConfig: {
        transportType: "streamable-http",
        dockerImage: "example/protected-mcp:latest",
      },
    });

    await makeAccount(user.id, {
      providerId: "keycloak",
      accessToken: "session-access-token",
    });

    exchangeEnterpriseManagedCredentialMock.mockResolvedValueOnce({
      credentialType: "bearer_token",
      expiresInSeconds: null,
      issuedTokenType: OAUTH_TOKEN_TYPE.AccessToken,
      value: "exchanged-local-token",
    });

    connectAndGetToolsMock.mockResolvedValueOnce([
      {
        name: "get-server-info",
        description: "Returns server details",
        inputSchema: { type: "object", properties: {} },
      },
    ]);

    const response = await app.inject({
      method: "POST",
      url: "/api/mcp_server",
      payload: {
        name: "Protected Local Http",
        catalogId: catalog.id,
      },
    });

    expect(response.statusCode).toBe(200);
    const serverId = response.json().id as string;

    // Local discovery runs in a deferred background task; wait for it.
    let finalStatus: string | null | undefined;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const [serverRow] = await db
        .select()
        .from(schema.mcpServersTable)
        .where(eq(schema.mcpServersTable.id, serverId));
      finalStatus = serverRow?.localInstallationStatus;
      if (finalStatus && finalStatus !== "pending") {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }

    expect(finalStatus).toBe("success");
    const callsForCatalog = connectAndGetToolsMock.mock.calls.filter(
      ([params]) =>
        (params as { catalogItem?: { id?: string } }).catalogItem?.id ===
        catalog.id,
    );
    expect(callsForCatalog).toHaveLength(1);
    expect(callsForCatalog[0][0]).toMatchObject({
      enterpriseTransportCredential: {
        headerName: "Authorization",
        headerValue: "Bearer exchanged-local-token",
      },
    });
  });

  test("sends enterprise-managed credentials on first discovery without depending on auth-error retry matching", async ({
    makeAccount,
    makeIdentityProvider,
    makeInternalMcpCatalog,
  }) => {
    const identityProvider = await makeIdentityProvider(user.id, {
      providerId: "missing-auth-header-idp",
      issuer: "https://login.example.com/tenant/v2.0",
      oidcConfig: {
        clientId: "web-client-id",
        clientSecret: "web-client-secret",
        tokenEndpoint: "https://login.example.com/tenant/oauth2/v2.0/token",
        enterpriseManagedCredentials: {
          exchangeStrategy: "entra_obo",
          subjectTokenType: OAUTH_TOKEN_TYPE.AccessToken,
          tokenEndpoint: "https://login.example.com/tenant/oauth2/v2.0/token",
          tokenEndpointAuthentication: "client_secret_post",
        },
      },
    });

    const catalog = await makeInternalMcpCatalog({
      organizationId,
      name: "Header Required Remote",
      serverType: "remote",
      serverUrl: "https://mcp.example.com/mcp",
      enterpriseManagedConfig: {
        identityProviderId: identityProvider.id,
        requestedCredentialType: "bearer_token",
        resourceIdentifier: "api://downstream-app",
        tokenInjectionMode: "authorization_bearer",
      },
    });

    await makeAccount(user.id, {
      providerId: "missing-auth-header-idp",
      accessToken: "session-access-token",
    });

    exchangeEnterpriseManagedCredentialMock.mockResolvedValueOnce({
      credentialType: "bearer_token",
      expiresInSeconds: 300,
      issuedTokenType: OAUTH_TOKEN_TYPE.AccessToken,
      value: "downstream-user-token",
    });

    connectAndGetToolsMock.mockResolvedValueOnce([
      {
        name: "debug_auth",
        description: "Debug auth",
        inputSchema: { type: "object", properties: {} },
      },
    ]);

    const response = await app.inject({
      method: "POST",
      url: "/api/mcp_server",
      payload: {
        name: catalog.name,
        catalogId: catalog.id,
      },
    });

    expect(response.statusCode).toBe(200);
    expect(connectAndGetToolsMock).toHaveBeenCalledTimes(1);
    expect(exchangeEnterpriseManagedCredentialMock).toHaveBeenCalledWith({
      identityProviderId: identityProvider.id,
      assertion: "session-access-token",
      enterpriseManagedConfig: expect.objectContaining({
        resourceIdentifier: "api://downstream-app",
      }),
    });
    expect(connectAndGetToolsMock.mock.calls[0][0]).toMatchObject({
      enterpriseTransportCredential: {
        headerName: "Authorization",
        headerValue: "Bearer downstream-user-token",
      },
    });
  });

  test("uses the current SSO access token for implicit enterprise-managed install discovery without a matching IdP", async ({
    makeAccount,
    makeInternalMcpCatalog,
  }) => {
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      name: "Implicit Protected Remote",
      serverType: "remote",
      serverUrl: "https://mcp.example.com/mcp",
      enterpriseManagedConfig: {
        requestedCredentialType: "bearer_token",
        resourceIdentifier: "api://downstream-app",
        tokenInjectionMode: "authorization_bearer",
      },
    });

    await makeAccount(user.id, {
      providerId: "external-sso-without-idp-row",
      accessToken: "raw-session-access-token",
    });

    connectAndGetToolsMock.mockResolvedValueOnce([
      {
        name: "debug_auth",
        description: "Debug auth",
        inputSchema: { type: "object", properties: {} },
      },
    ]);

    const response = await app.inject({
      method: "POST",
      url: "/api/mcp_server",
      payload: {
        name: catalog.name,
        catalogId: catalog.id,
      },
    });

    expect(response.statusCode).toBe(200);
    expect(exchangeEnterpriseManagedCredentialMock).not.toHaveBeenCalled();
    expect(connectAndGetToolsMock).toHaveBeenCalledTimes(1);
    expect(connectAndGetToolsMock.mock.calls[0][0]).toMatchObject({
      enterpriseTransportCredential: {
        headerName: "Authorization",
        headerValue: "Bearer raw-session-access-token",
      },
    });
  });

  test("uses the configured token-exchange identity provider for shared install discovery", async ({
    makeAccount,
    makeIdentityProvider,
    makeInternalMcpCatalog,
    makeTeam,
  }) => {
    await makeIdentityProvider(user.id, {
      providerId: "login-sso",
      issuer: "https://login-sso.example.com",
      oidcConfig: {
        clientId: "login-client",
        clientSecret: "login-secret",
        tokenEndpoint: "https://login-sso.example.com/oauth/token",
      },
    });
    const exchangeIdentityProvider = await makeIdentityProvider(user.id, {
      providerId: "mcp-exchange-idp",
      issuer: "https://exchange-idp.example.com/tenant/v2.0",
      oidcConfig: {
        clientId: "exchange-client",
        clientSecret: "exchange-secret",
        tokenEndpoint: "https://exchange-idp.example.com/oauth2/v2.0/token",
        enterpriseManagedCredentials: {
          exchangeStrategy: "entra_obo",
          subjectTokenType: OAUTH_TOKEN_TYPE.AccessToken,
          tokenEndpoint: "https://exchange-idp.example.com/oauth2/v2.0/token",
          tokenEndpointAuthentication: "client_secret_post",
        },
      },
    });
    const team = await makeTeam(organizationId, user.id);

    const catalog = await makeInternalMcpCatalog({
      organizationId,
      name: "Shared Protected Remote",
      serverType: "remote",
      serverUrl: "https://mcp.example.com/mcp",
      enterpriseManagedConfig: {
        identityProviderId: exchangeIdentityProvider.id,
        requestedCredentialType: "bearer_token",
        resourceIdentifier: "api://downstream-app",
        tokenInjectionMode: "authorization_bearer",
      },
    });

    await makeAccount(user.id, {
      providerId: "login-sso",
      accessToken: "login-sso-access-token",
    });
    await makeAccount(user.id, {
      providerId: "mcp-exchange-idp",
      accessToken: "exchange-idp-access-token",
    });

    exchangeEnterpriseManagedCredentialMock.mockResolvedValueOnce({
      credentialType: "bearer_token",
      expiresInSeconds: 300,
      issuedTokenType: OAUTH_TOKEN_TYPE.AccessToken,
      value: "shared-install-discovery-token",
    });
    connectAndGetToolsMock.mockResolvedValueOnce([
      {
        name: "list_records",
        description: "List records",
        inputSchema: { type: "object", properties: {} },
      },
    ]);

    const response = await app.inject({
      method: "POST",
      url: "/api/mcp_server",
      payload: {
        name: catalog.name,
        catalogId: catalog.id,
        scope: "team",
        teamId: team.id,
      },
    });

    expect(response.statusCode).toBe(200);
    expect(exchangeEnterpriseManagedCredentialMock).toHaveBeenCalledWith({
      identityProviderId: exchangeIdentityProvider.id,
      assertion: "exchange-idp-access-token",
      enterpriseManagedConfig: expect.objectContaining({
        resourceIdentifier: "api://downstream-app",
      }),
    });
    expect(connectAndGetToolsMock).toHaveBeenCalledTimes(1);
    expect(connectAndGetToolsMock.mock.calls[0][0]).toMatchObject({
      enterpriseTransportCredential: {
        headerName: "Authorization",
        headerValue: "Bearer shared-install-discovery-token",
      },
    });
  });

  test("exchanges an install-time session ID token for an ID-JAG before protected resource discovery", async ({
    makeAccount,
    makeAgent,
    makeIdentityProvider,
    makeInternalMcpCatalog,
  }) => {
    const { default: AgentToolModel } = await import("@/models/agent-tool");
    const { ToolModel } = await import("@/models");

    allowAgentUpdates();
    const agent = await makeAgent({
      name: "Protected Resource Demo Agent",
      agentType: "mcp_gateway",
      access: "personal",
      organizationId,
      authorId: user.id,
    });

    const identityProvider = await makeIdentityProvider(user.id, {
      providerId: "GenericOIDC",
      issuer: "https://idp.example.com",
      oidcConfig: {
        clientId: "archestra-client-id",
        clientSecret: "archestra-client-secret",
        tokenEndpoint: "https://idp.example.com/token",
        tokenEndpointAuthentication: "client_secret_basic",
        enterpriseManagedCredentials: {
          exchangeStrategy: "rfc8693",
          subjectTokenType: OAUTH_TOKEN_TYPE.IdToken,
        },
      },
    });

    const catalog = await makeInternalMcpCatalog({
      organizationId,
      name: "Protected Resource Remote",
      serverType: "remote",
      serverUrl: "https://mcp.example.com/mcp",
      enterpriseManagedConfig: {
        identityProviderId: identityProvider.id,
        requestedCredentialType: "id_jag",
        resourceType: "oauth_protected_resource",
        resourceIdentifier: "https://mcp.example.com/mcp",
        tokenInjectionMode: "authorization_bearer",
      },
    });

    await makeAccount(user.id, {
      providerId: "GenericOIDC",
      accessToken: "session-access-token",
      idToken: "session-id-token",
    });

    exchangeEnterpriseManagedCredentialMock.mockResolvedValueOnce({
      credentialType: "id_jag",
      expiresInSeconds: 300,
      issuedTokenType: OAUTH_TOKEN_TYPE.IdJag,
      value: "session-id-jag",
    });

    const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const href = String(url);
      if (
        href ===
        "https://mcp.example.com/.well-known/oauth-protected-resource/mcp"
      ) {
        return Response.json({
          resource: "https://mcp.example.com/mcp",
          authorization_servers: ["https://auth.example.com"],
        });
      }

      if (
        href ===
        "https://auth.example.com/.well-known/oauth-authorization-server"
      ) {
        return Response.json({
          token_endpoint: "https://auth.example.com/oauth/token",
        });
      }

      if (href === "https://auth.example.com/oauth/token") {
        expect(init?.method).toBe("POST");
        expect(init?.body?.toString()).toContain("assertion=session-id-jag");
        return Response.json({
          access_token: "mcp-server-access-token",
          expires_in: 300,
        });
      }

      return new Response(null, { status: 404 });
    });
    global.fetch = fetchMock as typeof fetch;

    connectAndGetToolsMock.mockResolvedValueOnce([
      {
        name: "read_resource_todos",
        description: "Read todos",
        inputSchema: { type: "object", properties: {} },
        _meta: {
          archestraResourceUri: "todo://todos",
        },
      },
    ]);

    const response = await app.inject({
      method: "POST",
      url: "/api/mcp_server",
      payload: {
        name: catalog.name,
        catalogId: catalog.id,
        agentIds: [agent.id],
      },
    });

    expect(response.statusCode).toBe(200);
    expect(exchangeEnterpriseManagedCredentialMock).toHaveBeenCalledWith({
      identityProviderId: identityProvider.id,
      assertion: "session-id-token",
      enterpriseManagedConfig: expect.objectContaining({
        requestedCredentialType: "id_jag",
      }),
    });
    expect(connectAndGetToolsMock.mock.calls[0][0]).toMatchObject({
      enterpriseTransportCredential: {
        headerName: "Authorization",
        headerValue: "Bearer mcp-server-access-token",
      },
    });

    const persistedTool = await ToolModel.findByName(
      "protected_resource_remote__read_resource_todos",
    );
    expect(persistedTool).toMatchObject({
      catalogId: catalog.id,
      meta: {
        _meta: {
          archestraResourceUri: "todo://todos",
        },
      },
    });
    const assignedToolIds = await AgentToolModel.findToolIdsByAgent(agent.id);
    expect(assignedToolIds).toContain(persistedTool?.id);
    if (!persistedTool) throw new Error("expected persisted tool");
    const [assignment] = await db
      .select({
        credentialResolutionMode:
          schema.agentToolsTable.credentialResolutionMode,
      })
      .from(schema.agentToolsTable)
      .where(
        and(
          eq(schema.agentToolsTable.agentId, agent.id),
          eq(schema.agentToolsTable.toolId, persistedTool.id),
        ),
      );
    expect(assignment?.credentialResolutionMode).toBe("enterprise_managed");
  });

  test("persists enterprise-managed config on installed MCP servers", async ({
    makeAccount,
    makeInternalMcpCatalog,
  }) => {
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      name: "Managed Remote",
      serverType: "remote",
      serverUrl: "http://localhost:30082/mcp",
      enterpriseManagedConfig: {
        requestedCredentialType: "secret",
        resourceIdentifier: "orn:okta:pam:github-secret",
        tokenInjectionMode: "authorization_bearer",
        responseFieldPath: "token",
      },
    });

    connectAndGetToolsMock.mockResolvedValueOnce([
      {
        name: "get-server-info",
        description: "Returns server details",
        inputSchema: { type: "object", properties: {} },
      },
    ]);

    await makeAccount(user.id, {
      providerId: "session-provider",
      accessToken: "session-access-token",
    });

    const response = await app.inject({
      method: "POST",
      url: "/api/mcp_server",
      payload: {
        name: "Managed Remote",
        catalogId: catalog.id,
      },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).not.toHaveProperty("enterpriseManagedConfig");
  });

  test("returns 502 when protected remote MCP server installation still lacks usable auth after automatic fallback", async ({
    makeInternalMcpCatalog,
  }) => {
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      name: "Protected Remote Missing Token",
      serverType: "remote",
      serverUrl: "http://localhost:30082/mcp",
    });

    connectAndGetToolsMock.mockRejectedValueOnce(
      new Error(
        'Failed to connect to MCP server Protected Remote Missing Token: Streamable HTTP error: Error POSTing to endpoint: {"error":"Missing or invalid Authorization header"}',
      ),
    );

    const response = await app.inject({
      method: "POST",
      url: "/api/mcp_server",
      payload: {
        name: "Protected Remote Missing Token",
        catalogId: catalog.id,
      },
    });

    expect(response.statusCode).toBe(502);
    expect(response.json()).toMatchObject({
      error: {
        message: expect.stringContaining(
          "Missing or invalid Authorization header",
        ),
      },
    });
    expect(connectAndGetToolsMock).toHaveBeenCalledTimes(1);
  });

  test("refreshes an expired linked identity-provider access token before retrying installation discovery", async ({
    makeAccount,
    makeIdentityProvider,
    makeInternalMcpCatalog,
  }) => {
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      name: "Protected Remote Refresh",
      serverType: "remote",
      serverUrl: "http://localhost:30082/mcp",
    });

    await makeIdentityProvider(user.id, {
      providerId: "keycloak",
      issuer: "http://localhost:30081/realms/archestra",
      oidcConfig: {
        clientId: "archestra-oidc",
        clientSecret: "archestra-oidc-secret",
        tokenEndpoint:
          "http://localhost:30081/realms/archestra/protocol/openid-connect/token",
        tokenEndpointAuthentication: "client_secret_post",
      },
    });

    const account = await makeAccount(user.id, {
      providerId: "keycloak",
      accessToken: "expired-session-access-token",
      refreshToken: "refresh-token-123",
    });
    await db
      .update(schema.accountsTable)
      .set({
        accessTokenExpiresAt: new Date(Date.now() - 60_000),
      })
      .where(eq(schema.accountsTable.id, account.id));

    await app.inject({
      method: "GET",
      url: "/api/mcp_server",
    });

    global.fetch = vi.fn(async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (
        url ===
        "http://localhost:30081/realms/archestra/protocol/openid-connect/token"
      ) {
        return new Response(
          JSON.stringify({
            access_token: "refreshed-access-token",
            refresh_token: "refreshed-refresh-token",
            expires_in: 3600,
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        );
      }
      throw new Error(`Unexpected fetch call: ${url}`);
    }) as typeof fetch;

    connectAndGetToolsMock
      .mockRejectedValueOnce(
        new Error(
          'Failed to connect to MCP server Protected Remote Refresh: Streamable HTTP error: Error POSTing to endpoint: {"error":"Missing or invalid Authorization header"}',
        ),
      )
      .mockResolvedValueOnce([
        {
          name: "get-server-info",
          description: "Returns server details",
          inputSchema: { type: "object", properties: {} },
        },
      ]);

    const response = await app.inject({
      method: "POST",
      url: "/api/mcp_server",
      payload: {
        name: "Protected Remote Refresh",
        catalogId: catalog.id,
      },
    });

    expect(response.statusCode).toBe(200);
    expect(connectAndGetToolsMock).toHaveBeenCalledTimes(2);
    expect(connectAndGetToolsMock.mock.calls[1][0]).toMatchObject({
      secrets: { access_token: "refreshed-access-token" },
    });
  });

  test("refreshes an expired linked identity-provider access token with client_secret_basic authentication", async ({
    makeAccount,
    makeIdentityProvider,
    makeInternalMcpCatalog,
  }) => {
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      name: "Protected Remote Basic Refresh",
      serverType: "remote",
      serverUrl: "http://localhost:30082/mcp",
    });

    await makeIdentityProvider(user.id, {
      providerId: "keycloak-basic",
      issuer: "http://localhost:30081/realms/archestra",
      oidcConfig: {
        clientId: "archestra-oidc",
        clientSecret: "archestra-oidc-secret",
        tokenEndpoint:
          "http://localhost:30081/realms/archestra/protocol/openid-connect/token",
        tokenEndpointAuthentication: "client_secret_basic",
      },
    });

    const account = await makeAccount(user.id, {
      providerId: "keycloak-basic",
      accessToken: "expired-session-access-token",
      refreshToken: "refresh-token-123",
    });
    await db
      .update(schema.accountsTable)
      .set({
        accessTokenExpiresAt: new Date(Date.now() - 60_000),
      })
      .where(eq(schema.accountsTable.id, account.id));

    global.fetch = vi.fn(async (_input, init) => {
      expect(init?.headers).toBeInstanceOf(Headers);
      const headers = init?.headers as Headers;
      expect(headers.get("Authorization")).toBe(
        `Basic ${Buffer.from("archestra-oidc:archestra-oidc-secret").toString("base64")}`,
      );
      const body = init?.body as URLSearchParams;
      expect(body.get("client_id")).toBeNull();
      expect(body.get("client_secret")).toBeNull();
      expect(body.get("refresh_token")).toBe("refresh-token-123");

      return new Response(
        JSON.stringify({
          access_token: "refreshed-basic-access-token",
          refresh_token: "refreshed-basic-refresh-token",
          expires_in: 3600,
        }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      );
    }) as typeof fetch;

    connectAndGetToolsMock
      .mockRejectedValueOnce(
        new Error(
          'Failed to connect to MCP server Protected Remote Basic Refresh: Streamable HTTP error: Error POSTing to endpoint: {"error":"Missing or invalid Authorization header"}',
        ),
      )
      .mockResolvedValueOnce([
        {
          name: "get-server-info",
          description: "Returns server details",
          inputSchema: { type: "object", properties: {} },
        },
      ]);

    const response = await app.inject({
      method: "POST",
      url: "/api/mcp_server",
      payload: {
        name: "Protected Remote Basic Refresh",
        catalogId: catalog.id,
      },
    });

    expect(response.statusCode).toBe(200);
    expect(connectAndGetToolsMock.mock.calls[1][0]).toMatchObject({
      secrets: { access_token: "refreshed-basic-access-token" },
    });
  });

  test("does not retry installation discovery when the linked refresh token is expired", async ({
    makeAccount,
    makeIdentityProvider,
    makeInternalMcpCatalog,
  }) => {
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      name: "Protected Remote Expired Refresh Token",
      serverType: "remote",
      serverUrl: "http://localhost:30082/mcp",
    });

    await makeIdentityProvider(user.id, {
      providerId: "keycloak",
      issuer: "http://localhost:30081/realms/archestra",
      oidcConfig: {
        clientId: "archestra-oidc",
        clientSecret: "archestra-oidc-secret",
        tokenEndpoint:
          "http://localhost:30081/realms/archestra/protocol/openid-connect/token",
        tokenEndpointAuthentication: "client_secret_post",
      },
    });

    const account = await makeAccount(user.id, {
      providerId: "keycloak",
      accessToken: "expired-session-access-token",
      refreshToken: "expired-refresh-token",
    });
    await db
      .update(schema.accountsTable)
      .set({
        accessTokenExpiresAt: new Date(Date.now() - 60_000),
        refreshTokenExpiresAt: new Date(Date.now() - 30_000),
      })
      .where(eq(schema.accountsTable.id, account.id));

    connectAndGetToolsMock.mockRejectedValueOnce(
      new Error(
        'Failed to connect to MCP server Protected Remote Expired Refresh Token: Streamable HTTP error: Error POSTing to endpoint: {"error":"Missing or invalid Authorization header"}',
      ),
    );

    const response = await app.inject({
      method: "POST",
      url: "/api/mcp_server",
      payload: {
        name: "Protected Remote Expired Refresh Token",
        catalogId: catalog.id,
      },
    });

    expect(response.statusCode).toBe(502);
    expect(connectAndGetToolsMock).toHaveBeenCalledTimes(1);
  });

  test("does not retry installation discovery when the linked identity provider cannot refresh the expired token", async ({
    makeAccount,
    makeIdentityProvider,
    makeInternalMcpCatalog,
  }) => {
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      name: "Protected Remote Unsupported Refresh",
      serverType: "remote",
      serverUrl: "http://localhost:30082/mcp",
    });

    await makeIdentityProvider(user.id, {
      providerId: "okta",
      issuer: "https://example.okta.com/oauth2/default",
      oidcConfig: {
        clientId: "okta-client-id",
        tokenEndpoint: "https://example.okta.com/oauth2/default/v1/token",
        tokenEndpointAuthentication: "private_key_jwt",
      },
    });

    const account = await makeAccount(user.id, {
      providerId: "okta",
      accessToken: "expired-session-access-token",
      refreshToken: "refresh-token-123",
    });
    await db
      .update(schema.accountsTable)
      .set({
        accessTokenExpiresAt: new Date(Date.now() - 60_000),
      })
      .where(eq(schema.accountsTable.id, account.id));

    connectAndGetToolsMock.mockRejectedValueOnce(
      new Error(
        'Failed to connect to MCP server Protected Remote Unsupported Refresh: Streamable HTTP error: Error POSTing to endpoint: {"error":"Missing or invalid Authorization header"}',
      ),
    );

    const response = await app.inject({
      method: "POST",
      url: "/api/mcp_server",
      payload: {
        name: "Protected Remote Unsupported Refresh",
        catalogId: catalog.id,
      },
    });

    expect(response.statusCode).toBe(502);
    expect(connectAndGetToolsMock).toHaveBeenCalledTimes(1);
  });

  // Regression: the inspector reaches the same upstream as the MCP Gateway, but
  // connected with only the install's static secrets. For an enterprise-managed
  // catalog that meant no auth header at all — the configured injection mode
  // was never consulted, so a custom-header server saw an unauthenticated call.
  test("inspect sends the enterprise-managed credential under the configured custom header", async ({
    makeAccount,
    makeIdentityProvider,
    makeInternalMcpCatalog,
    makeMcpServer,
  }) => {
    const identityProvider = await makeIdentityProvider(user.id, {
      providerId: "keycloak",
      issuer: "http://localhost:30081/realms/archestra",
      oidcConfig: {
        clientId: "archestra-oidc",
        clientSecret: "archestra-oidc-secret",
        tokenEndpoint:
          "http://localhost:30081/realms/archestra/protocol/openid-connect/token",
        tokenEndpointAuthentication: "client_secret_post",
        enterpriseManagedCredentials: {
          exchangeStrategy: "rfc8693",
          subjectTokenType: OAUTH_TOKEN_TYPE.AccessToken,
        },
      },
    });

    const catalog = await makeInternalMcpCatalog({
      organizationId,
      name: "Inspect Custom Header",
      serverType: "remote",
      serverUrl: "https://internal.example.com/mcp",
      enterpriseManagedConfig: {
        identityProviderId: identityProvider.id,
        requestedCredentialType: "bearer_token",
        tokenInjectionMode: "header",
        headerName: "x-provider-api-token",
      },
    });
    const mcpServer = await makeMcpServer({
      ownerId: user.id,
      catalogId: catalog.id,
    });

    await makeAccount(user.id, {
      providerId: "keycloak",
      accessToken: "session-access-token",
    });

    exchangeEnterpriseManagedCredentialMock.mockResolvedValueOnce({
      credentialType: "bearer_token",
      expiresInSeconds: null,
      issuedTokenType: OAUTH_TOKEN_TYPE.AccessToken,
      value: "exchanged-inspect-token",
    });

    inspectServerMock.mockResolvedValueOnce({ tools: [] });

    const response = await app.inject({
      method: "POST",
      url: `/api/mcp_server/${mcpServer.id}/inspect`,
      payload: { method: "tools/list" },
    });

    expect(response.statusCode).toBe(200);
    expect(inspectServerMock).toHaveBeenCalledTimes(1);
    expect(inspectServerMock.mock.calls[0][0]).toMatchObject({
      method: "tools/list",
      enterpriseTransportCredential: {
        headerName: "x-provider-api-token",
        headerValue: "exchanged-inspect-token",
      },
    });
  });

  test("inspect sends a bearer Authorization for the default injection mode", async ({
    makeAccount,
    makeIdentityProvider,
    makeInternalMcpCatalog,
    makeMcpServer,
  }) => {
    const identityProvider = await makeIdentityProvider(user.id, {
      providerId: "keycloak",
      issuer: "http://localhost:30081/realms/archestra",
      oidcConfig: {
        clientId: "archestra-oidc",
        clientSecret: "archestra-oidc-secret",
        tokenEndpoint:
          "http://localhost:30081/realms/archestra/protocol/openid-connect/token",
        tokenEndpointAuthentication: "client_secret_post",
        enterpriseManagedCredentials: {
          exchangeStrategy: "rfc8693",
          subjectTokenType: OAUTH_TOKEN_TYPE.AccessToken,
        },
      },
    });

    const catalog = await makeInternalMcpCatalog({
      organizationId,
      name: "Inspect Bearer",
      serverType: "remote",
      serverUrl: "https://internal.example.com/mcp",
      enterpriseManagedConfig: {
        identityProviderId: identityProvider.id,
        requestedCredentialType: "bearer_token",
        tokenInjectionMode: "authorization_bearer",
      },
    });
    const mcpServer = await makeMcpServer({
      ownerId: user.id,
      catalogId: catalog.id,
    });

    await makeAccount(user.id, {
      providerId: "keycloak",
      accessToken: "session-access-token",
    });

    exchangeEnterpriseManagedCredentialMock.mockResolvedValueOnce({
      credentialType: "bearer_token",
      expiresInSeconds: null,
      issuedTokenType: OAUTH_TOKEN_TYPE.AccessToken,
      value: "exchanged-inspect-bearer",
    });

    inspectServerMock.mockResolvedValueOnce({ tools: [] });

    const response = await app.inject({
      method: "POST",
      url: `/api/mcp_server/${mcpServer.id}/inspect`,
      payload: { method: "tools/list" },
    });

    expect(response.statusCode).toBe(200);
    expect(inspectServerMock.mock.calls[0][0]).toMatchObject({
      enterpriseTransportCredential: {
        headerName: "Authorization",
        headerValue: "Bearer exchanged-inspect-bearer",
      },
    });
  });

  // Fail closed: connecting anyway would reach the upstream with no credential,
  // which is the unauthenticated call this fix exists to stop.
  test("inspect returns 401 when the enterprise-managed credential cannot be resolved", async ({
    makeIdentityProvider,
    makeInternalMcpCatalog,
    makeMcpServer,
  }) => {
    const identityProvider = await makeIdentityProvider(user.id, {
      providerId: "keycloak",
      issuer: "http://localhost:30081/realms/archestra",
      oidcConfig: {
        clientId: "archestra-oidc",
        clientSecret: "archestra-oidc-secret",
        tokenEndpoint:
          "http://localhost:30081/realms/archestra/protocol/openid-connect/token",
        tokenEndpointAuthentication: "client_secret_post",
        enterpriseManagedCredentials: {
          exchangeStrategy: "rfc8693",
          subjectTokenType: OAUTH_TOKEN_TYPE.AccessToken,
        },
      },
    });

    const catalog = await makeInternalMcpCatalog({
      organizationId,
      name: "Inspect Unlinked",
      serverType: "remote",
      serverUrl: "https://internal.example.com/mcp",
      enterpriseManagedConfig: {
        identityProviderId: identityProvider.id,
        requestedCredentialType: "bearer_token",
        tokenInjectionMode: "header",
        headerName: "x-provider-api-token",
      },
    });
    const mcpServer = await makeMcpServer({
      ownerId: user.id,
      catalogId: catalog.id,
    });

    // No linked account for the caller, so no assertion to exchange.
    const response = await app.inject({
      method: "POST",
      url: `/api/mcp_server/${mcpServer.id}/inspect`,
      payload: { method: "tools/list" },
    });

    expect(response.statusCode).toBe(401);
    expect(response.json().error.message).toContain("keycloak");
    expect(inspectServerMock).not.toHaveBeenCalled();
  });

  // Non-enterprise catalogs must keep inspecting with their static secrets.
  test("inspect leaves non-enterprise catalogs without an enterprise credential", async ({
    makeInternalMcpCatalog,
    makeMcpServer,
  }) => {
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      serverType: "remote",
      serverUrl: "https://plain.example.com/mcp",
    });
    const mcpServer = await makeMcpServer({
      ownerId: user.id,
      catalogId: catalog.id,
    });

    inspectServerMock.mockResolvedValueOnce({ tools: [] });

    const response = await app.inject({
      method: "POST",
      url: `/api/mcp_server/${mcpServer.id}/inspect`,
      payload: { method: "tools/list" },
    });

    expect(response.statusCode).toBe(200);
    expect(
      inspectServerMock.mock.calls[0][0].enterpriseTransportCredential,
    ).toBeUndefined();
  });

  test("returns 409 when the MCP server is not running yet", async ({
    makeInternalMcpCatalog,
    makeMcpServer,
  }) => {
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      serverType: "local",
    });
    const mcpServer = await makeMcpServer({
      ownerId: user.id,
      catalogId: catalog.id,
    });

    inspectServerMock.mockRejectedValueOnce(
      new MockMcpServerNotReadyError(
        "MCP server is not running yet. Start or restart it, then try inspecting it again.",
      ),
    );

    const response = await app.inject({
      method: "POST",
      url: `/api/mcp_server/${mcpServer.id}/inspect`,
      payload: { method: "tools/list" },
    });

    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({
      error: {
        message:
          "MCP server is not running yet. Start or restart it, then try inspecting it again.",
        type: "api_conflict_error",
      },
    });
  });

  test("wakes a local server through the inspection, named and cancellable", async ({
    makeInternalMcpCatalog,
    makeMcpServer,
  }) => {
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      serverType: "local",
    });
    const mcpServer = await makeMcpServer({
      name: "orbit-tracker",
      ownerId: user.id,
      catalogId: catalog.id,
    });
    inspectServerMock.mockResolvedValueOnce({ tools: [] });

    const response = await app.inject({
      method: "POST",
      url: `/api/mcp_server/${mcpServer.id}/inspect`,
      payload: { method: "tools/list" },
    });

    expect(response.statusCode).toBe(200);
    const [call] = inspectServerMock.mock.calls[0];
    expect(call).toMatchObject({
      mcpServerId: mcpServer.id,
      mcpServerName: "orbit-tracker",
    });
    expect(call.abortSignal).toBeInstanceOf(AbortSignal);
    expect(call.abortSignal.aborted).toBe(false);
  });

  test("returns 409 in the Shell tab's wording when the server cannot wake", async ({
    makeInternalMcpCatalog,
    makeMcpServer,
  }) => {
    const { McpServerDeploymentFailedError } =
      await import("@/k8s/mcp-server-runtime");
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      serverType: "local",
    });
    const mcpServer = await makeMcpServer({
      name: "orbit-tracker",
      ownerId: user.id,
      catalogId: catalog.id,
    });
    inspectServerMock.mockRejectedValueOnce(
      new McpServerDeploymentFailedError(
        "Deployment orbit failed: ImagePullBackOff",
      ),
    );

    const response = await app.inject({
      method: "POST",
      url: `/api/mcp_server/${mcpServer.id}/inspect`,
      payload: { method: "tools/list" },
    });

    expect(response.statusCode).toBe(409);
    expect(response.json().error.message).toBe(
      "orbit-tracker cannot start until its image or configuration is fixed. ImagePullBackOff",
    );
  });

  test("returns 409 when the MCP server times out during inspection", async ({
    makeInternalMcpCatalog,
    makeMcpServer,
  }) => {
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      serverType: "local",
    });
    const mcpServer = await makeMcpServer({
      ownerId: user.id,
      catalogId: catalog.id,
    });

    inspectServerMock.mockRejectedValueOnce(
      new MockMcpServerConnectionTimeoutError(
        "MCP server did not become reachable within 30 seconds. Verify its configuration and runtime logs, then try again.",
      ),
    );

    const response = await app.inject({
      method: "POST",
      url: `/api/mcp_server/${mcpServer.id}/inspect`,
      payload: { method: "tools/list" },
    });

    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({
      error: {
        message:
          "MCP server did not become reachable within 30 seconds. Verify its configuration and runtime logs, then try again.",
        type: "api_conflict_error",
      },
    });
  });

  test("preserves retryable renewal responses in the inspector", async ({
    makeInternalMcpCatalog,
    makeMcpServer,
  }) => {
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      serverType: "local",
    });
    const mcpServer = await makeMcpServer({
      ownerId: user.id,
      catalogId: catalog.id,
    });

    inspectServerMock.mockRejectedValueOnce(
      new ApiError(
        503,
        "MCP credential renewal is draining active calls. Retry shortly.",
      ),
    );

    const response = await app.inject({
      method: "POST",
      url: `/api/mcp_server/${mcpServer.id}/inspect`,
      payload: { method: "tools/list" },
    });

    expect(response.statusCode).toBe(503);
    expect(response.json().error.message).toBe(
      "MCP credential renewal is draining active calls. Retry shortly.",
    );
  });

  test("keeps unexpected inspect failures as 502 responses", async ({
    makeInternalMcpCatalog,
    makeMcpServer,
  }) => {
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      serverType: "local",
    });
    const mcpServer = await makeMcpServer({
      ownerId: user.id,
      catalogId: catalog.id,
    });

    inspectServerMock.mockRejectedValueOnce(new Error("Unexpected failure"));

    const response = await app.inject({
      method: "POST",
      url: `/api/mcp_server/${mcpServer.id}/inspect`,
      payload: { method: "tools/list" },
    });

    expect(response.statusCode).toBe(502);
    expect(response.json()).toEqual({
      error: {
        message: "Failed to inspect MCP server: Unexpected failure",
        type: "unknown_api_error",
      },
    });
  });

  test("re-authenticates a remote MCP server with provided user config values", async ({
    makeInternalMcpCatalog,
    makeMcpServer,
  }) => {
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      name: "Remote Reauth Server",
      serverType: "remote",
      serverUrl: "http://localhost:30082/mcp",
      userConfig: {
        api_key: {
          type: "string",
          title: "API Key",
          description: "Prompted API key",
          promptOnInstallation: true,
          required: true,
          sensitive: true,
        },
      },
    });
    const mcpServer = await makeMcpServer({
      ownerId: user.id,
      catalogId: catalog.id,
    });
    await McpServerUserModel.assignUserToMcpServer(mcpServer.id, user.id);

    connectAndGetToolsMock.mockResolvedValueOnce([
      {
        name: "get-server-info",
        description: "Returns server details",
        inputSchema: { type: "object", properties: {} },
      },
    ]);

    const response = await app.inject({
      method: "PATCH",
      url: `/api/mcp_server/${mcpServer.id}/reauthenticate`,
      payload: {
        userConfigValues: {
          api_key: "secret-value",
        },
      },
    });

    expect(response.statusCode).toBe(200);
    expect(connectAndGetToolsMock).toHaveBeenCalledTimes(1);
    expect(invalidateConnectionsForServerMock).toHaveBeenCalledWith(
      mcpServer.id,
    );
    expect(connectAndGetToolsMock.mock.calls[0][0]).toMatchObject({
      catalogItem: expect.objectContaining({ id: catalog.id }),
      mcpServerId: "validation",
    });
    expect(response.json()).toMatchObject({
      id: mcpServer.id,
      oauthRefreshError: null,
      oauthRefreshFailedAt: null,
    });
  });

  test("re-authentication ignores installer overrides for catalog static headers", async ({
    makeInternalMcpCatalog,
    makeMcpServer,
  }) => {
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      name: "Remote Static Header Reauth Server",
      serverType: "remote",
      serverUrl: "http://localhost:30082/mcp",
      userConfig: {
        header_x_api_key: {
          type: "string",
          title: "x-api-key",
          description: "Static API key",
          promptOnInstallation: false,
          required: false,
          sensitive: false,
          headerName: "x-api-key",
          default: "catalog-api-key",
        },
        tenant_id: {
          type: "string",
          title: "Tenant ID",
          description: "Prompted tenant ID",
          promptOnInstallation: true,
          required: true,
          sensitive: false,
          headerName: "x-tenant-id",
        },
      },
    });
    const mcpServer = await makeMcpServer({
      ownerId: user.id,
      catalogId: catalog.id,
    });
    await McpServerUserModel.assignUserToMcpServer(mcpServer.id, user.id);

    connectAndGetToolsMock.mockResolvedValueOnce([
      {
        name: "get-server-info",
        description: "Returns server details",
        inputSchema: { type: "object", properties: {} },
      },
    ]);

    const response = await app.inject({
      method: "PATCH",
      url: `/api/mcp_server/${mcpServer.id}/reauthenticate`,
      payload: {
        userConfigValues: {
          header_x_api_key: "installer-override",
          tenant_id: "tenant-42",
        },
      },
    });

    expect(response.statusCode).toBe(200);
    expect(connectAndGetToolsMock).toHaveBeenCalledTimes(1);
    expect(invalidateConnectionsForServerMock).toHaveBeenCalledWith(
      mcpServer.id,
    );
    expect(connectAndGetToolsMock.mock.calls[0][0]).toMatchObject({
      catalogItem: expect.objectContaining({ id: catalog.id }),
      mcpServerId: "validation",
      secrets: {
        header_x_api_key: "catalog-api-key",
        tenant_id: "tenant-42",
      },
    });
  });

  test("rejects re-authenticate of another user's personal connection by an editor", async ({
    makeInternalMcpCatalog,
    makeMcpServer,
    makeUser,
  }) => {
    const otherUser = await makeUser({ email: "reauth-owner@example.com" });
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      serverType: "remote",
      serverUrl: "http://localhost:30082/mcp",
    });
    const mcpServer = await makeMcpServer({
      ownerId: otherUser.id,
      catalogId: catalog.id,
    });
    const response = await app.inject({
      method: "PATCH",
      url: `/api/mcp_server/${mcpServer.id}/reauthenticate`,
      payload: { accessToken: "attacker-pat" },
    });

    expect(response.statusCode).toBe(403);
    expect(connectAndGetToolsMock).not.toHaveBeenCalled();
  });

  test("reinstalls a protected remote MCP server using the current identity-provider access token fallback", async ({
    makeAccount,
    makeInternalMcpCatalog,
    makeMcpServer,
  }) => {
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      name: "Protected Remote Reinstall",
      serverType: "remote",
      serverUrl: "http://localhost:30082/mcp",
    });
    const mcpServer = await makeMcpServer({
      ownerId: user.id,
      catalogId: catalog.id,
    });
    await McpServerUserModel.assignUserToMcpServer(mcpServer.id, user.id);
    await db
      .update(schema.mcpServersTable)
      .set({
        serverType: "remote",
        localInstallationStatus: "idle",
      })
      .where(eq(schema.mcpServersTable.id, mcpServer.id));

    await makeAccount(user.id, {
      providerId: "keycloak",
      accessToken: "session-access-token",
    });

    connectAndGetToolsMock
      .mockRejectedValueOnce(
        new Error(
          'Failed to connect to MCP server Protected Remote Reinstall: Streamable HTTP error: Error POSTing to endpoint: {"error":"Missing or invalid Authorization header"}',
        ),
      )
      .mockResolvedValueOnce([
        {
          name: "whoami",
          description: "Returns the authenticated user",
          inputSchema: { type: "object", properties: {} },
        },
      ]);

    const response = await app.inject({
      method: "POST",
      url: `/api/mcp_server/${mcpServer.id}/reinstall`,
      payload: {},
    });

    expect(response.statusCode).toBe(200);
    await drainPendingReinstall(mcpServer.id);

    expect(connectAndGetToolsMock).toHaveBeenCalledTimes(2);
    expect(connectAndGetToolsMock.mock.calls[0][0]).toMatchObject({
      catalogItem: expect.objectContaining({ id: catalog.id }),
      mcpServerId: mcpServer.id,
      secrets: {},
    });
    expect(connectAndGetToolsMock.mock.calls[1][0]).toMatchObject({
      catalogItem: expect.objectContaining({ id: catalog.id }),
      mcpServerId: mcpServer.id,
      secrets: { access_token: "session-access-token" },
    });

    const [updatedServer] = await db
      .select()
      .from(schema.mcpServersTable)
      .where(eq(schema.mcpServersTable.id, mcpServer.id));
    expect(updatedServer?.localInstallationStatus).toBe("success");
    expect(updatedServer?.localInstallationError).toBeNull();

    const syncedTools = await db
      .select()
      .from(schema.toolsTable)
      .where(eq(schema.toolsTable.catalogId, catalog.id));
    expect(syncedTools.map((tool) => tool.name)).toContain(
      "protected_remote_reinstall__whoami",
    );
  });

  describe("personal gateway auto-assignment on install", () => {
    beforeEach(async ({ makeOrganization, makeMember }) => {
      const org = await makeOrganization();
      organizationId = org.id;
      await makeMember(user.id, organizationId);
    });

    test("remote install with empty agentIds auto-assigns every tool to the installer's personal gateway", async ({
      makeInternalMcpCatalog,
    }) => {
      const { default: AgentModel } = await import("@/models/agent");
      const { default: AgentToolModel } = await import("@/models/agent-tool");

      const catalog = await makeInternalMcpCatalog({
        organizationId,
        name: "Auto Assign Remote",
        serverType: "remote",
        serverUrl: "http://localhost:30082/mcp",
      });

      connectAndGetToolsMock.mockResolvedValueOnce([
        {
          name: "tool-a",
          description: "tool a",
          inputSchema: { type: "object", properties: {} },
        },
        {
          name: "tool-b",
          description: "tool b",
          inputSchema: { type: "object", properties: {} },
        },
      ]);

      const response = await app.inject({
        method: "POST",
        url: "/api/mcp_server",
        payload: {
          name: "Auto Assign Remote",
          catalogId: catalog.id,
        },
      });
      expect(response.statusCode).toBe(200);

      const personalGateway = await AgentModel.getPersonalMcpGateway(
        user.id,
        organizationId,
      );
      if (!personalGateway) throw new Error("expected personal gateway");
      const assignments = await AgentToolModel.findToolIdsByAgent(
        personalGateway.id,
      );
      expect(assignments.length).toBe(2);
    });

    test("remote install with explicit agentIds still assigns tools to the personal gateway with no duplicate-key errors", async ({
      makeInternalMcpCatalog,
      makeAgent,
    }) => {
      const { default: AgentModel } = await import("@/models/agent");
      const { default: AgentToolModel } = await import("@/models/agent-tool");
      allowAgentUpdates();

      const otherAgent = await makeAgent({
        name: "Explicit Target",
        agentType: "mcp_gateway",
        access: "personal",
        organizationId: organizationId,
        authorId: user.id,
      });

      const catalog = await makeInternalMcpCatalog({
        organizationId,
        name: "Auto Assign Remote With Explicit",
        serverType: "remote",
        serverUrl: "http://localhost:30082/mcp",
      });

      connectAndGetToolsMock.mockResolvedValueOnce([
        {
          name: "tool-x",
          description: "tool x",
          inputSchema: { type: "object", properties: {} },
        },
      ]);

      const response = await app.inject({
        method: "POST",
        url: "/api/mcp_server",
        payload: {
          name: "Auto Assign Remote With Explicit",
          catalogId: catalog.id,
          agentIds: [otherAgent.id],
        },
      });
      expect(response.statusCode).toBe(200);

      const personalGateway = await AgentModel.getPersonalMcpGateway(
        user.id,
        organizationId,
      );
      if (!personalGateway) throw new Error("expected personal gateway");
      const personalAssignments = await AgentToolModel.findToolIdsByAgent(
        personalGateway.id,
      );
      const explicitAssignments = await AgentToolModel.findToolIdsByAgent(
        otherAgent.id,
      );
      expect(personalAssignments.length).toBe(1);
      expect(explicitAssignments.length).toBe(1);
    });

    test("does not assign tools to other users' personal gateways", async ({
      makeUser,
      makeMember,
      makeInternalMcpCatalog,
    }) => {
      const { default: AgentModel } = await import("@/models/agent");
      const { default: AgentToolModel } = await import("@/models/agent-tool");

      const otherUser = await makeUser({ email: "other-install@example.com" });
      await makeMember(otherUser.id, organizationId);
      const otherPersonalGateway = await AgentModel.ensurePersonalMcpGateway({
        userId: otherUser.id,
        organizationId: organizationId,
      });

      const catalog = await makeInternalMcpCatalog({
        organizationId,
        name: "Auto Assign Remote Isolated",
        serverType: "remote",
        serverUrl: "http://localhost:30082/mcp",
      });

      connectAndGetToolsMock.mockResolvedValueOnce([
        {
          name: "tool-iso",
          description: "isolated tool",
          inputSchema: { type: "object", properties: {} },
        },
      ]);

      const response = await app.inject({
        method: "POST",
        url: "/api/mcp_server",
        payload: {
          name: "Auto Assign Remote Isolated",
          catalogId: catalog.id,
        },
      });
      expect(response.statusCode).toBe(200);

      const otherAssignments = await AgentToolModel.findToolIdsByAgent(
        otherPersonalGateway.id,
      );
      expect(otherAssignments.length).toBe(0);
    });

    test("re-install pins mcp_server_id on newly inserted agent_tools rows", async ({
      makeInternalMcpCatalog,
      makeTool,
    }) => {
      const { default: AgentModel } = await import("@/models/agent");

      const catalog = await makeInternalMcpCatalog({
        organizationId,
        name: "Re-install Pinning",
        serverType: "remote",
        serverUrl: "http://localhost:30082/mcp",
      });

      // First install: catalog has tool-a only.
      connectAndGetToolsMock.mockResolvedValueOnce([
        {
          name: "tool-a",
          description: "tool a",
          inputSchema: { type: "object", properties: {} },
        },
      ]);

      const firstResponse = await app.inject({
        method: "POST",
        url: "/api/mcp_server",
        payload: { name: "Re-install Pinning", catalogId: catalog.id },
      });
      expect(firstResponse.statusCode).toBe(200);
      const installedServer = firstResponse.json();

      // Catalog gains tool-b before the user re-installs.
      const newTool = await makeTool({
        name: "tool-b-new",
        catalogId: catalog.id,
      });

      // Re-install — duplicate-personal branch fires.
      const secondResponse = await app.inject({
        method: "POST",
        url: "/api/mcp_server",
        payload: { name: "Re-install Pinning", catalogId: catalog.id },
      });
      expect(secondResponse.statusCode).toBe(200);

      const personalGateway = await AgentModel.getPersonalMcpGateway(
        user.id,
        organizationId,
      );
      if (!personalGateway) throw new Error("expected personal gateway");

      const newToolRow = await db
        .select({ mcpServerId: schema.agentToolsTable.mcpServerId })
        .from(schema.agentToolsTable)
        .where(
          and(
            eq(schema.agentToolsTable.agentId, personalGateway.id),
            eq(schema.agentToolsTable.toolId, newTool.id),
          ),
        );
      expect(newToolRow).toHaveLength(1);
      expect(newToolRow[0].mcpServerId).toBe(installedServer.id);
    });

    test("team-scoped install does not auto-assign tools to the installer's personal gateway", async ({
      makeInternalMcpCatalog,
      makeTeam,
    }) => {
      const { default: AgentModel } = await import("@/models/agent");
      const { default: AgentToolModel } = await import("@/models/agent-tool");

      const team = await makeTeam(organizationId, user.id, {
        name: "Auto Assign Team",
      });

      const catalog = await makeInternalMcpCatalog({
        organizationId,
        name: "Auto Assign Team Remote",
        serverType: "remote",
        serverUrl: "http://localhost:30082/mcp",
      });

      connectAndGetToolsMock.mockResolvedValueOnce([
        {
          name: "tool-team",
          description: "team tool",
          inputSchema: { type: "object", properties: {} },
        },
      ]);

      const response = await app.inject({
        method: "POST",
        url: "/api/mcp_server",
        payload: {
          name: "Auto Assign Team Remote",
          catalogId: catalog.id,
          scope: "team",
          teamId: team.id,
        },
      });
      expect(response.statusCode).toBe(200);

      const personalGateway = await AgentModel.getPersonalMcpGateway(
        user.id,
        organizationId,
      );
      const personalAssignments = personalGateway
        ? await AgentToolModel.findToolIdsByAgent(personalGateway.id)
        : [];
      expect(personalAssignments.length).toBe(0);
    });
  });

  function configurePermissions(opts: {
    canManageAllTeams: boolean;
    isEditor: boolean;
  }) {
    hasPermissionMock.mockImplementation(
      async (permission: Record<string, string[]>) => {
        if (permission.team?.includes("create")) {
          return { success: opts.canManageAllTeams, error: null };
        }
        if (permission.mcpServerInstallation?.includes("update")) {
          return { success: opts.isEditor, error: null };
        }
        return { success: false, error: null };
      },
    );
  }

  test("install scope=team: organization-level team manager cannot install without installation permissions", async ({
    makeInternalMcpCatalog,
    makeTeam,
    makeUser,
  }) => {
    configurePermissions({ canManageAllTeams: true, isEditor: false });
    const otherUser = await makeUser();
    const team = await makeTeam(organizationId, otherUser.id);
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      name: "Team Scoped Install",
      serverType: "local",
      localConfig: {
        command: "node",
        arguments: ["server.js"],
        environment: [],
        transportType: "streamable-http",
        httpPort: 8080,
        httpPath: "/mcp",
      },
    });

    const response = await app.inject({
      method: "POST",
      url: "/api/mcp_server",
      payload: {
        name: "Team Scoped Install",
        catalogId: catalog.id,
        scope: "team",
        teamId: team.id,
      },
    });

    expect(response.statusCode).toBe(403);
  });

  test("install scope=team: editor + member of team succeeds", async ({
    makeInternalMcpCatalog,
    makeTeam,
    makeTeamMember,
    makeUser,
  }) => {
    configurePermissions({ canManageAllTeams: false, isEditor: true });
    const otherUser = await makeUser();
    const team = await makeTeam(organizationId, otherUser.id);
    await makeTeamMember(team.id, user.id);
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      name: "Team Scoped Install Editor Member",
      serverType: "local",
      localConfig: {
        command: "node",
        arguments: ["server.js"],
        environment: [],
        transportType: "streamable-http",
        httpPort: 8080,
        httpPath: "/mcp",
      },
    });

    const response = await app.inject({
      method: "POST",
      url: "/api/mcp_server",
      payload: {
        name: "Team Scoped Install Editor Member",
        catalogId: catalog.id,
        scope: "team",
        teamId: team.id,
      },
    });

    expect(response.statusCode).toBe(200);
  });

  test("install scope=team: editor not a member of target team is rejected", async ({
    makeInternalMcpCatalog,
    makeTeam,
    makeUser,
  }) => {
    configurePermissions({ canManageAllTeams: false, isEditor: true });
    const otherUser = await makeUser();
    const team = await makeTeam(organizationId, otherUser.id);
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      name: "Team Scoped Install Editor Non-Member",
      serverType: "local",
    });

    const response = await app.inject({
      method: "POST",
      url: "/api/mcp_server",
      payload: {
        name: "Team Scoped Install Editor Non-Member",
        catalogId: catalog.id,
        scope: "team",
        teamId: team.id,
      },
    });

    expect(response.statusCode).toBe(403);
    expect(response.json().error.message).toContain(
      "You can only create MCP server installations for teams you are a member of",
    );
  });

  test("install scope=team: caller without mcpServerInstallation:update is rejected", async ({
    makeInternalMcpCatalog,
    makeTeam,
    makeTeamMember,
  }) => {
    configurePermissions({ canManageAllTeams: false, isEditor: false });
    const team = await makeTeam(organizationId, user.id);
    await makeTeamMember(team.id, user.id);
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      name: "Team Scoped Install No Editor",
      serverType: "local",
    });

    const response = await app.inject({
      method: "POST",
      url: "/api/mcp_server",
      payload: {
        name: "Team Scoped Install No Editor",
        catalogId: catalog.id,
        scope: "team",
        teamId: team.id,
      },
    });

    expect(response.statusCode).toBe(403);
    expect(response.json().error.message).toContain(
      "You don't have permission to create team MCP server installations",
    );
  });

  test("revoke team-scoped: organization-level team manager cannot revoke without installation permissions", async ({
    makeInternalMcpCatalog,
    makeMcpServer,
    makeTeam,
    makeUser,
  }) => {
    configurePermissions({ canManageAllTeams: true, isEditor: false });
    const otherUser = await makeUser();
    const team = await makeTeam(organizationId, otherUser.id);
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      serverType: "remote",
    });
    const mcpServer = await makeMcpServer({
      catalogId: catalog.id,
      scope: "team",
      teamId: team.id,
      ownerId: otherUser.id,
    });

    const response = await app.inject({
      method: "DELETE",
      url: `/api/mcp_server/${mcpServer.id}`,
    });

    expect(response.statusCode).toBe(403);
  });

  test("revoke team-scoped: editor not a member is rejected", async ({
    makeInternalMcpCatalog,
    makeMcpServer,
    makeTeam,
    makeUser,
  }) => {
    configurePermissions({ canManageAllTeams: false, isEditor: true });
    const otherUser = await makeUser();
    const team = await makeTeam(organizationId, otherUser.id);
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      serverType: "remote",
    });
    const mcpServer = await makeMcpServer({
      catalogId: catalog.id,
      scope: "team",
      teamId: team.id,
      ownerId: otherUser.id,
    });

    const response = await app.inject({
      method: "DELETE",
      url: `/api/mcp_server/${mcpServer.id}`,
    });

    expect(response.statusCode).toBe(403);
    expect(response.json().error.message).toContain(
      "You can only revoke connections for teams you are a member of",
    );
  });
});

describe("mcp server core route coverage", () => {
  let app: FastifyInstanceWithZod;
  let user: User;
  let organizationId: string;

  const UNKNOWN_ID = "00000000-0000-4000-8000-0000000000aa";

  beforeEach(async ({ makeUser, makeOrganization, makeMember }) => {
    user = await makeUser();
    const organization = await makeOrganization();
    organizationId = organization.id;
    await makeMember(user.id, organization.id);
    hasPermissionMock.mockResolvedValue({ success: true, error: null });
    userHasPermissionMock.mockResolvedValue(true);
    grantEverywhere(
      ["mcpRegistry"],
      async () =>
        (
          await hasPermissionMock.getMockImplementation()?.(
            // The retired action this grant replaced; per-test stubs that
            // key on real actions leave it denied.
            { mcpServerInstallation: ["admin"] } as never,
            {},
          )
        )?.success ?? false,
    );
    k8sStopServerMock.mockResolvedValue(undefined);

    app = createFastifyInstance();
    app.addHook("onRequest", async (request) => {
      (
        request as typeof request & { user: User; organizationId: string }
      ).user = user;
      (
        request as typeof request & { user: User; organizationId: string }
      ).organizationId = organizationId;
    });

    const { default: mcpServerRoutes } = await import("./mcp-server");
    await app.register(mcpServerRoutes);
  });

  afterEach(async () => {
    hasPermissionMock.mockReset();
    userHasPermissionMock.mockReset();
    k8sStopServerMock.mockReset();
    await app.close();
  });

  describe("GET /api/mcp_server", () => {
    test("lists the agents using each server via explicit tool assignments", async ({
      makeInternalMcpCatalog,
      makeMcpServer,
      makeTool,
      makeAgent,
      makeAgentTool,
    }) => {
      const catalog = await makeInternalMcpCatalog({
        organizationId,
        serverType: "local",
      });
      const server = await makeMcpServer({
        ownerId: user.id,
        catalogId: catalog.id,
      });
      const tool = await makeTool({ catalogId: catalog.id });
      const agent = await makeAgent({
        organizationId,
        name: "Server Consumer",
        access: "personal",
        authorId: user.id,
      });
      await makeAgentTool(agent.id, tool.id);

      const response = await app.inject({
        method: "GET",
        url: "/api/mcp_server?includeAssignedAgents=true",
      });

      expect(response.statusCode).toBe(200);
      const servers = response.json();
      const returned = servers.find((s: { id: string }) => s.id === server.id);
      // The owner rides along so the UI can tell same-named personal agents
      // ("My Assistant", "My Gateway") apart, and so the Usage tab can mark the
      // viewer's own agents by id rather than by matching a display string.
      expect(returned.assignedAgents).toEqual([
        {
          id: agent.id,
          name: "Server Consumer",
          agentType: agent.agentType,
          accessAllTools: agent.accessAllTools,
          organizationId,
          scope: "personal",
          ownerId: user.id,
          ownerEmail: user.email,
          // Unpinned: resolves to an install at call time.
          pinned: false,
        },
      ]);
      // Without the explicit opt-in, and with an explicit false, the list
      // carries no agents.
      for (const url of [
        "/api/mcp_server",
        "/api/mcp_server?includeAssignedAgents=false",
      ]) {
        const compact = await app.inject({ method: "GET", url });
        expect(compact.statusCode).toBe(200);
        expect(compact.json()).toEqual(
          servers.map((entry: { assignedAgents: unknown[] }) => ({
            ...entry,
            assignedAgents: [],
          })),
        );
      }
    });

    test("names to a member only the agents they can open, on the list and on one server", async ({
      makeInternalMcpCatalog,
      makeMcpServer,
      makeTool,
      makeAgent,
      makeAgentTool,
      makeUser,
      makeMember,
    }) => {
      const catalog = await makeInternalMcpCatalog({
        organizationId,
        serverType: "local",
      });
      const server = await makeMcpServer({
        ownerId: user.id,
        catalogId: catalog.id,
      });
      const tool = await makeTool({ catalogId: catalog.id });
      const colleague = await makeUser();
      await makeMember(colleague.id, organizationId);
      const agents = [
        await makeAgent({
          organizationId,
          name: "Mine",
          access: "personal",
          authorId: user.id,
        }),
        await makeAgent({
          organizationId,
          name: "Shared",
          access: "org",
          authorId: colleague.id,
        }),
        // Someone else's personal agent: its name and owner are not the
        // caller's to see, even though it uses the caller's server.
        await makeAgent({
          organizationId,
          name: "Theirs",
          access: "personal",
          authorId: colleague.id,
        }),
      ];
      for (const agent of agents) {
        await makeAgentTool(agent.id, tool.id);
      }
      // A member: no shared installations to manage.
      userHasPermissionMock.mockImplementation(
        async (_userId, _organizationId, resource, action) =>
          !(resource === "mcpServerInstallation" && action === "update"),
      );

      const list = await app.inject({
        method: "GET",
        url: "/api/mcp_server?includeAssignedAgents=true",
      });
      const listed = list
        .json()
        .find((s: { id: string }) => s.id === server.id);
      expect(
        listed.assignedAgents.map((a: { name: string }) => a.name).sort(),
      ).toEqual(["Mine", "Shared"]);

      // Visibility is checked for the agents the response names, never by
      // listing every agent the member can reach; a status-only list (the
      // default) names none and checks nothing.
      const { default: AgentModel } = await import("@/models/agent");
      const accessibleIds = vi.spyOn(AgentModel, "findAccessibleIdsForUser");
      await app.inject({
        method: "GET",
        url: "/api/mcp_server?includeAssignedAgents=false",
      });
      expect(accessibleIds).not.toHaveBeenCalled();
      await app.inject({ method: "GET", url: "/api/mcp_server" });
      expect(accessibleIds).not.toHaveBeenCalled();
      await app.inject({
        method: "GET",
        url: "/api/mcp_server?includeAssignedAgents=true",
      });
      expect(accessibleIds).toHaveBeenCalledTimes(1);
      expect(
        [...(accessibleIds.mock.calls[0]?.[3]?.among ?? [])].sort(),
      ).toEqual(agents.map((agent) => agent.id).sort());
      accessibleIds.mockRestore();

      const single = await app.inject({
        method: "GET",
        url: `/api/mcp_server/${server.id}`,
      });
      expect(
        single
          .json()
          .assignedAgents.map((a: { name: string }) => a.name)
          .sort(),
      ).toEqual(["Mine", "Shared"]);

      // Someone who manages shared installations keeps the full list.
      userHasPermissionMock.mockResolvedValue(true);
      const managed = await app.inject({
        method: "GET",
        url: `/api/mcp_server/${server.id}`,
      });
      expect(
        managed
          .json()
          .assignedAgents.map((a: { name: string }) => a.name)
          .sort(),
      ).toEqual(["Mine", "Shared", "Theirs"]);
    });

    // The registry lists other members' personal connections to an
    // installation admin so they can manage them, but the surfaces that
    // authenticate AS a connection (the Inspector) must offer only the ones
    // the caller may actually present upstream.
    test("marks which listed connections the caller may authenticate as", async ({
      makeInternalMcpCatalog,
      makeMcpServer,
      makeTeam,
      makeTeamMember,
      makeUser,
    }) => {
      const colleague = await makeUser({ email: "colleague@example.com" });
      // Only the predefined Admin role is shown another member's personal
      // connection at all — the case this flag has to get right.
      await db
        .update(schema.membersTable)
        .set({ role: "admin" })
        .where(
          and(
            eq(schema.membersTable.userId, user.id),
            eq(schema.membersTable.organizationId, organizationId),
          ),
        );
      const myTeam = await makeTeam(organizationId, user.id, { name: "Mine" });
      await makeTeamMember(myTeam.id, user.id);
      const theirTeam = await makeTeam(organizationId, colleague.id, {
        name: "Theirs",
      });
      const catalog = await makeInternalMcpCatalog({
        organizationId,
        serverType: "remote",
      });

      const mine = await makeMcpServer({
        ownerId: user.id,
        catalogId: catalog.id,
        scope: "personal",
      });
      const theirs = await makeMcpServer({
        ownerId: colleague.id,
        catalogId: catalog.id,
        scope: "personal",
      });
      const sharedWithMe = await makeMcpServer({
        ownerId: colleague.id,
        catalogId: catalog.id,
        scope: "team",
        teamId: myTeam.id,
      });
      const sharedWithThem = await makeMcpServer({
        ownerId: colleague.id,
        catalogId: catalog.id,
        scope: "team",
        teamId: theirTeam.id,
      });
      const orgWide = await makeMcpServer({
        ownerId: colleague.id,
        catalogId: catalog.id,
        scope: "org",
      });

      const response = await app.inject({
        method: "GET",
        url: "/api/mcp_server",
      });

      expect(response.statusCode).toBe(200);
      const byId = new Map<string, boolean>(
        response
          .json()
          .map((s: { id: string; canUseCredential: boolean }) => [
            s.id,
            s.canUseCredential,
          ]),
      );
      expect(byId.get(mine.id)).toBe(true);
      expect(byId.get(sharedWithMe.id)).toBe(true);
      expect(byId.get(orgWide.id)).toBe(true);
      expect(byId.get(theirs.id)).toBe(false);
      expect(byId.get(sharedWithThem.id)).toBe(false);
    });
  });

  describe("GET /api/mcp_server/:id", () => {
    test("returns an MCP server the caller can access", async ({
      makeInternalMcpCatalog,
      makeMcpServer,
    }) => {
      const catalog = await makeInternalMcpCatalog({
        organizationId,
        serverType: "local",
      });
      const server = await makeMcpServer({
        ownerId: user.id,
        catalogId: catalog.id,
      });

      const response = await app.inject({
        method: "GET",
        url: `/api/mcp_server/${server.id}`,
      });

      expect(response.statusCode).toBe(200);
      expect(response.json().id).toBe(server.id);
      expect(response.json().assignedAgents).toEqual([]);
    });

    test("returns 404 for an unknown id", async () => {
      const response = await app.inject({
        method: "GET",
        url: `/api/mcp_server/${UNKNOWN_ID}`,
      });

      expect(response.statusCode).toBe(404);
      expect(response.json().error.message).toBe("MCP server not found");
    });
  });

  describe("GET /api/mcp_server/:id/installation-status", () => {
    test("returns the installation status for an accessible server", async ({
      makeInternalMcpCatalog,
      makeMcpServer,
    }) => {
      const catalog = await makeInternalMcpCatalog({
        organizationId,
        serverType: "local",
      });
      const server = await makeMcpServer({
        ownerId: user.id,
        catalogId: catalog.id,
      });

      const response = await app.inject({
        method: "GET",
        url: `/api/mcp_server/${server.id}/installation-status`,
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        localInstallationStatus: "idle",
        localInstallationError: null,
      });
    });
  });

  describe("GET /api/mcp_server/:id/tools", () => {
    test("returns the catalog tools for an accessible server", async ({
      makeInternalMcpCatalog,
      makeMcpServer,
      makeTool,
    }) => {
      const catalog = await makeInternalMcpCatalog({
        organizationId,
        serverType: "local",
      });
      const server = await makeMcpServer({
        ownerId: user.id,
        catalogId: catalog.id,
      });
      const tool = await makeTool({ catalogId: catalog.id });

      const response = await app.inject({
        method: "GET",
        url: `/api/mcp_server/${server.id}/tools`,
      });

      expect(response.statusCode).toBe(200);
      const tools = response.json();
      expect(tools).toHaveLength(1);
      expect(tools[0]).toMatchObject({
        id: tool.id,
        name: tool.name,
        assignedAgentCount: 0,
        assignedAgents: [],
      });
    });

    test("returns an empty list when the catalog has no tools", async ({
      makeInternalMcpCatalog,
      makeMcpServer,
    }) => {
      const catalog = await makeInternalMcpCatalog({
        organizationId,
        serverType: "local",
      });
      const server = await makeMcpServer({
        ownerId: user.id,
        catalogId: catalog.id,
      });

      const response = await app.inject({
        method: "GET",
        url: `/api/mcp_server/${server.id}/tools`,
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual([]);
    });
  });

  describe("DELETE /api/mcp_server/:id", () => {
    test("returns 404 for an unknown id", async () => {
      const response = await app.inject({
        method: "DELETE",
        url: `/api/mcp_server/${UNKNOWN_ID}`,
      });

      expect(response.statusCode).toBe(404);
      expect(response.json().error.message).toBe("MCP server not found");
    });

    test("refuses to delete a built-in MCP server with 400", async ({
      makeInternalMcpCatalog,
    }) => {
      const catalog = await makeInternalMcpCatalog({
        organizationId,
        serverType: "builtin",
      });
      const builtin = await McpServerModel.create({
        name: "builtin-server",
        catalogId: catalog.id,
        serverType: "builtin",
        scope: "org",
        ownerId: user.id,
      });

      const response = await app.inject({
        method: "DELETE",
        url: `/api/mcp_server/${builtin.id}`,
      });

      expect(response.statusCode).toBe(400);
      expect(response.json().error.message).toBe(
        "Cannot delete built-in MCP servers",
      );
      await expect(McpServerModel.findById(builtin.id)).resolves.not.toBeNull();
    });

    test("refuses to delete the managed Playwright runtime", async ({
      makeInternalMcpCatalog,
    }) => {
      await makeInternalMcpCatalog({
        id: PLAYWRIGHT_MCP_CATALOG_ID,
        organizationId: null,
        name: "Playwright",
        serverType: "local",
        localConfig: {
          command: "node",
          arguments: ["cli.js", "--isolated"],
          transportType: "streamable-http",
          httpPort: 8080,
        },
      });
      await PlaywrightRuntimeModel.reconcileAll();
      const runtime = mustExist(
        await PlaywrightRuntimeModel.findForEnvironment(null),
      );

      const response = await app.inject({
        method: "DELETE",
        url: `/api/mcp_server/${runtime.id}`,
      });

      expect(response.statusCode).toBe(400);
      expect(response.json().error.message).toBe(
        "The Playwright browser runtime is managed automatically.",
      );
      await expect(McpServerModel.findById(runtime.id)).resolves.not.toBeNull();
    });

    test("uninstalling the last connection retains tools and assignments (binding retained)", async ({
      makeInternalMcpCatalog,
    }) => {
      const { default: AgentModel } = await import("@/models/agent");

      const catalog = await makeInternalMcpCatalog({
        organizationId,
        name: "Retain On Uninstall",
        serverType: "remote",
        serverUrl: "http://localhost:30082/mcp",
      });

      connectAndGetToolsMock.mockResolvedValueOnce([
        {
          name: "retained-tool",
          description: "kept after uninstall",
          inputSchema: { type: "object", properties: {} },
        },
      ]);

      const installResponse = await app.inject({
        method: "POST",
        url: "/api/mcp_server",
        payload: { name: "Retain On Uninstall", catalogId: catalog.id },
      });
      expect(installResponse.statusCode).toBe(200);
      const installedServer = installResponse.json();

      const toolsBefore = await db
        .select()
        .from(schema.toolsTable)
        .where(eq(schema.toolsTable.catalogId, catalog.id));
      expect(toolsBefore).toHaveLength(1);
      const tool = toolsBefore[0];

      const personalGateway = await AgentModel.getPersonalMcpGateway(
        user.id,
        organizationId,
      );
      if (!personalGateway) throw new Error("expected personal gateway");

      const assignmentBefore = await db
        .select({ mcpServerId: schema.agentToolsTable.mcpServerId })
        .from(schema.agentToolsTable)
        .where(
          and(
            eq(schema.agentToolsTable.agentId, personalGateway.id),
            eq(schema.agentToolsTable.toolId, tool.id),
          ),
        );
      expect(assignmentBefore).toHaveLength(1);
      expect(assignmentBefore[0].mcpServerId).toBe(installedServer.id);

      const deleteResponse = await app.inject({
        method: "DELETE",
        url: `/api/mcp_server/${installedServer.id}`,
      });
      expect(deleteResponse.statusCode).toBe(200);

      // The connection is gone, but the catalog's capability is retained.
      await expect(
        McpServerModel.findById(installedServer.id),
      ).resolves.toBeNull();

      const toolsAfter = await db
        .select()
        .from(schema.toolsTable)
        .where(eq(schema.toolsTable.catalogId, catalog.id));
      expect(toolsAfter).toHaveLength(1);

      const assignmentAfter = await db
        .select({ mcpServerId: schema.agentToolsTable.mcpServerId })
        .from(schema.agentToolsTable)
        .where(
          and(
            eq(schema.agentToolsTable.agentId, personalGateway.id),
            eq(schema.agentToolsTable.toolId, tool.id),
          ),
        );
      expect(assignmentAfter).toHaveLength(1);
      // Soft delete keeps the server row, so the FK never fires — the binding
      // still points at the (soft-deleted) install and survives a restore.
      expect(assignmentAfter[0].mcpServerId).toBe(installedServer.id);
    });

    test("refuses to delete an app server with 400", async ({
      makeInternalMcpCatalog,
    }) => {
      const catalog = await makeInternalMcpCatalog({
        organizationId,
        serverType: "app",
      });
      const appServer = await McpServerModel.create({
        name: "app-server",
        catalogId: catalog.id,
        serverType: "app",
        scope: "org",
        ownerId: user.id,
      });

      const response = await app.inject({
        method: "DELETE",
        url: `/api/mcp_server/${appServer.id}`,
      });

      expect(response.statusCode).toBe(400);
      expect(response.json().error.message).toBe(
        "App servers are managed via the Apps API; delete the app instead.",
      );
      await expect(
        McpServerModel.findById(appServer.id),
      ).resolves.not.toBeNull();
    });
  });

  describe("PATCH /api/mcp_server/:id/reauthenticate", () => {
    test("does not attach another connection's secret", async ({
      makeInternalMcpCatalog,
      makeMcpServer,
    }) => {
      const catalog = await makeInternalMcpCatalog({
        organizationId,
        serverType: "remote",
        serverUrl: "http://127.0.0.1:30082/mcp",
      });
      const ownServer = await makeMcpServer({
        ownerId: user.id,
        catalogId: catalog.id,
        scope: "personal",
      });
      const ownSecret = await secretManager().createSecret(
        { access_token: "fake-own-token" },
        "own-connection-secret",
      );
      const otherSecret = await secretManager().createSecret(
        { access_token: "fake-other-token" },
        "other-connection-secret",
      );
      await McpServerModel.update(ownServer.id, { secretId: ownSecret.id });

      const response = await app.inject({
        method: "PATCH",
        url: `/api/mcp_server/${ownServer.id}/reauthenticate`,
        payload: { secretId: otherSecret.id },
      });

      expect(response.statusCode).toBe(400);
      expect((await McpServerModel.findById(ownServer.id))?.secretId).toBe(
        ownSecret.id,
      );
      expect(await secretManager().getSecret(ownSecret.id)).not.toBeNull();
      expect(await secretManager().getSecret(otherSecret.id)).not.toBeNull();
    });
    test("rejects a request with no credential fields (400)", async () => {
      const response = await app.inject({
        method: "PATCH",
        url: `/api/mcp_server/${UNKNOWN_ID}/reauthenticate`,
        payload: {},
      });

      expect(response.statusCode).toBe(400);
      expect(response.json().error.message).toBe(
        "At least one credential field is required",
      );
    });

    test("returns 404 for an unknown id when a credential is supplied", async () => {
      const response = await app.inject({
        method: "PATCH",
        url: `/api/mcp_server/${UNKNOWN_ID}/reauthenticate`,
        payload: { accessToken: "fresh-token" },
      });

      expect(response.statusCode).toBe(404);
      expect(response.json().error.message).toBe("MCP server not found");
    });

    test("rejects re-authenticating an app server with 400", async ({
      makeInternalMcpCatalog,
    }) => {
      const catalog = await makeInternalMcpCatalog({
        organizationId,
        serverType: "app",
      });
      const appServer = await McpServerModel.create({
        name: "app-server",
        catalogId: catalog.id,
        serverType: "app",
        scope: "org",
        ownerId: user.id,
      });

      const response = await app.inject({
        method: "PATCH",
        url: `/api/mcp_server/${appServer.id}/reauthenticate`,
        payload: { accessToken: "fresh-token" },
      });

      expect(response.statusCode).toBe(400);
      expect(response.json().error.message).toBe(
        "App servers are managed via the Apps API and have no credentials to re-authenticate.",
      );
    });
  });

  describe("POST /api/mcp_server/:id/reinstall", () => {
    test("returns 404 for an unknown id", async () => {
      const response = await app.inject({
        method: "POST",
        url: `/api/mcp_server/${UNKNOWN_ID}/reinstall`,
        payload: {},
      });

      expect(response.statusCode).toBe(404);
      expect(response.json().error.message).toBe("MCP server not found");
    });

    test("rejects reinstalling an app server with 400", async ({
      makeInternalMcpCatalog,
    }) => {
      const catalog = await makeInternalMcpCatalog({
        organizationId,
        serverType: "app",
      });
      const appServer = await McpServerModel.create({
        name: "app-server",
        catalogId: catalog.id,
        serverType: "app",
        scope: "org",
        ownerId: user.id,
      });

      const response = await app.inject({
        method: "POST",
        url: `/api/mcp_server/${appServer.id}/reinstall`,
        payload: {},
      });

      expect(response.statusCode).toBe(400);
      expect(response.json().error.message).toBe(
        "App servers run in-process and are not reinstallable; manage them via the Apps API.",
      );
    });

    // SPDX-SnippetBegin
    // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
    // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
    test("a personal owner cannot change hibernation for an install sharing a multitenant deployment", async ({
      makeInternalMcpCatalog,
      makeMcpServer,
    }) => {
      vi.spyOn(enterpriseTier, "isCoreActive").mockReturnValue(true);
      const catalog = await makeInternalMcpCatalog({
        organizationId,
        serverType: "local",
        multitenant: true,
        localConfig: { command: "node", arguments: ["server.js"] },
      });
      const mcpServer = await makeMcpServer({
        ownerId: user.id,
        catalogId: catalog.id,
        scope: "personal",
      });
      // The owner passes the lifecycle gate on their own connection; what is
      // under test is the shared-blast-radius gate behind it: a multitenant
      // catalog runs ONE pod for every install, so "disabled" here would pin
      // it awake for the whole organization.
      hasPermissionMock.mockResolvedValue({ success: false, error: null });

      const response = await app.inject({
        method: "POST",
        url: `/api/mcp_server/${mcpServer.id}/reinstall`,
        payload: { hibernationMode: "disabled" },
      });

      expect(response.statusCode).toBe(403);
      expect(response.json().error.message).toContain("multitenant");
      const [row] = await db
        .select()
        .from(schema.mcpServersTable)
        .where(eq(schema.mcpServersTable.id, mcpServer.id));
      expect(row.hibernationMode).toBe("inherit");
    });

    test("an installation admin can change hibernation on a multitenant install", async ({
      makeInternalMcpCatalog,
      makeMcpServer,
    }) => {
      vi.spyOn(enterpriseTier, "isCoreActive").mockReturnValue(true);
      const catalog = await makeInternalMcpCatalog({
        organizationId,
        serverType: "local",
        multitenant: true,
        localConfig: { command: "node", arguments: ["server.js"] },
      });
      const mcpServer = await makeMcpServer({
        ownerId: user.id,
        catalogId: catalog.id,
        scope: "personal",
      });

      const response = await app.inject({
        method: "POST",
        url: `/api/mcp_server/${mcpServer.id}/reinstall`,
        payload: { hibernationMode: "disabled" },
      });

      expect(response.statusCode).toBe(200);
      await drainPendingReinstall(mcpServer.id);
      const [row] = await db
        .select()
        .from(schema.mcpServersTable)
        .where(eq(schema.mcpServersTable.id, mcpServer.id));
      expect(row.hibernationMode).toBe("disabled");
      await drainPendingReinstall(mcpServer.id);
    });
    // SPDX-SnippetEnd
  });

  describe("POST /api/mcp_server", () => {
    test("returns 400 when the referenced catalog item does not exist", async () => {
      const response = await app.inject({
        method: "POST",
        url: "/api/mcp_server",
        payload: { name: "ghost", catalogId: UNKNOWN_ID, scope: "personal" },
      });

      expect(response.statusCode).toBe(400);
      expect(response.json().error.message).toBe("Catalog item not found");
    });

    test("returns 400 when installing an app-type catalog item", async ({
      makeInternalMcpCatalog,
    }) => {
      const catalog = await makeInternalMcpCatalog({
        organizationId,
        serverType: "app",
      });

      const response = await app.inject({
        method: "POST",
        url: "/api/mcp_server",
        payload: { name: "app", catalogId: catalog.id, scope: "personal" },
      });

      expect(response.statusCode).toBe(400);
      expect(response.json().error.message).toBe("Catalog item not found");
    });

    test("rejects manual Playwright browser installations", async ({
      makeInternalMcpCatalog,
    }) => {
      const catalog = await makeInternalMcpCatalog({
        id: PLAYWRIGHT_MCP_CATALOG_ID,
        organizationId: null,
        name: "Playwright",
        serverType: "local",
        localConfig: {
          command: "node",
          arguments: ["cli.js", "--isolated"],
          transportType: "streamable-http",
          httpPort: 8080,
        },
      });
      const response = await app.inject({
        method: "POST",
        url: "/api/mcp_server",
        payload: {
          name: catalog.name,
          catalogId: catalog.id,
          scope: "personal",
        },
      });

      expect(response.statusCode).toBe(400);
      expect(response.json().error.message).toBe("Catalog item not found");
    });

    test("ignores client-supplied OAuth refresh-failure fields — they are server-owned state", async ({
      makeInternalMcpCatalog,
    }) => {
      const catalog = await makeInternalMcpCatalog({
        organizationId,
        name: "Refresh Field Injection Server",
        serverType: "local",
        localConfig: {
          command: "node",
          arguments: ["server.js"],
          environment: [],
          transportType: "streamable-http",
          httpPort: 8080,
          httpPath: "/mcp",
        },
      });

      const response = await app.inject({
        method: "POST",
        url: "/api/mcp_server",
        payload: {
          name: "Refresh Field Injection Server",
          catalogId: catalog.id,
          scope: "personal",
          // A caller cannot seed these at install time — they're written only
          // by the OAuth refresh subsystem, and oauthRefreshErrorDescription
          // is unsanitized if set directly (bypassing sanitizeOAuthErrorDescription).
          oauthRefreshError: "refresh_failed",
          oauthRefreshErrorMessage: "invalid_grant",
          oauthRefreshErrorDescription: "<script>alert(1)</script>",
          oauthRefreshFailedAt: new Date().toISOString(),
        },
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.oauthRefreshError).toBeNull();
      expect(body.oauthRefreshErrorMessage).toBeNull();
      expect(body.oauthRefreshErrorDescription).toBeNull();
      expect(body.oauthRefreshFailedAt).toBeNull();
    });
  });
});
