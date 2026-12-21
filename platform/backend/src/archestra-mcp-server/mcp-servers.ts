import {
  catalogToolPrefix,
  ImagePullPolicySchema,
  isBuiltInCatalogId,
  ResourcePermissionGrantSchema,
  redactCatalogToolArguments,
  redactLocalConfigSecrets,
  TOOL_CREATE_AGENT_SHORT_NAME,
  TOOL_CREATE_MCP_SERVER_SHORT_NAME,
  TOOL_DELETE_MCP_REGISTRY_ENTRY_SHORT_NAME,
  TOOL_DEPLOY_MCP_SERVER_SHORT_NAME,
  TOOL_UNINSTALL_MCP_SERVER_SHORT_NAME,
  TOOL_EDIT_AGENT_SHORT_NAME,
  TOOL_EDIT_MCP_CONFIG_SHORT_NAME,
  TOOL_EDIT_MCP_DESCRIPTION_SHORT_NAME,
  TOOL_GET_MCP_SERVER_LOGS_SHORT_NAME,
  TOOL_GET_MCP_SERVER_TOOLS_SHORT_NAME,
  TOOL_GET_MCP_SERVERS_SHORT_NAME,
  TOOL_LIST_MCP_SERVER_DEPLOYMENTS_SHORT_NAME,
  TOOL_RELOAD_MCP_SERVER_TOOLS_SHORT_NAME,
  TOOL_SEARCH_PRIVATE_MCP_REGISTRY_SHORT_NAME,
} from "@archestra/shared";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { assertLabelsWritable } from "@/auth/iac-managed-lock";
import {
  getMcpCatalogPermissionChecker,
  isMcpInstallationAdmin,
} from "@/auth/mcp-catalog-permissions";
import { userHasPermission } from "@/auth/utils";
import McpServerRuntimeManager from "@/k8s/mcp-server-runtime/manager";
import logger from "@/logging";
import {
  AgentModel,
  AgentToolModel,
  InternalMcpCatalogModel,
  McpServerModel,
  PlaywrightRuntimeModel,
  TeamModel,
  ToolModel,
} from "@/models";
import { catalogNameAudienceFromGrants } from "@/models/internal-mcp-catalog";
import McpCatalogTeamModel from "@/models/mcp-catalog-team";
import { openappaBatteriesService } from "@/openappa/batteries";
import { isPredefinedAdmin } from "@/services/agent-tool-assignment";
import { requireModifiableAgentIds } from "@/services/agent-tool-bulk-assignment";
import {
  assertCanAssignEnvironment,
  assertRemoteServerUrlAllowedByNetworkPolicy,
  assertValuesMatchEnvironmentRegex,
  collectStaticEnvValues,
  collectStaticUserConfigValues,
  resolveDefaultEnvironmentForNewResource,
} from "@/services/environments/environment";
import { catalogVisibleInEnvironment } from "@/services/environments/environment-isolation";
import { assertCanWriteMcpDeploymentYaml } from "@/services/mcp-advanced-settings";
import { deleteMcpCatalogItem } from "@/services/mcp-catalog-deletion";
import {
  assertCatalogCredentialRecovery,
  enterpriseManagedOverrideSecretValues,
  extractLocalConfigSecrets,
  moveEnterpriseManagedOverrideSecrets,
  upsertCatalogClientSecretValue,
} from "@/services/mcp-catalog-secrets";
import { assertSharedEnvironmentsAcceptable } from "@/services/mcp-catalog-shared-environments";
import {
  UpdateMcpCatalogItemBodySchema,
  updateMcpCatalogItem,
} from "@/services/mcp-catalog-update";
import { assertInstallAllowedOrBlock } from "@/services/mcp-install-policy";
import { recordInstallToolDescriptions } from "@/services/mcp-install-tool-descriptions";
import { assertScopedLifecycleAuthorization } from "@/services/mcp-installation-access";
import { reloadToolsForServer } from "@/services/mcp-reinstall";
import { uninstallMcpServer } from "@/services/mcp-server-uninstall";
import { reconcileSharedEnvironmentReplicasInBackground } from "@/services/mcp-shared-environment-replicas";
import { mintCatalogToolNames } from "@/services/mcp-tool-names";
import { assertServerNameUnbound } from "@/services/openappa-server-carry-over";
import { ResourcePermissions } from "@/services/resource-permissions";
import { refreshMcpSkillMetadata } from "@/skills/mcp-external";
import {
  ApiError,
  agentOwner,
  InsertInternalMcpCatalogSchema,
  type InternalMcpCatalog,
  type LocalConfig,
  type ResourceVisibilityScope,
  ResourceVisibilityScopeSchema,
  UuidIdSchema,
} from "@/types";
import type { EnterpriseManagedCredentialConfig } from "@/types/enterprise-managed-credentials";
import { trackBackgroundWork } from "@/utils/background-work";
import {
  broadcastMcpInstallationStatus,
  broadcastMcpServersChanged,
} from "@/websocket";
import { archestraMcpBranding } from "./branding";
import { resolveCallerScope } from "./caller-scope";
import { EmptyToolArgsSchema } from "./empty-tool-args-schema";
import {
  catchError,
  deduplicateLabels,
  defineArchestraTool,
  defineArchestraTools,
  errorResult,
  structuredSuccessResult,
  successResult,
} from "./helpers";
import {
  resourceAccessToolArg,
  resourceOwnerIdsToolArg,
  resourceSharedWithToolArg,
  toolAccessSelection,
} from "./resource-access-tool-arg";
import { callService, NO_CALLER_MESSAGE, toolCaller } from "./service-call";
import type { ArchestraContext } from "./types";

// === Constants ===

const CatalogLabelSchema = z
  .object({
    key: z.string().min(1).describe("Label key."),
    value: z.string().min(1).describe("Label value."),
  })
  .strict();

const AuthFieldSchema = z
  .object({
    name: z.string().describe("Auth field name."),
    label: z.string().describe("Human-readable auth field label."),
    type: z
      .enum(["header", "query", "cookie"])
      .describe("Where to send this auth field."),
    secret: z.boolean().describe("Whether this field contains secret data."),
  })
  .strict();

const EnvVarSchema = z
  .object({
    key: z.string().describe("Environment variable name."),
    type: z
      .enum(["plain_text", "secret", "boolean", "number"])
      .describe("Environment variable value type."),
    value: z
      .string()
      .optional()
      .describe("Literal environment variable value."),
    promptOnInstallation: z
      .boolean()
      .describe("Whether to prompt for this value during installation."),
    required: z.boolean().optional().describe("Whether the value is required."),
    description: z.string().optional().describe("Description shown to users."),
    default: z.unknown().optional().describe("Default value."),
    mounted: z
      .boolean()
      .optional()
      .describe("For secret values, mount as a file instead of an env var."),
  })
  .strict();

const EnvFromSchema = z
  .object({
    type: z.enum(["secret", "configMap"]).describe("Import source type."),
    name: z.string().describe("Secret or ConfigMap name."),
    prefix: z
      .string()
      .optional()
      .describe("Optional environment variable prefix."),
  })
  .strict();

const ImagePullSecretSchema = z
  .object({
    source: z.enum(["existing"]).describe("Image pull secret source."),
    name: z.string().describe("Existing Kubernetes secret name."),
  })
  .strict();

const LooseObjectSchema = z
  .object({})
  .catchall(z.unknown())
  .describe("Arbitrary JSON object.");

const CatalogMetadataToolSchema = z
  .object({
    name: InsertInternalMcpCatalogSchema.shape.name.describe(
      "Display name for the MCP server.",
    ),
    description: InsertInternalMcpCatalogSchema.shape.description
      .optional()
      .describe("Description of the MCP server."),
    icon: InsertInternalMcpCatalogSchema.shape.icon
      .optional()
      .describe("Emoji icon for the MCP server."),
    docsUrl: InsertInternalMcpCatalogSchema.shape.docsUrl
      .optional()
      .describe("Documentation URL."),
    repository: InsertInternalMcpCatalogSchema.shape.repository
      .optional()
      .describe("Source code repository URL."),
    version: InsertInternalMcpCatalogSchema.shape.version
      .optional()
      .describe("Version string."),
    instructions: InsertInternalMcpCatalogSchema.shape.instructions
      .optional()
      .describe("Setup or usage instructions."),
    labels: z
      .array(CatalogLabelSchema)
      .optional()
      .describe("Key-value labels for organization/categorization."),
    environmentId: UuidIdSchema.nullable()
      .optional()
      .describe(
        "ID of the environment this server belongs to. Pass null for the default environment. Omit it to use your own environment, or the organization's landing environment for new MCP servers when you have none.",
      ),
    sharedEnvironmentIds: z
      .array(UuidIdSchema)
      .optional()
      .describe(
        "IDs of further environments whose agents, MCP gateways and apps may use this server's tools. The server keeps running under its own environment's rules. Leave out to keep it in its own environment alone. The default environment cannot be listed.",
      ),
  })
  .strict();

const McpConfigToolSchema = z
  .object({
    serverType: InsertInternalMcpCatalogSchema.shape.serverType
      .exclude(["app", "desktop_mcp"])
      .optional()
      .describe("Server type: local, remote, or builtin."),
    serverUrl: InsertInternalMcpCatalogSchema.shape.serverUrl
      .optional()
      .describe("[Remote] The URL of the remote MCP server."),
    requiresAuth: InsertInternalMcpCatalogSchema.shape.requiresAuth
      .optional()
      .describe("[Remote] Whether the server requires authentication."),
    authDescription: InsertInternalMcpCatalogSchema.shape.authDescription
      .optional()
      .describe("[Remote] How to set up authentication."),
    authFields: z
      .array(AuthFieldSchema)
      .optional()
      .describe("[Remote] Authentication field definitions."),
    oauthConfig: LooseObjectSchema.optional().describe(
      "[Remote] OAuth configuration for the server.",
    ),
    command: z
      .string()
      .optional()
      .describe("[Local] Command to run (for example npx, uvx, or node)."),
    arguments: z
      .array(z.string())
      .optional()
      .describe("[Local] Command-line arguments."),
    environment: z
      .array(EnvVarSchema)
      .optional()
      .describe("[Local] Environment variables for the server process."),
    envFrom: z
      .array(EnvFromSchema)
      .optional()
      .describe(
        "[Local] Import env vars from Kubernetes Secrets or ConfigMaps.",
      ),
    dockerImage: z.string().optional().describe("[Local] Custom Docker image."),
    serviceAccount: z
      .string()
      .optional()
      .describe("[Local] Kubernetes ServiceAccount name."),
    transportType: z
      .enum(["stdio", "streamable-http"])
      .optional()
      .describe(
        "[Local] Transport type. Omit it for remote servers: streamable-http is ignored and stdio is rejected.",
      ),
    httpPort: z
      .number()
      .optional()
      .describe("[Local] HTTP port for streamable-http transport."),
    httpPath: z
      .string()
      .optional()
      .describe("[Local] HTTP path for streamable-http transport."),
    nodePort: z
      .number()
      .optional()
      .describe("[Local] Kubernetes NodePort for local development."),
    imagePullSecrets: z
      .array(ImagePullSecretSchema)
      .optional()
      .describe("[Local] Image pull secrets for private registries."),
    imagePullPolicy: ImagePullPolicySchema.optional().describe(
      "[Local] Kubernetes imagePullPolicy for the server container. Unset uses Always for :latest or untagged images and IfNotPresent otherwise.",
    ),
    deploymentSpecYaml: z
      .string()
      .optional()
      .describe("[Local] Custom Kubernetes deployment YAML override."),
    installationCommand: z
      .string()
      .optional()
      .describe("[Local] Command to install the MCP server package."),
    userConfig: LooseObjectSchema.optional().describe(
      "User-configurable fields shown during installation.",
    ),
  })
  .strict();

const SearchPrivateMcpRegistryOutputSchema = z.object({
  items: z
    .array(
      z.object({
        id: z.string().describe("The catalog item ID."),
        name: z.string().describe("The MCP server name."),
        version: z.string().nullable().describe("The version, if provided."),
        description: z
          .string()
          .nullable()
          .describe("The server description, if any."),
        serverType: InsertInternalMcpCatalogSchema.shape.serverType.describe(
          "Server type: local, remote, builtin, or app (user-generated App).",
        ),
        serverUrl: z
          .string()
          .nullable()
          .describe("The remote server URL, if applicable."),
        repository: z
          .string()
          .nullable()
          .describe("The repository URL, if available."),
      }),
    )
    .describe("Catalog items matching the search."),
});

const McpServerListItemOutputSchema = z.object({
  id: z.string().describe("The catalog item ID."),
  name: z.string().describe("The MCP server name."),
  icon: z.string().nullable().describe("The emoji icon, if any."),
  description: z
    .string()
    .nullable()
    .describe("The server description, if any."),
  scope: InsertInternalMcpCatalogSchema.shape.scope.describe(
    "The visibility scope of the server.",
  ),
  teams: z
    .array(
      z.object({
        id: z.string().describe("The team ID."),
        name: z.string().describe("The team name."),
      }),
    )
    .describe("Teams attached to a team-scoped server."),
});

const GetMcpServersOutputSchema = z.object({
  items: z
    .array(McpServerListItemOutputSchema)
    .describe("Available MCP servers."),
});

const McpServerToolOutputSchema = z.object({
  id: z.string().describe("The tool ID."),
  name: z.string().describe("The tool name."),
  description: z
    .string()
    .nullable()
    .optional()
    .describe("The tool description, if any."),
  catalogId: z
    .string()
    .nullable()
    .optional()
    .describe("The MCP catalog ID this tool belongs to."),
});

const GetMcpServerToolsOutputSchema = z.object({
  tools: z
    .array(McpServerToolOutputSchema)
    .describe("Tools exposed by the selected MCP server."),
});

const SearchPrivateMcpRegistryToolArgsSchema = z
  .object({
    query: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe(
        "Optional search query to filter MCP servers by name or description.",
      ),
    access: resourceAccessToolArg({ examplePlural: "MCP servers" }),
    shared_with: resourceSharedWithToolArg,
    owner_ids: resourceOwnerIdsToolArg,
  })
  .strict();

const GetMcpServersToolArgsSchema = z
  .object({
    access: resourceAccessToolArg({ examplePlural: "MCP servers" }),
    shared_with: resourceSharedWithToolArg,
    owner_ids: resourceOwnerIdsToolArg,
  })
  .strict();

const GetMcpServerToolsToolArgsSchema = z
  .object({
    mcpServerId: UuidIdSchema.describe("The catalog ID of the MCP server."),
    view: z
      .enum(["full", "picker"])
      .optional()
      .describe(
        "Picker metadata excludes parameter bodies and assigned-agent lists; defaults to full.",
      ),
  })
  .strict();

const EditMcpDescriptionToolArgsSchema = z
  .object({
    id: UuidIdSchema.describe(
      `The catalog ID of the MCP server to edit. Use ${TOOL_GET_MCP_SERVERS_SHORT_NAME} to look it up by name.`,
    ),
  })
  .merge(
    CatalogMetadataToolSchema.omit({
      environmentId: true,
      sharedEnvironmentIds: true,
    }).partial(),
  )
  .strict();

const EditMcpConfigToolArgsSchema = z
  .object({
    id: UuidIdSchema.describe(
      `The catalog ID of the MCP server to edit. Use ${TOOL_GET_MCP_SERVERS_SHORT_NAME} to look it up by name.`,
    ),
  })
  .merge(McpConfigToolSchema.partial())
  .strict();

const CreateMcpServerToolArgsSchema = CatalogMetadataToolSchema.extend({
  initialGrants: z.array(ResourcePermissionGrantSchema).max(200).optional(),
  serverType: InsertInternalMcpCatalogSchema.shape.serverType
    .exclude(["app", "desktop_mcp"])
    .optional()
    .describe(
      "Server type: local, remote, or builtin. (The `app` type is reserved for user-generated Apps managed on the Apps surface, not creatable via this tool.)",
    ),
})
  .merge(McpConfigToolSchema.partial())
  .strict();

const DeployMcpServerToolArgsSchema = z
  .object({
    catalogId: UuidIdSchema.describe(
      "The catalog ID of the MCP server to deploy.",
    ),
    scope: ResourceVisibilityScopeSchema.optional().describe(
      "Visibility scope for the deployment: 'personal' (default), 'team' (requires teamId), or 'org' (admins only, visible to all org members).",
    ),
    teamId: UuidIdSchema.optional().describe(
      "Optional team ID for a team-scoped deployment (required when scope='team').",
    ),
    agentIds: z
      .array(UuidIdSchema)
      .optional()
      .describe(
        "Optional agent IDs to assign the server's tools to after deployment.",
      ),
  })
  .strict();

const GetMcpServerLogsToolArgsSchema = z
  .object({
    serverId: UuidIdSchema.describe("The deployment ID of the MCP server."),
    lines: z
      .number()
      .int()
      .positive()
      .optional()
      .describe("Number of log lines to retrieve."),
  })
  .strict();

const ReloadMcpServerToolsToolArgsSchema = z
  .object({
    serverId: UuidIdSchema.describe(
      `The deployment ID of the MCP server whose tools should be refreshed. Use ${TOOL_LIST_MCP_SERVER_DEPLOYMENTS_SHORT_NAME} to find it.`,
    ),
  })
  .strict();

type GetMcpServersArgs = z.infer<typeof GetMcpServersToolArgsSchema>;
type SearchPrivateMcpRegistryArgs = z.infer<
  typeof SearchPrivateMcpRegistryToolArgsSchema
>;
type GetMcpServerToolsArgs = z.infer<typeof GetMcpServerToolsToolArgsSchema>;
type EditMcpDescriptionArgs = z.infer<typeof EditMcpDescriptionToolArgsSchema>;
type EditMcpConfigArgs = z.infer<typeof EditMcpConfigToolArgsSchema>;
type CreateMcpServerArgs = z.infer<typeof CreateMcpServerToolArgsSchema>;
type DeployMcpServerArgs = z.infer<typeof DeployMcpServerToolArgsSchema>;
type GetMcpServerLogsArgs = z.infer<typeof GetMcpServerLogsToolArgsSchema>;
type ReloadMcpServerToolsArgs = z.infer<
  typeof ReloadMcpServerToolsToolArgsSchema
>;

const registry = defineArchestraTools([
  defineArchestraTool({
    shortName: TOOL_SEARCH_PRIVATE_MCP_REGISTRY_SHORT_NAME,
    title: "Search Private MCP Registry",
    description:
      "Search the private MCP registry for available MCP servers. Optionally provide a search query to filter results by name or description.",
    schema: SearchPrivateMcpRegistryToolArgsSchema,
    outputSchema: SearchPrivateMcpRegistryOutputSchema,
    handler: ({ args, context }) =>
      handleSearchPrivateMcpRegistry(args, context),
  }),
  defineArchestraTool({
    shortName: TOOL_GET_MCP_SERVERS_SHORT_NAME,
    title: "Get MCP Servers",
    description: `List all MCP servers from the catalog. Use this to identify candidate MCP servers, then call ${TOOL_GET_MCP_SERVER_TOOLS_SHORT_NAME} to fetch exact tool IDs for ${TOOL_CREATE_AGENT_SHORT_NAME}/${TOOL_EDIT_AGENT_SHORT_NAME} toolAssignments.`,
    schema: GetMcpServersToolArgsSchema,
    outputSchema: GetMcpServersOutputSchema,
    handler: ({ args, context }) => handleGetMcpServers(args, context),
  }),
  defineArchestraTool({
    shortName: TOOL_GET_MCP_SERVER_TOOLS_SHORT_NAME,
    title: "Get MCP Server Tools",
    description: `Get all tools available for a specific MCP server by its catalog ID (from ${TOOL_GET_MCP_SERVERS_SHORT_NAME}).`,
    schema: GetMcpServerToolsToolArgsSchema,
    outputSchema: GetMcpServerToolsOutputSchema,
    handler: ({ args, context }) => handleGetMcpServerTools(args, context),
  }),
  defineArchestraTool({
    shortName: TOOL_EDIT_MCP_DESCRIPTION_SHORT_NAME,
    title: "Edit MCP Server Description",
    description: `Edit an MCP server's display information and metadata. Use ${TOOL_GET_MCP_SERVERS_SHORT_NAME} to look up IDs by name. Who else can reach it is managed through its permissions, not here.`,
    schema: EditMcpDescriptionToolArgsSchema,
    handler: ({ args, context }) => handleEditMcpDescription(args, context),
  }),
  defineArchestraTool({
    shortName: TOOL_EDIT_MCP_CONFIG_SHORT_NAME,
    title: "Edit MCP Server Configuration",
    description: `Edit an MCP server's technical configuration. For remote servers: use serverUrl, auth, and OAuth fields. For local (K8s) servers: use command, arguments, environment, Docker, and transport fields. Local config fields are merged into the existing configuration — only specified fields are overwritten. Use ${TOOL_GET_MCP_SERVERS_SHORT_NAME} to look up IDs by name.`,
    schema: EditMcpConfigToolArgsSchema,
    handler: ({ args, context }) => handleEditMcpConfig(args, context),
  }),
  defineArchestraTool({
    shortName: TOOL_CREATE_MCP_SERVER_SHORT_NAME,
    title: "Create MCP Server",
    description:
      "Create a new MCP server in the private registry. Specify serverType to choose between local (K8s pod) or remote (HTTP URL). For local servers, provide command/arguments/environment. For remote servers, provide serverUrl and auth configuration. Pass initialGrants to share it; otherwise only you can reach it.",
    schema: CreateMcpServerToolArgsSchema,
    handler: ({ args, context }) => handleCreateMcpServer(args, context),
  }),
  defineArchestraTool({
    shortName: TOOL_UNINSTALL_MCP_SERVER_SHORT_NAME,
    title: "Uninstall MCP Server",
    description:
      "Uninstall an installed MCP server (a connection to a registry entry) by its ID. It moves to the trash with its stored credentials, where it can be restored; a local server's deployment stops. You may uninstall your own personal connections, and team or organization connections when your role allows. Built-in and app servers cannot be uninstalled here.",
    schema: z.object({ id: z.string().uuid() }).strict(),
    async handler({ args, context }) {
      const caller = toolCaller(context);
      if (!caller) return errorResult(NO_CALLER_MESSAGE);
      return callService("uninstalling the MCP server", async () => {
        const success = await uninstallMcpServer({ id: args.id, ...caller });
        if (success) {
          broadcastMcpServersChanged({
            organizationId: caller.organizationId,
            serverIds: [args.id],
          });
        }
        return structuredSuccessResult({ success, id: args.id });
      });
    },
  }),
  defineArchestraTool({
    shortName: TOOL_DELETE_MCP_REGISTRY_ENTRY_SHORT_NAME,
    title: "Delete MCP Registry Entry",
    description:
      "Delete a private MCP registry entry by its ID. Every installation of it, and the credentials they store, go with it. Built-in and app-backed entries cannot be deleted. Requires delete access to the entry.",
    schema: z.object({ id: z.string().uuid() }).strict(),
    async handler({ args, context }) {
      const caller = toolCaller(context);
      if (!caller) return errorResult(NO_CALLER_MESSAGE);
      return callService("deleting the registry entry", async () => {
        const change = await deleteMcpCatalogItem({ id: args.id, ...caller });
        if (change) broadcastMcpServersChanged(change);
        return structuredSuccessResult({
          success: change !== null,
          id: args.id,
          // What became of the entry's Guardrails rules, when it had any.
          ...(change?.guardrailsRules
            ? { guardrailsRules: change.guardrailsRules }
            : {}),
        });
      });
    },
  }),
  defineArchestraTool({
    shortName: TOOL_DEPLOY_MCP_SERVER_SHORT_NAME,
    title: "Deploy MCP Server",
    description: `Deploy (install) an MCP server from the catalog. Creates a running instance. Only works for servers that do not require authentication — if auth is needed, tells the user to install via the UI. Use ${TOOL_GET_MCP_SERVERS_SHORT_NAME} to find the catalog ID. Optionally assign the server's tools to agents.`,
    schema: DeployMcpServerToolArgsSchema,
    handler: ({ args, context }) => handleDeployMcpServer(args, context),
  }),
  defineArchestraTool({
    shortName: TOOL_LIST_MCP_SERVER_DEPLOYMENTS_SHORT_NAME,
    title: "List MCP Server Deployments",
    description:
      "List deployed (installed) MCP server instances the current user can read. The built-in OpenAPPA configuration agent lists them across environments (scope: organization); other agents list only their own environment (scope: agent). Shows deployment status, server type, catalog info, team, and owner.",
    schema: EmptyToolArgsSchema,
    handler: ({ context }) => handleListMcpServerDeployments(context),
  }),
  defineArchestraTool({
    shortName: TOOL_GET_MCP_SERVER_LOGS_SHORT_NAME,
    title: "Get MCP Server Logs",
    description: `Get recent container logs from a deployed local (K8s) MCP server. Use ${TOOL_LIST_MCP_SERVER_DEPLOYMENTS_SHORT_NAME} to find the server ID. Only works for local servers with K8s runtime enabled.`,
    schema: GetMcpServerLogsToolArgsSchema,
    handler: ({ args, context }) => handleGetMcpServerLogs(args, context),
  }),
  defineArchestraTool({
    shortName: TOOL_RELOAD_MCP_SERVER_TOOLS_SHORT_NAME,
    title: "Reload MCP Server Tools",
    // white-label-ok: shipped tool text; branded by getArchestraMcpTools before a model sees it
    description: `Re-discover a deployed MCP server's tools from the live server and refresh Archestra's tool catalog for it — picks up added, removed, and changed tools (names, descriptions, and input schemas) without reinstalling or restarting the server. Use when an MCP server's tools have changed and agents are seeing a stale list. Use ${TOOL_LIST_MCP_SERVER_DEPLOYMENTS_SHORT_NAME} to find the server ID. Note: tools are shared per catalog item, so this refreshes the tool list for every deployment of the same server.`,
    schema: ReloadMcpServerToolsToolArgsSchema,
    handler: ({ args, context }) => handleReloadMcpServerTools(args, context),
  }),
] as const);

export const toolEntries = registry.toolEntries;

// === Exports ===

export const tools = registry.tools;

async function handleSearchPrivateMcpRegistry(
  args: SearchPrivateMcpRegistryArgs,
  context: ArchestraContext,
): Promise<CallToolResult> {
  const { agent: contextAgent, organizationId } = context;
  logger.info(
    { agentId: contextAgent.id, searchArgs: args },
    "search_private_mcp_registry tool called",
  );

  try {
    if (!context.userId || !organizationId) {
      return errorResult("user/organization context not available.");
    }

    const isAdmin = await isMcpInstallationAdmin({
      userId: context.userId,
      organizationId: organizationId,
    });
    const query = args.query;
    // Environment isolation: the registry an agent searches must match the
    // tools it can actually call, so scope to the agent's own environment.
    const environmentId = await AgentModel.findEnvironmentId(contextAgent.id);

    let catalogItems: InternalMcpCatalog[];

    // `searchByQuery` has no `access` filter, so a filtered search narrows
    // the filtered list by the same name/description substring instead.
    const access = toolAccessSelection(args);
    if (query && query.trim() !== "" && !access) {
      catalogItems = await InternalMcpCatalogModel.searchByQuery(query, {
        expandSecrets: false,
        userId: context.userId,
        isAdmin,
        organizationId,
        environmentId,
        readGrantContext: (await userHasPermission(
          context.userId,
          organizationId,
          "mcpRegistry",
          "read",
        ))
          ? undefined
          : { userId: context.userId, organizationId },
      });
    } else {
      catalogItems = await InternalMcpCatalogModel.findAll({
        expandSecrets: false,
        userId: context.userId,
        isAdmin,
        organizationId,
        environmentId,
        access,
        readGrantContext: (await userHasPermission(
          context.userId,
          organizationId,
          "mcpRegistry",
          "read",
        ))
          ? undefined
          : { userId: context.userId, organizationId },
      });
      const needle = query?.trim().toLowerCase();
      if (needle) {
        catalogItems = catalogItems.filter((item) =>
          [item.name, item.description].some((text) =>
            text?.toLowerCase().includes(needle),
          ),
        );
      }
    }

    if (catalogItems.length === 0) {
      return structuredSuccessResult(
        { items: [] },
        query
          ? `No MCP servers found matching query: "${query}"`
          : "No MCP servers found in the private registry.",
      );
    }

    const formattedResults = catalogItems
      .map((item) => {
        let result = `**${item.name}**`;
        if (item.version) result += ` (v${item.version})`;
        if (item.description) result += `\n  ${item.description}`;
        result += `\n  Type: ${item.serverType}`;
        if (item.serverUrl) result += `\n  URL: ${item.serverUrl}`;
        if (item.repository) result += `\n  Repository: ${item.repository}`;
        result += `\n  ID: ${item.id}`;
        return result;
      })
      .join("\n\n");

    const output = {
      items: catalogItems.map((item) => ({
        id: item.id,
        name: item.name,
        version: item.version ?? null,
        description: item.description ?? null,
        serverType: item.serverType,
        serverUrl: item.serverUrl ?? null,
        repository: item.repository ?? null,
      })),
    };

    return structuredSuccessResult(
      output,
      `Found ${catalogItems.length} MCP server(s):\n\n${formattedResults}`,
    );
  } catch (error) {
    return catchError(error, "searching private MCP registry");
  }
}

async function handleGetMcpServers(
  args: GetMcpServersArgs,
  context: ArchestraContext,
): Promise<CallToolResult> {
  const { agent: contextAgent, organizationId } = context;

  logger.info({ agentId: contextAgent.id }, "get_mcp_servers tool called");

  try {
    if (!context.userId || !organizationId) {
      return errorResult("user/organization context not available.");
    }

    const isAdmin = await isMcpInstallationAdmin({
      userId: context.userId,
      organizationId: organizationId,
    });
    // Environment isolation: only list servers from the agent's environment.
    const environmentId = await AgentModel.findEnvironmentId(contextAgent.id);
    const catalogItems = await InternalMcpCatalogModel.findAll({
      expandSecrets: false,
      userId: context.userId,
      isAdmin,
      organizationId,
      environmentId,
      access: toolAccessSelection(args),
      readGrantContext: (await userHasPermission(
        context.userId,
        organizationId,
        "mcpRegistry",
        "read",
      ))
        ? undefined
        : { userId: context.userId, organizationId },
    });

    const items = catalogItems.map((c) => ({
      id: c.id,
      name: c.name,
      icon: c.icon,
      description: c.description,
      scope: c.scope,
      teams: c.teams?.map((t) => ({ id: t.id, name: t.name })) ?? [],
    }));

    return structuredSuccessResult({ items }, JSON.stringify(items, null, 2));
  } catch (error) {
    return catchError(error, "getting MCP servers");
  }
}

async function handleGetMcpServerTools(
  args: GetMcpServerToolsArgs,
  context: ArchestraContext,
): Promise<CallToolResult> {
  const { agent: contextAgent, organizationId } = context;

  logger.info(
    { agentId: contextAgent.id, mcpServerId: args.mcpServerId },
    "get_mcp_server_tools tool called",
  );

  try {
    if (!context.userId || !organizationId) {
      return errorResult("user/organization context not available.");
    }

    const isAdmin = await isMcpInstallationAdmin({
      userId: context.userId,
      organizationId: organizationId,
    });
    const catalogItem = await InternalMcpCatalogModel.findById(
      args.mcpServerId,
      {
        expandSecrets: false,
        userId: context.userId,
        isAdmin,
        organizationId,
      },
    );
    const reachableInEnvironment =
      catalogItem &&
      (await catalogReachableByAgent({
        catalogItem,
        agentId: contextAgent.id,
        access: "use",
      }));
    if (!catalogItem || !reachableInEnvironment) {
      const getMcpServersName = archestraMcpBranding.getToolName(
        TOOL_GET_MCP_SERVERS_SHORT_NAME,
      );
      return errorResult(
        `MCP server not found or you don't have access. Call ${getMcpServersName} to list the MCP servers available to you and use an exact catalog id.`,
      );
    }

    if (!isBuiltInCatalogId(catalogItem.id)) {
      // SPDX-SnippetBegin
      // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
      // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
      await ResourcePermissions.require({
        organizationId,
        userId: context.userId,
        resource: "mcpRegistry",
        scope: catalogItem.id,
        action: "read",
      });
      // SPDX-SnippetEnd
    } else if (
      !(await userHasPermission(
        context.userId,
        organizationId,
        "mcpRegistry",
        "read",
      ))
    ) {
      return errorResult("You do not have permission to view this MCP server.");
    }
    const reader = {
      kind: "caller",
      userId: context.userId,
      organizationId,
    } as const;
    const tools =
      args.view === "picker"
        ? await ToolModel.findPickerToolsByCatalogId(args.mcpServerId, reader)
        : await ToolModel.findByCatalogId(args.mcpServerId, reader);
    return structuredSuccessResult({ tools }, JSON.stringify(tools, null, 2));
  } catch (error) {
    return catchError(error, "getting MCP server tools");
  }
}

async function handleEditMcpDescription(
  args: EditMcpDescriptionArgs,
  context: ArchestraContext,
): Promise<CallToolResult> {
  const { agent: contextAgent, organizationId } = context;

  logger.info(
    { agentId: contextAgent.id, editArgs: args },
    "edit_mcp_description tool called",
  );

  try {
    if (!context.userId || !organizationId) {
      return errorResult("user/organization context not available.");
    }

    const checker = await getMcpCatalogPermissionChecker({
      userId: context.userId,
      organizationId,
    });

    const existing = await InternalMcpCatalogModel.findById(args.id, {
      accessAction: "update",
      // Only scope and teams are read here, so hydrating would buy nothing and
      // would put expanded secrets one added field away from being persisted.
      expandSecrets: false,
      userId: context.userId,
      isAdmin: checker.isAdmin,
      organizationId,
    });
    if (
      !existing ||
      !(await catalogReachableByAgent({
        catalogItem: existing,
        agentId: contextAgent.id,
        access: "manage",
      }))
    ) {
      return errorResult("MCP server not found.");
    }

    const descriptionFields = [
      "icon",
      "description",
      "docsUrl",
      "repository",
      "version",
      "instructions",
      "labels",
    ] as const;

    const updateData: Record<string, unknown> = {};
    for (const field of descriptionFields) {
      if (args[field] !== undefined) {
        updateData[field] = args[field];
      }
    }

    if (Object.keys(updateData).length === 0) {
      return errorResult(
        `No fields to update. Provide at least one of: ${descriptionFields.join(", ")}.`,
      );
    }

    let updated: Awaited<ReturnType<typeof updateMcpCatalogItem>>;
    try {
      updated = await updateMcpCatalogItem({
        id: existing.id,
        body: UpdateMcpCatalogItemBodySchema.parse(updateData),
        userId: context.userId,
        organizationId,
        reportStatus: broadcastMcpInstallationStatus,
      });
    } catch (error) {
      if (error instanceof ApiError) return errorResult(error.message);
      throw error;
    }

    const lines = [
      "Successfully updated MCP server.",
      "",
      `Name: ${updated.name}`,
      `ID: ${updated.id}`,
      `Icon: ${updated.icon || "None"}`,
      `Description: ${updated.description || "None"}`,
      `Scope: ${updated.scope}`,
    ];
    if (updated.docsUrl) lines.push(`Docs URL: ${updated.docsUrl}`);
    if (updated.repository) lines.push(`Repository: ${updated.repository}`);
    if (updated.version) lines.push(`Version: ${updated.version}`);

    return successResult(lines.join("\n"));
  } catch (error) {
    return catchError(error, "editing MCP server description");
  }
}

async function handleEditMcpConfig(
  args: EditMcpConfigArgs,
  context: ArchestraContext,
): Promise<CallToolResult> {
  const { agent: contextAgent, organizationId } = context;

  logger.info(
    { agentId: contextAgent.id, editArgs: redactCatalogToolArguments(args) },
    "edit_mcp_config tool called",
  );

  try {
    if (!context.userId || !organizationId) {
      return errorResult("user/organization context not available.");
    }

    const checker = await getMcpCatalogPermissionChecker({
      userId: context.userId,
      organizationId,
    });

    const existing = await InternalMcpCatalogModel.findById(args.id, {
      accessAction: "update",
      // Never hydrate on a write path: the merged config is persisted and
      // echoed, so an expanded secret would land back in the jsonb column and
      // in the tool result.
      expandSecrets: false,
      userId: context.userId,
      isAdmin: checker.isAdmin,
      organizationId,
    });
    if (
      !existing ||
      !(await catalogReachableByAgent({
        catalogItem: existing,
        agentId: contextAgent.id,
        access: "manage",
      }))
    ) {
      return errorResult("MCP server not found.");
    }
    // App-backed catalogs have no deployable config and are managed through the
    // Apps API. The schema blocks setting serverType TO "app", but without this
    // an app author (who has modify rights on their own backing catalog) could
    // flip it to local/remote and attach a command, escaping the Apps lifecycle
    // and registry-creation controls. Mirrors the REST route's app-catalog guard.
    if (existing.serverType === "app") {
      return errorResult(
        "App-backed catalog items are managed through the Apps API and cannot be configured here.",
      );
    }
    // The command of a desktop MCP server runs on the computers of users: a
    // person changes it in the MCP registry, as the create tool does not make
    // one either.
    if (existing.serverType === "desktop_mcp") {
      return errorResult(
        "Desktop MCP servers are configured in the MCP registry and cannot be configured here.",
      );
    }

    const updateData: Record<string, unknown> = {};
    if (args.serverType !== undefined) updateData.serverType = args.serverType;
    if (args.serverUrl !== undefined) updateData.serverUrl = args.serverUrl;
    if (args.requiresAuth !== undefined)
      updateData.requiresAuth = args.requiresAuth;
    if (args.authDescription !== undefined) {
      updateData.authDescription = args.authDescription;
    }
    if (args.authFields !== undefined) updateData.authFields = args.authFields;
    if (args.oauthConfig !== undefined)
      updateData.oauthConfig = args.oauthConfig;

    const effectiveServerType = args.serverType ?? existing.serverType;
    const transportTypeError = nonLocalTransportTypeError({
      serverType: effectiveServerType,
      transportType: args.transportType,
    });
    if (transportTypeError) return errorResult(transportTypeError);

    const localConfigUpdates: Record<string, unknown> = {};
    const localFields = [
      "command",
      "arguments",
      "environment",
      "envFrom",
      "dockerImage",
      "serviceAccount",
      "transportType",
      "httpPort",
      "httpPath",
      "nodePort",
      "imagePullSecrets",
      "imagePullPolicy",
    ] as const;
    for (const field of localFields) {
      if (field === "transportType" && effectiveServerType !== "local")
        continue;
      if (args[field] !== undefined) {
        localConfigUpdates[field] = args[field];
      }
    }
    if (Object.keys(localConfigUpdates).length > 0) {
      updateData.localConfig = {
        ...(existing.localConfig ?? {}),
        ...localConfigUpdates,
      };
    }

    if (args.deploymentSpecYaml !== undefined) {
      updateData.deploymentSpecYaml = args.deploymentSpecYaml;
    }
    if (args.installationCommand !== undefined) {
      updateData.installationCommand = args.installationCommand;
    }
    if (args.userConfig !== undefined) updateData.userConfig = args.userConfig;

    if (Object.keys(updateData).length === 0) {
      return errorResult(
        "No fields to update. Provide at least one configuration field.",
      );
    }
    // The update route's own path: the update grant, deployment YAML and
    // runtime gates, the environment's value regex and egress policy, secret
    // moves, the image hold and the reinstall cascade.
    let updated: Awaited<ReturnType<typeof updateMcpCatalogItem>>;
    try {
      updated = await updateMcpCatalogItem({
        id: existing.id,
        body: UpdateMcpCatalogItemBodySchema.parse(updateData),
        userId: context.userId,
        organizationId,
        reportStatus: broadcastMcpInstallationStatus,
      });
    } catch (error) {
      if (error instanceof ApiError) return errorResult(error.message);
      throw error;
    }

    const lines = [
      "Successfully updated MCP server configuration.",
      "",
      `Name: ${updated.name}`,
      `ID: ${updated.id}`,
      `Server Type: ${updated.serverType}`,
    ];
    if (updated.serverUrl) lines.push(`Server URL: ${updated.serverUrl}`);
    if (updated.installationCommand) {
      lines.push(`Installation Command: ${updated.installationCommand}`);
    }
    if (updated.localConfig) {
      lines.push(
        `Local Config: ${JSON.stringify(redactLocalConfigSecrets(updated.localConfig))}`,
      );
    }
    if (updated.deploymentSpecYaml) {
      lines.push("Deployment Spec: (custom YAML set)");
    }

    return successResult(lines.join("\n"));
  } catch (error) {
    return catchError(error, "editing MCP server config");
  }
}

async function handleCreateMcpServer(
  args: CreateMcpServerArgs,
  context: ArchestraContext,
): Promise<CallToolResult> {
  const { agent: contextAgent, organizationId } = context;

  logger.info(
    { agentId: contextAgent.id, createArgs: redactCatalogToolArguments(args) },
    "create_mcp_server tool called",
  );

  try {
    const name = args.name;
    if (!name || name.trim() === "") {
      return errorResult("MCP server name is required and cannot be empty.");
    }

    if (!context.userId || !organizationId) {
      return errorResult("user/organization context not available.");
    }

    try {
      await assertCanWriteMcpDeploymentYaml({
        userId: context.userId,
        organizationId,
        requested: args.deploymentSpecYaml,
        requestedLocalConfig: {
          envFrom: args.envFrom,
          serviceAccount: args.serviceAccount,
        },
      });
    } catch (error) {
      return errorResult((error as Error).message);
    }

    // A server created by an agent lands in that agent's environment unless the
    // caller names one explicitly, so the creator can still see it through the
    // environment-scoped registry tools (mirrors `scaffold_app`). An agent with
    // no environment of its own carries no signal, so the org's configured
    // landing environment for new MCP servers decides instead.
    const targetEnvironmentId =
      args.environmentId !== undefined
        ? args.environmentId
        : ((await AgentModel.findEnvironmentId(contextAgent.id)) ??
          (await resolveDefaultEnvironmentForNewResource({
            organizationId,
            resource: "mcpRegistry",
            userId: context.userId,
          })));

    try {
      await assertCanAssignEnvironment({
        environmentId: targetEnvironmentId,
        organizationId,
        userId: context.userId,
        resource: "mcpRegistry",
      });
    } catch (error) {
      return errorResult(
        error instanceof Error ? error.message : "Failed to assign environment",
      );
    }

    const serverType = args.serverType ?? "local";
    try {
      await assertSharedEnvironmentsAcceptable({
        organizationId,
        userId: context.userId,
        homeEnvironmentId: targetEnvironmentId,
        next: args.sharedEnvironmentIds ?? [],
        previous: [],
        server: {
          serverType,
          serverUrl: args.serverUrl ?? null,
          isVariant: false,
        },
        urlChanged: false,
      });
    } catch (error) {
      if (error instanceof ApiError) return errorResult(error.message);
      throw error;
    }
    if (!["local", "remote", "builtin"].includes(serverType)) {
      return errorResult("serverType must be one of: local, remote, builtin.");
    }

    const transportTypeError = nonLocalTransportTypeError({
      serverType,
      transportType: args.transportType,
    });
    if (transportTypeError) return errorResult(transportTypeError);

    const labels = args.labels ? deduplicateLabels(args.labels) : undefined;

    const localConfigFields = [
      "command",
      "arguments",
      "environment",
      "envFrom",
      "dockerImage",
      "serviceAccount",
      "transportType",
      "httpPort",
      "httpPath",
      "nodePort",
      "imagePullSecrets",
      "imagePullPolicy",
    ] as const;
    const localConfig: Record<string, unknown> = {};
    for (const field of localConfigFields) {
      if (field === "transportType" && serverType !== "local") continue;
      if (args[field] !== undefined) {
        localConfig[field] = args[field];
      }
    }

    const createParams: Record<string, unknown> = {
      name,
      serverType: serverType as "local" | "remote" | "builtin",
      // Who can reach the new item is its initial grants alone. The retired
      // visibility column is NOT NULL; nothing reads it.
      scope: "personal",
    };
    if (args.description !== undefined)
      createParams.description = args.description;
    if (args.icon !== undefined) createParams.icon = args.icon;
    if (args.docsUrl !== undefined) createParams.docsUrl = args.docsUrl;
    if (args.repository !== undefined)
      createParams.repository = args.repository;
    if (args.version !== undefined) createParams.version = args.version;
    if (args.instructions !== undefined) {
      createParams.instructions = args.instructions;
    }
    if (args.serverUrl !== undefined) createParams.serverUrl = args.serverUrl;
    if (args.requiresAuth !== undefined)
      createParams.requiresAuth = args.requiresAuth;
    if (args.authDescription !== undefined) {
      createParams.authDescription = args.authDescription;
    }
    if (args.authFields !== undefined)
      createParams.authFields = args.authFields;
    if (args.oauthConfig !== undefined)
      createParams.oauthConfig = args.oauthConfig;
    if (Object.keys(localConfig).length > 0)
      createParams.localConfig = localConfig;
    if (args.deploymentSpecYaml !== undefined) {
      createParams.deploymentSpecYaml = args.deploymentSpecYaml;
    }
    if (args.installationCommand !== undefined) {
      createParams.installationCommand = args.installationCommand;
    }
    if (args.userConfig !== undefined)
      createParams.userConfig = args.userConfig;
    createParams.environmentId = targetEnvironmentId;
    if (args.sharedEnvironmentIds !== undefined)
      createParams.sharedEnvironmentIds = args.sharedEnvironmentIds;
    if (labels) createParams.labels = labels;

    const validatedParams = InsertInternalMcpCatalogSchema.parse(createParams);
    if (args.initialGrants !== undefined) {
      // SPDX-SnippetBegin
      // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
      // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
      await ResourcePermissions.validateInitialGrants({
        organizationId,
        userId: context.userId,
        resource: "mcpRegistry",
        grants: args.initialGrants,
        target: {
          id: crypto.randomUUID(),
          name,
          authorId: context.userId,
        },
      });
      // SPDX-SnippetEnd
    }
    // The same name check the registry create route runs: unique per
    // environment, personal only against this author's other personal servers.
    // It runs before the secrets are stored, so a refused name leaves none.
    try {
      await InternalMcpCatalogModel.assertRootNameAvailable({
        name,
        organizationId,
        environmentId: targetEnvironmentId,
        sharedEnvironmentIds: args.sharedEnvironmentIds,
        audience: catalogNameAudienceFromGrants({
          grants: args.initialGrants,
          authorId: context.userId,
        }),
      });
      // Nor a name the Guardrails policy's rules are written under for
      // another server.
      await assertServerNameUnbound({
        organizationId,
        name,
        prefix: catalogToolPrefix({ name }),
        environmentId: targetEnvironmentId ?? null,
      });
    } catch (error) {
      // A taken name is the caller's to correct. Anything else follows the
      // handler's own error path.
      if (error instanceof ApiError && error.statusCode === 409)
        return errorResult(error.message);
      throw error;
    }
    // As on POST /api/internal_mcp_catalog: the environment's allowlist regex
    // governs the static values stored, and its egress policy the remote URL.
    try {
      await assertValuesMatchEnvironmentRegex({
        environmentId: targetEnvironmentId,
        organizationId,
        valueSets: [
          collectStaticEnvValues(validatedParams.localConfig?.environment),
          collectStaticUserConfigValues(validatedParams.userConfig),
        ],
      });
      await assertRemoteServerUrlAllowedByNetworkPolicy({
        serverType: validatedParams.serverType,
        serverUrl: validatedParams.serverUrl ?? null,
        environmentId: targetEnvironmentId,
        organizationId,
      });
    } catch (error) {
      if (error instanceof ApiError) return errorResult(error.message);
      throw error;
    }
    try {
      // Before any secret is stored, so a refusal leaves none.
      await assertLabelsWritable({
        organizationId,
        kind: "mcpCatalog",
        currentIds: [],
        nextLabels: validatedParams.labels,
      });
    } catch (error) {
      if (error instanceof ApiError) return errorResult(error.message);
      throw error;
    }
    await moveCatalogSecretsToBag({
      updateData: validatedParams as Record<string, unknown>,
      catalogName: name,
      existingLocalConfigSecretId: null,
      existingClientSecretId: null,
    });
    const created = await InternalMcpCatalogModel.create(validatedParams, {
      organizationId,
      authorId: context.userId,
      initialPermissionGrants: args.initialGrants ?? [],
    });

    const lines = [
      "Successfully created MCP server.",
      "",
      `Name: ${created.name}`,
      `ID: ${created.id}`,
      `Server Type: ${created.serverType}`,
      `Scope: ${created.scope}`,
    ];
    if (created.description) lines.push(`Description: ${created.description}`);
    if (created.serverUrl) lines.push(`Server URL: ${created.serverUrl}`);
    if (created.localConfig) {
      lines.push(
        `Local Config: ${JSON.stringify(redactLocalConfigSecrets(created.localConfig))}`,
      );
    }
    if (created.teams.length > 0) {
      lines.push(`Teams: ${created.teams.map((t) => t.name).join(", ")}`);
    }
    if (created.labels.length > 0) {
      lines.push(
        `Labels: ${created.labels.map((l) => `${l.key}: ${l.value}`).join(", ")}`,
      );
    }

    return successResult(lines.join("\n"));
  } catch (error) {
    return catchError(error, "creating MCP server");
  }
}

async function handleDeployMcpServer(
  args: DeployMcpServerArgs,
  context: ArchestraContext,
): Promise<CallToolResult> {
  const { agent: contextAgent, organizationId } = context;

  logger.info(
    { agentId: contextAgent.id, deployArgs: args },
    "deploy_mcp_server tool called",
  );

  try {
    if (!context.userId || !organizationId) {
      return errorResult("user/organization context not available.");
    }

    // As on POST /api/mcp_server: the tools go to these agents, so each must
    // be one the caller may update, in their organization.
    try {
      await requireModifiableAgentIds({
        userId: context.userId,
        organizationId,
        agentIds: args.agentIds ?? [],
      });
    } catch (error) {
      if (error instanceof ApiError) return errorResult(error.message);
      throw error;
    }

    const isAdmin = await isMcpInstallationAdmin({
      userId: context.userId,
      organizationId: organizationId,
    });
    const catalogItem = await InternalMcpCatalogModel.findById(args.catalogId, {
      accessAction: "use",
      userId: context.userId,
      isAdmin,
      organizationId,
    });
    if (
      !catalogItem ||
      !(await catalogReachableByAgent({
        catalogItem,
        agentId: contextAgent.id,
        access: "manage",
      }))
    ) {
      return errorResult("catalog item not found.");
    }

    if (!isBuiltInCatalogId(catalogItem.id)) {
      // SPDX-SnippetBegin
      // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
      // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
      await ResourcePermissions.require({
        organizationId,
        userId: context.userId,
        resource: "mcpRegistry",
        scope: catalogItem.id,
        action: "use",
      });
      // SPDX-SnippetEnd
    }

    // As on the install route: app backings belong to the Apps API, and the
    // Playwright browser runtime is managed by the platform.
    if (catalogItem.serverType === "app") {
      return errorResult(
        "App servers are managed via the Apps API and cannot be installed here.",
      );
    }
    if (await PlaywrightRuntimeModel.isManagedCatalog(catalogItem.id)) {
      return errorResult(
        "The Playwright browser runtime is managed automatically.",
      );
    }

    // A desktop MCP server runs on a user's own computer. The user adds it
    // there themselves, from the MCP registry: an agent does not start a
    // program on a person's computer.
    if (catalogItem.serverType === "desktop_mcp") {
      return errorResult(
        `This MCP server runs on the user's own computer. The user adds it to their computer from the MCP registry: /mcp/registry?install=${catalogItem.id}`,
      );
    }

    if (catalogItem.requiresAuth || catalogItem.oauthConfig) {
      return errorResult(
        "This MCP server requires authentication. Please install it through the UI at /mcp/registry where you can provide credentials.",
      );
    }

    const requiredPromptedEnvVars =
      catalogItem.localConfig?.environment?.filter(
        (env) => env.promptOnInstallation && env.required,
      ) ?? [];
    if (requiredPromptedEnvVars.length > 0) {
      return errorResult(
        `This MCP server requires environment variables to be provided during installation: ${requiredPromptedEnvVars.map((e) => e.key).join(", ")}. Please install it through the UI at /mcp/registry.`,
      );
    }

    const scope = args.scope ?? "personal";
    const teamId = args.teamId ?? null;

    const authError = await authorizeDeployScope({
      scope,
      teamId,
      userId: context.userId,
      organizationId,
    });
    if (authError) {
      return errorResult(authError);
    }

    // A shared install of an item that is not in front of the whole
    // organization becomes the connection other members resolve through, so
    // creating one is a write on the item (mirrors the REST install route).
    if (
      scope !== "personal" &&
      !(await McpCatalogTeamModel.isPublishedToOrganization({
        organizationId,
        catalog: catalogItem,
      }))
    ) {
      try {
        // SPDX-SnippetBegin
        // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
        // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
        await ResourcePermissions.require({
          organizationId: organizationId,
          userId: context.userId,
          resource: "mcpRegistry",
          scope: catalogItem.id,
          action: "update",
        });
        // SPDX-SnippetEnd
      } catch (error) {
        return errorResult(
          error instanceof Error
            ? error.message
            : "Failed to authorize shared install.",
        );
      }
    }

    const existingServers = await McpServerModel.findByCatalogId(
      args.catalogId,
    );
    if (scope === "personal") {
      const existingPersonal = existingServers.find(
        (server) =>
          server.scope === "personal" && server.ownerId === context.userId,
      );
      if (existingPersonal) {
        // `created: false` tells the audit writer nothing was installed.
        return structuredSuccessResult(
          { id: existingPersonal.id, created: false },
          [
            "This MCP server is already installed (returning existing deployment).",
            "",
            `Name: ${existingPersonal.name}`,
            `ID: ${existingPersonal.id}`,
            `Status: ${existingPersonal.localInstallationStatus}`,
          ].join("\n"),
        );
      }
    } else if (scope === "team") {
      const existingTeam = existingServers.find(
        (server) => server.scope === "team" && server.teamId === teamId,
      );
      if (existingTeam) {
        return errorResult(
          "This team already has an installation of this MCP server.",
        );
      }
    } else if (scope === "org") {
      const existingOrg = existingServers.find(
        (server) => server.scope === "org",
      );
      if (existingOrg) {
        return errorResult(
          "This organization already has an installation of this MCP server.",
        );
      }
    }

    // Trusted-image-registry gate: identical to the install route. A personal
    // local catalog item whose custom image is not in the target environment's
    // trusted registries is blocked pending admin approval, before any
    // deployment work.
    try {
      await assertInstallAllowedOrBlock({ catalogItem, organizationId });
    } catch (error) {
      if (error instanceof ApiError) {
        return errorResult(error.message);
      }
      throw error;
    }

    const mcpServer = await McpServerModel.create({
      name: catalogItem.name,
      catalogId: args.catalogId,
      serverType: catalogItem.serverType,
      ownerId: context.userId,
      userId: context.userId,
      scope,
      ...(teamId && { teamId }),
    });

    if (catalogItem.serverType === "local") {
      if (!McpServerRuntimeManager.isEnabled) {
        return successResult(
          [
            "MCP server record created but K8s runtime is not available. The server cannot be deployed.",
            "",
            `Name: ${mcpServer.name}`,
            `ID: ${mcpServer.id}`,
          ].join("\n"),
        );
      }

      await McpServerModel.update(mcpServer.id, {
        localInstallationStatus: "pending",
        localInstallationError: null,
      });
      broadcastMcpInstallationStatus(mcpServer.id, "pending", null);
      await McpServerRuntimeManager.startServer(mcpServer);
      // The new install's copies in the environments its server is shared with.
      reconcileSharedEnvironmentReplicasInBackground(catalogItem.id);

      void discoverLocalMcpServerTools({
        args,
        mcpServer,
        catalogItem,
        ownerAgentId: context.agent.id,
        tokenAuth: context.tokenAuth,
      });
    }

    if (catalogItem.serverType === "remote") {
      await discoverRemoteMcpServerTools({
        args,
        mcpServer,
        catalogItem,
        ownerAgentId: context.agent.id,
        tokenAuth: context.tokenAuth,
      });
    }

    const lines = [
      "Successfully deployed MCP server.",
      "",
      `Name: ${mcpServer.name}`,
      `ID: ${mcpServer.id}`,
      `Server Type: ${catalogItem.serverType}`,
      `Status: ${catalogItem.serverType === "local" ? "pending (deploying to K8s)" : "ready"}`,
    ];

    return structuredSuccessResult(
      { id: mcpServer.id, created: true },
      lines.join("\n"),
    );
  } catch (error) {
    if (error instanceof ApiError) return errorResult(error.message);
    return catchError(error, "deploying MCP server");
  }
}

async function handleListMcpServerDeployments(
  context: ArchestraContext,
): Promise<CallToolResult> {
  const { agent: contextAgent, organizationId } = context;

  logger.info(
    { agentId: contextAgent.id },
    "list_mcp_server_deployments tool called",
  );

  try {
    if (!context.userId || !organizationId) {
      return errorResult("user/organization context not available.");
    }

    const [isAdmin, userIsPredefinedAdmin] = await Promise.all([
      isMcpInstallationAdmin({
        userId: context.userId,
        organizationId: organizationId,
      }),
      isPredefinedAdmin({ userId: context.userId, organizationId }),
    ]);
    // A deployment inherits its environment from its catalog item; only the
    // built-in configuration agent lists past its own environment.
    const scope = (await resolveCallerScope(context))?.scope ?? "agent";
    const environmentId =
      scope === "organization"
        ? undefined
        : await AgentModel.findEnvironmentId(contextAgent.id);
    const servers = await McpServerModel.findAll(
      context.userId,
      isAdmin,
      organizationId,
      environmentId,
      userIsPredefinedAdmin,
      // As on the route: app backings are listed on the Apps surface.
      { excludeServerTypes: ["app"] },
    );

    const lines = [
      `Scope: ${scope}`,
      servers.length === 0
        ? "No MCP server deployments found."
        : `Found ${servers.length} MCP server deployment(s):`,
      "",
    ];
    for (const server of servers) {
      lines.push(`- ${server.name}`);
      lines.push(`  ID: ${server.id}`);
      lines.push(`  Type: ${server.serverType}`);
      lines.push(`  Scope: ${server.scope}`);
      lines.push(`  Catalog: ${server.catalogName || "custom"}`);
      if (server.catalogId) lines.push(`  Catalog ID: ${server.catalogId}`);
      lines.push(`  Status: ${server.localInstallationStatus}`);
      if (server.localInstallationError) {
        lines.push(`  Error: ${server.localInstallationError}`);
      }
      if (server.teamDetails) lines.push(`  Team: ${server.teamDetails.name}`);
      if (server.ownerEmail) lines.push(`  Owner: ${server.ownerEmail}`);
      lines.push("");
    }

    return structuredSuccessResult(
      {
        scope,
        deployments: servers.map(({ id, name, catalogId }) => ({
          id,
          name,
          catalogId,
        })),
      },
      lines.join("\n"),
    );
  } catch (error) {
    return catchError(error, "listing MCP server deployments");
  }
}

async function handleGetMcpServerLogs(
  args: GetMcpServerLogsArgs,
  context: ArchestraContext,
): Promise<CallToolResult> {
  const { agent: contextAgent, organizationId } = context;

  logger.info(
    { agentId: contextAgent.id, logsArgs: args },
    "get_mcp_server_logs tool called",
  );

  try {
    if (!context.userId || !organizationId) {
      return errorResult("user/organization context not available.");
    }

    const isAdmin = await isMcpInstallationAdmin({
      userId: context.userId,
      organizationId: organizationId,
    });
    const server = await McpServerModel.findById(
      args.serverId,
      context.userId,
      isAdmin,
    );
    if (
      !server ||
      !(await serverReachableByAgent({ server, agentId: contextAgent.id }))
    ) {
      return errorResult("MCP server not found or you don't have access.");
    }
    if (server.serverType !== "local") {
      return successResult(
        "Logs are only available for local (K8s) MCP servers.",
      );
    }
    if (!McpServerRuntimeManager.isEnabled) {
      return errorResult("K8s runtime is not available. Cannot retrieve logs.");
    }

    const lineCount = args.lines ?? 100;
    const logsResult = await McpServerRuntimeManager.getMcpServerLogs(
      args.serverId,
      lineCount,
    );
    const output = [
      `Logs for ${server.name} (last ${lineCount} lines):`,
      `Container: ${logsResult.containerName}`,
      `Command: ${logsResult.command}`,
      "",
      logsResult.logs || "(no logs available)",
    ];

    return successResult(output.join("\n"));
  } catch (error) {
    return catchError(error, "getting MCP server logs");
  }
}

async function handleReloadMcpServerTools(
  args: ReloadMcpServerToolsArgs,
  context: ArchestraContext,
): Promise<CallToolResult> {
  const { agent: contextAgent, organizationId } = context;

  logger.info(
    { agentId: contextAgent.id, reloadArgs: args },
    "reload_mcp_server_tools tool called",
  );

  try {
    if (!context.userId || !organizationId) {
      return errorResult("user/organization context not available.");
    }

    const isAdmin = await isMcpInstallationAdmin({
      userId: context.userId,
      organizationId: organizationId,
    });
    const server = await McpServerModel.findById(
      args.serverId,
      context.userId,
      isAdmin,
    );
    if (
      !server ||
      !(await serverReachableByAgent({ server, agentId: contextAgent.id }))
    ) {
      return errorResult("MCP server not found or you don't have access.");
    }
    // Only local/remote servers have a live upstream to re-discover from.
    if (server.serverType === "app" || server.serverType === "builtin") {
      return errorResult(
        "This server manages its tools in-process; there is nothing to reload.",
      );
    }
    // As on the reload route: reloading changes the tools of everyone using
    // the server, so it takes the same scope check as reinstalling it.
    await assertScopedLifecycleAuthorization({
      mcpServer: server,
      userId: context.userId,
      organizationId,
      action: "reload tools for",
    });

    const result = await reloadToolsForServer(server);

    return structuredSuccessResult(
      { serverId: server.id, ...result },
      `Reloaded tools for ${server.name}: ${result.created} added, ${result.updated} updated, ${result.deleted} removed, ${result.unchanged} unchanged.`,
    );
  } catch (error) {
    if (error instanceof ApiError) return errorResult(error.message);
    return catchError(error, "reloading MCP server tools");
  }
}

async function discoverLocalMcpServerTools(params: {
  args: DeployMcpServerArgs;
  mcpServer: Awaited<ReturnType<typeof McpServerModel.create>>;
  catalogItem: Awaited<ReturnType<typeof InternalMcpCatalogModel.findById>> & {
    id: string;
    name: string;
  };
  ownerAgentId: string;
  tokenAuth: ArchestraContext["tokenAuth"];
}): Promise<void> {
  const { args, mcpServer, catalogItem } = params;

  try {
    const k8sDeployment = await McpServerRuntimeManager.getOrLoadDeployment(
      mcpServer.id,
    );
    if (!k8sDeployment) {
      throw new Error("Deployment manager not found");
    }

    // SPDX-SnippetBegin
    // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
    // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
    // An install can adopt an existing shared (multitenant) deployment that
    // idle hibernation scaled to zero; wake it so the readiness wait below
    // isn't a guaranteed timeout.
    await McpServerRuntimeManager.ensureAwake(mcpServer.id);
    // SPDX-SnippetEnd

    await k8sDeployment.waitForDeploymentReady(60, 2000);
    await McpServerModel.update(mcpServer.id, {
      localInstallationStatus: "discovering-tools",
      localInstallationError: null,
    });
    broadcastMcpInstallationStatus(mcpServer.id, "discovering-tools", null);

    const discoveredTools = await McpServerModel.getToolsFromServer(mcpServer);
    const toolNameFor = await mintCatalogToolNames({
      catalogId: catalogItem.id,
      rawToolNames: discoveredTools.map((tool) => tool.name),
    });
    const toolsToCreate = discoveredTools.map((tool) => ({
      name: toolNameFor(tool.name),
      rawToolName: tool.name,
      description: tool.description,
      parameters: tool.inputSchema,
      meta: {
        _meta: tool._meta,
        annotations: tool.annotations,
        outputSchema: tool.outputSchema,
      },
      catalogId: catalogItem.id,
    }));

    if (toolsToCreate.length > 0) {
      const createdTools =
        await ToolModel.bulkCreateToolsIfNotExists(toolsToCreate);
      await recordInstallToolDescriptions({
        mcpServerId: mcpServer.id,
        syncedTools: createdTools,
        reported: toolsToCreate,
      });
      await assignDiscoveredToolsToAgents({
        agentIds: args.agentIds ?? [],
        toolIds: createdTools.map((tool) => tool.id),
        mcpServerId: mcpServer.id,
        enterpriseManaged: catalogItem.enterpriseManagedConfig != null,
      });
    }

    await McpServerModel.update(mcpServer.id, {
      localInstallationStatus: "success",
      localInstallationError: null,
    });
    await refreshMcpSkillMetadata({
      catalogId: catalogItem.id,
      mcpServerId: mcpServer.id,
      owner: agentOwner(params.ownerAgentId),
      tokenAuth: params.tokenAuth,
    });
    trackBackgroundWork(
      openappaBatteriesService.onCatalogToolsChanged(catalogItem.id),
    );
    broadcastMcpInstallationStatus(mcpServer.id, "success", null);
  } catch (err) {
    logger.error(
      { err, mcpServerId: mcpServer.id },
      "Error during async tool discovery after deploy",
    );
    const errorMessage = err instanceof Error ? err.message : "Unknown error";
    await McpServerModel.update(mcpServer.id, {
      localInstallationStatus: "error",
      localInstallationError: errorMessage,
    });
    broadcastMcpInstallationStatus(mcpServer.id, "error", errorMessage);
  }
}

async function discoverRemoteMcpServerTools(params: {
  args: DeployMcpServerArgs;
  mcpServer: Awaited<ReturnType<typeof McpServerModel.create>>;
  catalogItem: Awaited<ReturnType<typeof InternalMcpCatalogModel.findById>> & {
    id: string;
    name: string;
  };
  ownerAgentId: string;
  tokenAuth: ArchestraContext["tokenAuth"];
}): Promise<void> {
  const { args, mcpServer, catalogItem } = params;

  try {
    const discoveredTools = await McpServerModel.getToolsFromServer(mcpServer);
    if (discoveredTools.length > 0) {
      const toolNameFor = await mintCatalogToolNames({
        catalogId: catalogItem.id,
        rawToolNames: discoveredTools.map((tool) => tool.name),
      });
      const toolsToCreate = discoveredTools.map((tool) => ({
        name: toolNameFor(tool.name),
        rawToolName: tool.name,
        description: tool.description,
        parameters: tool.inputSchema,
        meta: {
          _meta: tool._meta,
          annotations: tool.annotations,
          outputSchema: tool.outputSchema,
        },
        catalogId: catalogItem.id,
      }));
      const createdTools =
        await ToolModel.bulkCreateToolsIfNotExists(toolsToCreate);
      await recordInstallToolDescriptions({
        mcpServerId: mcpServer.id,
        syncedTools: createdTools,
        reported: toolsToCreate,
      });
      await assignDiscoveredToolsToAgents({
        agentIds: args.agentIds ?? [],
        toolIds: createdTools.map((tool) => tool.id),
        mcpServerId: mcpServer.id,
        enterpriseManaged: catalogItem.enterpriseManagedConfig != null,
      });
    }
    await refreshMcpSkillMetadata({
      catalogId: catalogItem.id,
      mcpServerId: mcpServer.id,
      owner: agentOwner(params.ownerAgentId),
      tokenAuth: params.tokenAuth,
    });
    trackBackgroundWork(
      openappaBatteriesService.onCatalogToolsChanged(catalogItem.id),
    );
  } catch (err) {
    logger.error(
      { err, mcpServerId: mcpServer.id },
      "Error fetching tools from remote server",
    );
  }
}

async function assignDiscoveredToolsToAgents(params: {
  agentIds: string[];
  toolIds: string[];
  mcpServerId: string;
  enterpriseManaged: boolean;
}): Promise<void> {
  const { agentIds, toolIds, mcpServerId } = params;

  if (agentIds.length === 0 || toolIds.length === 0) {
    return;
  }

  // As on the install route: an enterprise-managed catalog's tools resolve
  // their credentials through the identity provider.
  await AgentToolModel.bulkCreateForAgentsAndTools(agentIds, toolIds, {
    mcpServerId,
    credentialResolutionMode: params.enterpriseManaged
      ? "enterprise_managed"
      : "static",
  });
}

/**
 * Authorize a `deploy_mcp_server` call against the requested scope.
 * Mirrors the canonical rule from routes/mcp-server.ts:validateScopeAndAuthorization.
 * Returns an error message string if rejected, or null if allowed.
 */
/**
 * Environment isolation fence for the by-id MCP server tools: an agent may only
 * reach catalog items in its own environment (built-ins exempt, since their
 * tools are callable everywhere). Callers report a false result exactly like a
 * missing item, so the fence never confirms that an out-of-environment server
 * exists — the same rule `load_skill` applies to cross-environment skills.
 *
 * Sharing a server with an environment lets that environment use its tools,
 * so reading them (`access: "use"`) passes there. Changing, deploying or
 * inspecting the server (`access: "manage"`) stays with its own environment.
 */
async function catalogReachableByAgent(params: {
  catalogItem: {
    id: string;
    environmentId: string | null;
    sharedEnvironmentIds: string[];
  };
  agentId: string;
  access: "use" | "manage";
}): Promise<boolean> {
  const agentEnvironmentId = await AgentModel.findEnvironmentId(params.agentId);
  return catalogVisibleInEnvironment(
    params.access === "use"
      ? params.catalogItem
      : { ...params.catalogItem, sharedEnvironmentIds: [] },
    agentEnvironmentId,
  );
}

/**
 * Deployment counterpart of {@link catalogReachableByAgent}. An MCP server has
 * no environment of its own — it inherits its catalog item's — and a
 * catalog-less (custom/legacy) deployment counts as the Default environment.
 */
async function serverReachableByAgent(params: {
  server: { catalogId: string | null };
  agentId: string;
}): Promise<boolean> {
  const agentEnvironmentId = await AgentModel.findEnvironmentId(params.agentId);
  if (!params.server.catalogId) {
    return agentEnvironmentId === null;
  }
  const environmentId = await InternalMcpCatalogModel.findEnvironmentIdById(
    params.server.catalogId,
  );
  // A dangling catalog reference leaves the deployment environment-less, which
  // is the Default environment — same rule as a catalog-less row above.
  // Logs and tool reloads are management, which a share does not extend.
  return catalogVisibleInEnvironment(
    {
      id: params.server.catalogId,
      environmentId: environmentId ?? null,
      sharedEnvironmentIds: [],
    },
    agentEnvironmentId,
  );
}

async function authorizeDeployScope(params: {
  scope: ResourceVisibilityScope;
  teamId: string | null;
  userId: string;
  organizationId: string;
}): Promise<string | null> {
  const { scope, teamId, userId, organizationId } = params;

  if (scope === "team" && !teamId) {
    return "teamId is required for team-scoped MCP server installations.";
  }
  if (scope !== "team" && teamId) {
    return "teamId should not be provided for non-team MCP server installations.";
  }

  if (scope === "team" && teamId) {
    const team = await TeamModel.findById(teamId, { includeMembers: false });
    if (!team) {
      return "Team not found.";
    }
    const isInstallationAdmin = await isMcpInstallationAdmin({
      userId: userId,
      organizationId: organizationId,
    });
    if (isInstallationAdmin) {
      return null;
    }

    const hasMcpServerUpdate = await userHasPermission(
      userId,
      organizationId,
      "mcpServerInstallation",
      "update",
    );
    if (!hasMcpServerUpdate) {
      return "You don't have permission to create team MCP server installations.";
    }
    const isMember = await TeamModel.isUserInTeam(teamId, userId);
    if (!isMember) {
      return "You can only create MCP server installations for teams you are a member of.";
    }
    return null;
  }

  if (scope === "org") {
    const isOrgInstallationAdmin = await isMcpInstallationAdmin({
      userId: userId,
      organizationId: organizationId,
    });
    if (!isOrgInstallationAdmin) {
      return "Only mcpServerInstallation admins can install organization-scoped MCP servers.";
    }
  }

  return null;
}

/**
 * Moves credential values out of a catalog write payload into the item's secret
 * bags, rewriting the payload to reference them instead.
 */
async function moveCatalogSecretsToBag(params: {
  updateData: Record<string, unknown>;
  catalogName: string;
  existingLocalConfigSecretId: string | null;
  existingClientSecretId: string | null;
  existingLocalConfig?: LocalConfig | null;
  existingClientSecretKeys?: string[];
}): Promise<void> {
  const {
    updateData,
    catalogName,
    existingLocalConfigSecretId,
    existingClientSecretId,
  } = params;

  const submittedClientSecret = (
    updateData.oauthConfig as { client_secret?: unknown } | null | undefined
  )?.client_secret;
  const submittedEnterpriseManagedConfig =
    updateData.enterpriseManagedConfig as
      | EnterpriseManagedCredentialConfig
      | null
      | undefined;
  const clientRecovery = params.existingClientSecretKeys
    ? {
        requiredKeys: params.existingClientSecretKeys,
        values: {
          ...(typeof submittedClientSecret === "string" && submittedClientSecret
            ? { client_secret: submittedClientSecret }
            : {}),
          // SPDX-SnippetBegin
          // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
          // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
          ...enterpriseManagedOverrideSecretValues(
            submittedEnterpriseManagedConfig,
          ),
          // SPDX-SnippetEnd
        },
      }
    : undefined;
  await assertCatalogCredentialRecovery({
    localSecretId: existingLocalConfigSecretId,
    existingLocalConfig: params.existingLocalConfig,
    localConfig: updateData.localConfig as LocalConfig | undefined,
    clientSecretId: existingClientSecretId,
    clientRecovery,
  });

  if (updateData.localConfig !== undefined) {
    const { localConfig, secretId } = await extractLocalConfigSecrets({
      localConfig: updateData.localConfig as LocalConfig,
      existingSecretId: existingLocalConfigSecretId,
      catalogName,
      existingLocalConfig: params.existingLocalConfig,
    });
    updateData.localConfig = localConfig;
    if (secretId) updateData.localConfigSecretId = secretId;
  }

  const oauthConfig = updateData.oauthConfig;
  if (
    typeof oauthConfig === "object" &&
    oauthConfig !== null &&
    !Array.isArray(oauthConfig)
  ) {
    const { client_secret: clientSecret, ...rest } = oauthConfig as Record<
      string,
      unknown
    >;
    if (typeof clientSecret === "string" && clientSecret) {
      const { id } = await upsertCatalogClientSecretValue({
        clientSecretId: existingClientSecretId,
        catalogName,
        key: "client_secret",
        value: clientSecret,
        recovery: clientRecovery,
      });
      updateData.oauthConfig = rest;
      updateData.clientSecretId = id;
    }
  }

  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  const clientSecretId =
    (updateData.clientSecretId as string | undefined) ?? existingClientSecretId;
  const movedOverrides = await moveEnterpriseManagedOverrideSecrets({
    enterpriseManagedConfig: submittedEnterpriseManagedConfig,
    clientSecretId,
    catalogName,
    recovery: clientRecovery,
  });
  if (movedOverrides.clientSecretId !== clientSecretId) {
    updateData.clientSecretId = movedOverrides.clientSecretId;
  }
  // SPDX-SnippetEnd
}

/**
 * `transportType` describes how a local server's pod speaks MCP, so it only
 * belongs in a local config. A non-local entry has no pod: "streamable-http"
 * matches how remote servers are reached and is dropped instead of turning the
 * entry into an incomplete local config, while "stdio" cannot apply and is
 * rejected.
 */
function nonLocalTransportTypeError(params: {
  serverType: string;
  transportType: string | undefined;
}): string | null {
  if (params.serverType === "local" || params.transportType !== "stdio") {
    return null;
  }
  return `transportType "stdio" only applies to local MCP servers. Omit transportType for ${params.serverType} servers.`;
}
