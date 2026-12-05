import {
  AGENT_OPTIONS_MAX_IDS,
  AGENT_OPTIONS_MAX_PAGE_SIZE,
  type AgentType,
  CursorQuerySchema,
  createCursorPaginatedResponseSchema,
  createPaginatedResponseSchema,
  DEFAULT_APP_NAME,
  type EnvironmentDeployKind,
  getResourceForAgentType,
  isModelSelectionComplete,
  PaginationQuerySchema,
  parseLabelsParam,
  ResourceAccessQuerySchema,
  ResourceOwnerQuerySchema,
  ResourceSharedWithQuerySchema,
  RouteId,
  resolveMcpClientServerName,
  TOOL_LOAD_SKILL_SHORT_NAME,
} from "@archestra/shared";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { slackAppFactory } from "@/agents/chatops/slack-app-factory";
import { archestraMcpBranding } from "@/archestra-mcp-server/branding";
import { isArchestraToolAvailableToAgent } from "@/archestra-mcp-server/dynamic-tools";
import { removeAttestationTokens } from "@/archestra-mcp-server/tool-attestation";
import {
  getAgentTypeListPermissionChecker,
  getAgentTypePermissionChecker,
  hasAnyAgentTypeReadPermission,
  isGlobalAdmin,
  requireAgentModifyPermission,
} from "@/auth";
// Imported from the module rather than the `@/auth` barrel on purpose: route
// tests mock `@/auth` wholesale to open up permissions, and these are
// validation rules (team existence, org ownership, the ≥1-team invariant) that
// must keep running in those tests rather than silently becoming no-ops.
import type {
  AgentTypeListPermissionChecker,
  AgentTypePermissionChecker,
} from "@/auth/agent-type-permissions";
import { getSkillPermissionChecker } from "@/auth/skill-permissions";
import { createPaginatedResult } from "@/database/utils/pagination";
import { knowledgeSourceAccessControlService } from "@/knowledge-base";
import {
  AgentLabelModel,
  AgentModel,
  AgentPinModel,
  AgentTeamModel,
  AgentVersionModel,
  KnowledgeBaseConnectorModel,
  KnowledgeBaseModel,
  LlmProviderApiKeyModel,
  MemberModel,
  OrganizationModel,
  ProjectModel,
} from "@/models";
import AgentSuggestedPromptModel from "@/models/agent-suggested-prompt";
import { resourceAccessSelection } from "@/models/resource-permission-subject";
import { initializeObservabilityMetrics } from "@/observability";
import { buildAgentMcpToolList } from "@/routes/mcp-gateway/utils";
import { listPolicyIndependentAvailableAgentSkills } from "@/services/agent-activation-skill-candidates";
import { agentActivationSkillPolicyService } from "@/services/agent-activation-skill-policy";
import {
  getPaginatedAgentActivationSkills,
  projectPolicyIndependentAvailableAgentSkills,
} from "@/services/agent-activation-skills";
import { getAgentCredentialReadiness } from "@/services/agent-credential-readiness";
import { serializeAgentForExport } from "@/services/agent-export";
import { importAgentFromPayload } from "@/services/agent-import";
import { agentKnowledgeSourceExclusionsService } from "@/services/agent-knowledge-source-exclusions";
import { populateAgentListActivationSkillCounts } from "@/services/agent-list";
import { transferAgentOwnership } from "@/services/agent-ownership";
import {
  agentPairToCheck,
  assertAgentRuntimeModelCompatibility,
  assertCanBindRuntimeCredentials,
  assertCanEmailOrganizationCredentials,
  canStoreAgentModelSelection,
  requireAgentRuntimePermission,
} from "@/services/agent-runtime/agent-config-validation";
import { populateAgentListSubscriptionAccounts } from "@/services/agent-runtime/agent-list-account";
import {
  agentCopyAccountLock,
  assertAccountLockWrite,
  runtimeConnectionFor,
  withStoredAccountLock,
} from "@/services/agent-runtime/agent-runtime-access";
import { applyAgentRuntimeLock } from "@/services/agent-runtime/agent-runtime-lock";
import { agentSkillAssignmentService } from "@/services/agent-skill-assignment";
import { agentSubagentExclusionsService } from "@/services/agent-subagent-exclusions";
import { agentToolExclusionsService } from "@/services/agent-tool-exclusions";
import { restoreAgentVersion } from "@/services/agent-version-restore";
import { findVisibleChatAgent } from "@/services/chat-agent-visibility";
import { getObservedClaudeCodeToolTokenCount } from "@/services/claude-code-tool-token-count";
import { getDocsSuggestedPrompts } from "@/services/docs-mcp-servers";
import {
  assertCanAssignEnvironment,
  resolveDefaultEnvironmentForNewResource,
} from "@/services/environments/environment";
import { estimateMcpToolTokens } from "@/services/mcp-tool-token-estimate";
import { ResourcePermissions } from "@/services/resource-permissions";
import {
  type Agent,
  type AgentAccessContext,
  AgentActivationSkillPolicyResponseSchema,
  AgentCredentialReadinessSchema,
  AgentExportPayloadSchema,
  AgentKnowledgeSourceExclusionsSchema,
  AgentListItemSchema,
  AgentOptionFiltersSchema,
  AgentOptionSchema,
  type AgentScope,
  AgentScopeFilterSchema,
  AgentSkillAssignmentsResponseSchema,
  AgentSkillAssignmentsSchema,
  AgentSkillExclusionsResponseSchema,
  AgentSkillExclusionsSchema,
  AgentSubagentExclusionsSchema,
  AgentToolExclusionsSchema,
  ApiError,
  BuiltInAgentConfigSchema,
  ChatAgentRosterSchema,
  CloneAgentBodySchema,
  CreateAgentBodySchema,
  constructResponseSchema,
  createSortingQuerySchema,
  DeleteObjectResponseSchema,
  ImportAgentResponseSchema,
  PaginatedAgentActivationSkillsResponseSchema,
  PatchAgentActivationSkillPolicySchema,
  RetiredSharingUpdateFieldSchema,
  SelectAgentSchema,
  SuggestedPromptInputSchema,
  ToolExposureModeSchema,
  UpdateAgentSchemaBase,
  UuidIdSchema,
} from "@/types";
import {
  AgentVersionMetadataSchema,
  RestoreAgentVersionBodySchema,
  SelectPublicAgentVersionSchema,
} from "@/types/agent-version";
import { isForeignKeyConstraintError } from "@/utils/db";
import { BulkDeleteBodySchema, BulkOutcomeSchema, runBulk } from "./bulk-route";

const agentRoutes: FastifyPluginAsyncZod = async (fastify) => {
  fastify.get(
    "/api/agents",
    {
      schema: {
        operationId: RouteId.GetAgents,
        description: "Get all agents with pagination, sorting, and filtering",
        tags: ["Agents"],
        querystring: z
          .object({
            name: z.string().optional().describe("Filter by agent name"),
            includeBuiltIn: z
              .preprocess(
                (val) => (typeof val === "string" ? val === "true" : val),
                z.boolean(),
              )
              .optional()
              .describe(
                "Include built-in agents, so ids assigned elsewhere still resolve. Only agent admins see them; ignored with `scope`.",
              ),
            view: z
              .enum(["chat"])
              .optional()
              .describe(
                "`chat` keeps the system chat assistant in the list for chat selection.",
              ),
            agentType: z
              .enum(["profile", "mcp_gateway", "agent"])
              .optional()
              .describe(
                "Filter by agent type. 'profile' = external API gateway profiles, 'mcp_gateway' = MCP gateway, 'agent' = internal agents with prompts.",
              ),
            agentTypes: z
              .preprocess(
                (val) => (typeof val === "string" ? val.split(",") : val),
                z.array(z.enum(["profile", "mcp_gateway", "agent"])),
              )
              .optional()
              .describe(
                "Filter by multiple agent types (comma-separated). Takes precedence over agentType if both provided.",
              ),
            scope: AgentScopeFilterSchema.optional().describe(
              "Filter by scope: personal, team, org, or built_in.",
            ),
            teamIds: z
              .preprocess(
                (val) => (typeof val === "string" ? val.split(",") : val),
                z.array(z.string()),
              )
              .optional()
              .describe(
                "Filter by specific team IDs (comma-separated). Only used when scope=team.",
              ),
            authorIds: z
              .preprocess(
                (val) => (typeof val === "string" ? val.split(",") : val),
                z.array(z.string()),
              )
              .optional()
              .describe(
                "Filter by author user IDs (comma-separated). Admin-only, only used when scope=personal.",
              ),
            excludeAuthorIds: z
              .preprocess(
                (val) => (typeof val === "string" ? val.split(",") : val),
                z.array(z.string()),
              )
              .optional()
              .describe(
                "Exclude agents by author user IDs (comma-separated). Admin-only, only used when scope=personal.",
              ),
            ids: z
              .preprocess(
                (value) =>
                  typeof value === "string" ? value.split(",") : value,
                z.array(z.string().uuid()).max(20),
              )
              .optional()
              .describe(
                "Only these agents (comma-separated IDs), such as the viewer's automatic pins.",
              ),
            excludeIds: z
              .preprocess(
                (value) =>
                  typeof value === "string" ? value.split(",") : value,
                z.array(z.string().uuid()).max(20),
              )
              .optional()
              .describe(
                "Leave these agents out (comma-separated IDs), such as the ones the list already shows as automatic pins.",
              ),
            access: ResourceAccessQuerySchema,
            sharedWith: ResourceSharedWithQuerySchema,
            owner: ResourceOwnerQuerySchema,
            labels: z
              .string()
              .optional()
              .describe(
                "Filter by labels. Format: key1:val1|val2;key2:val3. AND across keys, OR within values.",
              ),
            excludeOtherPersonalAgents: z
              .preprocess(
                (val) => (typeof val === "string" ? val === "true" : val),
                z.boolean(),
              )
              .optional()
              .describe(
                "Hide personal agents owned by other users. Admin-only; no-op for non-admins.",
              ),
            status: z
              .enum(["active", "deleted"])
              .optional()
              .describe(
                "Filter by lifecycle status. Deleted rows require delete permission.",
              ),
            includeActivationSkillsCount: z
              .preprocess(
                (val) => (typeof val === "string" ? val === "true" : val),
                z.boolean(),
              )
              .optional()
              .describe(
                "Include the caller-relative activation skill count used by internal-agent cards. Omitted when the caller lacks skill:read.",
              ),
            providerApiKeyId: z
              .union([z.string().uuid(), z.literal("organization-default")])
              .optional()
              .describe(
                "Filter by a configured provider key, or organization-default for agents with no pinned key or model.",
              ),
            pinned: z
              .preprocess(
                (value) =>
                  typeof value === "string" ? value === "true" : value,
                z.boolean(),
              )
              .optional()
              .describe(
                "Filter by the current user's pins. Pinned results are ordered by newest pin first; unpinned results keep the requested sort.",
              ),
            includeTools: z
              .preprocess(
                (val) => val !== "false" && val !== false,
                z.boolean(),
              )
              .optional()
              .describe(
                "Attach each agent's assigned tools. Defaults to true. The tools carry every name and description, so they are most of the response. Pass false when you need only the agents, `toolsCount`, or `subagentsCount`, which are always present. With false, `tools` is an empty array that means 'not requested', not 'none assigned'.",
              ),
            includeTotal: z
              .preprocess(
                (val) => val !== "false" && val !== false,
                z.boolean(),
              )
              .optional()
              .describe(
                "Count every matching agent for `pagination.total`. Defaults to true. Pass false from lists that never show a total, such as pinned rows. With false, the count is skipped and `hasNext` stays exact. `total` is then a lower bound: the agents up to this page, plus one when more follow.",
              ),
          })
          .merge(PaginationQuerySchema)
          .merge(
            createSortingQuerySchema([
              "name",
              "createdAt",
              "toolsCount",
              "subagentsCount",
              "knowledgeSourcesCount",
              "team",
              "lastUsedAt",
            ] as const),
          ),
        response: constructResponseSchema(
          createPaginatedResponseSchema(AgentListItemSchema),
        ),
      },
    },
    async (
      {
        query: {
          name,
          includeBuiltIn,
          view,
          agentType,
          agentTypes,
          scope,
          teamIds,
          authorIds,
          excludeAuthorIds,
          ids,
          excludeIds,
          access,
          sharedWith,
          owner,
          labels,
          excludeOtherPersonalAgents,
          status,
          includeActivationSkillsCount,
          providerApiKeyId,
          pinned,
          includeTools,
          includeTotal,
          limit,
          offset,
          sortBy,
          sortDirection,
        },
        user,
        organizationId,
      },
      reply,
    ) => {
      // Determine the effective type filter
      const effectiveTypes =
        agentTypes || (agentType ? [agentType] : undefined);

      // A list asks about whole agent types only, so it does not read the
      // grants of every agent shared with the caller.
      const checker = await getAgentTypeListPermissionChecker({
        userId: user.id,
        organizationId,
        // The deleted view asks for delete, every view for read.
        actions: status === "deleted" ? ["read", "delete"] : ["read"],
      });

      const permittedTypes = getPermittedAgentTypesForList({
        checker,
        effectiveTypes,
        status,
      });

      // Check admin for the specific type(s) being queried, or any type if unfiltered
      const isAdmin = effectiveTypes
        ? effectiveTypes.length === 1
          ? checker.isAdmin(effectiveTypes[0])
          : checker.hasAnyAdminPermission()
        : checker.hasAnyAdminPermission();

      const result = await AgentModel.findAllPaginated(
        { limit, offset },
        { sortBy, sortDirection },
        {
          authorization: {
            organizationId,
            baseReadTypes: checker.getAgentTypesWithPermission("read"),
          },
          name,
          includeBuiltIn,
          view,
          // agentTypes takes precedence over agentType
          agentType: agentTypes || permittedTypes ? undefined : agentType,
          agentTypes: permittedTypes ?? agentTypes,
          scope,
          teamIds,
          // authorIds and excludeAuthorIds are admin-only
          authorIds: isAdmin ? authorIds : undefined,
          excludeAuthorIds: isAdmin ? excludeAuthorIds : undefined,
          ids,
          excludeIds,
          excludeOtherPersonalAgents: isAdmin
            ? excludeOtherPersonalAgents
            : undefined,
          access: resourceAccessSelection({ access, sharedWith, owner }),
          labels: parseLabelsParam(labels),
          status,
          providerApiKeyId,
          pinned,
          includeTools,
          includeTotal,
        },
        user.id,
        isAdmin,
      );
      if (includeActivationSkillsCount) {
        await populateAgentListActivationSkillCounts({
          agents: result.data,
          organizationId,
          userId: user.id,
        });
      }
      await populateAgentListSubscriptionAccounts({
        agents: result.data,
        organizationId,
      });
      return reply.send(result);
    },
  );

  fastify.put(
    "/api/agents/:id/pin",
    {
      schema: {
        operationId: RouteId.PinAgent,
        description:
          "Pin an agent for the current user. Personal — does not affect other members. Any user who can read the agent may pin it.",
        tags: ["Agents"],
        params: z.object({ id: UuidIdSchema }),
        response: constructResponseSchema(z.object({ ok: z.literal(true) })),
      },
    },
    async ({ params: { id }, user, organizationId }, reply) => {
      await requireReadableAgent({ id, userId: user.id, organizationId });
      await AgentPinModel.pin({ userId: user.id, agentId: id });
      return reply.send({ ok: true as const });
    },
  );

  fastify.delete(
    "/api/agents/:id/pin",
    {
      schema: {
        operationId: RouteId.UnpinAgent,
        description:
          "Remove the current user's pin on an agent. Idempotent and intentionally has no visibility check so stale pins can still be cleared.",
        tags: ["Agents"],
        params: z.object({ id: UuidIdSchema }),
        response: constructResponseSchema(z.object({ ok: z.literal(true) })),
      },
    },
    async ({ params: { id }, user }, reply) => {
      await AgentPinModel.unpin({ userId: user.id, agentId: id });
      return reply.send({ ok: true as const });
    },
  );
  fastify.get(
    "/api/agents/chat-roster",
    {
      schema: {
        operationId: RouteId.GetChatAgentRoster,
        description:
          "Get authorized chat agent identities and model references. With `bootstrap`, the starting roster plus the caller's and the organization's default agents the caller can use.",
        tags: ["Agents"],
        querystring: z.object({
          bootstrap: z
            .preprocess(
              (value) => value === "true" || value === true,
              z.boolean(),
            )
            .optional(),
          ids: z
            .preprocess(
              (value) =>
                typeof value === "string"
                  ? value.split(",").filter(Boolean)
                  : value,
              z.array(z.uuid()).max(100),
            )
            .optional(),
        }),
        response: constructResponseSchema(z.array(ChatAgentRosterSchema)),
      },
    },
    async ({ query, user, organizationId }, reply) => {
      if (!query.bootstrap || query.ids !== undefined) {
        return reply.send(
          await AgentModel.findChatRoster(
            await getPermittedAgentRosterOptions({
              query: CHAT_ROSTER_QUERY,
              userId: user.id,
              organizationId,
              ids: query.ids,
            }),
          ),
        );
      }
      return reply.send(
        await getChatRosterBootstrap({ userId: user.id, organizationId }),
      );
    },
  );

  fastify.get(
    "/api/agents/chat-roster/page",
    {
      schema: {
        operationId: RouteId.GetChatAgentRosterPage,
        description:
          "Fetch bounded authorized chat choices with literal name or description search.",
        tags: ["Agents"],
        querystring: CursorQuerySchema.extend({
          search: z.string().max(512).optional(),
          sortBy: z.enum(["createdAt", "name", "chat"]).optional(),
        }),
        response: constructResponseSchema(
          createCursorPaginatedResponseSchema(ChatAgentRosterSchema),
        ),
      },
    },
    async ({ query, user, organizationId }, reply) => {
      const params = await getPermittedAgentRosterOptions({
        query: {
          agentType: "agent",
          excludeBuiltIn: true,
          includeTools: false,
          view: "chat",
        },
        userId: user.id,
        organizationId,
      });
      return reply.send(
        await AgentModel.findChatRosterPage({
          ...params,
          filters: query,
          pagination: query,
        }),
      );
    },
  );

  fastify.get(
    "/api/agents/options",
    {
      schema: {
        operationId: RouteId.GetAgentOptions,
        description:
          "List authorized agent options one page at a time. Filter by up to 200 IDs; pages hold up to 1,000 items.",
        tags: ["Agents"],
        querystring: AgentOptionsListQuerySchema,
        response: constructResponseSchema(
          createCursorPaginatedResponseSchema(AgentOptionSchema),
        ),
      },
    },
    async ({ query, user, organizationId }, reply) => {
      const params = await getPermittedAgentRosterOptions({
        query,
        userId: user.id,
        organizationId,
        optionsView: true,
        ids: query.ids,
      });
      return reply.send(
        await AgentModel.findOptionsPage({
          ...params,
          // This route takes no search or picker filters, unlike /options/page;
          // pages use the default newest-first order.
          filters: {},
          pagination: query,
        }),
      );
    },
  );

  fastify.get(
    "/api/agents/options/page",
    {
      schema: {
        operationId: RouteId.GetAgentOptionsPage,
        description:
          "Fetch a bounded authorized agent selector page with server-side search and eligibility filters.",
        tags: ["Agents"],
        querystring: AgentOptionsQuerySchema.merge(
          AgentOptionFiltersSchema,
        ).merge(CursorQuerySchema),
        response: constructResponseSchema(
          createCursorPaginatedResponseSchema(AgentOptionSchema),
        ),
      },
    },
    async ({ query, user, organizationId }, reply) => {
      const params = await getPermittedAgentRosterOptions({
        query,
        userId: user.id,
        organizationId,
        optionsView: true,
        ids: query.ids,
      });
      return reply.send(
        await AgentModel.findOptionsPage({
          ...params,
          filters: query,
          pagination: query,
        }),
      );
    },
  );
  fastify.get(
    "/api/agents/options/ids",
    {
      schema: {
        operationId: RouteId.GetAgentOptionIds,
        description:
          "Fetch complete authorized selector IDs for an explicit select-all action without presentation metadata.",
        tags: ["Agents"],
        querystring: AgentOptionsQuerySchema.merge(AgentOptionFiltersSchema),
        response: constructResponseSchema(z.array(z.uuid())),
      },
    },
    async ({ query, user, organizationId }, reply) => {
      const params = await getPermittedAgentRosterOptions({
        query,
        userId: user.id,
        organizationId,
        optionsView: true,
        ids: query.ids,
      });
      return reply.send(
        await AgentModel.findOptionIds({ ...params, filters: query }),
      );
    },
  );

  fastify.get(
    "/api/agents/credential-readiness",
    {
      schema: {
        operationId: RouteId.GetAgentCredentialReadiness,
        description:
          "For each internal agent that enforces a missing-credential behavior, the MCP servers the calling user has no usable connection to",
        tags: ["Agents"],
        querystring: z.object({
          ids: z
            .preprocess(
              (value) =>
                typeof value === "string"
                  ? value.split(",").filter(Boolean)
                  : value,
              z.array(z.uuid()).max(200),
            )
            .optional(),
        }),
        response: constructResponseSchema(
          z.array(AgentCredentialReadinessSchema),
        ),
      },
    },
    async ({ query, user, organizationId }, reply) => {
      return reply.send(
        await getAgentCredentialReadinessForUser({
          ids: query.ids,
          userId: user.id,
          organizationId,
        }),
      );
    },
  );

  fastify.get(
    "/api/mcp-gateways/default",
    {
      schema: {
        operationId: RouteId.GetDefaultMcpGateway,
        description:
          "Get the caller's personal MCP Gateway, creating it on first use.",
        tags: ["MCP Gateway"],
        querystring: z.object({
          includeTools: z
            .preprocess((val) => val !== "false" && val !== false, z.boolean())
            .optional()
            .describe(
              "Attach the gateway's assigned tools. Defaults to true. The tools carry every name and description, so they are most of the response. Pass false when you need only the gateway, `toolsCount`, or `subagentsCount`, which are always present. With false, `tools` is an empty array that means 'not requested', not 'none assigned', and `sandboxAvailable` is absent.",
            ),
        }),
        response: constructResponseSchema(
          AgentListItemSchema.omit({ pinnedAt: true }),
        ),
      },
    },
    async ({ query, user, organizationId }, reply) => {
      const gateway = await AgentModel.ensurePersonalMcpGateway({
        userId: user.id,
        organizationId,
        includeTools: query.includeTools,
      });
      return reply.send(gateway);
    },
  );

  fastify.post(
    "/api/agents/import",
    {
      // Limit import payloads to 1 MiB — agent configs are small JSON files;
      // rejecting oversized payloads protects against accidental or malicious abuse.
      bodyLimit: 1 * 1024 * 1024,
      schema: {
        operationId: RouteId.ImportAgent,
        description:
          "Import an agent from a portable JSON payload. Creates a new agent with all resolvable associations and returns soft warnings for any references that could not be found.",
        tags: ["Agents"],
        body: AgentExportPayloadSchema,
        response: constructResponseSchema(ImportAgentResponseSchema),
      },
    },
    async ({ body, user, organizationId }, reply) => {
      // Only agent type is supported for import
      if (body.agent.agentType !== "agent") {
        throw new ApiError(
          400,
          "Only internal agents can be imported. MCP gateways and LLM proxies are not supported.",
        );
      }

      // Check create permission for agent type
      const checker = await getAgentTypePermissionChecker({
        userId: user.id,
        organizationId,
      });
      checker.require("agent", "create");

      const result = await importAgentFromPayload(
        body,
        user.id,
        organizationId,
      );

      return reply.send(result);
    },
  );

  fastify.post(
    "/api/agents",
    {
      schema: {
        operationId: RouteId.CreateAgent,
        description: "Create a new agent",
        tags: ["Agents"],
        body: CreateAgentBodySchema,
        response: constructResponseSchema(SelectAgentSchema),
      },
    },
    async ({ body: requestBody, user, organizationId }, reply) => {
      const { initialGrants, ...body } = requestBody;
      const resourceId = crypto.randomUUID();
      // Check create permission for the specific agent type
      const agentType = body.agentType ?? "mcp_gateway";
      if (agentType === "llm_proxy") {
        throw new ApiError(400, LLM_PROXY_MANAGED_MESSAGE);
      }
      if (body.activationSkillPolicy) {
        if (agentType !== "agent") {
          throw new ApiError(
            400,
            "Activation skill policies are available only for internal agents.",
          );
        }
        const skillChecker = await getSkillPermissionChecker({
          userId: user.id,
          organizationId,
        });
        if (!skillChecker.canRead) {
          throw new ApiError(403, "Skill read permission is required");
        }
      }

      // Single DB query for all permission checks on this agent type
      const checker = await getAgentTypePermissionChecker({
        userId: user.id,
        organizationId,
      });
      checker.require(agentType, "create");
      if (
        body.organizationId !== undefined &&
        body.organizationId !== organizationId
      ) {
        throw new ApiError(
          403,
          "Cannot create an agent in another organization",
        );
      }
      if (body.runtime !== undefined) {
        body.runtime = await applyAgentRuntimeLock({
          organizationId,
          userId: user.id,
          runtime: withStoredAccountLock({
            runtime: body.runtime,
            previous: null,
          }),
        });
      }
      await requireAgentRuntimePermission({
        agentType,
        runtime: body.runtime,
        isAdmin: checker.isAdmin(agentType),
        userId: user.id,
        organizationId,
      });
      await assertCanBindRuntimeCredentials({
        organizationId,
        userId: user.id,
        previous: null,
        next: body.runtime,
      });
      await assertCanEmailOrganizationCredentials({
        organizationId,
        userId: user.id,
        previous: null,
        change: body,
      });

      // Validate knowledgeBaseIds if provided
      if (body.knowledgeBaseIds && body.knowledgeBaseIds.length > 0) {
        const knowledgeSourceAccess =
          await knowledgeSourceAccessControlService.buildAccessControlContext({
            userId: user.id,
            organizationId,
          });
        for (const kbId of body.knowledgeBaseIds) {
          await validateKnowledgeBaseAccess({
            kbId,
            organizationId,
            access: knowledgeSourceAccess,
          });
        }
      }

      // Validate connectorIds if provided
      if (body.connectorIds && body.connectorIds.length > 0) {
        const knowledgeSourceAccess =
          await knowledgeSourceAccessControlService.buildAccessControlContext({
            userId: user.id,
            organizationId,
          });
        for (const connectorId of body.connectorIds) {
          await validateConnectorAccess({
            connectorId,
            organizationId,
            access: knowledgeSourceAccess,
          });
        }
      }

      const runtimeConnection = await runtimeConnectionFor({
        organizationId,
        runtime: body.runtime ?? null,
      });
      await assertAccountLockWrite({
        organizationId,
        userId: user.id,
        previous: null,
        runtime: body.runtime ?? null,
        account: body,
      });
      // A model and its API key are a pair: persist both or neither. An
      // Agent Runtime agent may store its API key alone, which leaves the
      // model to each person; on a runtime that fixes its agents'
      // connection, a model alone runs on it.
      if (
        !canStoreAgentModelSelection({
          modelId: body.modelId,
          llmApiKeyId: body.llmApiKeyId,
          runtime: body.runtime,
          runtimeConnection,
        })
      ) {
        throw new ApiError(
          400,
          "An agent's model and API key must be set together",
        );
      }
      await assertAgentRuntimeModelCompatibility({
        runtime: body.runtime,
        agent: {
          llmApiKeyId: body.llmApiKeyId ?? null,
          modelId: body.modelId ?? null,
        },
        organizationId,
        userId: user.id,
        selectsModel: true,
        runtimeConnection,
      });

      const environmentId = await resolveNewAgentEnvironmentId({
        userId: user.id,
        organizationId,
        agentType,
        requested: body.environmentId,
      });
      // Always assert on create: a null environment still lands on the org
      // default, which may itself be restricted (mirrors the MCP-catalog path).
      await assertCanAssignEnvironment({
        userId: user.id,
        organizationId,
        environmentId,
        resource: environmentDeployKindFor(agentType),
      });
      if (body.activationSkillPolicy) {
        await agentActivationSkillPolicyService.validatePolicyForDraft({
          organizationId,
          userId: user.id,
          environmentId,
          policy: body.activationSkillPolicy,
        });
      }

      // `builtInAgentConfig` is server-owned: only the seeder sets it, and it
      // environment exception), so a client-supplied value is dropped here.
      if (initialGrants !== undefined) {
        // SPDX-SnippetBegin
        // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
        // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
        await ResourcePermissions.validateInitialGrants({
          organizationId,
          userId: user.id,
          resource: agentType === "mcp_gateway" ? "mcpGateway" : "agent",
          grants: initialGrants,
          target: {
            id: resourceId,
            name: body.name,
            authorId: user.id,
          },
        });
        // SPDX-SnippetEnd
      }
      const createData = {
        ...body,
        id: resourceId,
        organizationId,
        environmentId,
        builtInAgentConfig: null,
        // The retired visibility column is NOT NULL; nothing reads it.
        scope: "personal" as const,
      };
      const agent = await AgentModel.create(createData, user.id, {
        deferInitialVersionFork: body.activationSkillPolicy !== undefined,
        initialPermissionGrants: initialGrants ?? [],
      });
      if (body.activationSkillPolicy) {
        try {
          await agentActivationSkillPolicyService.initializePolicy({
            agentId: agent.id,
            organizationId,
            userId: user.id,
            policy: body.activationSkillPolicy,
          });
        } catch (error) {
          // Policy initialization is the last fallible step after row creation.
          // Clean up the not-yet-returned staged agent on any failure rather
          // than leaving an orphan in the list.
          await AgentModel.hardDelete(agent.id);
          throw error;
        }
        agent.activationSkillMode = body.activationSkillPolicy.mode;
        agent.activationSkillPolicyRevision = 1;
        const fork = await AgentVersionModel.forkIfChangedBestEffort(agent.id);
        if (fork) agent.latestVersion = fork.version;
      }
      // We need to re-init metrics with the new label keys in case label keys changed.
      // Otherwise the newly added labels will not make it to metrics. The labels with new keys, that is.
      await initializeObservabilityMetrics();

      return reply.send(agent);
    },
  );

  fastify.get(
    "/api/agents/:id",
    {
      schema: {
        operationId: RouteId.GetAgent,
        description: "Get agent by ID",
        tags: ["Agents"],
        params: z.object({
          id: UuidIdSchema,
        }),
        response: constructResponseSchema(SelectAgentSchema),
      },
    },
    async ({ params: { id }, user, organizationId }, reply) => {
      const agent = await requireReadableAgent({
        id,
        userId: user.id,
        organizationId,
      });
      return reply.send(agent);
    },
  );

  fastify.get(
    "/api/agents/:id/default-suggested-prompts",
    {
      schema: {
        operationId: RouteId.GetAgentDefaultSuggestedPrompts,
        description:
          "Suggested prompts the platform offers for an agent that has none " +
          "of its own. They are not stored on the agent.",
        tags: ["Agents"],
        params: z.object({ id: UuidIdSchema }),
        response: constructResponseSchema(z.array(SuggestedPromptInputSchema)),
      },
    },
    async ({ params: { id }, user, organizationId }, reply) => {
      return reply.send(
        await getAgentDefaultSuggestedPrompts({
          id,
          userId: user.id,
          organizationId,
        }),
      );
    },
  );

  fastify.get(
    "/api/agents/:id/versions",
    {
      schema: {
        operationId: RouteId.GetAgentVersions,
        description:
          "List an agent's config version history, newest first, as " +
          "metadata only (no snapshot). Retention keeps the last 100 " +
          "versions, so the oldest listed version may be greater than 1.",
        tags: ["Agents"],
        params: z.object({ id: UuidIdSchema }),
        querystring: PaginationQuerySchema,
        response: constructResponseSchema(
          createPaginatedResponseSchema(AgentVersionMetadataSchema),
        ),
      },
    },
    async ({ params: { id }, query, user, organizationId }, reply) => {
      await requireReadableAgent({ id, userId: user.id, organizationId });
      const result = await AgentVersionModel.listForAgent({
        agentId: id,
        organizationId,
        pagination: query,
      });
      return reply.send({
        ...result,
        data: result.data.map((version) => ({
          ...version,
          contentHash: AgentVersionModel.computePublicContentHash(
            version.contentHash,
          ),
        })),
      });
    },
  );

  fastify.get(
    "/api/agents/:id/versions/:version",
    {
      schema: {
        operationId: RouteId.GetAgentVersion,
        description:
          "Get one immutable agent config version (full snapshot; key " +
          "material is never captured). Versions dropped by retention are " +
          "404.",
        tags: ["Agents"],
        params: z.object({
          id: UuidIdSchema,
          // capped at int4 max so impossible versions 400 instead of
          // reaching Postgres as an out-of-range bind
          version: z.coerce.number().int().positive().max(2_147_483_647),
        }),
        response: constructResponseSchema(SelectPublicAgentVersionSchema),
      },
    },
    async ({ params: { id, version }, user, organizationId }, reply) => {
      await requireReadableAgent({ id, userId: user.id, organizationId });
      const row = await AgentVersionModel.findByAgentAndVersion({
        agentId: id,
        version,
        organizationId,
      });
      if (!row) {
        throw new ApiError(404, `Agent has no version ${version}`);
      }
      const { activationSkillRules, ...publicSnapshot } = row.snapshot;
      const snapshot = {
        ...publicSnapshot,
        activationSkillRuleCounts: {
          allowed: activationSkillRules.filter(
            (rule) => rule.disposition === "allow",
          ).length,
          excluded: activationSkillRules.filter(
            (rule) => rule.disposition === "exclude",
          ).length,
        },
        activationSkillRuleDigest:
          AgentVersionModel.computeActivationSkillRuleDigest(
            activationSkillRules,
          ),
      };
      return reply.send({
        ...row,
        contentHash: AgentVersionModel.computePublicContentHash(
          row.contentHash,
        ),
        snapshot,
      });
    },
  );

  fastify.post(
    "/api/agents/:id/versions/:version/restore",
    {
      schema: {
        operationId: RouteId.RestoreAgentVersion,
        description:
          "Restore an agent's config to an earlier version by replaying its " +
          "snapshot forward as a new head version — history is never " +
          "rewritten. All-or-nothing: the restore is validated in full before " +
          "anything is written, and a version referencing something that no " +
          "longer exists or is out of the caller's reach (a deleted tool, key " +
          "or knowledge source) is rejected with 400 rather than partially " +
          "applied. Only differences from the agent's live config are written, " +
          "so restoring the current configuration is a no-op. Retrying is " +
          "safe: the source version is immutable, and the pre-restore config " +
          "is forked as a version before anything is written.",
        tags: ["Agents"],
        params: z.object({
          id: UuidIdSchema,
          // capped at int4 max so impossible versions 400 instead of
          // reaching Postgres as an out-of-range bind
          version: z.coerce.number().int().positive().max(2_147_483_647),
        }),
        // Nullish so a bare POST without a payload keeps working (an empty
        // body arrives as null)
        body: RestoreAgentVersionBodySchema.nullish(),
        response: constructResponseSchema(SelectAgentSchema),
      },
    },
    async ({ params: { id, version }, body, user, organizationId }, reply) => {
      // Fetch agent to determine its type for permission check
      const existingAgent = await AgentModel.findById(id, user.id, true);
      if (!existingAgent) {
        throw new ApiError(404, "Agent not found");
      }

      // Defense-in-depth: never allow cross-organization access, even for
      // admins. AgentModel.findById is not org-scoped.
      if (existingAgent.organizationId !== organizationId) {
        throw new ApiError(404, "Agent not found");
      }

      if (existingAgent.agentType === "llm_proxy") {
        throw new ApiError(400, LLM_PROXY_MANAGED_MESSAGE);
      }

      const checker = await getAgentTypePermissionChecker({
        userId: user.id,
        organizationId,
      });

      // Restoring is an update in permission terms
      // (return 404 to avoid leaking existence)
      try {
        checker.require(existingAgent.agentType, {
          action: "update",
          scope: existingAgent.id,
        });
      } catch {
        throw new ApiError(404, "Agent not found");
      }
      // Requires an update grant on this agent, like UpdateAgent does
      requireAgentModifyPermission({
        agentId: existingAgent.id,
        action: "update",
        checker,
        agentType: existingAgent.agentType,
      });

      // Built-in agents restrict which fields an update may touch; a snapshot
      // replay would bypass that allowlist.
      if (existingAgent.builtInAgentConfig) {
        throw new ApiError(403, "Built-in agents cannot be restored");
      }

      return reply.send(
        await restoreAgentVersion({
          agentId: id,
          version,
          baseVersion: body?.baseVersion,
          userId: user.id,
          organizationId,
        }),
      );
    },
  );

  fastify.post(
    "/api/agents/:id/clone",
    {
      schema: {
        operationId: RouteId.CloneAgent,
        description:
          "Clone an agent and its associations with explicit permission grants. The creator receives full access; source sharing is not copied.",
        tags: ["Agents"],
        params: z.object({
          id: UuidIdSchema,
        }),
        // Nullish so pre-existing clients that POST without a payload keep
        // working (an empty body arrives as null)
        body: CloneAgentBodySchema.nullish(),
        response: constructResponseSchema(SelectAgentSchema),
      },
    },
    async ({ params: { id }, body, user, organizationId }, reply) => {
      // Fetch agent first to determine its type for permission checks
      const sourceAgent = await AgentModel.findById(id, user.id, true);
      if (!sourceAgent) {
        throw new ApiError(404, "Agent not found");
      }

      // Prevent cross-organization cloning: the permission checker is scoped
      // to the caller's org, so an agent from a different org would bypass
      // those checks. Return 404 to avoid leaking existence.
      if (sourceAgent.organizationId !== organizationId) {
        throw new ApiError(404, "Agent not found");
      }

      // Disallow cloning built-in agents (Phase 1 policy)
      if (sourceAgent.builtInAgentConfig) {
        throw new ApiError(403, "Built-in agents cannot be cloned");
      }

      if (sourceAgent.agentType === "llm_proxy") {
        throw new ApiError(400, LLM_PROXY_MANAGED_MESSAGE);
      }

      // Single DB query for all permission checks on this agent type
      const checker = await getAgentTypePermissionChecker({
        userId: user.id,
        organizationId,
      });

      // Check read + create permission (return 404 to avoid leaking existence)
      try {
        checker.require(sourceAgent.agentType, {
          action: "read",
          scope: sourceAgent.id,
        });
        checker.require(sourceAgent.agentType, "create");
      } catch {
        throw new ApiError(404, "Agent not found");
      }

      // Requires an update grant on the source agent
      requireAgentModifyPermission({
        agentId: sourceAgent.id,
        action: "update",
        checker,
        agentType: sourceAgent.agentType,
      });

      const initialGrants = body?.initialGrants ?? [];
      // SPDX-SnippetBegin
      // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
      // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
      await ResourcePermissions.validateInitialGrants({
        organizationId,
        userId: user.id,
        resource:
          sourceAgent.agentType === "mcp_gateway" ? "mcpGateway" : "agent",
        grants: initialGrants,
        target: {
          ...sourceAgent,
          authorId: user.id,
        },
      });
      // SPDX-SnippetEnd

      // Validate knowledgeBaseIds if provided
      if ((sourceAgent.knowledgeBaseIds?.length ?? 0) > 0) {
        const knowledgeSourceAccess =
          await knowledgeSourceAccessControlService.buildAccessControlContext({
            userId: user.id,
            organizationId,
          });
        for (const kbId of sourceAgent.knowledgeBaseIds) {
          await validateKnowledgeBaseAccess({
            kbId,
            organizationId,
            access: knowledgeSourceAccess,
          });
        }
      }

      // Validate connectorIds if provided
      if ((sourceAgent.connectorIds?.length ?? 0) > 0) {
        const knowledgeSourceAccess =
          await knowledgeSourceAccessControlService.buildAccessControlContext({
            userId: user.id,
            organizationId,
          });
        for (const connectorId of sourceAgent.connectorIds) {
          await validateConnectorAccess({
            connectorId,
            organizationId,
            access: knowledgeSourceAccess,
          });
        }
      }

      // The copy starts without the source's account lock and key (the model
      // drops them), so copying needs no more than using the runtime. Its
      // lock follows what a new agent of the caller's on that runtime would
      // store.
      const accountLock = await agentCopyAccountLock({
        organizationId,
        runtime: sourceAgent.runtime,
      });
      await requireAgentRuntimePermission({
        agentType: sourceAgent.agentType,
        runtime: sourceAgent.runtime,
        isAdmin: checker.isAdmin(sourceAgent.agentType),
        userId: user.id,
        organizationId,
      });

      // The copy is the caller's own Agent, so the credentials it reads are
      // checked as if they had attached them.
      await assertCanBindRuntimeCredentials({
        organizationId,
        userId: user.id,
        previous: null,
        next: sourceAgent.runtime,
      });
      await assertCanEmailOrganizationCredentials({
        organizationId,
        userId: user.id,
        previous: null,
        change: sourceAgent,
      });

      // Delegate cloning logic to the model
      const clonedAgent = await AgentModel.cloneAgent({
        sourceId: sourceAgent.id,
        userId: user.id,
        scope: "personal",
        teams: [],
        initialGrants,
        accountLock,
      });

      return reply.send(clonedAgent);
    },
  );

  fastify.get(
    "/api/agents/:id/export",
    {
      schema: {
        operationId: RouteId.ExportAgent,
        description:
          "Export an agent configuration as a portable JSON payload for cross-instance transfer",
        tags: ["Agents"],
        params: z.object({
          id: UuidIdSchema,
        }),
        response: constructResponseSchema(AgentExportPayloadSchema),
      },
    },
    async ({ params: { id }, user, organizationId }, reply) => {
      // Fetch agent with admin=true first to check type, then enforce type-specific RBAC
      const agent = await AgentModel.findById(id, user.id, true);

      if (!agent) {
        throw new ApiError(404, "Agent not found");
      }

      // Defense-in-depth: never allow cross-organization exports, even for admins.
      // Permissions are scoped to the current organizationId.
      if (agent.organizationId !== organizationId) {
        throw new ApiError(404, "Agent not found");
      }

      // Only internal agents can be exported
      if (agent.agentType !== "agent") {
        throw new ApiError(
          400,
          "Only internal agents can be exported. MCP gateways and LLM proxies are not supported.",
        );
      }

      // Built-in agents cannot be exported
      if (agent.builtInAgentConfig) {
        throw new ApiError(
          400,
          "Built-in agents cannot be exported. They contain internal configuration that is not portable.",
        );
      }

      // Check read permission (return 404 to avoid leaking existence)
      const checker = await getAgentTypePermissionChecker({
        userId: user.id,
        organizationId,
      });

      try {
        checker.require(agent.agentType, { action: "read", scope: agent.id });
      } catch {
        throw new ApiError(404, "Agent not found");
      }

      // Non-admin: re-fetch with team filtering to enforce access control
      if (!checker.isAdmin(agent.agentType)) {
        const filteredAgent = await AgentModel.findById(id, user.id, false);
        if (!filteredAgent) {
          throw new ApiError(404, "Agent not found");
        }
        return reply.send(await serializeAgentForExport(filteredAgent));
      }

      return reply.send(await serializeAgentForExport(agent));
    },
  );

  fastify.get(
    "/api/agents/:id/mcp-tool-preview",
    {
      schema: {
        operationId: RouteId.GetAgentMcpToolPreview,
        description:
          "Preview the gateway's initial tools/list for the current user, with estimated tool-definition context tokens",
        tags: ["Agents"],
        params: z.object({ id: UuidIdSchema }),
        querystring: z.object({
          client: z.enum(["claude-code", "generic"]).default("generic"),
        }),
        response: constructResponseSchema(
          z.object({
            toolExposureMode: ToolExposureModeSchema,
            tokenCount: z.discriminatedUnion("source", [
              z.object({
                total: z.number().int().nonnegative(),
                source: z.literal("claude-provider"),
                model: z.string(),
                observedAt: z.iso.datetime(),
              }),
              z.object({
                total: z.number().int().nonnegative(),
                source: z.literal("estimate"),
                model: z.null(),
                observedAt: z.null(),
              }),
            ]),
            tools: z.array(
              z.object({
                name: z.string(),
                description: z.string(),
                catalogId: z.string().nullable(),
                tokens: z.number().int().nonnegative(),
              }),
            ),
          }),
        ),
      },
    },
    async (
      { params: { id }, query: { client }, user, organizationId },
      reply,
    ) => {
      const agent = await AgentModel.findGatewayAgentById(id);
      if (!agent || agent.organizationId !== organizationId) {
        throw new ApiError(404, "Agent not found");
      }

      const checker = await getAgentTypePermissionChecker({
        userId: user.id,
        organizationId,
      });
      try {
        checker.require(agent.agentType, { action: "read", scope: agent.id });
      } catch {
        throw new ApiError(404, "Agent not found");
      }
      if (
        !checker.isAdmin(agent.agentType) &&
        !(await AgentModel.findById(id, user.id, false))
      ) {
        throw new ApiError(404, "Agent not found");
      }

      // Preview the external user's tool surface, including the attestation
      // bytes a harness receives, without issuing an access token or recording a call.
      const { tools, catalogIdsByName } = await buildAgentMcpToolList({
        agent,
        tokenAuth: { userId: user.id, organizationId },
      });
      const organization = await OrganizationModel.getById(organizationId);
      const serverName = resolveMcpClientServerName({
        gatewayName: agent.name,
        appName: organization?.appName ?? DEFAULT_APP_NAME,
        isPersonalGateway: agent.isPersonalGateway,
      });
      const tokens = estimateMcpToolTokens({
        tools,
        client,
        serverName,
      });
      const observed =
        client === "claude-code"
          ? await getObservedClaudeCodeToolTokenCount({
              organizationId,
              gatewayId: agent.id,
              tools,
              serverName,
            })
          : null;
      return reply.send({
        toolExposureMode: agent.toolExposureMode ?? "full",
        tokenCount: observed
          ? { ...observed, source: "claude-provider" as const }
          : {
              total: tokens.reduce((sum, count) => sum + count, 0),
              source: "estimate" as const,
              model: null,
              observedAt: null,
            },
        tools: tools.map((tool, index) => ({
          name: tool.name,
          description: removeAttestationTokens(tool.description ?? ""),
          catalogId: catalogIdsByName.get(tool.name) ?? null,
          tokens: tokens[index],
        })),
      });
    },
  );

  fastify.get(
    "/api/agents/:id/tool-exclusions",
    {
      schema: {
        operationId: RouteId.GetAgentToolExclusions,
        description:
          "Get the agent's Auto-tool-mode exclusions: MCP catalogs and individual tools removed from its tool surface while 'access all tools' is on",
        tags: ["Agents"],
        params: z.object({
          id: UuidIdSchema,
        }),
        response: constructResponseSchema(AgentToolExclusionsSchema),
      },
    },
    async ({ params: { id }, user, organizationId }, reply) => {
      // Fetch agent first to determine its type, then enforce type-specific RBAC
      const agent = await AgentModel.findById(id, user.id, true);
      if (!agent) {
        throw new ApiError(404, "Agent not found");
      }

      // Defense-in-depth: never allow cross-organization access, even for
      // admins. AgentModel.findById is not org-scoped.
      if (agent.organizationId !== organizationId) {
        throw new ApiError(404, "Agent not found");
      }

      const checker = await getAgentTypePermissionChecker({
        userId: user.id,
        organizationId,
      });

      // Check read permission (return 404 to avoid leaking existence)
      try {
        checker.require(agent.agentType, { action: "read", scope: agent.id });
      } catch {
        throw new ApiError(404, "Agent not found");
      }

      // Non-admin: enforce scope/team-based visibility like GetAgent does
      if (!checker.isAdmin(agent.agentType)) {
        const filteredAgent = await AgentModel.findById(id, user.id, false);
        if (!filteredAgent) {
          throw new ApiError(404, "Agent not found");
        }
      }

      return reply.send(await agentToolExclusionsService.getExclusions(id));
    },
  );

  fastify.put(
    "/api/agents/:id/tool-exclusions",
    {
      schema: {
        operationId: RouteId.UpdateAgentToolExclusions,
        description:
          "Replace the agent's Auto-tool-mode exclusions (full replace of the excluded tool set)",
        tags: ["Agents"],
        params: z.object({
          id: UuidIdSchema,
        }),
        body: AgentToolExclusionsSchema,
        response: constructResponseSchema(AgentToolExclusionsSchema),
      },
    },
    async ({ params: { id }, body, user, organizationId }, reply) => {
      // Fetch agent to determine its type for permission check
      const agent = await AgentModel.findById(id, user.id, true);
      if (!agent) {
        throw new ApiError(404, "Agent not found");
      }

      // Defense-in-depth: never allow cross-organization access, even for
      // admins. AgentModel.findById is not org-scoped.
      if (agent.organizationId !== organizationId) {
        throw new ApiError(404, "Agent not found");
      }

      const checker = await getAgentTypePermissionChecker({
        userId: user.id,
        organizationId,
      });

      // Editing exclusions requires the same permission as agent update
      // (return 404 to avoid leaking existence)
      try {
        checker.require(agent.agentType, { action: "update", scope: agent.id });
      } catch {
        throw new ApiError(404, "Agent not found");
      }

      // Requires an update grant on this agent, like UpdateAgent does
      requireAgentModifyPermission({
        agentId: agent.id,
        action: "update",
        checker,
        agentType: agent.agentType,
      });

      return reply.send(
        await agentToolExclusionsService.replaceExclusions({
          agentId: id,
          organizationId,
          excludedToolIds: body.excludedToolIds,
        }),
      );
    },
  );

  fastify.get(
    "/api/agents/:id/subagent-exclusions",
    {
      schema: {
        operationId: RouteId.GetAgentSubagentExclusions,
        description:
          "Get the agent's Auto-subagent-mode exclusions: delegation target agents removed from its Auto delegation surface while 'access all subagents' is on",
        tags: ["Agents"],
        params: z.object({
          id: UuidIdSchema,
        }),
        response: constructResponseSchema(AgentSubagentExclusionsSchema),
      },
    },
    async ({ params: { id }, user, organizationId }, reply) => {
      // Fetch agent first to determine its type, then enforce type-specific RBAC
      const agent = await AgentModel.findById(id, user.id, true);
      if (!agent) {
        throw new ApiError(404, "Agent not found");
      }

      // Defense-in-depth: never allow cross-organization access, even for
      // admins. AgentModel.findById is not org-scoped.
      if (agent.organizationId !== organizationId) {
        throw new ApiError(404, "Agent not found");
      }

      const checker = await getAgentTypePermissionChecker({
        userId: user.id,
        organizationId,
      });

      // Check read permission (return 404 to avoid leaking existence)
      try {
        checker.require(agent.agentType, { action: "read", scope: agent.id });
      } catch {
        throw new ApiError(404, "Agent not found");
      }

      // Non-admin: enforce scope/team-based visibility like GetAgent does
      if (!checker.isAdmin(agent.agentType)) {
        const filteredAgent = await AgentModel.findById(id, user.id, false);
        if (!filteredAgent) {
          throw new ApiError(404, "Agent not found");
        }
      }

      return reply.send(await agentSubagentExclusionsService.getExclusions(id));
    },
  );

  fastify.put(
    "/api/agents/:id/subagent-exclusions",
    {
      schema: {
        operationId: RouteId.UpdateAgentSubagentExclusions,
        description:
          "Replace the agent's Auto-subagent-mode exclusions (full replace of the excluded delegation-target set)",
        tags: ["Agents"],
        params: z.object({
          id: UuidIdSchema,
        }),
        body: AgentSubagentExclusionsSchema,
        response: constructResponseSchema(AgentSubagentExclusionsSchema),
      },
    },
    async ({ params: { id }, body, user, organizationId }, reply) => {
      // Fetch agent to determine its type for permission check
      const agent = await AgentModel.findById(id, user.id, true);
      if (!agent) {
        throw new ApiError(404, "Agent not found");
      }

      // Defense-in-depth: never allow cross-organization access, even for
      // admins. AgentModel.findById is not org-scoped.
      if (agent.organizationId !== organizationId) {
        throw new ApiError(404, "Agent not found");
      }

      const checker = await getAgentTypePermissionChecker({
        userId: user.id,
        organizationId,
      });

      // Editing exclusions requires the same permission as agent update
      // (return 404 to avoid leaking existence)
      try {
        checker.require(agent.agentType, { action: "update", scope: agent.id });
      } catch {
        throw new ApiError(404, "Agent not found");
      }

      // Requires an update grant on this agent, like UpdateAgent does
      requireAgentModifyPermission({
        agentId: agent.id,
        action: "update",
        checker,
        agentType: agent.agentType,
      });

      return reply.send(
        await agentSubagentExclusionsService.replaceExclusions({
          agentId: id,
          organizationId,
          excludedSubagentIds: body.excludedSubagentIds,
        }),
      );
    },
  );

  fastify.get(
    "/api/agents/:id/knowledge-source-exclusions",
    {
      schema: {
        operationId: RouteId.GetAgentKnowledgeSourceExclusions,
        description:
          "Get the agent's Auto-mode knowledge-source exclusions: knowledge connectors removed from the surface its knowledge queries span while 'access all tools' is on",
        tags: ["Agents"],
        params: z.object({
          id: UuidIdSchema,
        }),
        response: constructResponseSchema(AgentKnowledgeSourceExclusionsSchema),
      },
    },
    async ({ params: { id }, user, organizationId }, reply) => {
      await requireAgentReadAccess({ id, user, organizationId });
      return reply.send(
        await agentKnowledgeSourceExclusionsService.getExclusions(id),
      );
    },
  );

  fastify.put(
    "/api/agents/:id/knowledge-source-exclusions",
    {
      schema: {
        operationId: RouteId.UpdateAgentKnowledgeSourceExclusions,
        description:
          "Replace the agent's Auto-mode knowledge-source exclusions (full replace of the excluded knowledge-connector set)",
        tags: ["Agents"],
        params: z.object({
          id: UuidIdSchema,
        }),
        body: AgentKnowledgeSourceExclusionsSchema,
        response: constructResponseSchema(AgentKnowledgeSourceExclusionsSchema),
      },
    },
    async ({ params: { id }, body, user, organizationId }, reply) => {
      await requireAgentUpdateAccess({ id, user, organizationId });
      return reply.send(
        await agentKnowledgeSourceExclusionsService.replaceExclusions({
          agentId: id,
          organizationId,
          excludedConnectorIds: body.excludedConnectorIds,
        }),
      );
    },
  );

  fastify.get(
    "/api/agents/activation-skills",
    {
      schema: {
        operationId: RouteId.GetAgentActivationSkills,
        description:
          "List a paginated, searchable view of effective or policy-eligible skills for an internal agent or draft",
        tags: ["Agents"],
        querystring: PaginationQuerySchema.extend({
          search: z
            .string()
            .optional()
            .describe(
              "Case-insensitive substring match on skill name, activation name, description, or provider name.",
            ),
          agentId: UuidIdSchema.optional().describe(
            "Existing internal agent to evaluate. Omit to preview a new agent.",
          ),
          environmentId: UuidIdSchema.nullable()
            .optional()
            .describe(
              "Environment preview override for a draft or pending edit. Omit to use the saved agent environment, or the Default environment for a new draft.",
            ),
          view: z
            .enum(["effective", "eligible"])
            .default("effective")
            .describe(
              "Effective applies the saved agent policy; eligible lists caller-visible choices for the policy editor.",
            ),
        }).refine(
          ({ agentId, environmentId, view }) =>
            view === "eligible" ||
            agentId === undefined ||
            environmentId === undefined,
          "Pass agentId or environmentId, not both for the effective view",
        ),
        response: constructResponseSchema(
          PaginatedAgentActivationSkillsResponseSchema,
        ),
      },
    },
    async (
      {
        query: { agentId, environmentId, limit, offset, search, view },
        user,
        organizationId,
      },
      reply,
    ) => {
      let enabled: boolean;
      let resolvedEnvironmentId: string | null;

      if (agentId) {
        const agent =
          view === "eligible"
            ? await requireAgentUpdateAccess({
                id: agentId,
                user,
                organizationId,
              })
            : await requireAgentReadAccess({
                id: agentId,
                user,
                organizationId,
              });
        if (agent.agentType !== "agent") {
          throw new ApiError(
            400,
            "Activation skills are available only for internal agents.",
          );
        }
        resolvedEnvironmentId =
          environmentId !== undefined
            ? environmentId
            : (agent.environmentId ?? null);
        if (environmentId !== undefined) {
          await assertCanAssignEnvironment({
            environmentId: resolvedEnvironmentId,
            organizationId,
            userId: user.id,
            resource: "agent",
          });
        }
        enabled = await isArchestraToolAvailableToAgent({
          toolName: archestraMcpBranding.getToolName(
            TOOL_LOAD_SKILL_SHORT_NAME,
          ),
          agentId: agent.id,
          organizationId,
          userId: user.id,
        });
      } else {
        const checker = await getAgentTypePermissionChecker({
          userId: user.id,
          organizationId,
        });
        checker.require("agent", "create");
        resolvedEnvironmentId = environmentId ?? null;
        await assertCanAssignEnvironment({
          environmentId: resolvedEnvironmentId,
          organizationId,
          userId: user.id,
          resource: "agent",
        });
        enabled =
          (await OrganizationModel.getById(organizationId))
            ?.skillToolsEnabled === true;
      }

      if (view === "eligible") {
        const candidates = await listPolicyIndependentAvailableAgentSkills({
          includeContent: false,
          organizationId,
          userId: user.id,
          ...(agentId && environmentId === undefined
            ? { agentId }
            : { environmentId: resolvedEnvironmentId }),
        });
        const skills = projectPolicyIndependentAvailableAgentSkills(candidates);
        const normalizedSearch = search?.trim().toLowerCase();
        const filtered = normalizedSearch
          ? skills.filter((skill) =>
              [
                skill.name,
                skill.activationName,
                skill.description,
                skill.providerName,
              ].some((field) =>
                field?.toLowerCase().includes(normalizedSearch),
              ),
            )
          : skills;
        return reply.send({
          enabled,
          ...createPaginatedResult(
            filtered.slice(offset, offset + limit),
            filtered.length,
            { limit, offset },
          ),
        });
      }

      return reply.send(
        await getPaginatedAgentActivationSkills({
          enabled,
          organizationId,
          userId: user.id,
          ...(agentId ? { agentId } : { environmentId: resolvedEnvironmentId }),
          pagination: { limit, offset },
          search,
        }),
      );
    },
  );

  fastify.get(
    "/api/agents/:id/activation-skill-policy",
    {
      schema: {
        operationId: RouteId.GetAgentActivationSkillPolicy,
        description: "Get an internal agent's skill activation policy",
        tags: ["Agents"],
        params: z.object({ id: UuidIdSchema }),
        response: constructResponseSchema(
          AgentActivationSkillPolicyResponseSchema,
        ),
      },
    },
    async ({ params: { id }, user, organizationId }, reply) => {
      const agent = await requireAgentReadAccess({ id, user, organizationId });
      if (agent.agentType !== "agent") {
        throw new ApiError(
          400,
          "Activation skill policies are available only for internal agents.",
        );
      }
      return reply.send(
        await agentActivationSkillPolicyService.getPolicy({
          agentId: id,
          organizationId,
          userId: user.id,
        }),
      );
    },
  );

  fastify.patch(
    "/api/agents/:id/activation-skill-policy",
    {
      schema: {
        operationId: RouteId.PatchAgentActivationSkillPolicy,
        description:
          "Apply a revisioned update to an internal agent's skill activation policy",
        tags: ["Agents"],
        params: z.object({ id: UuidIdSchema }),
        body: PatchAgentActivationSkillPolicySchema,
        response: constructResponseSchema(
          AgentActivationSkillPolicyResponseSchema,
        ),
      },
    },
    async (request, reply) => {
      const {
        params: { id },
        body,
        user,
        organizationId,
      } = request;
      const agent = await requireAgentUpdateAccess({
        id,
        user,
        organizationId,
      });
      if (agent.agentType !== "agent") {
        throw new ApiError(
          400,
          "Activation skill policies are available only for internal agents.",
        );
      }
      const result = await agentActivationSkillPolicyService.patchPolicy({
        agentId: id,
        organizationId,
        userId: user.id,
        patch: body,
      });
      if (!result.changed) request.auditSkip = true;
      return reply.send(result.policy);
    },
  );

  fastify.get(
    "/api/agents/:id/skills",
    {
      schema: {
        operationId: RouteId.GetAgentSkills,
        description:
          "Get the skills this gateway publishes over MCP: the explicitly assigned set, plus whether Auto mode ('access all skills') is on",
        tags: ["Agents"],
        params: z.object({
          id: UuidIdSchema,
        }),
        response: constructResponseSchema(AgentSkillAssignmentsResponseSchema),
      },
    },
    async ({ params: { id }, user, organizationId }, reply) => {
      await requireAgentReadAccess({ id, user, organizationId });
      return reply.send(await agentSkillAssignmentService.getAssignments(id));
    },
  );

  fastify.put(
    "/api/agents/:id/skills",
    {
      schema: {
        operationId: RouteId.UpdateAgentSkills,
        description:
          "Replace the skills this gateway publishes over MCP (full replace of the assigned set) and set Auto mode",
        tags: ["Agents"],
        params: z.object({
          id: UuidIdSchema,
        }),
        body: AgentSkillAssignmentsSchema,
        response: constructResponseSchema(AgentSkillAssignmentsResponseSchema),
      },
    },
    async ({ params: { id }, body, user, organizationId }, reply) => {
      await requireAgentSkillWriteAccess({
        id,
        user,
        organizationId,
      });
      return reply.send(
        await agentSkillAssignmentService.replaceAssignments({
          agentId: id,
          organizationId,
          userId: user.id,
          assignments: body,
        }),
      );
    },
  );

  fastify.get(
    "/api/agents/:id/skill-exclusions",
    {
      schema: {
        operationId: RouteId.GetAgentSkillExclusions,
        description:
          "Get the agent's Auto-skill-mode exclusions: skills removed from its published skill surface while 'access all skills' is on",
        tags: ["Agents"],
        params: z.object({
          id: UuidIdSchema,
        }),
        response: constructResponseSchema(AgentSkillExclusionsResponseSchema),
      },
    },
    async ({ params: { id }, user, organizationId }, reply) => {
      await requireAgentReadAccess({ id, user, organizationId });
      return reply.send(await agentSkillAssignmentService.getExclusions(id));
    },
  );

  fastify.put(
    "/api/agents/:id/skill-exclusions",
    {
      schema: {
        operationId: RouteId.UpdateAgentSkillExclusions,
        description:
          "Replace the agent's Auto-skill-mode exclusions (full replace of the excluded skill set)",
        tags: ["Agents"],
        params: z.object({
          id: UuidIdSchema,
        }),
        body: AgentSkillExclusionsSchema,
        response: constructResponseSchema(AgentSkillExclusionsResponseSchema),
      },
    },
    async ({ params: { id }, body, user, organizationId }, reply) => {
      await requireAgentSkillWriteAccess({
        id,
        user,
        organizationId,
      });
      return reply.send(
        await agentSkillAssignmentService.replaceExclusions({
          agentId: id,
          organizationId,
          userId: user.id,
          excludedSkillIds: body.excludedSkillIds,
        }),
      );
    },
  );

  fastify.post(
    "/api/agents/:id/transfer-ownership",
    {
      schema: {
        operationId: RouteId.TransferAgentOwnership,
        description:
          "Transfer an agent or MCP gateway to another organization member",
        tags: ["Agents"],
        params: z.object({ id: UuidIdSchema }),
        body: z.object({ ownerId: z.string().min(1) }),
        response: constructResponseSchema(z.object({ success: z.boolean() })),
      },
    },
    async ({ params: { id }, body, user, organizationId }, reply) => {
      await transferAgentOwnership({
        agentId: id,
        ownerId: body.ownerId,
        userId: user.id,
        organizationId,
      });
      return reply.send({ success: true });
    },
  );

  fastify.put(
    "/api/agents/:id",
    {
      schema: {
        operationId: RouteId.UpdateAgent,
        description: "Update an agent",
        tags: ["Agents"],
        params: z.object({
          id: UuidIdSchema,
        }),
        // Who can reach an agent changes through its permissions, so the
        // retired sharing fields are refused rather than dropped.
        body: UpdateAgentSchemaBase.partial().extend({
          scope: RetiredSharingUpdateFieldSchema,
          teams: RetiredSharingUpdateFieldSchema,
          users: RetiredSharingUpdateFieldSchema,
        }),
        response: constructResponseSchema(SelectAgentSchema),
      },
    },
    async ({ params: { id }, body, user, organizationId }, reply) => {
      // Fetch agent to determine its type for permission check. The
      // organization fence comes first so a foreign row — the LLM Proxy
      // included — reads as plain 404 rather than classifying itself.
      const existingAgent = await AgentModel.findById(id, user.id, true);
      if (!existingAgent || existingAgent.organizationId !== organizationId) {
        throw new ApiError(404, "Agent not found");
      }

      if (
        existingAgent.agentType === "llm_proxy" ||
        body.agentType === "llm_proxy"
      ) {
        throw new ApiError(400, LLM_PROXY_MANAGED_MESSAGE);
      }

      // Single DB query for all permission checks on this agent type
      const checker = await getAgentTypePermissionChecker({
        userId: user.id,
        organizationId,
      });

      // Refuse with 403 if the caller can see the agent, and with 404 if not,
      // so a refused edit never reveals an agent the caller can't read.
      try {
        checker.require(existingAgent.agentType, {
          action: "update",
          scope: existingAgent.id,
        });
      } catch (error) {
        try {
          checker.require(existingAgent.agentType, {
            action: "read",
            scope: existingAgent.id,
          });
        } catch {
          throw new ApiError(404, "Agent not found");
        }
        throw error;
      }
      // Only a body that sets the runtime carries one: assigning `undefined`
      // would add an empty column to the update.
      if (body.runtime !== undefined) {
        body.runtime = await applyAgentRuntimeLock({
          organizationId,
          userId: user.id,
          runtime: withStoredAccountLock({
            runtime: body.runtime,
            previous: existingAgent.runtime,
          }),
          previous: existingAgent.runtime,
        });
      }
      await requireAgentRuntimePermission({
        agentType: existingAgent.agentType,
        runtime: body.runtime,
        isAdmin: checker.isAdmin(existingAgent.agentType),
        userId: user.id,
        organizationId,
        previous: existingAgent.runtime,
      });
      await assertCanBindRuntimeCredentials({
        organizationId,
        userId: user.id,
        previous: existingAgent.runtime,
        next: body.runtime,
      });
      await assertCanEmailOrganizationCredentials({
        organizationId,
        userId: user.id,
        previous: existingAgent,
        change: body,
      });

      // Who can reach the agent is not editable here: access lives in the
      // agent's permission policy, which the permissions API writes on its own.
      requireAgentModifyPermission({
        agentId: existingAgent.id,
        action: "update",
        checker,
        agentType: existingAgent.agentType,
      });

      // Validate knowledgeBaseIds if provided
      if (body.knowledgeBaseIds && body.knowledgeBaseIds.length > 0) {
        const knowledgeSourceAccess =
          await knowledgeSourceAccessControlService.buildAccessControlContext({
            userId: user.id,
            organizationId,
          });
        for (const kbId of body.knowledgeBaseIds) {
          await validateKnowledgeBaseAccess({
            kbId,
            organizationId,
            access: knowledgeSourceAccess,
          });
        }
      }

      // Validate connectorIds if provided
      if (body.connectorIds && body.connectorIds.length > 0) {
        const knowledgeSourceAccess =
          await knowledgeSourceAccessControlService.buildAccessControlContext({
            userId: user.id,
            organizationId,
          });
        for (const connectorId of body.connectorIds) {
          await validateConnectorAccess({
            connectorId,
            organizationId,
            access: knowledgeSourceAccess,
          });
        }
      }

      const runtimeConnection = await runtimeConnectionFor({
        organizationId,
        runtime:
          body.runtime !== undefined ? body.runtime : existingAgent.runtime,
      });
      await assertAccountLockWrite({
        organizationId,
        userId: user.id,
        previous: existingAgent,
        runtime: body.runtime,
        account: body,
      });
      // Built-in agent guard: restrict which fields can be modified
      let updateData: typeof body;
      if (existingAgent.builtInAgentConfig) {
        // Validate builtInAgentConfig if provided
        if (body.builtInAgentConfig) {
          const parsed = BuiltInAgentConfigSchema.safeParse(
            body.builtInAgentConfig,
          );
          if (!parsed.success) {
            throw new ApiError(400, "Invalid built-in agent configuration");
          }
        }

        // Only allow specific fields for built-in agents.
        updateData = {
          ...(body.builtInAgentConfig !== undefined && {
            builtInAgentConfig: body.builtInAgentConfig,
          }),
          ...(body.systemPrompt !== undefined && {
            systemPrompt: body.systemPrompt,
          }),
          ...(body.llmApiKeyId !== undefined && {
            llmApiKeyId: body.llmApiKeyId,
          }),
          ...(body.modelId !== undefined && { modelId: body.modelId }),
        };
      } else {
        // `builtInAgentConfig` is server-owned and a trust attribute (drives
        // built-in behavior), so a client cannot promote an
        // ordinary agent into a built-in by supplying it on update.
        const { builtInAgentConfig: _ignoredBuiltIn, ...bodyWithoutBuiltIn } =
          body;
        updateData = bodyWithoutBuiltIn;
      }

      // A model and its API key are a pair: persist both or neither. Validate
      // the merged result, but only when this update touches either field — an
      // unrelated edit must not be blocked by a pre-existing half pair.
      if (body.modelId !== undefined || body.llmApiKeyId !== undefined) {
        const mergedModelId =
          body.modelId !== undefined ? body.modelId : existingAgent.modelId;
        const mergedApiKeyId =
          body.llmApiKeyId !== undefined
            ? body.llmApiKeyId
            : existingAgent.llmApiKeyId;
        if (
          !canStoreAgentModelSelection({
            modelId: mergedModelId,
            llmApiKeyId: mergedApiKeyId,
            runtime:
              body.runtime !== undefined ? body.runtime : existingAgent.runtime,
            runtimeConnection,
          })
        ) {
          throw new ApiError(
            400,
            "An agent's model and API key must be set together",
          );
        }
      }

      if (
        body.runtime !== undefined ||
        body.modelId !== undefined ||
        body.llmApiKeyId !== undefined
      ) {
        await assertAgentRuntimeModelCompatibility({
          runtime:
            body.runtime !== undefined ? body.runtime : existingAgent.runtime,
          agent: agentPairToCheck({
            sent: body,
            stored: existingAgent,
            runtimeConnection,
          }),
          organizationId,
          userId: user.id,
          // A body that names neither keeps the agent's pair: an image or
          // limits change does not choose a model.
          selectsModel:
            body.modelId !== undefined || body.llmApiKeyId !== undefined,
          runtimeConnection,
        });
      }

      if (body.environmentId !== undefined) {
        await assertCanAssignEnvironment({
          userId: user.id,
          organizationId,
          environmentId: body.environmentId,
          resource: environmentDeployKindFor(existingAgent.agentType),
        });
      }

      const agent = await AgentModel.update(id, updateData);

      if (!agent) {
        throw new ApiError(404, "Agent not found");
      }

      // A Slack bot of this agent follows its name and icon (best effort).
      void slackAppFactory.syncAgentIdentity(id);

      // Only re-init metrics when labels were part of the update payload,
      // since that's the only field that can introduce new label keys.
      if (body.labels !== undefined) {
        await initializeObservabilityMetrics();
      }

      return reply.send(agent);
    },
  );

  fastify.delete(
    "/api/agents/bulk",
    {
      schema: {
        operationId: RouteId.BulkDeleteAgents,
        description:
          "Soft-delete several agents in one request. Each id is authorized " +
          "exactly as the single-agent delete authorizes its own, so an id " +
          "the caller cannot see or modify — and a built-in agent or personal " +
          "MCP gateway, which are never deletable — is reported in `failed` " +
          "while the rest of the batch still applies. Deleted agents can be " +
          "restored from the trash. Members who chose one as their personal " +
          "default, and projects pinning it, are unpinned, as they are on the " +
          "single-agent delete.",
        tags: ["Agents"],
        body: BulkDeleteBodySchema,
        response: constructResponseSchema(BulkOutcomeSchema),
      },
    },
    async (request, reply) => {
      const { organizationId, user, body } = request;

      const checker = await getAgentTypePermissionChecker({
        userId: user.id,
        organizationId,
      });

      const outcome = await runBulk({
        ids: body.ids,
        uuidIds: true,
        logLabel: "agents bulk delete",
        notFoundMessage: "Agent not found",
        unexpectedMessage: "Could not delete this agent",
        load: async (ids) =>
          new Map(
            (
              await AgentModel.findForBulk({ organizationId, agentIds: ids })
            ).map((agent) => [agent.id, agent]),
          ),
        describe: (agent) => agent.name,
        authorize: (agent) => {
          if (agent.agentType === "llm_proxy") {
            throw new ApiError(400, LLM_PROXY_MANAGED_MESSAGE);
          }
          try {
            checker.require(agent.agentType, {
              action: "delete",
              scope: agent.id,
            });
          } catch {
            throw new ApiError(404, "Agent not found");
          }
          requireAgentModifyPermission({
            agentId: agent.id,
            action: "delete",
            checker,
            agentType: agent.agentType,
          });
          if (agent.isBuiltIn) {
            throw new ApiError(403, "Built-in agents cannot be deleted");
          }
          if (agent.isPersonalGateway) {
            throw new ApiError(403, "Personal MCP gateways cannot be deleted.");
          }
        },
        applyEach: async (_agent, id) => {
          const deleted = await AgentModel.delete(id);
          if (!deleted) {
            throw new ApiError(404, "Agent not found");
          }
          await MemberModel.clearDefaultAgent(id);
          await ProjectModel.clearDefaultAgent(id);
          await OrganizationModel.clearDefaultAgent(id);
        },
        audit: {
          target: request,
          snapshot: async (ids) => ({
            agents: await AgentModel.findVisibilityForBulkAudit({
              organizationId,
              agentIds: ids,
            }),
          }),
        },
      });

      return reply.send(outcome);
    },
  );

  fastify.delete(
    "/api/agents/:id",
    {
      schema: {
        operationId: RouteId.DeleteAgent,
        description: "Delete an agent",
        tags: ["Agents"],
        params: z.object({
          id: UuidIdSchema,
        }),
        response: constructResponseSchema(DeleteObjectResponseSchema),
      },
    },
    async ({ params: { id }, user, organizationId }, reply) => {
      // Fetch agent to determine its type for permission check. The
      // organization fence comes first so a foreign row — the LLM Proxy
      // included — reads as plain 404 rather than classifying itself.
      const agent = await AgentModel.findById(id, user.id, true);
      if (!agent || agent.organizationId !== organizationId) {
        throw new ApiError(404, "Agent not found");
      }

      if (agent.agentType === "llm_proxy") {
        throw new ApiError(400, LLM_PROXY_MANAGED_MESSAGE);
      }

      // Check delete permission for this agent's type (return 404 to avoid leaking existence)
      const checker = await getAgentTypePermissionChecker({
        userId: user.id,
        organizationId,
      });
      try {
        checker.require(agent.agentType, { action: "delete", scope: agent.id });
      } catch {
        throw new ApiError(404, "Agent not found");
      }

      // Requires a delete grant on this agent
      requireAgentModifyPermission({
        agentId: agent.id,
        action: "delete",
        checker,
        agentType: agent.agentType,
      });

      // Prevent deletion of built-in agents
      if (agent.builtInAgentConfig) {
        throw new ApiError(403, "Built-in agents cannot be deleted");
      }

      // Prevent deletion of a user's personal MCP gateway
      if (agent.isPersonalGateway) {
        throw new ApiError(403, "Personal MCP gateways cannot be deleted.");
      }

      const success = await AgentModel.delete(id);

      if (!success) {
        throw new ApiError(404, "Agent not found");
      }

      // Members who chose this agent as their personal default, and projects
      // pinning it, are shown "no default" from here on, so clear both sets of
      // rows to match. Left set, restoring the agent would silently re-pin
      // owners who were last told the pin was gone. Neither blocks the delete:
      // every chat still resolves (organization default, then the member's own
      // personal chat agent), which is what made the old "Cannot delete a
      // default agent" refusal a dead end. The organization's own default is
      // cleared the same way, or Settings would keep a deleted agent's id.
      await MemberModel.clearDefaultAgent(id);
      await ProjectModel.clearDefaultAgent(id);
      await OrganizationModel.clearDefaultAgent(id);

      return reply.send({ success: true });
    },
  );

  fastify.post(
    "/api/agents/:id/restore",
    {
      schema: {
        operationId: RouteId.RestoreAgent,
        description: "Restore a soft-deleted agent",
        tags: ["Agents"],
        params: z.object({
          id: UuidIdSchema,
        }),
        response: constructResponseSchema(SelectAgentSchema),
      },
    },
    async ({ params: { id }, user, organizationId }, reply) => {
      const agent = await AgentModel.findDeletedByIdForOrganization(
        id,
        organizationId,
      );
      if (!agent) {
        throw new ApiError(404, "Agent not found");
      }

      if (agent.agentType === "llm_proxy") {
        throw new ApiError(400, LLM_PROXY_MANAGED_MESSAGE);
      }

      const checker = await getAgentTypePermissionChecker({
        userId: user.id,
        organizationId,
      });
      try {
        checker.require(agent.agentType, { action: "delete", scope: agent.id });
      } catch {
        throw new ApiError(404, "Agent not found");
      }

      requireAgentModifyPermission({
        agentId: agent.id,
        action: "delete",
        checker,
        agentType: agent.agentType,
      });

      const conflictMessage = await AgentModel.getRestoreConflictMessage(agent);
      if (conflictMessage) {
        throw new ApiError(409, conflictMessage);
      }

      const success = await AgentModel.restore(id);
      if (!success) {
        throw new ApiError(404, "Agent not found");
      }

      const restored = await AgentModel.findById(id, user.id, true);
      if (!restored) {
        throw new ApiError(404, "Agent not found");
      }

      return reply.send(restored);
    },
  );

  fastify.delete(
    "/api/agents/:id/permanent",
    {
      schema: {
        operationId: RouteId.PermanentlyDeleteAgent,
        description:
          "Permanently destroy a soft-deleted agent. Global admins only — an " +
          "`agent:delete` or `agent:admin` grant reaches the trash, not past " +
          "it. Irreversible, with no grace period: the agent's configuration " +
          "and scheduled runs are destroyed, and it is cleared from the " +
          "organization, /connection, and member defaults. Its history " +
          "survives, detached — conversations and LLM usage rows are kept and " +
          "simply stop pointing at it. 404 if there is no soft-deleted agent " +
          "with that id in the org, which is also the answer when the agent " +
          "is still live or the caller is not a global admin. Restore wins a " +
          "race.",
        tags: ["Agents"],
        params: z.object({
          id: UuidIdSchema,
        }),
        response: constructResponseSchema(DeleteObjectResponseSchema),
      },
    },
    async ({ params: { id }, user, organizationId }, reply) => {
      // Checked before the agent is looked up at all: a non-admin gets the same
      // 404 whatever the id, so the endpoint never confirms an agent exists.
      // The purge itself re-checks id, org, and soft-deleted state under a row
      // lock; the read below only classifies the target's type.
      if (!(await isGlobalAdmin(user.id, organizationId))) {
        throw new ApiError(404, "Agent not found");
      }

      const deletedAgent = await AgentModel.findDeletedByIdForOrganization(
        id,
        organizationId,
      );
      if (deletedAgent?.agentType === "llm_proxy") {
        throw new ApiError(400, LLM_PROXY_MANAGED_MESSAGE);
      }

      const purged = await AgentModel.purge(id, organizationId);
      if (!purged) {
        throw new ApiError(404, "Agent not found");
      }

      return reply.send({ success: true });
    },
  );

  fastify.get(
    "/api/agents/labels/keys",
    {
      schema: {
        operationId: RouteId.GetLabelKeys,
        description: "Get all available label keys",
        tags: ["Agents"],
        response: constructResponseSchema(z.array(z.string())),
      },
    },
    async ({ user, organizationId }, reply) => {
      const hasRead = await hasAnyAgentTypeReadPermission({
        userId: user.id,
        organizationId,
      });
      if (!hasRead) {
        throw new ApiError(403, AGENT_READ_FORBIDDEN_MESSAGE);
      }
      return reply.send(await AgentLabelModel.getAllKeys());
    },
  );

  fastify.get(
    "/api/agents/labels/values",
    {
      schema: {
        operationId: RouteId.GetLabelValues,
        description: "Get all available label values",
        tags: ["Agents"],
        querystring: z.object({
          key: z.string().optional().describe("Filter values by label key"),
        }),
        response: constructResponseSchema(z.array(z.string())),
      },
    },
    async ({ query: { key }, user, organizationId }, reply) => {
      const hasRead = await hasAnyAgentTypeReadPermission({
        userId: user.id,
        organizationId,
      });
      if (!hasRead) {
        throw new ApiError(403, AGENT_READ_FORBIDDEN_MESSAGE);
      }
      return reply.send(
        key
          ? await AgentLabelModel.getValuesByKey(key)
          : await AgentLabelModel.getAllValues(),
      );
    },
  );
  fastify.get(
    "/api/members/default-agent",
    {
      schema: {
        operationId: RouteId.GetMemberDefaultAgent,
        description:
          "Get the current user's default agent ID, and their personal chat " +
          "agent (the oldest live personal agent they authored), if any",
        tags: ["Members"],
        response: constructResponseSchema(
          z.object({
            defaultAgentId: z.string().uuid().nullable(),
            personalChatAgentId: z.string().uuid().nullable(),
          }),
        ),
      },
    },
    async ({ user, organizationId }, reply) => {
      const [defaultAgentId, personalChatAgentId] = await Promise.all([
        MemberModel.getDefaultAgentId(user.id, organizationId),
        // A lookup only: reading the list must never seed an assistant.
        AgentModel.findPersonalChatAgentId({ userId: user.id, organizationId }),
      ]);
      return reply.send({ defaultAgentId, personalChatAgentId });
    },
  );

  fastify.put(
    "/api/members/default-agent",
    {
      schema: {
        operationId: RouteId.UpdateMemberDefaultAgent,
        description:
          "Set or clear the current user's default agent. Any chat agent the " +
          "caller can see may be pinned — their own, a team's, or an " +
          "organization-wide one — and it is preselected for their new chats " +
          "ahead of the organization default. Null clears it, so the " +
          "organization default applies. Nothing else writes this: a member " +
          "who never pinned one has no personal default, and the " +
          "organization default reaches them.",
        tags: ["Members"],
        body: z.object({ defaultAgentId: z.string().uuid().nullable() }),
        response: constructResponseSchema(
          z.object({ defaultAgentId: z.string().uuid().nullable() }),
        ),
      },
    },
    async ({ body, user, organizationId }, reply) => {
      if (body.defaultAgentId) {
        // Pinnable == visible: whatever the caller could start a chat with.
        // A miss is one undifferentiated 404, so the route leaks nothing
        // about agents they cannot see.
        const agent = await findVisibleChatAgent({
          agentId: body.defaultAgentId,
          userId: user.id,
          organizationId,
        });
        if (!agent) {
          throw new ApiError(404, "Agent not found");
        }
      }

      await MemberModel.setDefaultAgent(
        user.id,
        organizationId,
        body.defaultAgentId,
      );
      return reply.send({ defaultAgentId: body.defaultAgentId });
    },
  );

  fastify.get(
    "/api/members/default-model",
    {
      schema: {
        operationId: RouteId.GetMemberDefaultModel,
        description: "Get the current user's default model and API key",
        tags: ["Members"],
        response: constructResponseSchema(
          z.object({
            modelId: z.string().uuid().nullable(),
            chatApiKeyId: z.string().uuid().nullable(),
          }),
        ),
      },
    },
    async ({ user, organizationId }, reply) => {
      const selection = await MemberModel.getDefaultModelSelection(
        user.id,
        organizationId,
      );
      return reply.send(selection);
    },
  );

  fastify.put(
    "/api/members/default-model",
    {
      schema: {
        operationId: RouteId.UpdateMemberDefaultModel,
        description: "Set the current user's default model and API key",
        tags: ["Members"],
        body: z.object({
          modelId: z.string().uuid().nullable(),
          chatApiKeyId: z.string().uuid().nullable(),
        }),
        response: constructResponseSchema(
          z.object({
            modelId: z.string().uuid().nullable(),
            chatApiKeyId: z.string().uuid().nullable(),
          }),
        ),
      },
    },
    async ({ body, user, organizationId }, reply) => {
      // The default model and its API key are a pair: persist both or neither.
      if (
        !isModelSelectionComplete({
          modelId: body.modelId,
          apiKeyId: body.chatApiKeyId,
        })
      ) {
        throw new ApiError(
          400,
          "The default model and API key must be set together",
        );
      }

      // A default runs new chats on any agent, so it needs a key the member
      // may use; an agent's own key is usable only through that agent.
      if (body.chatApiKeyId) {
        const apiKey = await LlmProviderApiKeyModel.findById(body.chatApiKeyId);
        if (!apiKey || apiKey.organizationId !== organizationId) {
          throw new ApiError(
            400,
            "The selected model or API key no longer exists",
          );
        }
        if (!(await LlmProviderApiKeyModel.canUseKey(apiKey, user.id, []))) {
          throw new ApiError(403, "You do not have access to this API key");
        }
      }

      try {
        await MemberModel.setDefaultModelSelection({
          userId: user.id,
          organizationId,
          modelId: body.modelId,
          apiKeyId: body.chatApiKeyId,
        });
      } catch (error) {
        // The referenced model or API key can be deleted between the client
        // loading its options and saving the selection.
        if (isForeignKeyConstraintError(error)) {
          throw new ApiError(
            400,
            "The selected model or API key no longer exists",
          );
        }
        throw error;
      }

      return reply.send({
        modelId: body.modelId,
        chatApiKeyId: body.chatApiKeyId,
      });
    },
  );
};

export default agentRoutes;

// =============================================================================
// Reads shared with the new-chat bootstrap (routes/bootstrap.ts). Each returns
// exactly what its endpoint above sends.
// =============================================================================

/** `GET /api/agents/chat-roster?bootstrap=true` */
export async function getChatRosterBootstrap(params: {
  userId: string;
  organizationId: string;
}) {
  const { userId, organizationId } = params;
  // The bootstrap also carries the caller's and the organization's
  // default agents, so a chat page can pick its agent without a second,
  // dependent roster request for them.
  const [rosterParams, defaultAgentId, organization] = await Promise.all([
    getPermittedAgentRosterOptions({
      query: CHAT_ROSTER_QUERY,
      userId,
      organizationId,
    }),
    MemberModel.getDefaultAgentId(userId, organizationId),
    OrganizationModel.getById(organizationId),
  ]);
  const defaultIds = [
    ...new Set(
      [defaultAgentId, organization?.defaultAgentId].filter(
        (id): id is string => !!id,
      ),
    ),
  ];
  const [starting, defaults] = await Promise.all([
    AgentModel.findChatRosterBootstrap(rosterParams),
    defaultIds.length > 0
      ? AgentModel.findChatRoster({
          ...rosterParams,
          options: { ...rosterParams.options, ids: defaultIds },
        })
      : Promise.resolve([]),
  ]);
  return [
    ...new Map(
      [...starting, ...defaults].map((agent) => [agent.id, agent]),
    ).values(),
  ];
}

/** `GET /api/agents/credential-readiness` */
export async function getAgentCredentialReadinessForUser(params: {
  ids: string[] | undefined;
  userId: string;
  organizationId: string;
}) {
  const checker = await getAgentTypePermissionChecker({
    userId: params.userId,
    organizationId: params.organizationId,
  });

  const agents = await AgentModel.findAll(
    params.userId,
    checker.isAdmin("agent"),
    {
      agentTypes: ["agent"],
      excludeBuiltIn: true,
      onlyEnforcingMissingCredentials: true,
      includeTools: false,
      ids: params.ids,
    },
  );

  return getAgentCredentialReadiness({ agents, userId: params.userId });
}

/** `GET /api/agents/:id` */
export function getReadableAgent(params: {
  id: string;
  userId: string;
  organizationId: string;
}) {
  return requireReadableAgent(params);
}

/** `GET /api/agents/:id/default-suggested-prompts` */
export async function getAgentDefaultSuggestedPrompts(params: {
  id: string;
  userId: string;
  organizationId: string;
}) {
  // Only the agent's own prompts matter here, not the full agent.
  const agent = await requireReadableAgent({
    ...params,
    load: AgentModel.findByIdForAccess,
  });
  const suggestedPrompts =
    (await AgentSuggestedPromptModel.getForAgents([agent.id])).get(agent.id) ??
    [];
  return getDocsSuggestedPrompts({
    agent: { id: agent.id, suggestedPrompts },
    userId: params.userId,
    organizationId: params.organizationId,
  });
}

/**
 * Resolve a live agent and enforce the full read-access path shared by
 * GetAgent and the version-history routes: org scoping, per-type RBAC, and —
 * for non-admins — team-filtered visibility. Every failure is a 404 so
 * existence is never leaked. Version reads don't filter soft-deletes
 * themselves, so resolving the live agent here (findById excludes deleted
 * rows) is what keeps a deleted agent's history unreachable.
 */
async function requireReadableAgent<
  T extends AgentAccessContext & Pick<Agent, "agentType"> = Agent,
>(params: {
  id: string;
  userId: string;
  organizationId: string;
  /** How to read the agent; the full agent unless the caller needs less. */
  load?: (id: string) => Promise<T | null>;
}): Promise<T> {
  // admin lookup first to learn the type, then enforce type-specific RBAC
  const agent = params.load
    ? await params.load(params.id)
    : ((await AgentModel.findById(params.id, params.userId, true)) as T | null);
  if (!agent || agent.organizationId !== params.organizationId) {
    throw new ApiError(404, "Agent not found");
  }

  if (agent.agentType === "llm_proxy") {
    throw new ApiError(400, LLM_PROXY_MANAGED_MESSAGE);
  }

  const checker = await getAgentTypePermissionChecker({
    userId: params.userId,
    organizationId: params.organizationId,
  });
  try {
    checker.require(agent.agentType, { action: "read", scope: agent.id });
  } catch {
    throw new ApiError(404, "Agent not found");
  }

  if (!checker.isAdmin(agent.agentType)) {
    // Team/author visibility, mirroring GetAgent's non-admin filter. The
    // already-fetched agent serves as the access context — no re-fetch.
    const hasAccess = await AgentTeamModel.userHasAgentAccess({
      userId: params.userId,
      agentId: params.id,
      isAgentAdmin: false,
      agentAccessContext: agent,
    });
    if (!hasAccess) {
      throw new ApiError(404, "Agent not found");
    }
  }

  return agent;
}

async function validateKnowledgeBaseAccess(params: {
  kbId: string;
  organizationId: string;
  access: Awaited<
    ReturnType<
      typeof knowledgeSourceAccessControlService.buildAccessControlContext
    >
  >;
}) {
  const kb = await KnowledgeBaseModel.findById(params.kbId);
  if (
    !kb ||
    kb.organizationId !== params.organizationId ||
    !knowledgeSourceAccessControlService.canAccessKnowledgeBase(
      params.access,
      kb,
    )
  ) {
    throw new ApiError(404, `Knowledge base not found: ${params.kbId}`);
  }
}

async function validateConnectorAccess(params: {
  connectorId: string;
  organizationId: string;
  access: Awaited<
    ReturnType<
      typeof knowledgeSourceAccessControlService.buildAccessControlContext
    >
  >;
}) {
  const connector = await KnowledgeBaseConnectorModel.findById(
    params.connectorId,
  );
  if (
    !connector ||
    connector.organizationId !== params.organizationId ||
    !knowledgeSourceAccessControlService.canAccessConnector(
      params.access,
      connector,
    )
  ) {
    throw new ApiError(404, `Connector not found: ${params.connectorId}`);
  }
}

function getPermittedAgentTypesForList(params: {
  checker: AgentTypePermissionChecker | AgentTypeListPermissionChecker;
  effectiveTypes: AgentType[] | undefined;
  status: "active" | "deleted" | undefined;
}): AgentType[] | undefined {
  const action = params.status === "deleted" ? "delete" : "read";
  const scopedTypes =
    params.status === "deleted"
      ? []
      : (params.checker.getAgentTypesWithScopedPermission?.("read") ?? []);

  if (params.effectiveTypes) {
    for (const type of params.effectiveTypes) {
      if (!scopedTypes.includes(type)) params.checker.require(type, action);
    }
    return undefined;
  }

  const permittedTypes = [
    ...new Set([
      ...params.checker.getAgentTypesWithPermission(action),
      ...scopedTypes,
    ]),
  ];
  if (permittedTypes.length === 0) {
    throw new ApiError(403, AGENT_READ_FORBIDDEN_MESSAGE);
  }

  return permittedTypes;
}

/**
 * The kind an agent counts as when it is deployed into an environment: MCP
 * gateways are granted separately from agents, and every other type deploys
 * as an agent.
 */
function environmentDeployKindFor(agentType: AgentType): EnvironmentDeployKind {
  return agentType === "mcp_gateway" ? "mcpGateway" : "agent";
}

/**
 * The environment a new agent binds to. An explicit value in the body wins
 * (including a deliberate null, which means the default environment); omitting
 * the field defers to the org's configured landing environment for the agent's
 * type — agents and MCP gateways are configured separately.
 */
async function resolveNewAgentEnvironmentId(params: {
  userId: string;
  organizationId: string;
  agentType: AgentType;
  requested: string | null | undefined;
}): Promise<string | null> {
  const { userId, organizationId, agentType, requested } = params;
  if (requested !== undefined) return requested;
  const resource = getResourceForAgentType(agentType);
  // Fail closed: the create route rejects llm_proxy before this runs, and the
  // LLM Proxy has no landing-environment default of its own.
  if (resource === "llmProxy") {
    throw new ApiError(400, LLM_PROXY_MANAGED_MESSAGE);
  }
  return resolveDefaultEnvironmentForNewResource({
    organizationId,
    resource,
    userId,
  });
}

/**
 * Read-permission gate for the skill-publication endpoints.
 *
 * Same shape as the tool/subagent exclusion endpoints: every failure is a 404
 * rather than a 403, so the response cannot be used to discover which agents
 * exist.
 */
async function requireAgentReadAccess(params: {
  id: string;
  user: { id: string };
  organizationId: string;
}): Promise<Agent> {
  const { id, user, organizationId } = params;

  const agent = await AgentModel.findById(id, user.id, true);
  // findById is not org-scoped, so check it here: an admin must not reach
  // across organizations either.
  if (!agent || agent.organizationId !== organizationId) {
    throw new ApiError(404, "Agent not found");
  }

  const checker = await getAgentTypePermissionChecker({
    userId: user.id,
    organizationId,
  });

  try {
    checker.require(agent.agentType, { action: "read", scope: agent.id });
  } catch {
    throw new ApiError(404, "Agent not found");
  }

  if (!checker.isAdmin(agent.agentType)) {
    const filteredAgent = await AgentModel.findById(id, user.id, false);
    if (!filteredAgent) {
      throw new ApiError(404, "Agent not found");
    }
  }

  return agent;
}

/**
 * Update-permission gate for the per-agent sub-resource endpoints (exclusion
 * sets and the like): editing a facet of an agent's config requires the same
 * permission as editing the agent itself, so this runs the identical
 * agent-type and scope checks `PUT /api/agents/:id` runs. Resource-specific
 * capability checks (see `requireAgentSkillWriteAccess`) layer on top.
 */
async function requireAgentUpdateAccess(params: {
  id: string;
  user: { id: string };
  organizationId: string;
}): Promise<Agent> {
  const { id, user, organizationId } = params;

  const agent = await AgentModel.findById(id, user.id, true);
  if (!agent || agent.organizationId !== organizationId) {
    throw new ApiError(404, "Agent not found");
  }

  const checker = await getAgentTypePermissionChecker({
    userId: user.id,
    organizationId,
  });

  try {
    checker.require(agent.agentType, { action: "update", scope: agent.id });
  } catch {
    throw new ApiError(404, "Agent not found");
  }

  requireAgentModifyPermission({
    agentId: agent.id,
    action: "update",
    checker,
    agentType: agent.agentType,
  });
  return agent;
}

/**
 * Write-permission gate for the skill-publication endpoints, in two halves.
 *
 * The gateway half is here: editing what a gateway publishes requires the same
 * permission as editing the gateway itself, so this runs the identical
 * agent-type and scope checks `PUT /api/agents/:id` runs.
 *
 * The skill half is in two places, and both are load-bearing. The capability
 * — `skill:read` — is enforced by the middleware from
 * `requiredEndpointPermissionsMap`, so a role deliberately stripped of the
 * skill resource cannot reach these routes at all. The per-skill check is
 * enforced by the assignment service: publishing or excluding a skill
 * requires that a grant already lets the caller read it. Neither half implies
 * the other — visibility is a property of the skill, the capability a
 * property of the role. Gateway permission alone is not sufficient for
 * either, because `mcpGateway:update` is a default member permission and
 * publishing hands the skill's full body to every holder of the gateway's
 * token.
 *
 * Deliberately NOT re-checked at serve time: revoking a user's team membership
 * (or narrowing a skill's team assignments) does not retroactively un-publish
 * what they already published. The audit log records who published what; a
 * serve-time re-check is a known follow-up.
 */
async function requireAgentSkillWriteAccess(params: {
  id: string;
  user: { id: string };
  organizationId: string;
}): Promise<void> {
  await requireAgentUpdateAccess(params);
}

/**
 * 403 copy for endpoints that only need read access to at least one agent
 * type; the caller has none.
 */
const AGENT_READ_FORBIDDEN_MESSAGE =
  "You don't have permission to view agents. This requires read access to at least one agent type (agents or MCP gateways).";

/**
 * 400 copy for generic agent CRUD aimed at an `llm_proxy` row. The LLM Proxy
 * has its own management surface, so these routes never touch it.
 */
const LLM_PROXY_MANAGED_MESSAGE =
  "The LLM Proxy is managed on the LLM Proxy page.";

const AgentRosterQuerySchema = z.object({
  agentType: z
    .enum(["profile", "mcp_gateway", "agent"])
    .optional()
    .describe(
      "Filter by agent type. 'profile' = external API gateway profiles, 'mcp_gateway' = MCP gateway, 'agent' = internal agents with prompts.",
    ),
  agentTypes: z
    .preprocess(
      (val) => (typeof val === "string" ? val.split(",") : val),
      z.array(z.enum(["profile", "mcp_gateway", "agent"])),
    )
    .optional()
    .describe(
      "Filter by multiple agent types (comma-separated). Takes precedence over agentType if both provided.",
    ),
  excludeBuiltIn: z
    .preprocess((val) => val === "true" || val === true, z.boolean())
    .optional()
    .describe(
      "Exclude built-in agents from the results, except the system chat assistant in chat view. Defaults to false.",
    ),
  scope: AgentScopeFilterSchema.optional().describe(
    "Filter by scope: personal, team, org, or built_in.",
  ),
  excludeOtherPersonalAgents: z
    .preprocess(
      (val) => (typeof val === "string" ? val === "true" : val),
      z.boolean(),
    )
    .optional()
    .describe(
      "Hide personal agents owned by other users. Admin-only; no-op for non-admins (their access control already excludes them).",
    ),
  status: z
    .enum(["active", "deleted"])
    .optional()
    .describe(
      "Filter by lifecycle status. Deleted rows require delete permission.",
    ),
  includeTools: z
    .preprocess((val) => val !== "false" && val !== false, z.boolean())
    .optional()
    .describe(
      "Attach each agent's assigned tools. Defaults to true. Pass false from callers that only need the roster itself — the tool refs carry every tool's name and description, which on an organization of any size is the great majority of this response's bytes. Agents come back with an empty `tools` array when it is off, meaning 'not requested' rather than 'none assigned'.",
    ),
  view: z
    .enum(["chat"])
    .optional()
    .describe(
      "Return the lightweight agent fields needed to initialize chat. Large embedded icons, system prompts, sharing metadata, and unrelated list hydration are omitted; fetch an individual agent before editing it.",
    ),
});

/** Shared by every options route; IDs stay short enough for the request line. */
const AgentOptionsQuerySchema = AgentRosterQuerySchema.omit({
  view: true,
  includeTools: true,
}).extend({
  ids: z
    .preprocess(
      (value) => (typeof value === "string" ? value.split(",") : value),
      z.array(z.uuid()).max(AGENT_OPTIONS_MAX_IDS),
    )
    .optional(),
});

/** Every response is one bounded page. */
const AgentOptionsListQuerySchema = AgentOptionsQuerySchema.extend({
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(AGENT_OPTIONS_MAX_PAGE_SIZE)
    .default(100),
  cursor: z.string().optional(),
});

/** Types whose `*` read grant lets a roster skip per-row read probes. */
const WILDCARD_READ_CANDIDATE_TYPES: AgentType[] = [
  "agent",
  "profile",
  "mcp_gateway",
];

type AgentRosterRequest = {
  query: z.infer<typeof AgentRosterQuerySchema>;
  userId: string;
  organizationId: string;
  optionsView?: boolean;
  ids?: string[];
};

/** The chat roster's filter: internal, non-built-in agents, no tools. */
const CHAT_ROSTER_QUERY = {
  agentType: "agent",
  excludeBuiltIn: true,
  includeTools: false,
  view: "chat",
} as const;

async function getPermittedAgentRosterOptions(params: AgentRosterRequest) {
  const { userId, organizationId } = params;
  const {
    agentType,
    agentTypes,
    excludeBuiltIn,
    scope,
    excludeOtherPersonalAgents,
    status,
    includeTools,
    view,
  } = params.query;
  // Determine the effective type filter
  const effectiveTypes = agentTypes || (agentType ? [agentType] : undefined);

  // Single DB query for all permission checks
  const checker = await getAgentTypePermissionChecker({
    userId,
    organizationId,
  });

  const permittedTypes = getPermittedAgentTypesForList({
    checker,
    effectiveTypes,
    status,
  });

  // Check admin for the specific type(s) being queried, or any type if unfiltered
  const isAdmin = effectiveTypes
    ? effectiveTypes.length === 1
      ? checker.isAdmin(effectiveTypes[0])
      : checker.hasAnyAdminPermission()
    : checker.hasAnyAdminPermission();

  const options = {
    authorization: {
      organizationId,
      baseReadTypes: checker.getAgentTypesWithPermission("read"),
      wildcardReadTypes: WILDCARD_READ_CANDIDATE_TYPES.filter((agentType) =>
        checker.allowsScoped({ agentType, agentId: "*", action: "read" }),
      ),
    },
    // agentTypes takes precedence over agentType
    agentType: agentTypes || permittedTypes ? undefined : agentType,
    agentTypes: permittedTypes ?? agentTypes,
    excludeBuiltIn,
    scope: scope && scope !== "built_in" ? (scope as AgentScope) : undefined,
    excludeOtherPersonalAgents: isAdmin
      ? excludeOtherPersonalAgents
      : undefined,
    status,
    includeTools,
    view: params.optionsView ? "options" : view,
    ids: params.ids,
  } satisfies Parameters<typeof AgentModel.findAll>[2];
  return { userId, isAgentAdmin: isAdmin, options };
}
