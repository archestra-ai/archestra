import {
  SupportedProvidersSchema,
  TOOL_CREATE_AGENT_SHORT_NAME,
  TOOL_DELETE_AGENT_SHORT_NAME,
  TOOL_EDIT_AGENT_SHORT_NAME,
  TOOL_GET_AGENT_SHORT_NAME,
  TOOL_GET_AGENT_SKILL_POLICY_SHORT_NAME,
  TOOL_GET_MCP_SERVER_TOOLS_SHORT_NAME,
  TOOL_LIST_AGENTS_SHORT_NAME,
  TOOL_LIST_LLM_MODELS_SHORT_NAME,
  TOOL_PATCH_AGENT_SKILL_POLICY_SHORT_NAME,
  TOOL_QUERY_KNOWLEDGE_SOURCES_SHORT_NAME,
  TOOL_SEARCH_TOOLS_SHORT_NAME,
} from "@archestra/shared";
import { z } from "zod";
import {
  getAgentTypePermissionChecker,
  isAgentTypeAdmin,
  requireAgentModifyPermission,
} from "@/auth/agent-type-permissions";
import { assertNotManaged } from "@/auth/iac-managed-lock";
import { getSkillPermissionChecker } from "@/auth/skill-permissions";
import { knowledgeSourceAccessControlService } from "@/knowledge-base/source-access-control";
import logger from "@/logging";
import {
  AgentModel,
  KnowledgeBaseConnectorModel,
  KnowledgeBaseModel,
  LlmProviderApiKeyModel,
  LlmProviderApiKeyModelLinkModel,
  TeamModel,
} from "@/models";
import { agentActivationSkillPolicyService } from "@/services/agent-activation-skill-policy";
import { deleteAgent } from "@/services/agent-deletion";
import {
  AgentActivationSkillPolicyResponseSchema,
  AgentRuntimeNamespaceSchema,
  AgentRuntimeNodePoolSchema,
  AgentScopeSchema,
  ApiError,
  InsertAgentSchemaBase,
  NetworkPolicyDomainPresetSchema,
  NetworkPolicyEgressModeSchema,
  PatchAgentActivationSkillPolicySchema,
  ToolExposureModeSchema,
  UpdateAgentSchemaBase,
  UuidIdSchema,
} from "@/types";
import {
  AgentDetailOutputSchema,
  AgentLabelOutputSchema,
  AgentModelToolInputSchemas,
  AgentRuntimeOptionsToolInputSchema,
  AgentRuntimeToolInputSchema,
  AgentTeamOutputSchema,
  ConnectorIdsToolInputSchema,
  CreateBaseToolArgsSchema,
  GetResourceToolArgsSchema,
  handleCreateResource,
  handleEditResource,
  handleGetResource,
  KnowledgeBaseIdsToolInputSchema,
  KnowledgeSourceOutputSchema,
  LabelInputSchema,
  SuggestedPromptToolInputSchema,
  ToolAssignmentToolInputSchema,
} from "./agent-resources";
import { archestraMcpBranding } from "./branding";
import {
  catchError,
  defineArchestraTool,
  defineArchestraTools,
  errorResult,
  structuredSuccessResult,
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

// Plain object (no transform) so it renders as a tool JSON schema; the handler
// validates and normalizes it with the API's own network policy schema.
const AgentNetworkPolicyToolInputSchema = z
  .object({
    egressMode: NetworkPolicyEgressModeSchema.describe(
      "unrestricted allows all outbound traffic, restricted allows only the listed destinations, off blocks all outbound traffic.",
    ),
    domainPreset: NetworkPolicyDomainPresetSchema.optional().describe(
      "Restricted mode only: a built-in domain allowlist to add (none, common_dependencies, package_managers).",
    ),
    allowedDomains: z
      .array(z.string())
      .max(500)
      .optional()
      .describe(
        "Restricted mode only: extra allowed domains, e.g. api.github.com or *.example.com.",
      ),
    allowedCidrs: z
      .array(z.string())
      .max(500)
      .optional()
      .describe("Allowed IP ranges in CIDR notation, e.g. 10.0.0.0/8."),
  })
  .strict()
  .describe(
    "The agent's own outbound network policy for its Agent Runtime and code sandbox. It replaces the policy of the agent's environment. Requires permission to update environments.",
  );

const AgentCreateToolArgsSchema = CreateBaseToolArgsSchema.extend({
  description: InsertAgentSchemaBase.shape.description
    .optional()
    .describe("Optional human-readable description of the agent."),
  icon: InsertAgentSchemaBase.shape.icon
    .optional()
    .describe("Optional emoji icon for the agent."),
  knowledgeBaseIds: KnowledgeBaseIdsToolInputSchema.optional(),
  connectorIds: ConnectorIdsToolInputSchema.optional(),
  subAgentIds: z
    .array(UuidIdSchema)
    .optional()
    .describe("Agent IDs to delegate to from this newly created agent."),
  suggestedPrompts: z
    .array(SuggestedPromptToolInputSchema)
    .optional()
    .describe("Optional suggested prompts that appear in the chat UI."),
  systemPrompt: InsertAgentSchemaBase.shape.systemPrompt
    .optional()
    .describe("The system prompt that defines the agent's behavior."),
  toolAssignments: z
    .array(ToolAssignmentToolInputSchema)
    .optional()
    .describe(
      "Explicit tool assignments to create immediately after the agent is created.",
    ),
  runtime: AgentRuntimeToolInputSchema.optional(),
  runtimeOptions: AgentRuntimeOptionsToolInputSchema.optional(),
  networkPolicy: AgentNetworkPolicyToolInputSchema.optional(),
  runtimeNamespace: AgentRuntimeNamespaceSchema,
  runtimeNodePool: AgentRuntimeNodePoolSchema,
  llmApiKeyId: AgentModelToolInputSchemas.llmApiKeyId.optional(),
  modelId: AgentModelToolInputSchemas.modelId.optional(),
}).strict();

const GetAgentToolArgsSchema = GetResourceToolArgsSchema.extend({
  id: GetResourceToolArgsSchema.shape.id.describe(
    "The ID of the agent to fetch. Prefer the ID when you already have it.",
  ),
  name: GetResourceToolArgsSchema.shape.name.describe(
    "The exact name of the agent to fetch when you do not already have the ID.",
  ),
}).refine((data) => data.id || data.name, {
  message: "either id or name parameter is required",
});

const ListAgentsToolArgsSchema = z
  .object({
    providerApiKeyId: z
      .union([UuidIdSchema, z.literal("organization-default")])
      .optional()
      .describe(
        "Filter by a configured provider key, or organization-default for agents with no pinned key or model.",
      ),
    limit: z
      .number()
      .int()
      .positive()
      .max(100)
      .optional()
      .describe("Maximum number of agents to return."),
    name: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe(
        "Optional agent name filter. Use this when the user names an agent but you still need to look up the ID.",
      ),
    access: resourceAccessToolArg({ examplePlural: "agents" }),
    shared_with: resourceSharedWithToolArg,
    owner_ids: resourceOwnerIdsToolArg,
  })
  .strict();

const EditAgentToolArgsSchema = z
  .object({
    id: UuidIdSchema.describe(
      `The ID of the agent to edit. Use ${TOOL_GET_AGENT_SHORT_NAME} or ${TOOL_LIST_AGENTS_SHORT_NAME} to look it up by name.`,
    ),
    subAgentIds: z
      .array(UuidIdSchema)
      .optional()
      .describe("Agent IDs to add as delegation targets."),
    toolAssignments: z
      .array(ToolAssignmentToolInputSchema)
      .optional()
      .describe("Explicit tool assignments to add or update on the agent."),
  })
  .merge(
    z
      .object({
        description: UpdateAgentSchemaBase.shape.description
          .optional()
          .describe("New description for the agent."),
        icon: UpdateAgentSchemaBase.shape.icon
          .optional()
          .describe("New emoji icon for the agent."),
        knowledgeBaseIds: UpdateAgentSchemaBase.shape.knowledgeBaseIds
          .describe(
            "Replace the agent's assigned knowledge bases with this set.",
          )
          .optional(),
        labels: z
          .array(LabelInputSchema)
          .optional()
          .describe("Replace the agent's labels with this set."),
        name: UpdateAgentSchemaBase.shape.name
          .optional()
          .describe("New name for the agent."),
        connectorIds: UpdateAgentSchemaBase.shape.connectorIds
          .describe(
            "Replace the agent's directly assigned knowledge connectors with this set.",
          )
          .optional(),
        toolExposureMode: ToolExposureModeSchema.optional().describe(
          "How tools should be loaded for MCP clients and models.",
        ),
        accessAllTools: z
          .boolean()
          .optional()
          .describe(
            "Allow dynamic tool access: search_tools/run_tool may discover and run any tool the calling user can access without assigning it to the agent. Enabling this forces toolExposureMode to 'search_and_run_only'.",
          ),
        accessAllSubagents: z
          .boolean()
          .optional()
          .describe(
            "Allow dynamic subagent delegation: the agent may delegate to any internal agent the calling user can access, beyond explicitly-configured delegation targets (minus subagent exclusions).",
          ),
        progressiveSubagentLoading:
          CreateBaseToolArgsSchema.shape.progressiveSubagentLoading,
        subagentLoadBalancing:
          CreateBaseToolArgsSchema.shape.subagentLoadBalancing,
        suggestedPrompts: z
          .array(SuggestedPromptToolInputSchema)
          .optional()
          .describe("Replace the agent's suggested prompts."),
        systemPrompt: UpdateAgentSchemaBase.shape.systemPrompt
          .optional()
          .describe("New system prompt for the agent."),
        runtime: AgentRuntimeToolInputSchema.nullable()
          .optional()
          .describe(
            `${AgentRuntimeToolInputSchema.description} Replaces the whole runtime: pass every field to keep. Pass null to return the agent to the built-in chat harness.`,
          ),
        runtimeOptions: AgentRuntimeOptionsToolInputSchema.nullable()
          .optional()
          .describe(
            `${AgentRuntimeOptionsToolInputSchema.description} Pass null to remove them all.`,
          ),
        networkPolicy: AgentNetworkPolicyToolInputSchema.nullable()
          .optional()
          .describe(
            `${AgentNetworkPolicyToolInputSchema.description} Replaces the whole policy. Pass null to inherit the environment's policy again.`,
          ),
        runtimeNamespace: AgentRuntimeNamespaceSchema,
        runtimeNodePool: AgentRuntimeNodePoolSchema,
        llmApiKeyId: AgentModelToolInputSchemas.llmApiKeyId
          .nullable()
          .optional()
          .describe(
            `${AgentModelToolInputSchemas.llmApiKeyId.description} Pass null for both to use the default model.`,
          ),
        modelId: AgentModelToolInputSchemas.modelId
          .nullable()
          .optional()
          .describe(
            `${AgentModelToolInputSchemas.modelId.description} Pass null for both to use the default model.`,
          ),
      })
      .strict(),
  )
  .strict();

const ListAgentsOutputSchema = z.object({
  total: z.number().describe("The total number of matching agents."),
  hint: z
    .string()
    .describe(
      "Says that each agent's `tools` are that agent's own, not tools you can call.",
    ),
  agents: z.array(
    z.object({
      id: z.string().describe("The agent ID."),
      name: z.string().describe("The agent name."),
      scope: AgentScopeSchema.describe("The agent scope."),
      executionMode: z
        .enum(["runtime", "foreground"])
        .describe(
          "Runtime agents retain a workspace and support steering; foreground agents do not.",
        ),
      description: z
        .string()
        .nullable()
        .describe("The agent description, if any."),
      resolvedLlmProviderKeyName: z
        .string()
        .nullable()
        .describe(
          "The configured provider-key name, or null when unconfigured.",
        ),
      resolvedLlmModelName: z
        .string()
        .nullable()
        .describe("The configured model name, or null when unconfigured."),
      teams: z.array(AgentTeamOutputSchema).describe("Teams attached to it."),
      labels: z.array(AgentLabelOutputSchema).describe("Assigned labels."),
      tools: z.array(
        z.object({
          name: z.string().describe("The tool name."),
          description: z
            .string()
            .nullable()
            .describe("The tool description, if any."),
        }),
      ),
      knowledgeSources: z
        .array(KnowledgeSourceOutputSchema)
        .describe("Assigned knowledge bases and connectors."),
    }),
  ),
});

const MAX_MODELS_PER_KEY = 100;

const ListLlmModelsToolArgsSchema = z
  .object({
    provider: SupportedProvidersSchema.optional().describe(
      "Only list keys for this provider.",
    ),
    query: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe("Only list models whose name contains this text."),
  })
  .strict();

const ListLlmModelsOutputSchema = z.object({
  apiKeys: z.array(
    z.object({
      id: z.string().describe("Pass as llmApiKeyId."),
      name: z.string().describe("The key's display name."),
      provider: z.string().describe("The key's LLM provider."),
      models: z.array(
        z.object({
          id: z.string().describe("Pass as modelId."),
          name: z.string().describe("The provider's model name."),
        }),
      ),
      omittedModelCount: z
        .number()
        .describe(
          `Linked models left out after the first ${MAX_MODELS_PER_KEY}. Narrow with query to see them.`,
        ),
    }),
  ),
});

const registry = defineArchestraTools([
  defineArchestraTool({
    shortName: TOOL_CREATE_AGENT_SHORT_NAME,
    title: "Create Agent",
    description: `Create a new agent with the specified name, optional description, labels, prompts, icon emoji, model, explicit tool assignments, and sub-agent delegations. Set runtime to run it in its own container (Agent Runtime), for example { "template": "claude-code" } for a Claude Code agent. Defaults to personal scope. toolAssignments and subAgentIds take resource UUIDs — resolve names first with ${TOOL_GET_MCP_SERVER_TOOLS_SHORT_NAME} / ${TOOL_LIST_AGENTS_SHORT_NAME} / ${TOOL_GET_AGENT_SHORT_NAME}.`,
    schema: AgentCreateToolArgsSchema,
    async handler({ args, context }) {
      return handleCreateResource({
        args,
        context,
        targetAgentType: "agent",
      });
    },
  }),
  defineArchestraTool({
    shortName: TOOL_GET_AGENT_SHORT_NAME,
    title: "Get Agent",
    description: "Get a specific agent by ID or name.",
    schema: GetAgentToolArgsSchema,
    outputSchema: AgentDetailOutputSchema,
    async handler({ args, context }) {
      return handleGetResource({
        args,
        context,
        expectedType: "agent",
        getLabel: "agent",
      });
    },
  }),
  defineArchestraTool({
    shortName: TOOL_LIST_AGENTS_SHORT_NAME,
    title: "List Agents",
    description:
      "List agents with optional filtering by name, provider key, or how the caller reaches them (access). Returns configured provider-key and model names, the tools each agent uses in its own runs, and knowledge sources.",
    schema: ListAgentsToolArgsSchema,
    outputSchema: ListAgentsOutputSchema,
    async handler({ args, context }) {
      const { agent: contextAgent } = context;

      logger.info(
        { agentId: contextAgent.id, listArgs: args },
        "list_agents tool called",
      );

      try {
        // The checks below read the caller's permissions; a credential with no
        // user would skip them, so it is refused, as the routes refuse it.
        if (!context.userId || !context.organizationId) {
          return errorResult(NO_CALLER_MESSAGE);
        }
        const limit = Math.min(args.limit ?? 20, 100);

        const isAdmin =
          context.userId && context.organizationId
            ? await isAgentTypeAdmin({
                userId: context.userId,
                organizationId: context.organizationId,
                agentType: "agent",
              })
            : false;

        const checker =
          context.userId && context.organizationId
            ? await getAgentTypePermissionChecker({
                userId: context.userId,
                organizationId: context.organizationId,
              })
            : null;
        const results = await AgentModel.findAllPaginated(
          { limit, offset: 0 },
          undefined,
          {
            organizationId: context.organizationId,
            agentType: "agent",
            ...(checker && context.organizationId
              ? {
                  authorization: {
                    organizationId: context.organizationId,
                    baseReadTypes: checker.hasBaseAction?.("agent", "read")
                      ? ["agent" as const]
                      : [],
                  },
                }
              : {}),
            ...(args.name ? { name: args.name } : {}),
            providerApiKeyId: args.providerApiKeyId,
            // Without `access`, hide other users' personal agents: MCP tools
            // only need the caller's own personal agents, even though admins
            // see all of them in the UI. An explicit `access` decides on its
            // own, so `others` can reach those agents for an admin.
            // `shared_with` and `owner_ids` only narrow further.
            access: toolAccessSelection(args),
            ...(args.access ? {} : { excludeOtherPersonalAgents: true }),
          },
          context.userId,
          isAdmin,
        );

        const allKbIds = [
          ...new Set(results.data.flatMap((a) => a.knowledgeBaseIds)),
        ];
        const allConnectorIds = [
          ...new Set(results.data.flatMap((a) => a.connectorIds)),
        ];
        const knowledgeBases =
          allKbIds.length > 0
            ? await KnowledgeBaseModel.findByIds(allKbIds)
            : [];
        const connectors =
          allConnectorIds.length > 0
            ? await KnowledgeBaseConnectorModel.findByIds(allConnectorIds)
            : [];
        const knowledgeAccess =
          context.userId && context.organizationId
            ? await knowledgeSourceAccessControlService.buildAccessControlContext(
                {
                  userId: context.userId,
                  organizationId: context.organizationId,
                },
              )
            : null;
        const visibleKnowledgeBases = knowledgeAccess
          ? knowledgeSourceAccessControlService.filterKnowledgeBases(
              knowledgeAccess,
              knowledgeBases,
            )
          : context.organizationId
            ? await knowledgeSourceAccessControlService.filterPublishedToOrganization(
                {
                  organizationId: context.organizationId,
                  resource: "knowledgeBase",
                  sources: knowledgeBases,
                  action: "read",
                },
              )
            : [];
        const kbMap = new Map(visibleKnowledgeBases.map((kb) => [kb.id, kb]));
        const connectorMap = new Map(connectors.map((c) => [c.id, c]));

        // HOTFIX: query_knowledge_sources is auto-injected at runtime by
        // ToolModel.getMcpToolsByAgent based on whether the agent has any
        // knowledge sources, but historical seed rows in agent_tools (from
        // ensurePersonalChatAgent → assignDefaultArchestraToolsToAgent) leak
        // through list_agents because this path reads agent_tools directly.
        // Filter the tool out for agents with no KB and no connectors.
        // TODO: drop query_knowledge_sources from DEFAULT_ARCHESTRA_TOOL_SHORT_NAMES
        // and clean up stale agent_tools rows so this filter becomes unnecessary.
        const queryKnowledgeSourcesToolName = archestraMcpBranding.getToolName(
          TOOL_QUERY_KNOWLEDGE_SOURCES_SHORT_NAME,
        );

        const agents = results.data.map((agent) => {
          const hasKnowledgeSources =
            agent.knowledgeBaseIds.length > 0 || agent.connectorIds.length > 0;
          return {
            id: agent.id,
            name: agent.name,
            scope: agent.scope,
            executionMode: agent.runtime ? "runtime" : "foreground",
            description: agent.description,
            resolvedLlmProviderKeyName:
              agent.resolvedLlmProviderKeyName ?? null,
            resolvedLlmModelName: agent.resolvedLlmModelName ?? null,
            teams: agent.teams.map((team) => ({
              id: team.id,
              name: team.name,
            })),
            labels: agent.labels.map((label) => ({
              key: label.key,
              value: label.value,
            })),
            tools: agent.tools
              .filter(
                (tool) =>
                  hasKnowledgeSources ||
                  tool.name !== queryKnowledgeSourcesToolName,
              )
              .map((tool) => ({
                name: tool.name,
                description: tool.description,
              })),
            knowledgeSources: [
              ...agent.knowledgeBaseIds
                .map((knowledgeBaseId) => {
                  const knowledgeBase = kbMap.get(knowledgeBaseId);
                  if (!knowledgeBase) return null;
                  return {
                    name: knowledgeBase.name,
                    description: knowledgeBase.description,
                    type: "knowledge_base" as const,
                  };
                })
                .filter(
                  (
                    knowledgeBase,
                  ): knowledgeBase is {
                    name: string;
                    description: string | null;
                    type: "knowledge_base";
                  } => knowledgeBase !== null,
                ),
              ...agent.connectorIds
                .map((connectorId) => {
                  const connector = connectorMap.get(connectorId);
                  if (!connector) return null;
                  return {
                    name: connector.name,
                    description: connector.description,
                    type: "knowledge_connector" as const,
                  };
                })
                .filter(
                  (
                    connector,
                  ): connector is {
                    name: string;
                    description: string | null;
                    type: "knowledge_connector";
                  } => connector !== null,
                ),
            ],
          };
        });

        // A model reads an agent's tool list as tools it can call, and then
        // calls names its own gateway or agent does not have.
        const hint = `Each agent's tools are the ones that agent uses in its own runs, not tools you can call. Call only tools in your own tool list or returned by ${archestraMcpBranding.getToolName(TOOL_SEARCH_TOOLS_SHORT_NAME)}.`;
        const output = { total: results.pagination.total, hint, agents };
        return structuredSuccessResult(output, JSON.stringify(output, null, 2));
      } catch (error) {
        return catchError(error, "listing agents");
      }
    },
  }),
  defineArchestraTool({
    shortName: TOOL_DELETE_AGENT_SHORT_NAME,
    title: "Delete Agent",
    description:
      "Delete an agent or MCP gateway. It moves to the trash, where it can be restored; members and projects that chose it as their default are unpinned. Built-in agents and personal MCP gateways cannot be deleted. Requires delete access to it.",
    schema: z.object({ id: z.string().uuid() }).strict(),
    async handler({ args, context }) {
      const caller = toolCaller(context);
      if (!caller) return errorResult(NO_CALLER_MESSAGE);
      return callService("deleting the agent", async () => {
        await deleteAgent({ id: args.id, ...caller });
        return structuredSuccessResult({ success: true, id: args.id });
      });
    },
  }),
  defineArchestraTool({
    shortName: TOOL_EDIT_AGENT_SHORT_NAME,
    title: "Edit Agent",
    description: `Edit an existing agent. All fields are optional except id. Only provided fields are updated. Tool assignments and sub-agent delegations are additive. Respects the calling user's access level. toolAssignments and subAgentIds take resource UUIDs — resolve names first with ${TOOL_GET_MCP_SERVER_TOOLS_SHORT_NAME} / ${TOOL_LIST_AGENTS_SHORT_NAME} / ${TOOL_GET_AGENT_SHORT_NAME}.`,
    schema: EditAgentToolArgsSchema,
    async handler({ args, context }) {
      return handleEditResource({
        args,
        context,
        expectedType: "agent",
      });
    },
  }),
  defineArchestraTool({
    shortName: TOOL_GET_AGENT_SKILL_POLICY_SHORT_NAME,
    title: "Get Agent Skill Policy",
    description:
      "Read an internal agent's skill allowlist, exclusions and current revision. Requires permission to read both the agent and skills. Use the revision with patch_agent_skill_policy.",
    schema: z
      .object({
        id: UuidIdSchema.describe("The ID of the internal agent."),
      })
      .strict(),
    outputSchema: AgentActivationSkillPolicyResponseSchema,
    async handler({ args, context }) {
      try {
        const principal = await requireSkillPolicyAccess(
          args.id,
          context,
          "read",
        );
        const policy = await agentActivationSkillPolicyService.getPolicy({
          agentId: args.id,
          ...principal,
        });
        return structuredSuccessResult(policy);
      } catch (error) {
        if (error instanceof ApiError) return errorResult(error.message);
        return catchError(error, "reading agent skill policy");
      }
    },
  }),
  defineArchestraTool({
    shortName: TOOL_PATCH_AGENT_SKILL_POLICY_SHORT_NAME,
    title: "Patch Agent Skill Policy",
    description:
      "Change an internal agent's skill activation mode, allowlist or exclusions using its current expectedRevision from get_agent_skill_policy. Requires permission to update the agent and read skills; only skills the caller can access may be added. Other agent settings are unchanged.",
    schema: z
      .object({
        id: UuidIdSchema.describe("The ID of the internal agent."),
        patch: PatchAgentActivationSkillPolicySchema.describe(
          "The policy changes, guarded by the revision returned by get_agent_skill_policy.",
        ),
      })
      .strict(),
    outputSchema: AgentActivationSkillPolicyResponseSchema,
    async handler({ args, context }) {
      try {
        const principal = await requireSkillPolicyAccess(
          args.id,
          context,
          "update",
        );
        const result = await agentActivationSkillPolicyService.patchPolicy({
          agentId: args.id,
          ...principal,
          patch: args.patch,
        });
        return structuredSuccessResult(result.policy);
      } catch (error) {
        if (error instanceof ApiError) return errorResult(error.message);
        return catchError(error, "updating agent skill policy");
      }
    },
  }),
  defineArchestraTool({
    shortName: TOOL_LIST_LLM_MODELS_SHORT_NAME,
    title: "List LLM Models",
    description: `List the provider API keys the caller can use and the models linked to each. Pass a key's id as llmApiKeyId and one of its models' id as modelId to ${TOOL_CREATE_AGENT_SHORT_NAME} or ${TOOL_EDIT_AGENT_SHORT_NAME}.`,
    schema: ListLlmModelsToolArgsSchema,
    outputSchema: ListLlmModelsOutputSchema,
    async handler({ args, context }) {
      try {
        if (!context.userId || !context.organizationId) {
          return errorResult("user/organization context not available.");
        }
        const apiKeys = await LlmProviderApiKeyModel.getAvailableKeysForUser(
          context.organizationId,
          context.userId,
          await TeamModel.getUserTeamIds(context.userId),
          args.provider,
        );
        const apiKeyIds = apiKeys.map((key) => key.id);
        const [modelIdsByKey, models] = await Promise.all([
          LlmProviderApiKeyModelLinkModel.getModelsForApiKeys(apiKeyIds),
          LlmProviderApiKeyModelLinkModel.getModelsForApiKeyIds(apiKeyIds),
        ]);
        const modelsById = new Map(
          models.map(({ model }) => [model.id, model]),
        );
        const query = args.query?.toLowerCase();
        const result = {
          apiKeys: apiKeys.map((key) => {
            const linked = (modelIdsByKey.get(key.id) ?? [])
              .map((id) => modelsById.get(id))
              .filter((model) => model !== undefined)
              .filter(
                (model) =>
                  !query || model.modelId.toLowerCase().includes(query),
              )
              .sort((a, b) => a.modelId.localeCompare(b.modelId));
            return {
              id: key.id,
              name: key.name,
              provider: key.provider,
              models: linked
                .slice(0, MAX_MODELS_PER_KEY)
                .map((model) => ({ id: model.id, name: model.modelId })),
              omittedModelCount: Math.max(
                0,
                linked.length - MAX_MODELS_PER_KEY,
              ),
            };
          }),
        };
        return structuredSuccessResult(result, JSON.stringify(result, null, 2));
      } catch (error) {
        return catchError(error, "listing LLM models");
      }
    },
  }),
] as const);

export const toolEntries = registry.toolEntries;

// === Exports ===

export const tools = registry.tools;

async function requireSkillPolicyAccess(
  id: string,
  context: ArchestraContext,
  action: "read" | "update",
) {
  if (!context.userId || !context.organizationId) {
    throw new ApiError(401, "user/organization context not available");
  }
  const checker = await getAgentTypePermissionChecker({
    userId: context.userId,
    organizationId: context.organizationId,
  });
  const agent = await AgentModel.findById(
    id,
    context.userId,
    checker.isAdmin("agent"),
  );
  if (
    !agent ||
    agent.organizationId !== context.organizationId ||
    agent.agentType !== "agent"
  ) {
    throw new ApiError(404, "Agent not found");
  }
  checker.require("agent", { action, scope: id });
  if (action === "update") {
    requireAgentModifyPermission({
      agentId: id,
      action,
      checker,
      agentType: "agent",
    });
    await assertNotManaged({
      organizationId: context.organizationId,
      kind: "agent",
      ids: [id],
    });
  }
  const skills = await getSkillPermissionChecker({
    userId: context.userId,
    organizationId: context.organizationId,
  });
  if (!skills.canRead)
    throw new ApiError(403, "Permission to read skills is required");
  return { userId: context.userId, organizationId: context.organizationId };
}
