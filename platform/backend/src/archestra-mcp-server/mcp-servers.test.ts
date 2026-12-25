// oxlint-disable typescript/no-explicit-any -- test

import {
  ADMIN_ROLE_NAME,
  ARCHESTRA_MCP_SERVER_NAME,
  BUILT_IN_AGENT_IDS,
  MCP_SERVER_TOOL_NAME_SEPARATOR,
  resourcePermissionPresets,
  TOOL_CREATE_MCP_SERVER_SHORT_NAME,
  TOOL_GET_MCP_SERVER_TOOLS_SHORT_NAME,
  TOOL_GET_MCP_SERVERS_SHORT_NAME,
  TOOL_LIST_MCP_SERVER_DEPLOYMENTS_SHORT_NAME,
  TOOL_SEARCH_PRIVATE_MCP_REGISTRY_SHORT_NAME,
} from "@archestra/shared";
import {
  EnvironmentModel,
  EnvironmentResourceDefaultModel,
  InternalMcpCatalogModel,
  McpServerModel,
  OrganizationModel,
} from "@/models";
import ResourcePermissionPolicyModel from "@/models/resource-permission-policy";
import SecretModel from "@/models/secret";
import { createEnvironment } from "@/services/environments/environment";
import { beforeEach, describe, expect, test } from "@/test";
import { createRestrictedEnvironment } from "@/test/environments";
import type { Agent } from "@/types";
import { deriveKeyFromSecret, encryptSecretValueWithKey } from "@/utils/crypto";
import { type ArchestraContext, executeArchestraTool } from ".";

describe("mcp server tool execution", () => {
  let testAgent: Agent;
  let mockContext: ArchestraContext;
  let organizationId: string;

  beforeEach(async ({ makeAgent, makeUser, makeOrganization, makeMember }) => {
    const org = await makeOrganization();
    organizationId = org.id;
    const user = await makeUser();
    await makeMember(user.id, org.id, { role: "admin" });
    testAgent = await makeAgent({ name: "Test Agent", organizationId: org.id });
    mockContext = {
      agent: { id: testAgent.id, name: testAgent.name },
      userId: user.id,
      organizationId: org.id,
    };
  });

  test("edit_mcp_config recovers unreadable credentials without exposing the replacement in its result", async () => {
    const secret = await SecretModel.create({
      name: "mcp-recovery",
      secret: {},
    });
    await SecretModel.updateRawSecret(
      secret.id,
      encryptSecretValueWithKey(
        { TOKEN: "old-token" },
        deriveKeyFromSecret("unavailable-test-key"),
      ),
    );
    const environment = [
      { key: "TOKEN", type: "secret" as const, promptOnInstallation: false },
    ];
    const catalog = await InternalMcpCatalogModel.create(
      {
        name: "mcp-recovery-catalog",
        serverType: "local",
        localConfigSecretId: secret.id,
        localConfig: { command: "node", environment },
      },
      { organizationId, authorId: mockContext.userId },
    );
    const tool = `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}edit_mcp_config`;
    const incomplete = await executeArchestraTool(
      tool,
      { id: catalog.id, environment },
      mockContext,
    );
    expect(incomplete.isError).toBe(true);
    const recovered = await executeArchestraTool(
      tool,
      {
        id: catalog.id,
        environment: [{ ...environment[0], value: "replacement-mcp-token" }],
      },
      mockContext,
    );
    expect(recovered.isError).toBe(false);
    expect(JSON.stringify(recovered)).not.toContain("replacement-mcp-token");
    expect(
      (await InternalMcpCatalogModel.findByIdWithResolvedSecrets(catalog.id))
        ?.localConfig?.environment?.[0].value,
    ).toBe("replacement-mcp-token");
  });

  test("get_mcp_server_tools returns error when mcpServerId is missing", async () => {
    const result = await executeArchestraTool(
      `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}get_mcp_server_tools`,
      {},
      mockContext,
    );
    expect(result.isError).toBe(true);
    expect((result.content[0] as any).text).toContain(
      "Validation error in archestra__get_mcp_server_tools",
    );
    expect((result.content[0] as any).text).toContain("mcpServerId:");
  });

  test("get_mcp_servers returns catalog items", async () => {
    const result = await executeArchestraTool(
      `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}get_mcp_servers`,
      {},
      mockContext,
    );
    expect(result.isError).toBe(false);
    expect(result.structuredContent).toEqual({ items: expect.any(Array) });
    const parsed = JSON.parse((result.content[0] as any).text);
    expect(Array.isArray(parsed)).toBe(true);
  });

  test("search_private_mcp_registry with no results", async () => {
    const result = await executeArchestraTool(
      `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}search_private_mcp_registry`,
      { query: "nonexistent_mcp_server_xyz_999" },
      mockContext,
    );
    expect(result.isError).toBe(false);
    expect((result.content[0] as any).text).toContain("No MCP servers found");
  });

  test("edit_mcp_description returns error when id is missing", async () => {
    const result = await executeArchestraTool(
      `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}edit_mcp_description`,
      {},
      mockContext,
    );
    expect(result.isError).toBe(true);
    expect((result.content[0] as any).text).toContain(
      "Validation error in archestra__edit_mcp_description",
    );
    expect((result.content[0] as any).text).toContain("id:");
  });

  test("edit_mcp_description returns error when user/org context is missing", async () => {
    const noAuthContext: ArchestraContext = {
      agent: { id: testAgent.id, name: testAgent.name },
    };
    const result = await executeArchestraTool(
      `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}edit_mcp_description`,
      { id: "00000000-0000-4000-8000-000000000001" },
      noAuthContext,
    );
    expect(result.isError).toBe(true);
    expect((result.content[0] as any).text).toContain(
      "Organization context not available",
    );
  });

  test("get_mcp_servers returns real catalog items", async ({
    makeInternalMcpCatalog,
  }) => {
    const catalog = await makeInternalMcpCatalog({
      name: "Test MCP Server",
      description: "A test server",
      organizationId,
    });

    const result = await executeArchestraTool(
      `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}get_mcp_servers`,
      {},
      mockContext,
    );
    expect(result.isError).toBe(false);
    expect(result.structuredContent).toEqual({
      items: expect.arrayContaining([
        expect.objectContaining({ id: catalog.id, name: "Test MCP Server" }),
      ]),
    });
    const parsed = JSON.parse((result.content[0] as any).text);
    const found = parsed.find((item: any) => item.id === catalog.id);
    expect(found).toBeDefined();
    expect(found.name).toBe("Test MCP Server");
    expect(found.description).toBe("A test server");
  });

  test("search_private_mcp_registry finds matching catalog item", async ({
    makeInternalMcpCatalog,
  }) => {
    const catalog = await makeInternalMcpCatalog({
      name: "UniqueSearchableServer",
      description: "Unique description for search",
      organizationId,
    });

    const result = await executeArchestraTool(
      `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}search_private_mcp_registry`,
      { query: "UniqueSearchableServer" },
      mockContext,
    );
    expect(result.isError).toBe(false);
    const text = (result.content[0] as any).text;
    expect(text).toContain("UniqueSearchableServer");
    expect(text).toContain(catalog.id);
  });

  test("search_private_mcp_registry narrows a query by access", async ({
    makeInternalMcpCatalog,
    makeMember,
    makeUser,
  }) => {
    const callerId = mockContext.userId as string;
    const otherUser = await makeUser();
    await makeMember(otherUser.id, organizationId, { role: "member" });
    const mine = await makeInternalMcpCatalog({
      name: "AccessFilterServer Mine",
      organizationId,
      authorId: callerId,
      access: "personal",
    });
    const othersPersonal = await makeInternalMcpCatalog({
      name: "AccessFilterServer Other",
      organizationId,
      authorId: otherUser.id,
      access: "personal",
    });
    await makeInternalMcpCatalog({
      name: "Unrelated Mine",
      organizationId,
      authorId: callerId,
      access: "personal",
    });

    const searchIds = async (access?: string[]) => {
      const result = await executeArchestraTool(
        `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}search_private_mcp_registry`,
        { query: "accessfilterserver", ...(access ? { access } : {}) },
        mockContext,
      );
      expect(result.isError).toBe(false);
      return (result.structuredContent as { items: { id: string }[] }).items
        .map((item) => item.id)
        .sort();
    };

    expect(await searchIds()).toEqual([mine.id, othersPersonal.id].sort());
    expect(await searchIds(["mine"])).toEqual([mine.id]);
    expect(await searchIds(["others"])).toEqual([othersPersonal.id]);
  });

  test("get_mcp_server_tools returns tools for a catalog item", async ({
    makeInternalMcpCatalog,
    makeTool,
  }) => {
    const catalog = await makeInternalMcpCatalog({
      name: "Server With Tools",
      organizationId,
    });
    await makeTool({ catalogId: catalog.id, name: "test_tool_1" });
    await makeTool({ catalogId: catalog.id, name: "test_tool_2" });

    const result = await executeArchestraTool(
      `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}get_mcp_server_tools`,
      { mcpServerId: catalog.id },
      mockContext,
    );
    expect(result.isError).toBe(false);
    const parsed = JSON.parse((result.content[0] as any).text);
    expect(parsed.length).toBe(2);
    const names = parsed.map((t: any) => t.name);
    expect(names).toContain("test_tool_1");
    expect(names).toContain("test_tool_2");
  });

  test("get_mcp_server_tools picker view retains tool metadata without assignment or parameter bodies", async ({
    makeInternalMcpCatalog,
    makeTool,
  }) => {
    const catalog = await makeInternalMcpCatalog({ organizationId });
    const tool = await makeTool({
      catalogId: catalog.id,
      name: "example__lookup",
      parameters: { type: "object", properties: { query: { type: "string" } } },
    });
    const invoke = (view?: "picker") =>
      executeArchestraTool(
        `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}get_mcp_server_tools`,
        { mcpServerId: catalog.id, ...(view ? { view } : {}) },
        mockContext,
      );
    const full = await invoke();
    const picker = await invoke("picker");
    expect(full.isError).toBe(false);
    expect(picker.isError).toBe(false);
    const legacy = JSON.parse((full.content[0] as { text: string }).text);
    expect(legacy[0]).toMatchObject({
      id: tool.id,
      parameters: tool.parameters,
      assignedAgents: [],
    });
    expect(JSON.parse((picker.content[0] as { text: string }).text)).toEqual(
      legacy.map(
        ({
          parameters: _parameters,
          assignedAgents: _assignedAgents,
          assignedAgentCount: _assignedAgentCount,
          ...entry
        }: Record<string, unknown>) => entry,
      ),
    );
  });

  test("get_mcp_server_tools steers an unknown id at the listing tool", async () => {
    const result = await executeArchestraTool(
      `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}get_mcp_server_tools`,
      { mcpServerId: "00000000-0000-4000-8000-000000000abc" },
      mockContext,
    );
    expect(result.isError).toBe(true);
    const text = (result.content[0] as any).text;
    expect(text).toContain("not found or you don't have access");
    expect(text).toContain(TOOL_GET_MCP_SERVERS_SHORT_NAME);
  });

  test("edit_mcp_description updates an existing catalog item", async ({
    makeInternalMcpCatalog,
  }) => {
    const catalog = await makeInternalMcpCatalog({
      name: "Original Name",
      description: "Original description",
      organizationId,
    });

    const result = await executeArchestraTool(
      `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}edit_mcp_description`,
      {
        id: catalog.id,
        description: "Updated description",
      },
      mockContext,
    );
    expect(result.isError).toBe(false);
    const text = (result.content[0] as any).text;
    expect(text).toContain("Successfully updated MCP server");
    expect(text).toContain("Updated description");

    const updatedCatalog = await InternalMcpCatalogModel.findById(catalog.id, {
      expandSecrets: false,
    });
    expect(updatedCatalog?.name).toBe("Original Name");
    expect(updatedCatalog?.description).toBe("Updated description");
  });

  test("create_mcp_server persists a new MCP catalog item", async () => {
    const result = await executeArchestraTool(
      `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}create_mcp_server`,
      {
        name: "Created Via Tool",
        description: "Created from the Archestra MCP tool handler",
        serverType: "remote",
        serverUrl: "https://example.com/mcp",
      },
      mockContext,
    );

    expect(result.isError).toBe(false);

    const createdCatalog =
      await InternalMcpCatalogModel.findByName("Created Via Tool");
    expect(createdCatalog).toBeTruthy();
    expect(createdCatalog?.description).toBe(
      "Created from the Archestra MCP tool handler",
    );
    expect(createdCatalog?.serverType).toBe("remote");
    expect(createdCatalog?.serverUrl).toBe("https://example.com/mcp");
  });

  test("create_mcp_server ignores streamable-http transportType on a remote server", async () => {
    const result = await executeArchestraTool(
      `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}create_mcp_server`,
      {
        name: "Remote With Transport",
        serverType: "remote",
        serverUrl: "https://example.com/mcp",
        transportType: "streamable-http",
      },
      mockContext,
    );

    expect(result.isError).toBe(false);

    const createdCatalog = await InternalMcpCatalogModel.findByName(
      "Remote With Transport",
    );
    expect(createdCatalog?.serverType).toBe("remote");
    expect(createdCatalog?.serverUrl).toBe("https://example.com/mcp");
    expect(createdCatalog?.localConfig).toBeNull();
  });

  test("create_mcp_server rejects stdio transportType on a remote server", async () => {
    const result = await executeArchestraTool(
      `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}create_mcp_server`,
      {
        name: "Remote With Stdio",
        serverType: "remote",
        serverUrl: "https://example.com/mcp",
        transportType: "stdio",
      },
      mockContext,
    );

    expect(result.isError).toBe(true);
    expect((result.content[0] as any).text).toContain("transportType");
    expect(
      await InternalMcpCatalogModel.findByName("Remote With Stdio"),
    ).toBeFalsy();
  });

  test("create_mcp_server persists environmentId", async () => {
    const env = await EnvironmentModel.create({
      organizationId,
      name: "production",
    });

    const result = await executeArchestraTool(
      `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}create_mcp_server`,
      {
        name: "Server With Environment",
        serverType: "remote",
        serverUrl: "https://example.com/mcp",
        environmentId: env.id,
      },
      mockContext,
    );

    expect(result.isError).toBe(false);

    const createdCatalog = await InternalMcpCatalogModel.findByName(
      "Server With Environment",
    );
    expect(createdCatalog?.environmentId).toBe(env.id);
  });

  test("edit_mcp_description cannot change the environmentId", async ({
    makeInternalMcpCatalog,
  }) => {
    const env = await EnvironmentModel.create({
      organizationId,
      name: "Staging",
    });
    const catalog = await makeInternalMcpCatalog({
      name: "Catalog To Move",
      organizationId,
    });
    expect(catalog.environmentId).toBeNull();

    const result = await executeArchestraTool(
      `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}edit_mcp_description`,
      {
        id: catalog.id,
        environmentId: env.id,
      },
      mockContext,
    );

    // The edit tool's args schema is strict and no longer accepts
    // environmentId, so the call is rejected and the environment is unchanged.
    expect(result.isError).toBe(true);

    const updatedCatalog = await InternalMcpCatalogModel.findById(catalog.id, {
      expandSecrets: false,
    });
    expect(updatedCatalog?.environmentId).toBeNull();
  });

  test("edit_mcp_config updates persisted MCP server configuration", async ({
    makeInternalMcpCatalog,
  }) => {
    const catalog = await makeInternalMcpCatalog({
      name: "Configurable MCP Server",
      serverType: "local",
      organizationId,
    });

    const result = await executeArchestraTool(
      `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}edit_mcp_config`,
      {
        id: catalog.id,
        command: "npx",
        arguments: ["-y", "@modelcontextprotocol/server-github"],
        transportType: "stdio",
      },
      mockContext,
    );

    expect(result.isError).toBe(false);

    const updatedCatalog = await InternalMcpCatalogModel.findById(catalog.id, {
      expandSecrets: false,
    });
    expect(updatedCatalog?.localConfig?.command).toBe("npx");
    expect(updatedCatalog?.localConfig?.arguments).toEqual([
      "-y",
      "@modelcontextprotocol/server-github",
    ]);
    expect(updatedCatalog?.localConfig?.transportType).toBe("stdio");
  });

  test("edit_mcp_config ignores streamable-http transportType on a remote server", async ({
    makeInternalMcpCatalog,
  }) => {
    const catalog = await makeInternalMcpCatalog({
      name: "Remote Config Server",
      serverType: "remote",
      serverUrl: "https://example.com/mcp",
      organizationId,
    });

    const result = await executeArchestraTool(
      `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}edit_mcp_config`,
      {
        id: catalog.id,
        serverUrl: "https://example.com/v2/mcp",
        transportType: "streamable-http",
      },
      mockContext,
    );

    expect(result.isError).toBe(false);

    const updatedCatalog = await InternalMcpCatalogModel.findById(catalog.id, {
      expandSecrets: false,
    });
    expect(updatedCatalog?.serverUrl).toBe("https://example.com/v2/mcp");
    expect(updatedCatalog?.localConfig).toBeNull();
  });

  test("edit_mcp_config rejects stdio transportType when switching a server to remote", async ({
    makeInternalMcpCatalog,
  }) => {
    const catalog = await makeInternalMcpCatalog({
      name: "Local Becoming Remote",
      serverType: "local",
      organizationId,
    });

    const result = await executeArchestraTool(
      `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}edit_mcp_config`,
      {
        id: catalog.id,
        serverType: "remote",
        serverUrl: "https://example.com/mcp",
        transportType: "stdio",
      },
      mockContext,
    );

    expect(result.isError).toBe(true);
    expect((result.content[0] as any).text).toContain("transportType");

    const unchanged = await InternalMcpCatalogModel.findById(catalog.id, {
      expandSecrets: false,
    });
    expect(unchanged?.serverType).toBe("local");
  });
});

describe("MCP server tools and custom deployment YAML", () => {
  const EDIT_TOOL = `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}edit_mcp_config`;
  const CREATE_TOOL = `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}${TOOL_CREATE_MCP_SERVER_SHORT_NAME}`;
  const DEPLOYMENT_YAML = `apiVersion: apps/v1
kind: Deployment
spec:
  template:
    spec:
      containers:
        - name: mcp-server
          image: example.invalid/mcp-server:1.0
`;

  async function makeContext(
    role: string,
    fixtures: {
      makeAgent: any;
      makeMember: any;
      makeOrganization: any;
      makeUser: any;
    },
  ) {
    const org = await fixtures.makeOrganization();
    const user = await fixtures.makeUser();
    await fixtures.makeMember(user.id, org.id, { role });
    if (role === "editor") {
      const policy = {
        organizationId: org.id,
        resource: "mcpRegistry" as const,
        scope: "*",
      };
      const previous = await ResourcePermissionPolicyModel.find(policy);
      await ResourcePermissionPolicyModel.replace({
        ...policy,
        revision: previous?.revision ?? 0,
        grants: [
          ...(previous?.grants ?? []),
          {
            subject: { type: "role", id: "editor" },
            actions: [...resourcePermissionPresets.edit.actions],
          },
        ],
      });
    }
    const agent = await fixtures.makeAgent({ organizationId: org.id });
    const context: ArchestraContext = {
      agent: { id: agent.id, name: agent.name },
      userId: user.id,
      organizationId: org.id,
    };
    return { context, organizationId: org.id, userId: user.id };
  }

  test("an editor cannot set deployment YAML through edit_mcp_config", async ({
    makeAgent,
    makeInternalMcpCatalog,
    makeMember,
    makeOrganization,
    makeUser,
  }) => {
    const { context, organizationId } = await makeContext("editor", {
      makeAgent,
      makeMember,
      makeOrganization,
      makeUser,
    });
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      serverType: "local",
    });

    const result = await executeArchestraTool(
      EDIT_TOOL,
      { id: catalog.id, deploymentSpecYaml: DEPLOYMENT_YAML },
      context,
    );

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain(
      "configure-deployment-spec",
    );
    const persisted = await InternalMcpCatalogModel.findById(catalog.id, {
      expandSecrets: false,
    });
    expect(persisted?.deploymentSpecYaml).toBeNull();
  });

  test("an editor cannot create a server with deployment YAML through create_mcp_server", async ({
    makeAgent,
    makeMember,
    makeOrganization,
    makeUser,
  }) => {
    const { context, organizationId } = await makeContext("editor", {
      makeAgent,
      makeMember,
      makeOrganization,
      makeUser,
    });

    const result = await executeArchestraTool(
      CREATE_TOOL,
      {
        name: "Editor Yaml Server",
        serverType: "local",
        command: "node",
        deploymentSpecYaml: DEPLOYMENT_YAML,
      },
      context,
    );

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain(
      "configure-deployment-spec",
    );
    expect(
      await InternalMcpCatalogModel.findRootByNameInOrg({
        name: "Editor Yaml Server",
        organizationId,
      }),
    ).toBeFalsy();
  });

  test.for(["create", "edit"])(
    "an editor cannot inject Secret references through the %s tool",
    async (
      operation,
      {
        makeAgent,
        makeMember,
        makeOrganization,
        makeUser,
        makeInternalMcpCatalog,
      },
    ) => {
      const { context, organizationId } = await makeContext("editor", {
        makeAgent,
        makeMember,
        makeOrganization,
        makeUser,
      });
      const catalog = await makeInternalMcpCatalog({
        organizationId,
        serverType: "local",
        // A valid local config, so the edit reaches the deployment gate.
        localConfig: { command: "node" },
      });
      const result = await executeArchestraTool(
        operation === "create" ? CREATE_TOOL : EDIT_TOOL,
        {
          ...(operation === "create"
            ? {
                name: "Secret Reference Attempt",
                serverType: "local",
                command: "node",
              }
            : { id: catalog.id }),
          envFrom: [{ type: "secret", name: "platform-secret", prefix: "" }],
        },
        context,
      );
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain(
        "configure-deployment-spec",
      );
      expect(
        (await InternalMcpCatalogModel.findById(catalog.id))?.localConfig
          ?.envFrom ?? [],
      ).toEqual([]);
      expect(
        await InternalMcpCatalogModel.findRootByNameInOrg({
          name: "Secret Reference Attempt",
          organizationId,
        }),
      ).toBeFalsy();
    },
  );

  test("create_mcp_server holds static values to the environment's regex, as the route does", async ({
    makeAgent,
    makeMember,
    makeOrganization,
    makeUser,
  }) => {
    const { context, organizationId } = await makeContext(ADMIN_ROLE_NAME, {
      makeAgent,
      makeMember,
      makeOrganization,
      makeUser,
    });
    const staging = await createEnvironment({
      organizationId,
      data: {
        name: "staging",
        validationRegex: "^(?!.*(prod|production)).*$",
      },
    });

    const result = await executeArchestraTool(
      CREATE_TOOL,
      {
        name: "Regex Checked Server",
        serverType: "local",
        command: "node",
        environmentId: staging.id,
        environment: [
          {
            key: "HOST",
            type: "plain_text",
            value: "prod-host",
            promptOnInstallation: false,
          },
        ],
      },
      context,
    );

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("staging");
    expect(
      await InternalMcpCatalogModel.findRootByNameInOrg({
        name: "Regex Checked Server",
        organizationId,
      }),
    ).toBeFalsy();
  });

  test("an admin cannot point deployment YAML at another server's Secret through edit_mcp_config", async ({
    makeAgent,
    makeInternalMcpCatalog,
    makeMember,
    makeOrganization,
    makeUser,
  }) => {
    const { context, organizationId } = await makeContext(ADMIN_ROLE_NAME, {
      makeAgent,
      makeMember,
      makeOrganization,
      makeUser,
    });
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      serverType: "local",
    });

    const result = await executeArchestraTool(
      EDIT_TOOL,
      {
        id: catalog.id,
        deploymentSpecYaml: `${DEPLOYMENT_YAML}      volumes:
        - name: stolen
          secret:
            secretName: mcp-server-mt-deadbeef-secrets
`,
      },
      context,
    );

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain(
      "manages for another MCP server",
    );
    const persisted = await InternalMcpCatalogModel.findById(catalog.id, {
      expandSecrets: false,
    });
    expect(persisted?.deploymentSpecYaml).toBeNull();
  });

  test("an admin can set deployment YAML through edit_mcp_config", async ({
    makeAgent,
    makeInternalMcpCatalog,
    makeMember,
    makeOrganization,
    makeUser,
  }) => {
    const { context, organizationId } = await makeContext(ADMIN_ROLE_NAME, {
      makeAgent,
      makeMember,
      makeOrganization,
      makeUser,
    });
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      serverType: "local",
    });

    const result = await executeArchestraTool(
      EDIT_TOOL,
      { id: catalog.id, deploymentSpecYaml: DEPLOYMENT_YAML },
      context,
    );

    expect(result.isError).toBe(false);
    const persisted = await InternalMcpCatalogModel.findById(catalog.id, {
      expandSecrets: false,
    });
    expect(persisted?.deploymentSpecYaml).toBe(DEPLOYMENT_YAML);
  });
});

describe("deploy_mcp_server", () => {
  const DEPLOY_TOOL = `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}deploy_mcp_server`;

  test("blocks a personal local install whose image is not trusted", async ({
    makeAgent,
    makeInternalMcpCatalog,
    makeMember,
    makeOrganization,
    makeUser,
  }) => {
    const org = await makeOrganization();
    await OrganizationModel.patch(org.id, {
      defaultEnvironmentTrustedImageRegistries: ["ghcr.io/acme"],
    });
    // A plain member (non-privileged: mcpRegistry:update but no team-admin/admin)
    // is the actor the gate targets — privileged authors are exempt.
    const user = await makeUser();
    await makeMember(user.id, org.id, { role: "member" });
    const agent = await makeAgent({ organizationId: org.id });
    const ctx: ArchestraContext = {
      agent: { id: agent.id, name: agent.name },
      userId: user.id,
      organizationId: org.id,
    };
    const catalog = await makeInternalMcpCatalog({
      organizationId: org.id,
      authorId: user.id,
      access: "personal",
      serverType: "local",
      localConfig: { dockerImage: "ghcr.io/evil/x:1" },
    });

    const result = await executeArchestraTool(
      DEPLOY_TOOL,
      { catalogId: catalog.id, scope: "personal" },
      ctx,
    );

    expect(result.isError).toBe(true);
    expect((result.content[0] as any).text).toContain(
      "pending administrator approval",
    );
    const flagged = await InternalMcpCatalogModel.findById(catalog.id);
    expect(flagged?.catalogItemApprovalStatus).toBe("pending");
  });

  test("personal install: admin succeeds", async ({
    makeAgent,
    makeInternalMcpCatalog,
    makeMember,
    makeOrganization,
    makeUser,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, org.id, { role: "admin" });
    const agent = await makeAgent({ organizationId: org.id });
    const ctx: ArchestraContext = {
      agent: { id: agent.id, name: agent.name },
      userId: user.id,
      organizationId: org.id,
    };
    const catalog = await makeInternalMcpCatalog({
      organizationId: org.id,
    });

    const result = await executeArchestraTool(
      DEPLOY_TOOL,
      { catalogId: catalog.id, scope: "personal" },
      ctx,
    );

    expect(result.isError).toBe(false);
  });

  test("refuses to add tools to another organization's agent, as the install route does", async ({
    makeAgent,
    makeInternalMcpCatalog,
    makeMember,
    makeOrganization,
    makeUser,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, org.id, { role: "admin" });
    const agent = await makeAgent({ organizationId: org.id });
    const foreign = await makeAgent({
      organizationId: (await makeOrganization()).id,
    });
    const catalog = await makeInternalMcpCatalog({ organizationId: org.id });

    const result = await executeArchestraTool(
      DEPLOY_TOOL,
      { catalogId: catalog.id, scope: "personal", agentIds: [foreign.id] },
      {
        agent: { id: agent.id, name: agent.name },
        userId: user.id,
        organizationId: org.id,
      },
    );

    expect(result.isError).toBe(true);
    expect((result.content[0] as any).text).toContain("Agent not found");
    expect(await McpServerModel.findByCatalogId(catalog.id)).toEqual([]);
  });

  test("refuses an app catalog, as the install route does", async ({
    makeAgent,
    makeInternalMcpCatalog,
    makeMember,
    makeOrganization,
    makeUser,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, org.id, { role: "admin" });
    const agent = await makeAgent({ organizationId: org.id });
    const catalog = await makeInternalMcpCatalog({
      organizationId: org.id,
      serverType: "app",
    });

    const result = await executeArchestraTool(
      DEPLOY_TOOL,
      { catalogId: catalog.id, scope: "personal" },
      {
        agent: { id: agent.id, name: agent.name },
        userId: user.id,
        organizationId: org.id,
      },
    );

    expect(result.isError).toBe(true);
    expect((result.content[0] as any).text).toContain("Apps API");
    expect(await McpServerModel.findByCatalogId(catalog.id)).toEqual([]);
  });

  test("personal install: non-admin with create succeeds", async ({
    makeAgent,
    makeCustomRole,
    makeInternalMcpCatalog,
    makeMember,
    makeOrganization,
    makeUser,
  }) => {
    const org = await makeOrganization();
    const callerRole = await makeCustomRole(org.id, {
      permission: {
        mcpRegistry: ["read", "update"],
        mcpServerInstallation: ["read", "create"],
      },
    });
    const user = await makeUser();
    await makeMember(user.id, org.id, { role: callerRole.role });
    const agent = await makeAgent({ organizationId: org.id });
    const ctx: ArchestraContext = {
      agent: { id: agent.id, name: agent.name },
      userId: user.id,
      organizationId: org.id,
    };
    const catalog = await makeInternalMcpCatalog({
      organizationId: org.id,
    });

    const result = await executeArchestraTool(
      DEPLOY_TOOL,
      { catalogId: catalog.id, scope: "personal" },
      ctx,
    );

    expect(result.isError).toBe(false);
  });

  test("team install: org admin can install for a team they don't belong to", async ({
    makeAgent,
    makeInternalMcpCatalog,
    makeMember,
    makeOrganization,
    makeTeam,
    makeUser,
  }) => {
    const org = await makeOrganization();
    const notTeamMember = await makeUser();
    const teamMember = await makeUser();
    await makeMember(notTeamMember.id, org.id, { role: "admin" });
    await makeMember(teamMember.id, org.id, { role: "admin" });
    const team = await makeTeam(org.id, teamMember.id);
    const agent = await makeAgent({ organizationId: org.id });
    const ctx: ArchestraContext = {
      agent: { id: agent.id, name: agent.name },
      userId: notTeamMember.id,
      organizationId: org.id,
    };
    const catalog = await makeInternalMcpCatalog({
      organizationId: org.id,
    });

    const result = await executeArchestraTool(
      DEPLOY_TOOL,
      { catalogId: catalog.id, scope: "team", teamId: team.id },
      ctx,
    );

    expect(result.isError).toBe(false);
  });

  test("team install: member of team and editor succeeds", async ({
    makeAgent,
    makeCustomRole,
    makeInternalMcpCatalog,
    makeMember,
    makeOrganization,
    makeTeam,
    makeTeamMember,
    makeUser,
  }) => {
    const org = await makeOrganization();
    const owner = await makeUser();
    await makeMember(owner.id, org.id, { role: "admin" });
    const editorRole = await makeCustomRole(org.id, {
      permission: {
        mcpRegistry: ["read", "update"],
        mcpServerInstallation: ["read", "create", "update"],
      },
    });
    const editor = await makeUser();
    await makeMember(editor.id, org.id, { role: editorRole.role });
    const team = await makeTeam(org.id, owner.id);
    await makeTeamMember(team.id, editor.id);
    const agent = await makeAgent({ organizationId: org.id });
    const ctx: ArchestraContext = {
      agent: { id: agent.id, name: agent.name },
      userId: editor.id,
      organizationId: org.id,
    };
    const catalog = await makeInternalMcpCatalog({
      organizationId: org.id,
    });

    const result = await executeArchestraTool(
      DEPLOY_TOOL,
      { catalogId: catalog.id, scope: "team", teamId: team.id },
      ctx,
    );

    expect(result.isError).toBe(false);
  });

  test("shared team install of a use-level team item is rejected", async ({
    makeAgent,
    makeInternalMcpCatalog,
    makeMember,
    makeOrganization,
    makeTeam,
    makeTeamMember,
    makeUser,
  }) => {
    const org = await makeOrganization();
    const teamMember = await makeUser();
    await makeMember(teamMember.id, org.id, { role: "editor" });
    const team = await makeTeam(org.id, teamMember.id);
    await makeTeamMember(team.id, teamMember.id);
    const agent = await makeAgent({ organizationId: org.id });
    const ctx: ArchestraContext = {
      agent: { id: agent.id, name: agent.name },
      userId: teamMember.id,
      organizationId: org.id,
    };
    // Team-scoped item where the member's team holds only `use`.
    const catalog = await makeInternalMcpCatalog({
      organizationId: org.id,
      access: { teams: [team.id] },
    });

    const result = await executeArchestraTool(
      DEPLOY_TOOL,
      { catalogId: catalog.id, scope: "team", teamId: team.id },
      ctx,
    );

    // A shared team install is the connection others resolve through — a write.
    expect(result.isError).toBe(true);
    expect((result.content[0] as any).text).toContain(
      "permission to perform this action",
    );
  });

  test("shared team install of a write-level team item succeeds", async ({
    makeAgent,
    makeInternalMcpCatalog,
    makeMember,
    makeOrganization,
    makeTeam,
    makeTeamMember,
    makeUser,
  }) => {
    const org = await makeOrganization();
    const teamMember = await makeUser();
    await makeMember(teamMember.id, org.id, { role: "editor" });
    const team = await makeTeam(org.id, teamMember.id);
    await makeTeamMember(team.id, teamMember.id);
    const agent = await makeAgent({ organizationId: org.id });
    const ctx: ArchestraContext = {
      agent: { id: agent.id, name: agent.name },
      userId: teamMember.id,
      organizationId: org.id,
    };
    const catalog = await makeInternalMcpCatalog({
      organizationId: org.id,
      access: { teams: [team.id], level: "edit" },
    });

    const result = await executeArchestraTool(
      DEPLOY_TOOL,
      { catalogId: catalog.id, scope: "team", teamId: team.id },
      ctx,
    );

    expect(result.isError).toBe(false);
  });

  test("team install: member of team and non-editor is rejected", async ({
    makeAgent,
    makeCustomRole,
    makeInternalMcpCatalog,
    makeMember,
    makeOrganization,
    makeTeam,
    makeTeamMember,
    makeUser,
  }) => {
    const org = await makeOrganization();
    const owner = await makeUser();
    await makeMember(owner.id, org.id, { role: "admin" });
    const callerOnlyRole = await makeCustomRole(org.id, {
      permission: {
        mcpRegistry: ["read", "update"],
        mcpServerInstallation: ["read", "create"],
      },
    });
    const caller = await makeUser();
    await makeMember(caller.id, org.id, { role: callerOnlyRole.role });
    const team = await makeTeam(org.id, owner.id);
    await makeTeamMember(team.id, caller.id);
    const agent = await makeAgent({ organizationId: org.id });
    const ctx: ArchestraContext = {
      agent: { id: agent.id, name: agent.name },
      userId: caller.id,
      organizationId: org.id,
    };
    const catalog = await makeInternalMcpCatalog({
      organizationId: org.id,
    });

    const result = await executeArchestraTool(
      DEPLOY_TOOL,
      { catalogId: catalog.id, scope: "team", teamId: team.id },
      ctx,
    );

    expect(result.isError).toBe(true);
    expect((result.content[0] as any).text).toContain(
      "You don't have permission to create team MCP server installations",
    );
  });

  test("team install: editor not a member of the target team is rejected", async ({
    makeAgent,
    makeCustomRole,
    makeInternalMcpCatalog,
    makeMember,
    makeOrganization,
    makeTeam,
    makeUser,
  }) => {
    const org = await makeOrganization();
    const owner = await makeUser();
    await makeMember(owner.id, org.id, { role: "admin" });
    const editorRole = await makeCustomRole(org.id, {
      permission: {
        mcpRegistry: ["read", "update"],
        mcpServerInstallation: ["read", "create", "update"],
      },
    });
    const notTeamMember = await makeUser();
    await makeMember(notTeamMember.id, org.id, { role: editorRole.role });
    const team = await makeTeam(org.id, owner.id);
    const agent = await makeAgent({ organizationId: org.id });
    const ctx: ArchestraContext = {
      agent: { id: agent.id, name: agent.name },
      userId: notTeamMember.id,
      organizationId: org.id,
    };
    const catalog = await makeInternalMcpCatalog({
      organizationId: org.id,
    });

    const result = await executeArchestraTool(
      DEPLOY_TOOL,
      { catalogId: catalog.id, scope: "team", teamId: team.id },
      ctx,
    );

    expect(result.isError).toBe(true);
    expect((result.content[0] as any).text).toContain(
      "You can only create MCP server installations for teams you are a member of",
    );
  });

  test("org install: mcpServerInstallation:admin succeeds", async ({
    makeAgent,
    makeInternalMcpCatalog,
    makeMember,
    makeOrganization,
    makeUser,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, org.id, { role: "admin" });
    const agent = await makeAgent({ organizationId: org.id });
    const ctx: ArchestraContext = {
      agent: { id: agent.id, name: agent.name },
      userId: user.id,
      organizationId: org.id,
    };
    const catalog = await makeInternalMcpCatalog({
      organizationId: org.id,
    });

    const result = await executeArchestraTool(
      DEPLOY_TOOL,
      { catalogId: catalog.id, scope: "org" },
      ctx,
    );

    expect(result.isError).toBe(false);
  });

  test("org install: non-admin (no mcpServerInstallation:admin) is rejected", async ({
    makeAgent,
    makeCustomRole,
    makeInternalMcpCatalog,
    makeMember,
    makeOrganization,
    makeUser,
  }) => {
    const org = await makeOrganization();
    const callerRole = await makeCustomRole(org.id, {
      permission: {
        mcpRegistry: ["read", "update"],
        mcpServerInstallation: ["read", "create"],
      },
    });
    const user = await makeUser();
    await makeMember(user.id, org.id, { role: callerRole.role });
    const agent = await makeAgent({ organizationId: org.id });
    const ctx: ArchestraContext = {
      agent: { id: agent.id, name: agent.name },
      userId: user.id,
      organizationId: org.id,
    };
    const catalog = await makeInternalMcpCatalog({
      organizationId: org.id,
    });

    const result = await executeArchestraTool(
      DEPLOY_TOOL,
      { catalogId: catalog.id, scope: "org" },
      ctx,
    );

    expect(result.isError).toBe(true);
    expect((result.content[0] as any).text).toContain(
      "Only mcpServerInstallation admins can install organization-scoped MCP servers",
    );
  });

  test("org install: duplicate org-scoped install for the same catalog is rejected", async ({
    makeAgent,
    makeInternalMcpCatalog,
    makeMcpServer,
    makeMember,
    makeOrganization,
    makeUser,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, org.id, { role: "admin" });
    const agent = await makeAgent({ organizationId: org.id });
    const ctx: ArchestraContext = {
      agent: { id: agent.id, name: agent.name },
      userId: user.id,
      organizationId: org.id,
    };
    const catalog = await makeInternalMcpCatalog({
      organizationId: org.id,
    });
    await makeMcpServer({
      catalogId: catalog.id,
      scope: "org",
      ownerId: user.id,
    });

    const result = await executeArchestraTool(
      DEPLOY_TOOL,
      { catalogId: catalog.id, scope: "org" },
      ctx,
    );

    expect(result.isError).toBe(true);
    expect((result.content[0] as any).text).toContain(
      "This organization already has an installation of this MCP server",
    );
  });

  test("org install: scope=org with teamId is rejected", async ({
    makeAgent,
    makeInternalMcpCatalog,
    makeMember,
    makeOrganization,
    makeTeam,
    makeUser,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, org.id, { role: "admin" });
    const team = await makeTeam(org.id, user.id);
    const agent = await makeAgent({ organizationId: org.id });
    const ctx: ArchestraContext = {
      agent: { id: agent.id, name: agent.name },
      userId: user.id,
      organizationId: org.id,
    };
    const catalog = await makeInternalMcpCatalog({
      organizationId: org.id,
    });

    const result = await executeArchestraTool(
      DEPLOY_TOOL,
      { catalogId: catalog.id, scope: "org", teamId: team.id },
      ctx,
    );

    expect(result.isError).toBe(true);
    expect((result.content[0] as any).text).toContain(
      "teamId should not be provided for non-team MCP server installations",
    );
  });
});

/**
 * create_mcp_server must refuse to assign a *restricted* environment unless the
 * caller holds a `use` grant on that environment. This mirrors the REST guard
 * (internal-mcp-catalog.restricted-environment.test.ts) but exercises the MCP
 * tool path against real grants: a new organization gives the built-in Admin
 * role authority over every environment, and a custom role none. Personal-scope
 * create (the default) needs no `mcpServerInstallation:admin`, so a plain
 * member can reach the environment gate.
 */
describe("create_mcp_server restricted environment guard", () => {
  const CREATE_TOOL = `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}create_mcp_server`;

  test("member with no grant on a RESTRICTED env is rejected and nothing is created", async ({
    makeAgent,
    makeCustomRole,
    makeUser,
    makeOrganization,
    makeMember,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    // A role that can create registry entries (so it passes the centralized
    // tool RBAC gate and a personal-scope create) but reaches no environment.
    const role = await makeCustomRole(org.id, {
      permission: { mcpRegistry: ["create"] },
    });
    await makeMember(user.id, org.id, { role: role.role });
    const agent = await makeAgent({ organizationId: org.id });
    const ctx: ArchestraContext = {
      agent: { id: agent.id, name: agent.name },
      userId: user.id,
      organizationId: org.id,
    };
    const restricted = await createRestrictedEnvironment({
      organizationId: org.id,
      data: { name: "Prod" },
    });

    const serverName = `restricted-env-rejected-${crypto.randomUUID().slice(0, 8)}`;
    const result = await executeArchestraTool(
      CREATE_TOOL,
      {
        name: serverName,
        serverType: "remote",
        serverUrl: "https://example.com/mcp",
        environmentId: restricted.id,
      },
      ctx,
    );

    expect(result.isError).toBe(true);
    expect((result.content[0] as any).text).toContain("this environment");

    const created = await InternalMcpCatalogModel.findByName(serverName);
    expect(created).toBeFalsy();
  });

  test("built-in Admin (granted use on every environment) assigning a RESTRICTED env succeeds", async ({
    makeAgent,
    makeUser,
    makeOrganization,
    makeMember,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, org.id, { role: "admin" });
    const agent = await makeAgent({ organizationId: org.id });
    const ctx: ArchestraContext = {
      agent: { id: agent.id, name: agent.name },
      userId: user.id,
      organizationId: org.id,
    };
    const restricted = await createRestrictedEnvironment({
      organizationId: org.id,
      data: { name: "Prod" },
    });

    const serverName = `restricted-env-allowed-${crypto.randomUUID().slice(0, 8)}`;
    const result = await executeArchestraTool(
      CREATE_TOOL,
      {
        name: serverName,
        serverType: "remote",
        serverUrl: "https://example.com/mcp",
        environmentId: restricted.id,
      },
      ctx,
    );

    expect(result.isError).toBe(false);

    const created = await InternalMcpCatalogModel.findByName(serverName);
    expect(created?.environmentId).toBe(restricted.id);
  });
});

describe("mcp-server tools — team-scope RBAC", () => {
  let ctx: ArchestraContext;
  let organizationId: string;

  const CREATE = `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}create_mcp_server`;

  beforeEach(async ({ makeAgent, makeOrganization, makeUser, makeMember }) => {
    const org = await makeOrganization();
    organizationId = org.id;
    // editor holds mcpRegistry create/update/team-admin (not installation admin)
    const editor = await makeUser();
    await makeMember(editor.id, org.id, { role: "editor" });
    const agent = await makeAgent({ organizationId: org.id });
    ctx = {
      agent: { id: agent.id, name: agent.name },
      userId: editor.id,
      organizationId: org.id,
    };
  });

  function remoteArgs(overrides: Record<string, unknown> = {}) {
    return {
      name: `srv-${crypto.randomUUID().slice(0, 8)}`,
      serverType: "remote",
      serverUrl: "https://example.test/mcp",
      ...overrides,
    };
  }

  function bodyText(result: { content: unknown[] }): string {
    return (result.content[0] as any).text as string;
  }

  test("editor shares a new server with a team they administer through initialGrants", async ({
    makeTeam,
    makeTeamMember,
  }) => {
    const team = await makeTeam(organizationId, ctx.userId as string);
    await makeTeamMember(team.id, ctx.userId as string, {
      manages: true,
    });

    const result = await executeArchestraTool(
      CREATE,
      remoteArgs({
        initialGrants: [
          { subject: { type: "team", id: team.id }, actions: ["read", "use"] },
        ],
      }),
      ctx,
    );
    expect(result.isError, bodyText(result)).toBe(false);
    expect(bodyText(result)).toContain("Successfully created");
  });

  test("create refuses the retired scope and teams arguments", async ({
    makeTeam,
  }) => {
    const team = await makeTeam(organizationId, ctx.userId as string);

    const result = await executeArchestraTool(
      CREATE,
      remoteArgs({ scope: "team", teams: [team.id] }),
      ctx,
    );
    expect(result.isError).toBe(true);
  });

  test("editor cannot create an org-scoped server", async () => {
    const result = await executeArchestraTool(
      CREATE,
      remoteArgs({ scope: "org" }),
      ctx,
    );
    expect(result.isError).toBe(true);
  });
});

/**
 * Environment isolation on the agent-facing MCP server tools: an agent bound to
 * environment E must only discover and act on servers in E, matching the tools
 * it can actually call. Without this the registry tools enumerated the whole
 * organization's catalog regardless of the agent's environment.
 */
describe("mcp server tools respect the agent's environment", () => {
  const tool = (shortName: string) =>
    `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}${shortName}`;

  let orgId: string;
  let stagingContext: ArchestraContext;
  let stagingEnvId: string;
  let prodEnvId: string;

  beforeEach(async ({ makeAgent, makeUser, makeOrganization, makeMember }) => {
    const org = await makeOrganization();
    orgId = org.id;
    const user = await makeUser();
    await makeMember(user.id, org.id, { role: "admin" });

    const staging = await EnvironmentModel.create({
      organizationId: org.id,
      name: "staging",
    });
    const prod = await EnvironmentModel.create({
      organizationId: org.id,
      name: "production",
    });
    stagingEnvId = staging.id;
    prodEnvId = prod.id;

    const stagingAgent = await makeAgent({
      name: "Staging Agent",
      organizationId: org.id,
      environmentId: staging.id,
    });
    stagingContext = {
      agent: { id: stagingAgent.id, name: stagingAgent.name },
      userId: user.id,
      organizationId: org.id,
    };
  });

  test("get_mcp_servers lists only the agent's environment", async ({
    makeInternalMcpCatalog,
  }) => {
    const stagingCatalog = await makeInternalMcpCatalog({
      name: "Staging Server",
      organizationId: orgId,
      environmentId: stagingEnvId,
    });
    const prodCatalog = await makeInternalMcpCatalog({
      name: "Production Server",
      organizationId: orgId,
      environmentId: prodEnvId,
    });
    const defaultCatalog = await makeInternalMcpCatalog({
      name: "Default Server",
      organizationId: orgId,
      environmentId: null,
    });

    const result = await executeArchestraTool(
      tool(TOOL_GET_MCP_SERVERS_SHORT_NAME),
      {},
      stagingContext,
    );

    expect(result.isError).toBe(false);
    const ids = (
      result.structuredContent as { items: { id: string }[] }
    ).items.map((item) => item.id);
    expect(ids).toContain(stagingCatalog.id);
    expect(ids).not.toContain(prodCatalog.id);
    expect(ids).not.toContain(defaultCatalog.id);
  });

  test("search_private_mcp_registry does not surface other environments", async ({
    makeInternalMcpCatalog,
  }) => {
    const stagingCatalog = await makeInternalMcpCatalog({
      name: "grafana staging",
      organizationId: orgId,
      environmentId: stagingEnvId,
    });
    const prodCatalog = await makeInternalMcpCatalog({
      name: "grafana prod",
      organizationId: orgId,
      environmentId: prodEnvId,
    });

    const result = await executeArchestraTool(
      tool(TOOL_SEARCH_PRIVATE_MCP_REGISTRY_SHORT_NAME),
      { query: "grafana" },
      stagingContext,
    );

    expect(result.isError).toBe(false);
    const ids = (
      result.structuredContent as { items: { id: string }[] }
    ).items.map((item) => item.id);
    expect(ids).toEqual([stagingCatalog.id]);
    expect(ids).not.toContain(prodCatalog.id);
  });

  test("get_mcp_server_tools reports a cross-environment server as not found", async ({
    makeInternalMcpCatalog,
  }) => {
    const prodCatalog = await makeInternalMcpCatalog({
      name: "Production Only",
      organizationId: orgId,
      environmentId: prodEnvId,
    });

    const result = await executeArchestraTool(
      tool(TOOL_GET_MCP_SERVER_TOOLS_SHORT_NAME),
      { mcpServerId: prodCatalog.id },
      stagingContext,
    );

    expect(result.isError).toBe(true);
    expect((result.content[0] as any).text).toContain("not found");
  });

  test("policy configuration obeys the same environment boundary as other agents", async ({
    makeAgent,
    makeInternalMcpCatalog,
  }) => {
    const prodCatalog = await makeInternalMcpCatalog({
      name: "Production Server",
      organizationId: orgId,
      environmentId: prodEnvId,
    });
    const policyAgent = await makeAgent({
      name: "Policy configuration",
      organizationId: orgId,
      builtInAgentConfig: { name: BUILT_IN_AGENT_IDS.OPENAPPA_CONFIG },
    });
    const policyContext: ArchestraContext = {
      ...stagingContext,
      agent: { id: policyAgent.id, name: policyAgent.name },
    };

    const result = await executeArchestraTool(
      tool(TOOL_GET_MCP_SERVER_TOOLS_SHORT_NAME),
      { mcpServerId: prodCatalog.id },
      policyContext,
    );

    expect(result.isError).toBe(true);
    expect((result.content[0] as any).text).toContain("not found");
  });

  test("list_mcp_server_deployments: only the config agent lists readable deployments across environments", async ({
    makeAgent,
    makeUser,
    makeMember,
    makeInternalMcpCatalog,
    makeMcpServer,
  }) => {
    const member = await makeUser();
    await makeMember(member.id, orgId, { role: "member" });
    const otherUser = await makeUser();
    await makeMember(otherUser.id, orgId, { role: "member" });
    const prodCatalog = await makeInternalMcpCatalog({
      name: "Production Server",
      organizationId: orgId,
      environmentId: prodEnvId,
    });
    const readable = await makeMcpServer({
      catalogId: prodCatalog.id,
      scope: "org",
    });
    const unreadable = await makeMcpServer({
      catalogId: prodCatalog.id,
      scope: "personal",
      ownerId: otherUser.id,
    });
    const configAgent = await makeAgent({
      agentType: "agent",
      organizationId: orgId,
      builtInAgentConfig: { name: BUILT_IN_AGENT_IDS.OPENAPPA_CONFIG },
    });
    const list = async (agent: { id: string; name: string }) => {
      const result = await executeArchestraTool(
        tool(TOOL_LIST_MCP_SERVER_DEPLOYMENTS_SHORT_NAME),
        {},
        { agent, userId: member.id, organizationId: orgId },
      );
      expect(result.isError).toBe(false);
      const content = result.structuredContent as {
        scope: string;
        deployments: { id: string }[];
      };
      return {
        scope: content.scope,
        ids: content.deployments.map((deployment) => deployment.id),
      };
    };

    const fromConfigAgent = await list(configAgent);
    expect(fromConfigAgent.scope).toBe("organization");
    expect(fromConfigAgent.ids).toContain(readable.id);
    expect(fromConfigAgent.ids).not.toContain(unreadable.id);

    const fromStagingAgent = await list(stagingContext.agent);
    expect(fromStagingAgent.scope).toBe("agent");
    expect(fromStagingAgent.ids).not.toContain(readable.id);
  });

  test("create_mcp_server defaults to the calling agent's environment", async () => {
    const result = await executeArchestraTool(
      tool(TOOL_CREATE_MCP_SERVER_SHORT_NAME),
      {
        name: "Agent Authored Server",
        serverType: "remote",
        serverUrl: "https://example.com/mcp",
      },
      stagingContext,
    );

    expect(result.isError).toBe(false);
    const created = await InternalMcpCatalogModel.findByName(
      "Agent Authored Server",
    );
    expect(created?.environmentId).toBe(stagingEnvId);
  });

  test("an authoring agent with no environment falls back to the org's configured default", async ({
    makeAgent,
    makeUser,
    makeMember,
  }) => {
    await EnvironmentResourceDefaultModel.setForResource({
      organizationId: orgId,
      resource: "mcpRegistry",
      environmentId: prodEnvId,
    });
    const looseAgent = await makeAgent({
      name: "Default Env Agent",
      organizationId: orgId,
    });
    const user = await makeUser();
    await makeMember(user.id, orgId, { role: "admin" });

    const result = await executeArchestraTool(
      tool(TOOL_CREATE_MCP_SERVER_SHORT_NAME),
      {
        name: "Unbound Agent Server",
        serverType: "remote",
        serverUrl: "https://example.com/mcp",
      },
      {
        agent: { id: looseAgent.id, name: looseAgent.name },
        userId: user.id,
        organizationId: orgId,
      },
    );

    expect(result.isError).toBe(false);
    const created = await InternalMcpCatalogModel.findByName(
      "Unbound Agent Server",
    );
    expect(created?.environmentId).toBe(prodEnvId);
  });
});
