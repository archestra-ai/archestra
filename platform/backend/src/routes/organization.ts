// This file contains Enterprise regions licensed under LICENSE_ENTERPRISE.
import {
  ARCHESTRA_MCP_CATALOG_ID,
  AUTO_PROVISIONED_INVITATION_STATUS,
  CursorQuerySchema,
  createCursorPaginatedResponseSchema,
  getArchestraMcpServerName,
  McpRuntimeTierSettingsSchema,
  ResolvedMcpRuntimeTiersSchema,
  RouteId,
  resolveMcpRuntimeTiers,
} from "@archestra/shared";
import { and, desc, eq, inArray, like, notExists, sql } from "drizzle-orm";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { updateAgentSettings } from "@/agents/organization-agent-settings";
import { archestraMcpBranding } from "@/archestra-mcp-server/branding";
import { hasPermission } from "@/auth";
import { describeOrganizationDefaultModel } from "@/auto-routing/organization-default";
import config from "@/config";
import db, { schema, withDbTransaction } from "@/database";
// SPDX-SnippetBegin
// SPDX-SnippetCopyrightText: 2026 Archestra Inc.
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-SnippetEnd
import {
  InteractionModel,
  InternalMcpCatalogModel,
  KbConnectorDocumentCountModel,
  KbDocumentModel,
  KnowledgeBaseConnectorModel,
  McpToolCallModel,
  MemberModel,
  OrganizationModel,
  ToolModel,
} from "@/models";
import { openappaBatteriesService } from "@/openappa/batteries";
import {
  countHiddenAgentsBlockingDefault,
  listRuntimeAgentsInheritingOrganizationDefault,
} from "@/services/agent-runtime/model-compatibility";
import { organizationAgentRuntimeTiers } from "@/services/agent-runtime/runtime-tiers";
import { knowledgeSettingsService } from "@/services/knowledge-settings";
import {
  organizationMcpRuntimeTiers,
  prepareMcpRuntimeTierChange,
} from "@/services/mcp-runtime-tier-settings";
import { removeMemberTarget } from "@/services/member-removal";
import { getMember } from "@/services/organization-member";
import { syncBuiltInAgents } from "@/services/seed";
import {
  AgentRuntimeTiersResponseSchema,
  ApiError,
  AppearanceSettingsSchema,
  CompleteOnboardingSchema,
  constructResponseSchema,
  KeywordRankingStatusSchema,
  OrganizationDefaultModelSchema,
  SelectOrganizationSchema,
  UpdateAgentSettingsSchema,
  UpdateAppearanceSettingsSchema,
  UpdateAuthSettingsSchema,
  UpdateConnectionSettingsSchema,
  UpdateDefaultEnvironmentSchema,
  UpdateKubernetesDefaultsSchema,
  UpdateIntegrationSettingsSchema,
  UpdateKnowledgeSettingsSchema,
  UpdateMcpSettingsSchema,
  UpdateSecuritySettingsSchema,
  UpdateSkillsSettingsSchema,
} from "@/types";

import {
  getOrganizationSettings,
  updateAuthSettings,
  updateConnectionSettings,
  updateDefaultEnvironment,
  updateKubernetesDefaults,
  updateKnowledgeSettings,
  updateMcpSettings,
  updateSecuritySettings,
  updateSkillsSettings,
} from "@/services/organization-settings";

import { updateIntegrationSettings } from "@/agents/organization-integration-settings";
const organizationRoutes: FastifyPluginAsyncZod = async (fastify) => {
  fastify.get(
    "/api/organization",
    {
      schema: {
        operationId: RouteId.GetOrganization,
        description: "Get organization details",
        tags: ["Organization"],
        querystring: z.object({
          images: z
            .enum(["include", "omit"])
            .default("include")
            .describe(
              "`omit` returns the logos and the favicon as null. They can be megabytes; the appearance settings carry them.",
            ),
        }),
        response: constructResponseSchema(SelectOrganizationSchema),
      },
    },
    async ({ organizationId, query }, reply) => {
      return reply.send(
        await getOrganizationSettings({ organizationId, images: query.images }),
      );
    },
  );

  fastify.get(
    "/api/organization/default-model",
    {
      schema: {
        operationId: RouteId.GetOrganizationDefaultModel,
        description:
          "Get the model agents and chats on the organization default run on, and the tiers auto routing routes them across",
        tags: ["Organization"],
        querystring: z.object({ forChat: z.literal("true").optional() }),
        response: constructResponseSchema(OrganizationDefaultModelSchema),
      },
    },
    async ({ organizationId, user, query }, reply) =>
      reply.send(
        await describeOrganizationDefaultModel(
          organizationId,
          query.forChat ? user.id : undefined,
        ),
      ),
  );

  fastify.patch(
    "/api/organization/appearance-settings",
    {
      schema: {
        operationId: RouteId.UpdateAppearanceSettings,
        description: "Update appearance settings",
        tags: ["Organization"],
        body: UpdateAppearanceSettingsSchema,
        response: constructResponseSchema(SelectOrganizationSchema),
      },
    },
    async ({ organizationId, body, user }, reply) => {
      const currentOrganization =
        await OrganizationModel.getById(organizationId);
      if (!currentOrganization) {
        throw new ApiError(404, "Organization not found");
      }

      // SPDX-SnippetBegin
      // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
      // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
      if (
        config.enterpriseFeatures.fullWhiteLabeling &&
        body.appName !== undefined
      ) {
        // The built-in tools take their prefix from appName; one an MCP server
        // already gives its tools would route calls to either of them.
        const serverName = getArchestraMcpServerName({
          appName: body.appName,
          fullWhiteLabeling: true,
        });
        if (
          serverName !== archestraMcpBranding.serverName &&
          (await InternalMcpCatalogModel.findRootByNameInOrg({
            name: serverName,
            organizationId,
          }))
        )
          throw new ApiError(
            409,
            `An MCP server already gives its tools the "${serverName}" prefix this app name would give the built-in tools.`,
            "catalog_name_conflict",
          );
      }
      // SPDX-SnippetEnd

      const { designForEveryone, ...settings } = body;
      const organization = await OrganizationModel.patch(organizationId, {
        ...settings,
        ...(designForEveryone && {
          designReset: {
            design: designForEveryone,
            at: new Date().toISOString(),
          },
        }),
      });

      if (!organization) {
        throw new ApiError(404, "Organization not found");
      }

      // SPDX-SnippetBegin
      // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
      // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
      if (
        config.enterpriseFeatures.fullWhiteLabeling &&
        (body.appName !== undefined || body.iconLogo !== undefined)
      ) {
        // appName renames the built-in tool/server names, and iconLogo updates
        // the built-in catalog metadata shown across the UI.
        const appNameChanged =
          currentOrganization.appName !== organization.appName;
        const iconChanged =
          currentOrganization.iconLogo !== organization.iconLogo;

        if (appNameChanged || iconChanged) {
          const renamedTools = await ToolModel.syncArchestraBuiltInCatalog({
            organization: organization,
          });
          // A saved policy's `archestra` alias spells the old prefix.
          if (renamedTools.length > 0)
            await openappaBatteriesService.onCatalogPrefixesRenamed({
              catalogId: ARCHESTRA_MCP_CATALOG_ID,
              // The built-in catalog is global: every organization spells it.
              organizationId: null,
              userId: user.id,
              renamedTools,
            });
        }

        // appName is baked into the built-in agents' names and the built-in
        // skills' stored rows (name, body,
        // tool-prefix references), so re-brand them now — without this the
        // catalog/load_skill output only updates after a backend restart. A
        // pristine copy auto-rebrands; an admin-edited copy is preserved.
        if (appNameChanged) {
          await syncBuiltInAgents([organization.id]);
        }
      }
      // SPDX-SnippetEnd

      return reply.send(organization);
    },
  );

  fastify.patch(
    "/api/organization/security-settings",
    {
      schema: {
        operationId: RouteId.UpdateSecuritySettings,
        description:
          "Update security settings (default tool guardrails, chat file uploads)",
        tags: ["Organization"],
        body: UpdateSecuritySettingsSchema,
        response: constructResponseSchema(SelectOrganizationSchema),
      },
    },
    async ({ organizationId, body, user }, reply) => {
      return reply.send(
        await updateSecuritySettings({ organizationId, userId: user.id, body }),
      );
    },
  );

  fastify.patch(
    "/api/organization/mcp-settings",
    {
      schema: {
        operationId: RouteId.UpdateMcpSettings,
        // SPDX-SnippetBegin
        // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
        // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
        description:
          "Update MCP settings (online catalog availability, idle hibernation)",
        // SPDX-SnippetEnd
        tags: ["Organization"],
        body: UpdateMcpSettingsSchema,
        response: constructResponseSchema(SelectOrganizationSchema),
      },
    },
    async ({ organizationId, body }, reply) => {
      return reply.send(await updateMcpSettings({ organizationId, body }));
    },
  );

  fastify.patch(
    "/api/organization/skills-settings",
    {
      schema: {
        operationId: RouteId.UpdateSkillsSettings,
        description: "Update Skills settings (online catalog availability)",
        tags: ["Organization"],
        body: UpdateSkillsSettingsSchema,
        response: constructResponseSchema(SelectOrganizationSchema),
      },
    },
    async ({ organizationId, body }, reply) => {
      return reply.send(await updateSkillsSettings({ organizationId, body }));
    },
  );

  fastify.get(
    "/api/organization/mcp-runtime-tiers",
    {
      schema: {
        operationId: RouteId.GetMcpRuntimeTiers,
        description: "The organization's independent MCP CPU/RAM tiers",
        tags: ["Organization"],
        response: constructResponseSchema(ResolvedMcpRuntimeTiersSchema),
      },
    },
    async ({ organizationId }, reply) =>
      reply.send(await organizationMcpRuntimeTiers(organizationId)),
  );

  fastify.patch(
    "/api/organization/mcp-runtime-tiers",
    {
      schema: {
        operationId: RouteId.UpdateMcpRuntimeTiers,
        description: "Manage independent MCP CPU/RAM tiers",
        tags: ["Organization"],
        body: McpRuntimeTierSettingsSchema.nullable(),
        response: constructResponseSchema(ResolvedMcpRuntimeTiersSchema),
      },
    },
    async ({ organizationId, body }, reply) => {
      const settings = await withDbTransaction(async (tx) => {
        const prepared = await prepareMcpRuntimeTierChange({
          organizationId,
          input: body,
          tx,
        });
        await prepared.write(tx);
        const organization = await OrganizationModel.patchInTransaction({
          id: organizationId,
          data: { mcpRuntimeTiers: prepared.settings },
          tx,
        });
        if (!organization) throw new ApiError(404, "Organization not found");
        return prepared.settings;
      }).finally(() =>
        OrganizationModel.invalidateSettingsCaches(organizationId),
      );
      return reply.send(resolveMcpRuntimeTiers(settings));
    },
  );

  fastify.get(
    "/api/organization/agent-runtime-tiers",
    {
      schema: {
        operationId: RouteId.GetAgentRuntimeTiers,
        description:
          "The organization's Agent Runtime tiers in effect, smallest first: each tier's name, CPU, memory, the spares it keeps ready, and the default tier",
        tags: ["Organization"],
        response: constructResponseSchema(AgentRuntimeTiersResponseSchema),
      },
    },
    async ({ organizationId }, reply) => {
      return reply.send({
        ...(await organizationAgentRuntimeTiers(organizationId)),
        defaultWorkspaceGiB: config.agentRuntime.workspaceStorageGiB,
      });
    },
  );

  fastify.get(
    "/api/organization/agent-settings/default-model-dependents",
    {
      schema: {
        operationId: RouteId.GetDefaultModelRuntimeDependents,
        description:
          "Agent Runtime agents the caller can read that run on the organization's default model (no usable model of their own), with the runtime each one uses and whether the caller may give it a model",
        tags: ["Organization"],
        querystring: z.object({
          /** A candidate default (models.id) to count hidden blockers for. */
          modelId: z.string().uuid().optional(),
        }),
        response: constructResponseSchema(
          z.object({
            agents: z.array(
              RuntimeDependentSchema.extend({
                id: z.string(),
                name: z.string(),
                /** Whether the caller may give this agent a model of its own. */
                canUpdate: z.boolean(),
              }),
            ),
            /**
             * How many agents the caller can't read couldn't run `modelId`
             * (0 without one): the only thing it learns about them.
             */
            hiddenBlockingCount: z.number().int(),
          }),
        ),
      },
    },
    async ({ organizationId, user, query }, reply) => {
      const [{ agents }, hiddenBlockingCount] = await Promise.all([
        listRuntimeAgentsInheritingOrganizationDefault({
          organizationId,
          userId: user.id,
        }),
        query.modelId
          ? countHiddenAgentsBlockingDefault({
              organizationId,
              userId: user.id,
              modelId: query.modelId,
            })
          : 0,
      ]);
      return reply.send({ agents, hiddenBlockingCount });
    },
  );

  fastify.patch(
    "/api/organization/agent-settings",
    {
      schema: {
        operationId: RouteId.UpdateAgentSettings,
        description:
          "Update agent settings (default model or auto routing, default agent, skill slash commands, Agent Runtime tiers)",
        tags: ["Organization"],
        body: UpdateAgentSettingsSchema,
        response: constructResponseSchema(SelectOrganizationSchema),
      },
    },
    async ({ organizationId, body, user }, reply) => {
      return reply.send(
        await updateAgentSettings({ organizationId, userId: user.id, body }),
      );
    },
  );

  fastify.patch(
    "/api/organization/connection-settings",
    {
      schema: {
        operationId: RouteId.UpdateConnectionSettings,
        description:
          "Update /connection admin settings (default gateway, hidden clients, skills/LLM proxy availability)",
        tags: ["Organization"],
        body: UpdateConnectionSettingsSchema,
        response: constructResponseSchema(SelectOrganizationSchema),
      },
    },
    async ({ organizationId, body }, reply) => {
      return reply.send(
        await updateConnectionSettings({ organizationId, body }),
      );
    },
  );

  fastify.patch(
    "/api/organization/integration-settings",
    {
      schema: {
        operationId: RouteId.UpdateIntegrationSettings,
        description:
          "Customize the built-in integration catalogs: hide model providers, messaging channels, knowledge connectors, or coding agent templates, order coding agent templates, and override model provider labels. Omitted catalogs are left unchanged; null clears a catalog's overrides.",
        tags: ["Organization"],
        body: UpdateIntegrationSettingsSchema,
        response: constructResponseSchema(SelectOrganizationSchema),
      },
    },
    async ({ organizationId, body }, reply) => {
      return reply.send(
        await updateIntegrationSettings({ organizationId, body }),
      );
    },
  );

  fastify.patch(
    "/api/organization/default-environment",
    {
      schema: {
        operationId: RouteId.UpdateDefaultEnvironment,
        description:
          "Configure the implicit default environment (the deployment target referenced by internal_mcp_catalog.environment_id = null). Pass null for name to reset to the built-in 'Default' label, or null for namespace to unset it. Omitted fields are left unchanged. When the namespace or network policy changes and the runtime is enabled, all default-environment MCP servers are reconciled.",
        tags: ["Organization"],
        body: UpdateDefaultEnvironmentSchema,
        response: constructResponseSchema(SelectOrganizationSchema),
      },
    },
    async ({ organizationId, body }, reply) => {
      return reply.send(
        await updateDefaultEnvironment({ organizationId, body }),
      );
    },
  );

  fastify.patch(
    "/api/organization/kubernetes-defaults",
    {
      schema: {
        operationId: RouteId.UpdateKubernetesDefaults,
        description:
          "Configure where the organization's pods run when nothing more specific says: the namespace and node pool for Agent Runtime pods, the node pool for privileged runs, and the node pool for self-hosted MCP servers. An Agent's own choice and its environment's come first. Omitted fields are left unchanged; null clears one. Changing the MCP server node pool restarts the MCP servers that follow it.",
        tags: ["Organization"],
        body: UpdateKubernetesDefaultsSchema,
        response: constructResponseSchema(SelectOrganizationSchema),
      },
    },
    async ({ organizationId, body }, reply) => {
      return reply.send(
        await updateKubernetesDefaults({ organizationId, body }),
      );
    },
  );

  fastify.patch(
    "/api/organization/auth-settings",
    {
      schema: {
        operationId: RouteId.UpdateAuthSettings,
        description: "Update organization Auth settings",
        tags: ["Organization"],
        body: UpdateAuthSettingsSchema,
        response: constructResponseSchema(SelectOrganizationSchema),
      },
    },
    async ({ organizationId, body, user }, reply) => {
      return reply.send(
        await updateAuthSettings({ organizationId, userId: user.id, body }),
      );
    },
  );

  fastify.patch(
    "/api/organization/knowledge-settings",
    {
      schema: {
        operationId: RouteId.UpdateKnowledgeSettings,
        description: "Update knowledge settings (embedding model)",
        tags: ["Organization"],
        body: UpdateKnowledgeSettingsSchema,
        response: constructResponseSchema(SelectOrganizationSchema),
      },
    },
    async ({ organizationId, body }, reply) => {
      return reply.send(
        await updateKnowledgeSettings({ organizationId, body }),
      );
    },
  );

  fastify.post(
    "/api/organization/knowledge-settings/drop-embedding",
    {
      schema: {
        operationId: RouteId.DropEmbeddingConfig,
        description:
          "Drop the embedding configuration, deleting all KB documents and resetting connector checkpoints",
        tags: ["Organization"],
        response: constructResponseSchema(SelectOrganizationSchema),
      },
    },
    async ({ organizationId }, reply) => {
      const currentOrg = await OrganizationModel.getById(organizationId);
      if (!currentOrg?.embeddingChatApiKeyId || !currentOrg?.embeddingModel) {
        throw new ApiError(
          400,
          "Embedding configuration is not locked — nothing to drop",
        );
      }

      // Delete all KB documents (chunks cascade via FK)
      await KbDocumentModel.deleteByOrganization(organizationId);
      await KbConnectorDocumentCountModel.refreshForOrganization({
        organizationId,
      });

      // Reset connector checkpoints so next sync does a full re-ingest
      await KnowledgeBaseConnectorModel.resetCheckpointsByOrganization(
        organizationId,
      );

      // Clear embedding config
      const organization = await OrganizationModel.patch(organizationId, {
        embeddingModel: null,
        embeddingChatApiKeyId: null,
      });

      if (!organization) {
        throw new ApiError(404, "Organization not found");
      }

      return reply.send(organization);
    },
  );

  fastify.post(
    "/api/organization/knowledge-settings/test-embedding",
    {
      schema: {
        operationId: RouteId.TestEmbeddingConnection,
        description: "Test the embedding connection by embedding a sample text",
        tags: ["Organization"],
        body: z.object({
          embeddingChatApiKeyId: z.string().uuid(),
          embeddingModel: z.string().min(1),
        }),
        response: constructResponseSchema(
          z.object({
            success: z.boolean(),
            error: z.string().optional(),
          }),
        ),
      },
    },
    async ({ body, organizationId }, reply) => {
      const result = await knowledgeSettingsService.validateEmbeddingConfig({
        keyId: body.embeddingChatApiKeyId,
        model: body.embeddingModel,
        organizationId,
      });
      return reply.send({
        success: result.ok,
        ...(result.error ? { error: result.error } : {}),
      });
    },
  );

  fastify.post(
    "/api/organization/knowledge-settings/test-reranker",
    {
      schema: {
        operationId: RouteId.TestRerankerConnection,
        description:
          "Test the reranker connection with a sample structured-output call",
        tags: ["Organization"],
        body: z.object({
          rerankerChatApiKeyId: z.string().uuid(),
          rerankerModel: z.string().min(1),
        }),
        response: constructResponseSchema(
          z.object({
            success: z.boolean(),
            error: z.string().optional(),
          }),
        ),
      },
    },
    async ({ body, organizationId }, reply) => {
      const result = await knowledgeSettingsService.validateRerankerConfig({
        keyId: body.rerankerChatApiKeyId,
        model: body.rerankerModel,
        organizationId,
      });
      return reply.send({
        success: result.ok,
        ...(result.error ? { error: result.error } : {}),
      });
    },
  );

  fastify.get(
    "/api/organization/knowledge-settings/keyword-ranking-status",
    {
      schema: {
        operationId: RouteId.GetKeywordRankingStatus,
        description:
          "Where BM25 keyword ranking stands for the organization: whether " +
          "its corpus statistics cover every language with indexed " +
          "documents (until they do, keyword search ranks that language " +
          "with PostgreSQL's built-in ts_rank), when they were last rebuilt " +
          "and when the next rebuild is due",
        tags: ["Organization"],
        response: constructResponseSchema(KeywordRankingStatusSchema),
      },
    },
    async ({ organizationId }, reply) => {
      return reply.send(
        await knowledgeSettingsService.getKeywordRankingStatus(organizationId),
      );
    },
  );

  fastify.post(
    "/api/organization/knowledge-settings/test-ocr",
    {
      schema: {
        operationId: RouteId.TestOcrConnection,
        description:
          "Test the OCR configuration by sending a synthetic PDF page to the model",
        tags: ["Organization"],
        body: z.object({
          ocrChatApiKeyId: z.string().uuid(),
          ocrModel: z.string().min(1),
        }),
        response: constructResponseSchema(
          z.object({
            success: z.boolean(),
            error: z.string().optional(),
          }),
        ),
      },
    },
    async ({ body, organizationId }, reply) => {
      const result = await knowledgeSettingsService.validateOcrConfig({
        keyId: body.ocrChatApiKeyId,
        model: body.ocrModel,
        organizationId,
      });
      return reply.send({
        success: result.ok,
        ...(result.error ? { error: result.error } : {}),
      });
    },
  );

  fastify.post(
    "/api/organization/complete-onboarding",
    {
      schema: {
        operationId: RouteId.CompleteOnboarding,
        description: "Mark organization onboarding as complete",
        tags: ["Organization"],
        body: CompleteOnboardingSchema,
        response: constructResponseSchema(SelectOrganizationSchema),
      },
    },
    async ({ organizationId, body }, reply) => {
      const organization = await OrganizationModel.patch(organizationId, body);

      if (!organization) {
        throw new ApiError(404, "Organization not found");
      }

      return reply.send(organization);
    },
  );

  fastify.get(
    "/api/organization/onboarding-status",
    {
      schema: {
        operationId: RouteId.GetOnboardingStatus,
        description: "Check if organization onboarding is complete",
        tags: ["Organization"],
        response: constructResponseSchema(
          z.object({
            hasLlmProxyLogs: z.boolean(),
            hasMcpGatewayLogs: z.boolean(),
          }),
        ),
      },
    },
    async (_request, reply) => {
      // Check if onboarding is complete by checking if there are any logs
      const interactionCount = await InteractionModel.getCount();
      const mcpToolCallCount = await McpToolCallModel.getCount();

      return reply.send({
        hasLlmProxyLogs: interactionCount > 0,
        hasMcpGatewayLogs: mcpToolCallCount > 0,
      });
    },
  );

  /**
   * Get signup status for organization members.
   * Returns members that don't have an account record (auto-provisioned, haven't signed up),
   * along with the provider they were auto-provisioned from.
   */
  fastify.get(
    "/api/organization/members/signup-status",
    {
      schema: {
        operationId: RouteId.GetMemberSignupStatus,
        description:
          "Get which members have not completed signup (no account record). Pass `userIds` to ask about the members on screen instead of every member.",
        tags: ["Organization"],
        querystring: z.object({
          userIds: z
            .preprocess(
              (value) => (typeof value === "string" ? value.split(",") : value),
              z.array(z.string()).max(100),
            )
            .optional()
            .describe(
              "Only these members (comma-separated user IDs), such as the rows of one Users page. Without it, every member of the organization is checked.",
            ),
        }),
        response: constructResponseSchema(
          z.object({
            pendingSignupMembers: z.array(
              z.object({
                userId: z.string(),
                name: z.string().nullable(),
                email: z.string(),
                image: z.string().nullable(),
                role: z.string(),
                provider: z.string().nullable(),
                invitationId: z.string().nullable(),
                scimProvisioned: z
                  .boolean()
                  .describe(
                    "Whether an identity provider created the user through SCIM provisioning.",
                  ),
              }),
            ),
          }),
        ),
      },
    },
    async ({ organizationId, query }, reply) => {
      if (query.userIds && query.userIds.length === 0) {
        return reply.send({ pendingSignupMembers: [] });
      }

      const members = schema.membersTable;
      const users = schema.usersTable;
      const invitations = schema.invitationsTable;

      // The newest auto-provisioned invitation for the member's email, if
      // any: its status carries the provider ("auto-provisioned:<provider>")
      // and its id builds the sign-up link.
      const invitation = db
        .select({ id: invitations.id, status: invitations.status })
        .from(invitations)
        .where(
          and(
            eq(invitations.organizationId, members.organizationId),
            eq(invitations.email, users.email),
            like(invitations.status, `${AUTO_PROVISIONED_INVITATION_STATUS}%`),
          ),
        )
        .orderBy(desc(invitations.createdAt))
        .limit(1)
        .as("auto_provisioned_invitation");

      // One statement: the members (of one page, when `userIds` is given)
      // that have no account row yet, each with its invitation. This used to
      // read every member id, every account of those members and every
      // auto-provisioned invitation, then send every pending member of the
      // organization on each Users page load.
      const rows = await db
        .select({
          userId: members.userId,
          name: users.name,
          email: users.email,
          image: users.image,
          role: members.role,
          scimProvisioned: users.scimProvisioned,
          invitationId: invitation.id,
          invitationStatus: invitation.status,
        })
        .from(members)
        .innerJoin(users, eq(members.userId, users.id))
        .leftJoinLateral(invitation, sql`true`)
        .where(
          and(
            eq(members.organizationId, organizationId),
            notExists(
              db
                .select({ one: sql`1` })
                .from(schema.accountsTable)
                .where(eq(schema.accountsTable.userId, members.userId)),
            ),
            query.userIds ? inArray(members.userId, query.userIds) : undefined,
          ),
        );

      const pendingSignupMembers = rows.map((row) => {
        const parts = row.invitationStatus?.split(":") ?? [];
        return {
          userId: row.userId,
          name: row.name,
          email: row.email,
          image: row.image,
          role: row.role,
          provider: parts.length === 2 ? parts[1] : null,
          invitationId: row.invitationId ?? null,
          scimProvisioned: row.scimProvisioned !== null,
        };
      });

      return reply.send({ pendingSignupMembers });
    },
  );

  /**
   * Delete an auto-provisioned member who hasn't completed signup.
   * Removes the member, invitation, user token, and user record.
   */
  fastify.delete(
    "/api/organization/members/:userId/pending-signup",
    {
      schema: {
        operationId: RouteId.DeletePendingSignupMember,
        description:
          "Delete an auto-provisioned member who hasn't completed signup",
        tags: ["Organization"],
        params: z.object({ userId: z.string() }),
        response: constructResponseSchema(z.object({ success: z.boolean() })),
      },
    },
    async ({ organizationId, params, user }, reply) => {
      const result = await removeMemberTarget({
        organizationId,
        actorUserId: user.id,
        target: { kind: "pendingSignup", id: params.userId },
      });

      if (result.status === "classification_changed") {
        throw new ApiError(
          400,
          "Cannot delete a member who has already completed signup",
        );
      }
      if (result.status === "self") {
        throw new ApiError(400, "You cannot remove your own account");
      }
      if (result.status === "not_found") {
        throw new ApiError(404, "User not found");
      }
      await openappaBatteriesService.recompileOrganizations([organizationId]);

      return reply.send({ success: true });
    },
  );

  fastify.get(
    "/api/organization/member-options",
    {
      schema: {
        operationId: RouteId.GetOrganizationMemberOptions,
        description:
          "Search visible organization member identities in bounded pages. The same directory visibility applies: member:read sees all members; other authenticated callers see only teammates.",
        tags: ["Organization"],
        querystring: CursorQuerySchema.extend({
          search: z.string().optional(),
          searchMode: z
            .enum(["name", "name_or_email"])
            .default("name_or_email"),
          ids: z
            .preprocess(
              (value) => (typeof value === "string" ? value.split(",") : value),
              z.array(z.string().min(1)).max(100),
            )
            .optional(),
          emails: z
            .preprocess(
              (value) => (typeof value === "string" ? value.split(",") : value),
              z.array(z.string().min(1)).max(100),
            )
            .optional(),
        }),
        response: constructResponseSchema(
          createCursorPaginatedResponseSchema(
            z.object({ id: z.string(), name: z.string(), email: z.string() }),
          ),
        ),
      },
    },
    async ({ organizationId, user, headers, serviceAccount, query }, reply) => {
      const { success: canSeeAllMembers } = await hasPermission(
        { member: ["read"] },
        headers,
        serviceAccount,
        { userId: user.id, organizationId },
      );
      return reply.send(
        await MemberModel.findOptions({
          organizationId,
          viewerId: user.id,
          canSeeAllMembers,
          pagination: { limit: query.limit, cursor: query.cursor },
          search: query.search,
          searchMode: query.searchMode,
          ids: query.ids,
          emails: query.emails,
        }),
      );
    },
  );

  fastify.get(
    "/api/organization/members/:idOrEmail",
    {
      schema: {
        operationId: RouteId.GetOrganizationMember,
        description:
          "Get a member of the organization by user ID or email address",
        tags: ["Organization"],
        params: z.object({
          idOrEmail: z.string().min(1).describe("User ID or email address"),
        }),
        response: constructResponseSchema(
          z.object({
            id: z.string(),
            name: z.string(),
            email: z.string(),
            role: z.string(),
          }),
        ),
      },
    },
    async ({ organizationId, params: { idOrEmail } }, reply) => {
      return reply.send(await getMember({ idOrEmail, organizationId }));
    },
  );

  fastify.get(
    "/api/organization/appearance-settings",
    {
      schema: {
        operationId: RouteId.GetAppearanceSettings,
        description: "Get organization appearance settings",
        tags: ["Organization"],
        response: constructResponseSchema(AppearanceSettingsSchema),
      },
    },
    async (_request, reply) => {
      return reply.send(await OrganizationModel.getAppearanceSettings());
    },
  );
};

export default organizationRoutes;

// === Internal helpers ===

/** An inheriting Agent Runtime agent's runtime, as far as a default model goes. */
const RuntimeDependentSchema = z.object({
  runtimeCommand: z.array(z.string()).nullable(),
  inferenceProtocol: z.enum(["openai_responses", "openai_chat", "anthropic"]),
  /** Absent when Claude Code picks the authentication automatically. */
  claudeCodeAuthentication: z.enum(["provider", "subscription"]).optional(),
});
