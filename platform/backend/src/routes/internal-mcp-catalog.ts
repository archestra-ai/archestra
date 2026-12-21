import {
  calculatePaginationMeta,
  catalogToolPrefix,
  classifyMcpRuntimeAlert,
  createMcpServerAlertFingerprint,
  createPaginatedResponseSchema,
  isBuiltInCatalogId,
  isPermissionActionGranted,
  MAX_BULK_IDS,
  mcpRuntimeAlertSource,
  PaginationQuerySchema,
  type Permissions,
  ResourceAccessQuerySchema,
  ResourceOwnerQuerySchema,
  ResourcePermissionActionSchema,
  ResourcePermissionGrantSchema,
  ResourceSharedWithQuerySchema,
  RouteId,
} from "@archestra/shared";
import type { FastifyRequest } from "fastify";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { hasPermission } from "@/auth";
import {
  assertLabelsWritable,
  assertNotManaged,
  labelsForCopy,
} from "@/auth/iac-managed-lock";
import {
  getMcpCatalogPermissionChecker,
  isMcpInstallationAdmin,
  withCatalogTeamFkErrorMapped,
} from "@/auth/mcp-catalog-permissions";
import { RequestLookups } from "@/auth/request-lookups";
import { userHasPermission } from "@/auth/utils";
import config from "@/config";
// SPDX-SnippetBegin
// SPDX-SnippetCopyrightText: 2026 Archestra Inc.
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import { McpServerRuntimeManager } from "@/k8s/mcp-server-runtime";
// SPDX-SnippetEnd
import {
  generateDeploymentYamlTemplate,
  mergeLocalConfigIntoYaml,
  validateDeploymentYaml,
} from "@/k8s/mcp-server-runtime/k8s-yaml-generator";
import mcpServerRuntimeManager from "@/k8s/mcp-server-runtime/manager";
import logger from "@/logging";
import {
  AppModel,
  EnvironmentModel,
  InternalMcpCatalogModel,
  McpCatalogLabelModel,
  McpServerAlertMuteModel,
  McpServerModel,
  TeamModel,
  ToolModel,
} from "@/models";
import {
  catalogNameAudienceFromGrants,
  type RegistryListFilters,
  type RegistryListOptions,
  type RegistrySorting,
} from "@/models/internal-mcp-catalog";
import McpCatalogTeamModel from "@/models/mcp-catalog-team";
import type { RegistryInstallRow } from "@/models/mcp-server";
import { resourceAccessSelection } from "@/models/resource-permission-subject";
import { openappaBatteriesService } from "@/openappa/batteries";
import { toMcpOperationApiError } from "@/routes/mcp-operation-error";
import { isPredefinedAdmin } from "@/services/agent-tool-assignment";
import { CredentialAccess } from "@/services/credential-access";
import { preflightMcpCredentials } from "@/services/credentials";
import { desktopBridgeControlService } from "@/services/desktop-mcp/desktop-bridge-control";
import {
  assertCanAssignEnvironment,
  assertRemoteServerUrlAllowedByNetworkPolicy,
  assertValuesMatchEnvironmentRegex,
  collectStaticEnvValues,
  collectStaticUserConfigValues,
  resolveDefaultEnvironmentForNewResource,
} from "@/services/environments/environment";
import {
  assertCanManageMcpDeployment,
  assertCanWriteMcpDeploymentYaml,
} from "@/services/mcp-advanced-settings";
import {
  deleteMcpCatalogItem,
  deleteMcpCatalogItemByName,
} from "@/services/mcp-catalog-deletion";
import {
  extractLocalConfigSecrets,
  moveEnterpriseManagedOverrideSecrets,
  upsertCatalogClientSecretValue,
} from "@/services/mcp-catalog-secrets";
import { assertSharedEnvironmentsAcceptable } from "@/services/mcp-catalog-shared-environments";
import { refreshCatalogImage } from "@/services/mcp-image-refresh";
import { flagImageApprovalRequired } from "@/services/mcp-install-policy";
import {
  computeRegistryAttentionTiers,
  loadRegistryIssueIndex,
} from "@/services/mcp-registry-attention";
import { reinstallMultitenantCatalog } from "@/services/mcp-reinstall";
import { decorateMcpServerListEntries } from "@/services/mcp-server-list";
import { reconcileSharedEnvironmentReplicasInBackground } from "@/services/mcp-shared-environment-replicas";
import {
  assertServerGuardrailsCanBeRestored,
  assertServerGuardrailsCanFollow,
  assertServerNameUnbound,
  carryServerGuardrails,
  restoreServerGuardrails,
  serverRemovalBy,
} from "@/services/openappa-server-carry-over";
import { transferResourceOwnership } from "@/services/resource-ownership";
import { ResourcePermissions } from "@/services/resource-permissions";
import {
  ApiError,
  CreateInternalMcpCatalogBodySchema,
  constructResponseSchema,
  createSortingQuerySchema,
  DeleteObjectResponseSchema,
  type InternalMcpCatalog,
  ListInternalMcpCatalogSchema,
  McpCredentialBlockerSchema,
  type McpServer,
  McpServerAlertMuteSchema,
  type McpServerDismissibleAlertKind,
  McpServerDismissibleAlertKindSchema,
  McpServerListEntrySchema,
  MuteMcpServerAlertBodySchema,
  SelectInternalMcpCatalogSchema,
  SelectMcpServerSchema,
  UnmuteMcpServerAlertQuerySchema,
  UuidIdSchema,
} from "@/types";
import {
  type CarriedGuardrails,
  CarriedGuardrailsSchema,
} from "@/types/openappa-github-sync";
import {
  catalogIconUrl,
  replyWithIconImage,
  splitListIcon,
} from "@/utils/servable-icon";
import {
  broadcastMcpInstallationStatus,
  broadcastMcpServersChanged,
} from "@/websocket";

// Match the schema from getMcpServerTools endpoint
import {
  autoReinstallInstallsInBackground,
  boundCredentialKeys,
  cascadeReinstallForCatalog,
  UpdateMcpCatalogItemBodySchema,
  updateMcpCatalogItem,
} from "@/services/mcp-catalog-update";
const ToolWithAssignedAgentCountSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  parameters: z.record(z.string(), z.any()),
  createdAt: z.coerce.date(),
  // Domain group id for built-in Archestra tools (drives the grouped
  // tool-picker UI); null for external MCP tools.
  group: z.string().nullable(),
  assignedAgentCount: z.number(),
  assignedAgents: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
    }),
  ),
});

/**
 * The minimum a tool picker needs to group tools by server and resolve saved
 * per-tool selections: no parameters, no descriptions, no assignment fan-out.
 * Keeping the batched route this lean is the point — the payload it replaces
 * was one full tool list (with per-tool assigned-agent rows) per catalog item.
 */
const CatalogToolReferenceSchema = z.object({
  id: z.string(),
  name: z.string(),
  catalogId: z.string(),
});

const MCP_REGISTRY_SORT_KEYS = [
  "name",
  "createdAt",
  "toolCount",
  "attention",
  "issueAge",
] as const;

/** Label keys one registry list request may filter by. */
const MAX_REGISTRY_LABEL_KEYS = 50;

/**
 * Filters and order of the registry list. A POST body rather than a query
 * string: the attention orders carry the browser's ranked catalog ids, which
 * can outgrow a URL on a large registry.
 */
const McpRegistryQueryBodySchema = createSortingQuerySchema(
  MCP_REGISTRY_SORT_KEYS,
).extend({
  search: z.string().trim().max(256).optional(),
  searchDescriptions: z
    .boolean()
    .optional()
    .describe("Match the search against descriptions too, not only names."),
  // Each key is one more EXISTS in the query.
  labels: z
    .record(z.string().max(256), z.array(z.string().max(256)).max(100))
    .refine((labels) => Object.keys(labels).length <= MAX_REGISTRY_LABEL_KEYS, {
      message: `At most ${MAX_REGISTRY_LABEL_KEYS} label keys`,
    })
    .optional(),
  access: ResourceAccessQuerySchema,
  sharedWith: ResourceSharedWithQuerySchema,
  owner: ResourceOwnerQuerySchema,
  environmentIds: z
    .array(z.string().uuid())
    .max(500)
    .optional()
    .describe(
      "Items in these environments. An empty list matches nothing; omit it for every environment.",
    ),
  // User ids are not UUIDs (the auth library makes its own), so only a length.
  authorIds: z.array(z.string().min(1).max(256)).max(500).optional(),
  authorServiceAccountIds: z
    .array(z.string().uuid())
    .max(500)
    .optional()
    .describe(
      "Items created by these service accounts. With authorIds, either matches.",
    ),
  installState: z
    .enum(["installed", "not-installed"])
    .optional()
    .describe(
      "Installed: the caller can see and use an install of the item. Omit for both.",
    ),
  catalogIds: z
    .array(z.string().uuid())
    .max(10_000)
    .optional()
    .describe(
      "Only these items. An empty list matches nothing; omit it for every item.",
    ),
  includeBuiltIn: z
    .boolean()
    .optional()
    .describe("Also list the built-in MCP server entry."),
  includeDefaultEnvironment: z
    .boolean()
    .optional()
    .describe(
      "With environmentIds: also match items in the Default environment (no environment).",
    ),
  includeApps: z
    .boolean()
    .optional()
    .describe(
      "Also list app backing entries (with appId and appEnabled). Needs app:read; ignored without it.",
    ),
  rankTiers: z
    .array(z.array(z.string().uuid()).max(10_000))
    .max(1_000)
    .optional()
    .describe(
      "Catalog ids ranked by the caller, tier by tier, for the attention and issueAge orders. Unranked items follow the last tier. These two orders always put the first tier first; sortDirection does not apply to them.",
    ),
});

/**
 * One registry list row: only what the list's table and cards read. The
 * install and edit flows load the full item by id when they open.
 */
const McpRegistryRowSchema = ListInternalMcpCatalogSchema.pick({
  id: true,
  name: true,
  serverType: true,
  multitenant: true,
  scope: true,
  authorId: true,
  authorName: true,
  description: true,
  labels: true,
  teams: true,
  environmentId: true,
  sharedEnvironmentIds: true,
  toolCount: true,
  skillCount: true,
  providesUi: true,
  providesSkills: true,
  catalogReinstallRequired: true,
  dynamicConnectionMcpServerId: true,
  appId: true,
  appEnabled: true,
  docsUrl: true,
  desktopConfig: true,
}).extend({
  /** An emoji icon; image icons are served from `iconUrl` instead. */
  icon: z.string().nullable(),
  iconUrl: z.string().nullable(),
  alertMutes: z.array(McpServerAlertMuteSchema),
  effectiveActions: z.array(ResourcePermissionActionSchema),
  imageApprovalRequired: z.boolean(),
  /** An environment variable is bound to a stored credential. */
  bindsCredential: z.boolean(),
  enterpriseManaged: z.boolean(),
  /**
   * What connecting this item asks of the person: an account sign-in, or a
   * number of settings to fill in. Lets a picker say so without loading the
   * item's full configuration.
   */
  setupNeeds: z.object({
    signIn: z.boolean(),
    settings: z.number().int(),
  }),
  install: z.object({
    /** Installs of this item the caller can see. */
    visibleCount: z.number().int(),
    /** One of them is usable by the caller. */
    installedForViewer: z.boolean(),
    /** The install that stands in for the item in list actions. */
    primaryServerId: z.string().nullable(),
  }),
});

/**
 * Loaded on every page for the sidebar count, so fields that are null (or an
 * empty list) for nearly every row are left out rather than sent as null.
 */
const McpRegistryIssueIndexSchema = z.object({
  catalogItems: z.array(
    ListInternalMcpCatalogSchema.pick({
      id: true,
      name: true,
      serverType: true,
      multitenant: true,
    }).extend({
      /** Present when the item's tools carry a prefix other than its slugified name. */
      toolPrefix: z.string().optional(),
      dynamicConnectionMcpServerId: z.string().optional(),
      environmentId: z.string().optional(),
      /** Present when the item is shared with further environments. */
      sharedEnvironmentIds: z.array(z.string()).optional(),
      authorId: z.string().optional(),
      createdByServiceAccountId: z.string().optional(),
      authorName: z.string().optional(),
      /** An emoji icon; image icons are linked through `iconUrl`. */
      icon: z.string().optional(),
      iconUrl: z.string().optional(),
      alertMutes: z.array(McpServerAlertMuteSchema).optional(),
      /**
       * Present when the caller reaches the item only through Admin access:
       * it is not theirs, not shared with them and not organization-wide.
       */
      adminAccessOnly: z.literal(true).optional(),
    }),
  ),
  servers: z.array(
    SelectMcpServerSchema.pick({
      id: true,
      name: true,
      catalogId: true,
      scope: true,
      localInstallationStatus: true,
      updatedAt: true,
    }).extend({
      ownerId: z.string().optional(),
      teamId: z.string().optional(),
      localInstallationError: z.string().optional(),
      oauthRefreshError: SelectMcpServerSchema.shape.oauthRefreshError
        .unwrap()
        .optional(),
      oauthRefreshErrorMessage: z.string().optional(),
      oauthRefreshErrorDescription: z.string().optional(),
      oauthRefreshFailedAt: z.coerce.date().optional(),
      canUseCredential: z.boolean(),
      alertMutes: z.array(McpServerAlertMuteSchema).optional(),
    }),
  ),
});

const internalMcpCatalogRoutes: FastifyPluginAsyncZod = async (fastify) => {
  fastify.post(
    "/api/internal_mcp_catalog/:id/transfer-ownership",
    {
      schema: {
        operationId: RouteId.TransferMcpCatalogOwnership,
        description: "Transfer ownership to another organization member",
        tags: ["Ownership"],
        params: z.object({ id: z.string().uuid() }),
        body: z.object({ ownerId: z.string().min(1) }),
        response: constructResponseSchema(z.object({ success: z.boolean() })),
      },
    },
    async ({ params, body, user, organizationId }) => {
      await transferResourceOwnership({
        kind: "catalog",
        id: params.id,
        ownerId: body.ownerId,
        userId: user.id,
        organizationId,
      });
      return { success: true };
    },
  );

  fastify.get(
    "/api/internal_mcp_catalog",
    {
      schema: {
        operationId: RouteId.GetInternalMcpCatalog,
        description: "Get all Internal MCP catalog items",
        tags: ["MCP Catalog"],
        querystring: z.object({
          // Apps are hidden from the registry but assignable to a gateway, so the
          // capabilities picker opts in to their backing catalogs here.
          includeApps: z.coerce.boolean().optional(),
          status: z
            .enum(["active", "deleted"])
            .default("active")
            .describe(
              "Filter by lifecycle status. `deleted` lists only soft-deleted catalog items you can delete.",
            ),
          access: ResourceAccessQuerySchema,
          sharedWith: ResourceSharedWithQuerySchema,
          owner: ResourceOwnerQuerySchema,
        }),
        response: constructResponseSchema(
          z.array(
            ListInternalMcpCatalogSchema.extend({
              effectiveActions: z
                .array(ResourcePermissionActionSchema)
                .optional(),
            }),
          ),
        ),
      },
    },
    async (request, reply) => {
      if (request.query.status === "deleted") {
        const deleted =
          await InternalMcpCatalogModel.findDeletedForOrganization(
            request.organizationId,
          );
        // SPDX-SnippetBegin
        // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
        // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
        // Trash uses the same per-entry delete grants as the live registry.
        const actions = await ResourcePermissions.getCatalogActions({
          organizationId: request.organizationId,
          userId: request.user.id,
          targets: deleted,
        });
        return reply.send(
          deleted
            .filter((item) => actions.get(item.id)?.includes("delete"))
            .map((item) => ({
              ...item,
              alertMutes: [],
              imageApprovalRequired: false,
              effectiveActions: actions.get(item.id) ?? [],
            })),
        );
        // SPDX-SnippetEnd
      }

      const isAdmin = await isMcpInstallationAdmin({
        userId: request.user.id,
        organizationId: request.organizationId,
      });
      // Don't expand secrets for list view
      const opts = {
        expandSecrets: false,
        userId: request.user.id,
        isAdmin,
        organizationId: request.organizationId,
        access: resourceAccessSelection(request.query),
        readGrantContext: (await userHasPermission(
          request.user.id,
          request.organizationId,
          "mcpRegistry",
          "read",
        ))
          ? undefined
          : { userId: request.user.id, organizationId: request.organizationId },
      };
      // App backings are gated by `app:read`, not this route's `mcpRegistry:read`,
      // so only surface them to callers who could see them on the Apps page.
      const includeApps =
        request.query.includeApps === true &&
        (await hasPermission({ app: ["read"] }, request.headers)).success;
      if (!includeApps) {
        const list = await InternalMcpCatalogModel.findAll(opts);
        // SPDX-SnippetBegin
        // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
        // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
        const [effectiveActions, approvalRequired, alertMutes] =
          await Promise.all([
            ResourcePermissions.getCatalogActions({
              organizationId: request.organizationId,
              userId: request.user.id,
              targets: list,
            }),
            flagImageApprovalRequired(list, request.organizationId),
            McpServerAlertMuteModel.findForViewer({
              userId: request.user.id,
              catalogIds: list.map((item) => item.id),
            }),
          ]);
        // SPDX-SnippetEnd
        return reply.send(
          list.map((item) => ({
            ...item,
            effectiveActions: effectiveActions.get(item.id) ?? [],
            alertMutes: (alertMutes.get(item.id) ?? []).filter(
              (mute) => mute.mcpServerId === null,
            ),
            imageApprovalRequired: approvalRequired.has(item.id),
          })),
        );
      }
      // App backings carry an `appId` so the registry can link/manage the app.
      // Only the (few) serverType:"app" rows need the lookup, so the default
      // path above never pays for it.
      const items = await InternalMcpCatalogModel.findAllWithApps(opts);
      const appCatalogIds = items
        .filter((item) => item.serverType === "app")
        .map((item) => item.id);
      // SPDX-SnippetBegin
      // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
      // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
      const [
        appIdByCatalog,
        appEnabledByCatalog,
        alertMutes,
        effectiveActions,
      ] = await Promise.all([
        AppModel.getAppIdsByCatalogIds(appCatalogIds),
        AppModel.getAppEnabledByCatalogIds(appCatalogIds),
        McpServerAlertMuteModel.findForViewer({
          userId: request.user.id,
          catalogIds: items.map((item) => item.id),
        }),
        ResourcePermissions.getCatalogActions({
          organizationId: request.organizationId,
          userId: request.user.id,
          targets: items,
        }),
      ]);
      // SPDX-SnippetEnd
      const approvalRequired = await flagImageApprovalRequired(
        items,
        request.organizationId,
      );
      return reply.send(
        items.map((item) => ({
          ...item,
          effectiveActions: effectiveActions.get(item.id) ?? [],
          alertMutes: (alertMutes.get(item.id) ?? []).filter(
            (mute) => mute.mcpServerId === null,
          ),
          imageApprovalRequired: approvalRequired.has(item.id),
          ...(item.serverType === "app"
            ? {
                appId: appIdByCatalog.get(item.id) ?? null,
                appEnabled: appEnabledByCatalog.get(item.id) ?? null,
              }
            : {}),
        })),
      );
    },
  );

  fastify.post(
    "/api/internal_mcp_catalog/registry/search",
    {
      // A page's filters and rank tiers are ids, at most a few hundred KB.
      bodyLimit: REGISTRY_QUERY_BODY_LIMIT_BYTES,
      schema: {
        operationId: RouteId.SearchMcpRegistry,
        description:
          "One page of the MCP registry list, filtered, ordered and counted on the server",
        tags: ["MCP Catalog"],
        body: PaginationQuerySchema.merge(McpRegistryQueryBodySchema),
        response: constructResponseSchema(
          createPaginatedResponseSchema(McpRegistryRowSchema).extend({
            /** Matching items with an install the caller can see: what a bulk action can select. */
            selectableTotal: z.number().int(),
            /**
             * The installs of this page's items, as `GET /api/mcp_server`
             * returns them (without agents), so the page needs no second
             * request for them.
             */
            installs: z.array(McpServerListEntrySchema),
            /**
             * The "attention" order's rank tiers when the server computed them
             * (attention order requested without `rankTiers`). The browser
             * compares them with its live issue rule and sends its own tiers
             * only when they differ.
             */
            attentionTiers: z.array(z.array(z.string())).optional(),
          }),
        ),
      },
    },
    async (request, reply) => {
      const { limit, offset } = request.body;
      const { lookups, permissions, options, filters, sorting } =
        await resolveRegistryQuery(request, request.body);
      // The default order no longer waits for the browser to rank it: without
      // tiers from the caller, rank with the same issue rule here.
      const attentionTiers =
        sorting.sortBy === "attention" && !sorting.rankTiers
          ? await computeRegistryAttentionTiers({
              options: {
                ...options,
                userId: request.user.id,
                organizationId: request.organizationId,
              },
              permissions,
            })
          : undefined;
      const { items, total, selectableTotal } =
        await InternalMcpCatalogModel.findRegistryPage({
          options,
          filters,
          sorting: attentionTiers
            ? { ...sorting, rankTiers: attentionTiers }
            : sorting,
          pagination: { limit, offset },
        });
      const ids = items.map((item) => item.id);
      // App backings carry their app's id and state, as on the full list.
      const appCatalogIds = items
        .filter((item) => item.serverType === "app")
        .map((item) => item.id);
      const [appIdByCatalog, appEnabledByCatalog] = await Promise.all([
        AppModel.getAppIdsByCatalogIds(appCatalogIds),
        AppModel.getAppEnabledByCatalogIds(appCatalogIds),
      ]);
      // SPDX-SnippetBegin
      // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
      // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
      const [effectiveActions, approvalRequired, alertMutes, pageServers] =
        await Promise.all([
          ResourcePermissions.getCatalogActions({
            organizationId: request.organizationId,
            userId: request.user.id,
            targets: items,
            lookups,
          }),
          flagImageApprovalRequired(items, request.organizationId),
          McpServerAlertMuteModel.findForViewer({
            userId: request.user.id,
            catalogIds: ids,
          }),
          options.installViewer.canReadInstalls
            ? McpServerModel.findAll(
                request.user.id,
                options.installViewer.isMcpServerAdmin,
                request.organizationId,
                undefined,
                options.installViewer.isPredefinedAdmin,
                {
                  catalogIds: ids,
                  includeAssignedAgents: false,
                  excludeServerTypes: ["app"],
                },
              )
            : Promise.resolve([]),
        ]);
      // SPDX-SnippetEnd
      const pageInstalls = await decorateMcpServerListEntries({
        servers: pageServers,
        userId: request.user.id,
      });
      const installs = summarizeRegistryInstalls(
        pageInstalls
          .map((server) => ({
            id: server.id,
            name: server.name,
            catalogId: server.catalogId,
            scope: server.scope,
            ownerId: server.ownerId,
            createdAt: server.createdAt,
            usable: server.canUseCredential,
          }))
          .sort(
            (a, b) =>
              a.createdAt.getTime() - b.createdAt.getTime() ||
              a.id.localeCompare(b.id),
          ),
        request.user.id,
      );
      return reply.send({
        data: items.map((item) => {
          return {
            id: item.id,
            name: item.name,
            serverType: item.serverType,
            multitenant: item.multitenant,
            scope: item.scope,
            authorId: item.authorId,
            authorName: item.authorName,
            description: item.description,
            labels: item.labels,
            teams: item.teams,
            environmentId: item.environmentId,
            sharedEnvironmentIds: item.sharedEnvironmentIds,
            toolCount: item.toolCount,
            skillCount: item.skillCount,
            providesUi: item.providesUi,
            providesSkills: item.providesSkills,
            catalogReinstallRequired: item.catalogReinstallRequired,
            dynamicConnectionMcpServerId: item.dynamicConnectionMcpServerId,
            docsUrl: item.docsUrl,
            desktopConfig: item.desktopConfig,
            appId:
              item.serverType === "app"
                ? (appIdByCatalog.get(item.id) ?? null)
                : null,
            appEnabled:
              item.serverType === "app"
                ? (appEnabledByCatalog.get(item.id) ?? null)
                : null,
            ...splitListIcon(item.icon ?? null, (version) =>
              catalogIconUrl(item.id, version),
            ),
            alertMutes: (alertMutes.get(item.id) ?? []).filter(
              (mute) => mute.mcpServerId === null,
            ),
            effectiveActions: effectiveActions.get(item.id) ?? [],
            imageApprovalRequired: approvalRequired.has(item.id),
            bindsCredential: !!item.localConfig?.environment?.some(
              (env) => env.credentialId,
            ),
            enterpriseManaged: !!item.enterpriseManagedConfig,
            setupNeeds: {
              signIn: !!item.oauthConfig,
              settings:
                (item.localConfig?.environment?.filter(
                  (env) => env.promptOnInstallation,
                ).length ?? 0) + Object.keys(item.userConfig ?? {}).length,
            },
            install: installs.get(item.id) ?? {
              visibleCount: 0,
              installedForViewer: false,
              primaryServerId: null,
            },
          };
        }),
        pagination: calculatePaginationMeta(total, { limit, offset }),
        selectableTotal,
        installs: pageInstalls,
        ...(attentionTiers ? { attentionTiers } : {}),
      });
    },
  );

  fastify.post(
    "/api/internal_mcp_catalog/registry/search/ids",
    {
      // A page's filters and rank tiers are ids, at most a few hundred KB.
      bodyLimit: REGISTRY_QUERY_BODY_LIMIT_BYTES,
      schema: {
        operationId: RouteId.SearchMcpRegistryIds,
        description:
          "Every registry item matching the filters that has an install the caller can see, with the install that stands in for it. Backs selecting every matching row.",
        tags: ["MCP Catalog"],
        body: McpRegistryQueryBodySchema,
        response: constructResponseSchema(
          z.object({
            data: z.array(
              z.object({
                id: z.string(),
                name: z.string(),
                primaryServerId: z.string(),
              }),
            ),
            /** More rows matched than a bulk action accepts. */
            truncated: z.boolean(),
          }),
        ),
      },
    },
    async (request, reply) => {
      const { options, filters, sorting } = await resolveRegistryQuery(
        request,
        request.body,
      );
      // One past the cap, so the answer can say it was cut.
      const matching = await InternalMcpCatalogModel.findRegistryMatchingIds({
        options,
        filters,
        sorting,
        limit: MAX_BULK_IDS + 1,
        withVisibleInstall: true,
      });
      const installs = summarizeRegistryInstalls(
        await McpServerModel.findRegistryInstallRows({
          viewer: options.installViewer,
          catalogIds: matching.map((item) => item.id),
        }),
        request.user.id,
      );
      const selectable = matching.flatMap((item) => {
        const primaryServerId = installs.get(item.id)?.primaryServerId;
        return primaryServerId ? [{ ...item, primaryServerId }] : [];
      });
      return reply.send({
        data: selectable.slice(0, MAX_BULK_IDS),
        truncated: selectable.length > MAX_BULK_IDS,
      });
    },
  );

  fastify.get(
    "/api/internal_mcp_catalog/registry/issue-index",
    {
      schema: {
        operationId: RouteId.GetMcpRegistryIssueIndex,
        description:
          "Every catalog item and install the caller can see, reduced to what the registry's issue rule and filter options read",
        tags: ["MCP Catalog"],
        response: constructResponseSchema(McpRegistryIssueIndexSchema),
      },
    },
    async (request, reply) => {
      const { options } = await resolveRegistryQuery(request, {});
      const { catalogItems, servers } = await loadRegistryIssueIndex({
        options: {
          ...options,
          userId: request.user.id,
          organizationId: request.organizationId,
        },
      });
      return reply.send({
        catalogItems: catalogItems.map(
          ({ emojiIcon, hasImageIcon, updatedAt, adminAccessOnly, ...item }) =>
            withoutEmptyFields({
              ...item,
              icon: emojiIcon,
              iconUrl: hasImageIcon
                ? catalogIconUrl(item.id, `u${updatedAt.getTime()}`)
                : null,
              adminAccessOnly: adminAccessOnly ? (true as const) : null,
            }),
        ),
        servers: servers.map(withoutEmptyFields),
      });
    },
  );

  fastify.get(
    "/api/internal_mcp_catalog/:id/icon",
    {
      schema: {
        operationId: RouteId.GetInternalMcpCatalogIcon,
        description:
          "The image icon of a catalog item, for list views that do not carry icon data inline",
        tags: ["MCP Catalog"],
        params: z.object({ id: UuidIdSchema }),
        querystring: z.object({
          v: z.string().optional().describe("Content version; any value."),
        }),
      },
    },
    async (request, reply) => {
      const { options } = await resolveRegistryQuery(request, {});
      const found = await InternalMcpCatalogModel.findIconForViewer({
        id: request.params.id,
        options,
      });
      return replyWithIconImage({
        request,
        reply,
        icon: found?.icon ?? null,
      });
    },
  );

  fastify.put(
    "/api/internal_mcp_catalog/:id/alert-mutes/:kind",
    {
      schema: {
        operationId: RouteId.MuteMcpCatalogAlert,
        description:
          "Dismiss one catalog-level MCP alert for the calling user only. The fingerprint pins it to one failure episode.",
        tags: ["MCP Catalog"],
        params: z.object({
          id: UuidIdSchema,
          kind: McpServerDismissibleAlertKindSchema,
        }),
        body: MuteMcpServerAlertBodySchema,
        response: constructResponseSchema(McpServerAlertMuteSchema),
      },
    },
    async (request, reply) => {
      const {
        params: { id: catalogId, kind },
        body: { issueFingerprint, reason },
      } = request;
      const catalogItem = await findVisibleCatalogItem({
        catalogId,
        request,
      });
      await assertCurrentCatalogAlertFingerprint({
        catalogItem,
        kind,
        issueFingerprint,
      });
      const muted = await McpServerAlertMuteModel.dismiss({
        userId: request.user.id,
        catalogId,
        mcpServerId: null,
        issueKind: kind,
        issueFingerprint,
        reason,
      });
      return reply.send(muted);
    },
  );

  fastify.delete(
    "/api/internal_mcp_catalog/:id/alert-mutes/:kind",
    {
      schema: {
        operationId: RouteId.UnmuteMcpCatalogAlert,
        description:
          "Restore one dismissed catalog-level MCP alert to the calling user's view.",
        tags: ["MCP Catalog"],
        params: z.object({
          id: UuidIdSchema,
          kind: McpServerDismissibleAlertKindSchema,
        }),
        querystring: UnmuteMcpServerAlertQuerySchema,
        response: constructResponseSchema(DeleteObjectResponseSchema),
      },
    },
    async (request, reply) => {
      const {
        params: { id: catalogId, kind },
        query: { issueFingerprint },
      } = request;
      await findVisibleCatalogItem({
        catalogId,
        request,
      });
      const removed = await McpServerAlertMuteModel.restore({
        userId: request.user.id,
        catalogId,
        mcpServerId: null,
        issueKind: kind,
        issueFingerprint,
      });
      if (!removed) {
        throw new ApiError(404, "You have not dismissed this alert.");
      }
      return reply.send({ success: true });
    },
  );

  fastify.post(
    "/api/internal_mcp_catalog",
    {
      schema: {
        operationId: RouteId.CreateInternalMcpCatalogItem,
        description: "Create a new Internal MCP catalog item",
        tags: ["MCP Catalog"],
        body: CreateInternalMcpCatalogBodySchema.extend({
          initialGrants: z
            .array(ResourcePermissionGrantSchema)
            .max(200)
            .optional(),
        }),
        response: constructResponseSchema(
          SelectInternalMcpCatalogSchema.extend({
            /**
             * A clone of a server with Guardrails: what became of their copy
             * for the clone. Absent when nothing in the policy is the
             * source's.
             */
            guardrailsRules: CarriedGuardrailsSchema.optional(),
          }),
        ),
      },
    },
    async (request, reply) => {
      const { body } = request;
      const {
        initialGrants,

        ...restBodyInput
      } = body;
      // Downstream secret extraction removes plaintext values from the payload
      // before persistence, so work on a cloned object instead of the request body.
      const restBody = structuredClone(restBodyInput);
      // Resource identities are server-owned; a client cannot revive old grants
      // by choosing the UUID of a previously purged object.
      restBody.id = crypto.randomUUID();

      // serverType:"app" catalogs are created and owned by the Apps flow
      // (their app row, version store, and connector identity live in `apps`).
      // Reject them here so the generic registry can't mint an orphan app
      // catalog with no backing app.
      if (restBody.serverType === "app") {
        throw new ApiError(
          400,
          "App catalog entities are managed via the Apps API.",
        );
      }
      await assertCanWriteMcpDeploymentYaml({
        userId: request.user.id,
        organizationId: request.organizationId,
        requested: restBody.deploymentSpecYaml,
        requestedLocalConfig: restBody.localConfig,
      });
      if (restBody.localConfig) {
        await InternalMcpCatalogModel.resolveRuntimeResources(
          restBody.localConfig,
          request.organizationId,
          undefined,
          restBody.serverType,
        );
      }
      // SPDX-SnippetBegin
      // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
      // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
      await CredentialAccess.requireUseOfNewKeys({
        userId: request.user.id,
        organizationId: request.organizationId,
        previous: [],
        next: boundCredentialKeys(restBody.localConfig),
      });
      // SPDX-SnippetEnd

      // Secret FK columns are server-managed: clients submit secret values, never
      // ids. Trusting an inbound id would let a caller point the row at another
      // org's secret (which create()'s clone-secret merge would then read/write).
      restBody.clientSecretId = undefined;
      restBody.localConfigSecretId = undefined;

      const checker = await getMcpCatalogPermissionChecker({
        userId: request.user.id,
        organizationId: request.organizationId,
      });
      if (initialGrants !== undefined) {
        // SPDX-SnippetBegin
        // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
        // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
        await ResourcePermissions.validateInitialGrants({
          organizationId: request.organizationId,
          userId: request.user.id,
          resource: "mcpRegistry",
          grants: initialGrants,
          target: {
            id: crypto.randomUUID(),
            name: restBody.name,
            authorId: request.user.id,
          },
        });
        // SPDX-SnippetEnd
      }

      // No environment chosen at all (as opposed to an explicit null, which
      // picks the default environment on purpose) hands the choice to the org's
      // configured landing environment for new MCP servers.
      if (restBody.environmentId === undefined) {
        restBody.environmentId = await resolveDefaultEnvironmentForNewResource({
          organizationId: request.organizationId,
          resource: "mcpRegistry",
          userId: request.user.id,
        });
      }

      // Gate assigning a restricted environment. Requires a `use` grant on
      // that environment. Unrestricted and default (null) environments are
      // open.
      await assertCanAssignEnvironment({
        environmentId: restBody.environmentId ?? null,
        organizationId: request.organizationId,
        userId: request.user.id,
        resource: "mcpRegistry",
      });
      // The same gate for each environment the server is shared with from
      // the start, and their network policies for a remote server's URL.
      await assertSharedEnvironmentsAcceptable({
        organizationId: request.organizationId,
        userId: request.user.id,
        homeEnvironmentId: restBody.environmentId ?? null,
        next: restBody.sharedEnvironmentIds ?? [],
        previous: [],
        server: {
          serverType: restBody.serverType,
          serverUrl: restBody.serverUrl ?? null,
          isVariant: false,
        },
        urlChanged: false,
      });

      // Same name check as rename, restore, and an environment move: unique
      // per environment, and a personal server only against its author's
      // other personal servers. The check-then-write race is accepted, and
      // there is no database constraint (legacy duplicates must keep working).
      // It runs before any secret is stored, so a refused name leaves none.
      await InternalMcpCatalogModel.assertRootNameAvailable({
        name: restBody.name,
        organizationId: request.organizationId,
        environmentId: restBody.environmentId ?? null,
        sharedEnvironmentIds: restBody.sharedEnvironmentIds,
        audience: catalogNameAudienceFromGrants({
          grants: initialGrants,
          authorId: request.user.id,
        }),
      });

      // A copy drops the label (no code declared it); anything else may not
      // add it. Before any secret is stored, so a refusal leaves none.
      if (restBody.clonedFrom && restBody.labels) {
        restBody.labels = await labelsForCopy(
          request.organizationId,
          restBody.labels,
        );
      }
      await assertLabelsWritable({
        organizationId: request.organizationId,
        kind: "mcpCatalog",
        currentIds: [],
        nextLabels: restBody.labels,
      });

      // Clone source must resolve under the CALLER's own access. `create` copies
      // the source's tools, guardrail policies, and secret bags (OAuth client
      // secret, local-config env, presets) onto the new item — which the caller
      // owns and can therefore read back expanded. Resolving the source with a
      // hardcoded admin flag would skip the personal/team scope checks and let
      // any member clone someone else's item to harvest those values, so pass
      // the caller's real privilege instead.
      const cloneSource = restBody.clonedFrom
        ? await InternalMcpCatalogModel.findById(restBody.clonedFrom, {
            expandSecrets: false,
            userId: request.user.id,
            isAdmin: checker.isAdmin,
            organizationId: request.organizationId,
          })
        : null;
      if (restBody.clonedFrom && !cloneSource) {
        throw new ApiError(400, "Clone source catalog item not found");
      }
      // A clone takes its source's Guardrails along: a name they could not
      // follow is refused here, as a taken one is, before any secret is stored.
      if (cloneSource)
        await assertServerGuardrailsCanFollow({
          organizationId: request.organizationId,
          userId: request.user.id,
          kind: "clone",
          from: {
            prefix: catalogToolPrefix(cloneSource),
            name: cloneSource.name,
            catalogId: cloneSource.id,
            environmentId: cloneSource.environmentId,
          },
          to: {
            prefix: catalogToolPrefix({ name: restBody.name }),
            name: restBody.name,
            environmentId: restBody.environmentId ?? null,
          },
        });
      // A new server may not take a name the policy's rules are written
      // under for another one.
      else
        await assertServerNameUnbound({
          organizationId: request.organizationId,
          name: restBody.name,
          prefix: catalogToolPrefix({ name: restBody.name }),
          environmentId: restBody.environmentId ?? null,
        });

      let clientSecretId: string | undefined;
      let localConfigSecretId: string | undefined;

      if (restBody.oauthConfig && "client_secret" in restBody.oauthConfig) {
        // Direct client_secret value
        const clientSecret = restBody.oauthConfig.client_secret;
        if (clientSecret) {
          // `rotated` is irrelevant here: no installs exist yet on create.
          const result = await upsertCatalogClientSecretValue({
            clientSecretId,
            catalogName: restBody.name,
            key: "client_secret",
            value: clientSecret,
          });
          clientSecretId = result.id;

          restBody.clientSecretId = clientSecretId;
        }
        delete restBody.oauthConfig.client_secret;
      }

      // SPDX-SnippetBegin
      // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
      // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
      const movedOverrides = await moveEnterpriseManagedOverrideSecrets({
        enterpriseManagedConfig: restBody.enterpriseManagedConfig,
        clientSecretId,
        catalogName: restBody.name,
      });
      if (movedOverrides.clientSecretId !== clientSecretId) {
        clientSecretId = movedOverrides.clientSecretId ?? undefined;
        restBody.clientSecretId = clientSecretId;
      }
      // SPDX-SnippetEnd

      if (
        restBody.localConfig?.environment ||
        restBody.localConfig?.imagePullSecrets ||
        restBody.userConfig
      ) {
        const extraction = await extractLocalConfigSecrets({
          localConfig: restBody.localConfig,
          existingSecretId: null,
          catalogName: restBody.name,
        });
        if (extraction.localConfig !== undefined) {
          restBody.localConfig = extraction.localConfig;
        }
        if (extraction.secretId) {
          localConfigSecretId = extraction.secretId;
          restBody.localConfigSecretId = localConfigSecretId;
        }
      }

      // Only merge environment variables into YAML if YAML is explicitly provided
      // The YAML is only stored when explicitly edited via the "Edit Deployment Yaml" dialog
      if (restBody.deploymentSpecYaml && restBody.localConfig?.environment) {
        restBody.deploymentSpecYaml = mergeLocalConfigIntoYaml(
          restBody.deploymentSpecYaml,
          restBody.localConfig.environment,
        );
      }

      if (restBody.environmentId != null) {
        const targetEnv = await EnvironmentModel.findByIdForOrganization(
          restBody.environmentId,
          request.organizationId,
        );
        if (!targetEnv) {
          throw new ApiError(400, "Environment not found");
        }
      }
      // Enforce the governing environment's allowlist regex against the
      // admin-entered config values being persisted: static (non-prompted) env
      // var values and non-secret userConfig defaults (the value a static header
      // persists, and the suggested value a prompted field shows). Secrets are
      // exempt; secret env values are extracted above.
      await assertValuesMatchEnvironmentRegex({
        environmentId: restBody.environmentId ?? null,
        organizationId: request.organizationId,
        valueSets: [
          collectStaticEnvValues(restBody.localConfig?.environment),
          collectStaticUserConfigValues(restBody.userConfig),
        ],
      });
      // A remote server is reached over HTTP from the backend; block creating it
      // in an environment whose egress policy would forbid that outbound hop.
      await assertRemoteServerUrlAllowedByNetworkPolicy({
        serverType: restBody.serverType,
        serverUrl: restBody.serverUrl ?? null,
        environmentId: restBody.environmentId ?? null,
        organizationId: request.organizationId,
      });
      // Its stored secrets are copied only for someone who may edit the
      // source; anyone else who can merely see it gets a clone without them.
      const inheritSecrets = cloneSource
        ? await ResourcePermissions.allows({
            organizationId: request.organizationId,
            userId: request.user.id,
            resource: "mcpRegistry",
            scope: cloneSource.id,
            action: "update",
          })
        : true;

      const catalogItem = await withCatalogTeamFkErrorMapped(() =>
        InternalMcpCatalogModel.create(
          // Who can reach the new item is its initial grants alone. The
          // retired visibility column is NOT NULL; nothing reads it.
          { ...restBody, scope: "personal" },
          {
            organizationId: request.organizationId,
            authorId: request.user.id,
            initialPermissionGrants: initialGrants ?? [],
            inheritSecrets,
          },
        ),
      );
      await desktopBridgeControlService.notifyCatalogItemChanged(catalogItem);
      // Guardrails rules a server under its environment's policy, so the
      // policy is composed for the new one at once: a clone has its source's
      // tools from the start.
      await openappaBatteriesService.recompileForCatalog(
        catalogItem.organizationId,
      );
      // A clone carries its source's Guardrails along, whoever clones it.
      // They were checked above; a failure now, an outage or a race, leaves
      // the clone standing and its outcome saying so.
      const guardrailsRules = cloneSource
        ? await carryServerGuardrails({
            organizationId: request.organizationId,
            userId: request.user.id,
            kind: "clone",
            from: {
              prefix: catalogToolPrefix(cloneSource),
              name: cloneSource.name,
              environmentId: cloneSource.environmentId,
            },
            to: {
              prefix: catalogToolPrefix(catalogItem),
              name: catalogItem.name,
              catalogId: catalogItem.id,
              environmentId: catalogItem.environmentId,
            },
          })
        : null;
      return reply.send({
        ...catalogItem,
        ...(guardrailsRules ? { guardrailsRules } : {}),
      });
    },
  );

  fastify.get(
    "/api/internal_mcp_catalog/:id",
    {
      schema: {
        operationId: RouteId.GetInternalMcpCatalogItem,
        description: "Get Internal MCP catalog item by ID",
        tags: ["MCP Catalog"],
        params: z.object({
          id: UuidIdSchema,
        }),
        querystring: z.object({
          listedOnly: z
            .preprocess(
              (value) => value === "true" || value === true,
              z.boolean(),
            )
            .optional()
            .describe(
              "Answer 404 for hidden runtime variants (Playwright per-environment rows); app backings are still returned. Default false.",
            ),
        }),
        response: constructResponseSchema(
          SelectInternalMcpCatalogSchema.extend({
            // The list figures a detail page or install dialog shows, so
            // opening one item needs no full registry list.
            toolCount: z.number().int().optional(),
            skillCount: z.number().int().optional(),
            providesUi: z.boolean().optional(),
            providesSkills: z.boolean().optional(),
            effectiveActions: z
              .array(ResourcePermissionActionSchema)
              .optional(),
            imageApprovalRequired: z.boolean().optional(),
          }),
        ),
      },
    },
    async (request, reply) => {
      const { id } = request.params;
      const isAdmin = await isMcpInstallationAdmin({
        userId: request.user.id,
        organizationId: request.organizationId,
      });
      const catalogItem = await InternalMcpCatalogModel.findById(id, {
        userId: request.user.id,
        isAdmin,
        organizationId: request.organizationId,
        // Stored secret values never leave the server: the edit form shows a
        // placeholder, and a blank field on save keeps the stored value.
        expandSecrets: false,
        // Hidden runtime variants are never listed. API clients still open
        // one through an install's catalogId; the registry's pages do not.
        rootOnly: request.query.listedOnly === true,
      });

      if (!catalogItem) {
        throw new ApiError(404, "Catalog item not found");
      }

      await requireCatalogRead({ request, id });
      // SPDX-SnippetBegin
      // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
      // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
      const [stats, effectiveActions, approvalRequired] = await Promise.all([
        InternalMcpCatalogModel.getListStats(id),
        ResourcePermissions.getCatalogActions({
          organizationId: request.organizationId,
          userId: request.user.id,
          targets: [catalogItem],
        }),
        flagImageApprovalRequired([catalogItem], request.organizationId),
      ]);
      // SPDX-SnippetEnd
      return reply.send({
        ...catalogItem,
        ...stats,
        effectiveActions: effectiveActions.get(id) ?? [],
        imageApprovalRequired: approvalRequired.has(id),
      });
    },
  );

  fastify.get(
    "/api/internal_mcp_catalog/:id/credential-preflight",
    {
      schema: {
        operationId: RouteId.GetInternalMcpCatalogCredentialPreflight,
        description:
          "List the saved credentials that would stop the caller installing this MCP server, and why",
        tags: ["MCP Catalog"],
        params: z.object({ id: UuidIdSchema }),
        querystring: z.object({
          scope: z.enum(["personal", "team", "org"]),
        }),
        response: constructResponseSchema(
          z.object({ blockers: z.array(McpCredentialBlockerSchema) }),
        ),
      },
    },
    async (request, reply) => {
      const { id } = request.params;
      const isAdmin = await isMcpInstallationAdmin({
        userId: request.user.id,
        organizationId: request.organizationId,
      });
      const catalogItem = await InternalMcpCatalogModel.findById(id, {
        userId: request.user.id,
        isAdmin,
        organizationId: request.organizationId,
      });
      if (!catalogItem) {
        throw new ApiError(404, "Catalog item not found");
      }
      await requireCatalogRead({ request, id });
      return reply.send({
        blockers: await preflightMcpCredentials({
          organizationId: request.organizationId,
          userId: request.user.id,
          installationScope: request.query.scope,
          environment: catalogItem.localConfig?.environment ?? [],
        }),
      });
    },
  );

  fastify.get(
    "/api/internal_mcp_catalog/tools",
    {
      schema: {
        operationId: RouteId.GetInternalMcpCatalogToolsBatch,
        description:
          "Get id/name/catalog for every listable tool across all catalog items the caller can see, in one request. Backs the tool pickers, which previously issued one request per catalog item.",
        tags: ["MCP Catalog"],
        response: constructResponseSchema(z.array(CatalogToolReferenceSchema)),
      },
    },
    async (request, reply) => {
      const isAdmin = await isMcpInstallationAdmin({
        userId: request.user.id,
        organizationId: request.organizationId,
      });
      // Scoped to exactly the catalogs GET /api/internal_mcp_catalog would
      // list for this caller — app backings included, which stay behind the
      // `app:read`-gated includeApps path there and are excluded here too.
      const catalogIds = await InternalMcpCatalogModel.findAccessibleIds({
        userId: request.user.id,
        isAdmin,
        readGrantContext: (await userHasPermission(
          request.user.id,
          request.organizationId,
          "mcpRegistry",
          "read",
        ))
          ? undefined
          : { userId: request.user.id, organizationId: request.organizationId },
        organizationId: request.organizationId,
      });
      return reply.send(await ToolModel.findListableByCatalogIds(catalogIds));
    },
  );

  fastify.get(
    "/api/internal_mcp_catalog/:id/tools",
    {
      schema: {
        operationId: RouteId.GetInternalMcpCatalogTools,
        description:
          // white-label-ok: OpenAPI prose; branded per request by enrichOpenApiWithRbac (route schemas register before the branding singleton syncs)
          "Get tools for a catalog item (including builtin Archestra tools)",
        tags: ["MCP Catalog"],
        params: z.object({
          id: UuidIdSchema,
        }),
        querystring: z.object({
          view: z
            .enum(["full", "picker"])
            .default("full")
            .describe(
              "Picker metadata excludes parameter bodies and assigned-agent lists.",
            ),
        }),
        response: constructResponseSchema(
          z.union([
            z.array(ToolWithAssignedAgentCountSchema),
            z.array(
              ToolWithAssignedAgentCountSchema.omit({
                parameters: true,
                assignedAgentCount: true,
                assignedAgents: true,
              }),
            ),
          ]),
        ),
      },
    },
    async (request, reply) => {
      const { id } = request.params;
      const isAdmin = await isMcpInstallationAdmin({
        userId: request.user.id,
        organizationId: request.organizationId,
      });
      // The built-in Archestra catalog is virtual; custom/private catalog IDs
      // still need an access-checked backing row.
      if (!isBuiltInCatalogId(id)) {
        const catalogItem = await InternalMcpCatalogModel.findById(id, {
          expandSecrets: false,
          userId: request.user.id,
          isAdmin,
          organizationId: request.organizationId,
        });

        if (!catalogItem) {
          throw new ApiError(404, "Catalog item not found");
        }
      }

      await requireCatalogRead({ request, id });
      const reader = {
        kind: "caller",
        userId: request.user.id,
        organizationId: request.organizationId,
      } as const;
      const tools =
        request.query.view === "picker"
          ? await ToolModel.findPickerToolsByCatalogId(id, reader)
          : await ToolModel.findByCatalogId(id, reader);
      return reply.send(tools);
    },
  );

  fastify.put(
    "/api/internal_mcp_catalog/:id",
    {
      schema: {
        operationId: RouteId.UpdateInternalMcpCatalogItem,
        description: "Update an Internal MCP catalog item",
        tags: ["MCP Catalog"],
        params: z.object({
          id: UuidIdSchema,
        }),
        body: UpdateMcpCatalogItemBodySchema,
        response: constructResponseSchema(
          SelectInternalMcpCatalogSchema.extend({
            /**
             * A rename or a move of a server with Guardrails: what became of
             * them under the new name or in the new environment. Absent when
             * nothing in the policy is the server's, or neither changed.
             */
            guardrailsRules: CarriedGuardrailsSchema.optional(),
          }),
        ),
      },
    },
    async (request, reply) => {
      return reply.send(
        await updateMcpCatalogItem({
          id: request.params.id,
          body: request.body,
          userId: request.user.id,
          organizationId: request.organizationId,
          reportStatus: broadcastMcpInstallationStatus,
        }),
      );
    },
  );

  fastify.post(
    "/api/internal_mcp_catalog/:id/reinstall",
    {
      schema: {
        operationId: RouteId.ReinstallInternalMcpCatalogItem,
        description:
          "Reinstall the shared K8s Deployment for a multi-tenant local catalog and cascade tool sync to every install.",
        tags: ["MCP Catalog"],
        params: z.object({
          id: UuidIdSchema,
        }),
        response: constructResponseSchema(DeleteObjectResponseSchema),
      },
    },
    async (request, reply) => {
      const { id } = request.params;

      const checker = await getMcpCatalogPermissionChecker({
        userId: request.user.id,
        organizationId: request.organizationId,
      });

      const catalogItem = await InternalMcpCatalogModel.findById(id, {
        accessAction: "update",
        userId: request.user.id,
        isAdmin: checker.isAdmin,
        organizationId: request.organizationId,
        expandSecrets: false,
      });
      if (!catalogItem) {
        throw new ApiError(404, "Catalog item not found");
      }

      // Endpoint is meaningful only for multi-tenant local catalogs — these
      // are the only ones whose execution-config edits set
      // `catalogReinstallRequired`. Single-tenant / remote catalogs use the
      // per-install `mcp_server.reinstall_required` flag.
      if (!(catalogItem.multitenant && catalogItem.serverType === "local")) {
        throw new ApiError(
          400,
          "Catalog reinstall is only supported for multi-tenant local catalogs",
        );
      }

      if (!catalogItem.catalogReinstallRequired) {
        throw new ApiError(409, "Catalog has no pending reinstall");
      }

      // Mirror the catalog-edit ownership check: only users who could have
      // edited the catalog (admins, the author, or an admin of one of the
      // item's `write` teams) can trigger the reinstall.
      // SPDX-SnippetBegin
      // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
      // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
      await ResourcePermissions.require({
        organizationId: request.organizationId,
        userId: request.user.id,
        resource: "mcpRegistry",
        scope: catalogItem.id,
        action: "update",
      });
      // SPDX-SnippetEnd

      try {
        await reinstallMultitenantCatalog(catalogItem);
      } catch (error) {
        throw toMcpOperationApiError(error);
      }

      return reply.send({ success: true });
    },
  );

  fastify.post(
    "/api/internal_mcp_catalog/:id/refresh-image",
    {
      schema: {
        operationId: RouteId.RefreshInternalMcpCatalogImage,
        description:
          "Restart all local MCP server pods for a catalog so Kubernetes pulls the current configured image. Fan-out restarts are best effort: the request succeeds when at least one target restarts successfully, while failed installs are marked with their own error status.",
        tags: ["MCP Catalog"],
        params: z.object({
          id: UuidIdSchema,
        }),
        response: constructResponseSchema(DeleteObjectResponseSchema),
      },
    },
    async (request, reply) => {
      const { id } = request.params;

      const checker = await getMcpCatalogPermissionChecker({
        userId: request.user.id,
        organizationId: request.organizationId,
      });

      const catalogItem = await InternalMcpCatalogModel.findById(id, {
        accessAction: "update",
        userId: request.user.id,
        isAdmin: checker.isAdmin,
        organizationId: request.organizationId,
        expandSecrets: false,
      });
      if (!catalogItem) {
        throw new ApiError(404, "Catalog item not found");
      }

      // SPDX-SnippetBegin
      // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
      // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
      await ResourcePermissions.require({
        organizationId: request.organizationId,
        userId: request.user.id,
        resource: "mcpRegistry",
        scope: catalogItem.id,
        action: "update",
      });
      // SPDX-SnippetEnd

      const targetCatalogItems = [catalogItem].filter(
        (item) => item.serverType === "local",
      );

      if (targetCatalogItems.length === 0) {
        throw new ApiError(
          400,
          "Pod restart is only supported for local catalogs",
        );
      }

      const restartResults = await Promise.allSettled(
        targetCatalogItems.map((item) => refreshCatalogImage(item)),
      );
      const failures = restartResults.filter(
        (result): result is PromiseRejectedResult =>
          result.status === "rejected",
      );
      if (failures.length === restartResults.length) {
        throw toMcpOperationApiError(failures[0].reason);
      }

      return reply.send({ success: true });
    },
  );

  // === Image approval (trusted-image-registry gate) ===

  fastify.get(
    "/api/internal_mcp_catalog/pending-image-approval",
    {
      schema: {
        operationId: RouteId.ListPendingImageApprovalCatalogItems,
        description:
          "List local catalog items in the org whose custom image is awaiting admin approval (blocked by the target environment's trusted image registries).",
        tags: ["MCP Catalog"],
        response: constructResponseSchema(
          z.array(SelectInternalMcpCatalogSchema),
        ),
      },
    },
    async (request, reply) => {
      await assertImageApprover({
        userId: request.user.id,
        organizationId: request.organizationId,
      });
      return reply.send(
        await InternalMcpCatalogModel.listPendingImageApproval(
          request.organizationId,
        ),
      );
    },
  );

  fastify.post(
    "/api/internal_mcp_catalog/:id/approve",
    {
      schema: {
        operationId: RouteId.ApproveCatalogItemImage,
        description:
          "Approve a local catalog item's image so its installs proceed. Requires update on every MCP registry entry.",
        tags: ["MCP Catalog"],
        params: z.object({ id: UuidIdSchema }),
        response: constructResponseSchema(SelectInternalMcpCatalogSchema),
      },
    },
    async (request, reply) => {
      await assertImageApprover({
        userId: request.user.id,
        organizationId: request.organizationId,
      });
      const catalogItem = await assertImageApprovable(
        request.params.id,
        request.organizationId,
      );
      const approved = await InternalMcpCatalogModel.approveImage({
        id: catalogItem.id,
        reviewedBy: request.user.id,
      });
      if (!approved) {
        throw new ApiError(404, "Catalog item not found");
      }
      logger.info(
        { catalogId: catalogItem.id, reviewedBy: request.user.id },
        "Catalog item image approved",
      );
      // Release the auto-reinstall the gated edit deferred: roll existing
      // installs onto the now-approved image (mirrors the un-gated image edit,
      // which auto-reinstalls). A fresh, never-installed catalog item has no
      // installs, so this is a no-op for the install-from-scratch flow.
      await reinstallApprovedImage(approved);
      return reply.send(approved);
    },
  );

  /**
   * A deletion or a restore, and what became of the server's Guardrails: the
   * last server whose tools carry a prefix comments its rules out when it is
   * deleted, and uncomments them when it is restored. Absent when nothing in
   * the policy changed.
   */
  const CatalogItemRemovalResponseSchema = DeleteObjectResponseSchema.extend({
    guardrailsRules: CarriedGuardrailsSchema.optional(),
  });

  fastify.delete(
    "/api/internal_mcp_catalog/:id",
    {
      schema: {
        operationId: RouteId.DeleteInternalMcpCatalogItem,
        description: "Delete an Internal MCP catalog item",
        tags: ["MCP Catalog"],
        params: z.object({
          id: UuidIdSchema,
        }),
        response: constructResponseSchema(CatalogItemRemovalResponseSchema),
      },
    },
    async (request, reply) => {
      const change = await deleteMcpCatalogItem({
        id: request.params.id,
        organizationId: request.organizationId,
        userId: request.user.id,
        at: request.auditOccurredAt,
      });
      if (change) broadcastMcpServersChanged(change);
      return reply.send({
        success: change !== null,
        ...(change?.guardrailsRules
          ? { guardrailsRules: change.guardrailsRules }
          : {}),
      });
    },
  );

  fastify.delete(
    "/api/internal_mcp_catalog/by-name/:name",
    {
      schema: {
        operationId: RouteId.DeleteInternalMcpCatalogItemByName,
        description: "Delete an Internal MCP catalog item by name",
        tags: ["MCP Catalog"],
        params: z.object({
          name: z.string().min(1),
        }),
        response: constructResponseSchema(CatalogItemRemovalResponseSchema),
      },
    },
    async (request, reply) => {
      const change = await deleteMcpCatalogItemByName({
        name: request.params.name,
        organizationId: request.organizationId,
        userId: request.user.id,
        at: request.auditOccurredAt,
      });
      if (change) broadcastMcpServersChanged(change);
      return reply.send({
        success: change !== null,
        ...(change?.guardrailsRules
          ? { guardrailsRules: change.guardrailsRules }
          : {}),
      });
    },
  );

  fastify.post(
    "/api/internal_mcp_catalog/:id/restore",
    {
      schema: {
        operationId: RouteId.RestoreInternalMcpCatalogItem,
        description:
          "Restore a soft-deleted Internal MCP catalog item and its cascaded installs and tools (flag-only reinstall).",
        tags: ["MCP Catalog"],
        params: z.object({
          id: UuidIdSchema,
        }),
        response: constructResponseSchema(CatalogItemRemovalResponseSchema),
      },
    },
    async (request, reply) => {
      const { id } = request.params;
      if (isBuiltInCatalogId(id)) {
        throw new ApiError(403, "Built-in catalog items cannot be restored");
      }

      const catalogItem =
        await InternalMcpCatalogModel.findDeletedByIdForOrganization(
          id,
          request.organizationId,
        );
      if (!catalogItem) {
        throw new ApiError(404, "Catalog item not found");
      }

      // App-backed catalogs are managed through the Apps lifecycle (mirrors delete).
      if (catalogItem.serverType === "app") {
        throw new ApiError(
          400,
          "App-backed catalog items are managed through the Apps API and cannot be restored here.",
        );
      }

      // SPDX-SnippetBegin
      // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
      // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
      await ResourcePermissions.require({
        organizationId: request.organizationId,
        userId: request.user.id,
        resource: "mcpRegistry",
        scope: id,
        action: "delete",
        includeDeleted: true,
      });
      // SPDX-SnippetEnd

      const conflict =
        await InternalMcpCatalogModel.getRestoreConflictMessage(catalogItem);
      if (conflict) {
        throw new ApiError(409, conflict, "catalog_name_conflict");
      }

      // The Guardrails rules its deletion commented out come back with it:
      // refused here, before it is restored, when they could not.
      const removal = await serverRemovalBy({
        organizationId: request.organizationId,
        userId: request.user.id,
        catalogItem,
      });
      await assertServerGuardrailsCanBeRestored(removal);

      const success = await InternalMcpCatalogModel.restore(id);
      let guardrailsRules: CarriedGuardrails | null = null;
      // The restored tools rejoin the composed aliases.
      if (success) {
        reconcileSharedEnvironmentReplicasInBackground(id);
        await desktopBridgeControlService.notifyCatalogItemChanged(catalogItem);
        await openappaBatteriesService.recompileForCatalog(
          catalogItem.organizationId,
        );
        guardrailsRules = await restoreServerGuardrails(removal);
      }
      return reply.send({
        success,
        ...(guardrailsRules ? { guardrailsRules } : {}),
      });
    },
  );

  // Schema for deployment YAML preview response
  const DeploymentYamlPreviewSchema = z.object({
    yaml: z.string(),
  });

  // Schema for deployment YAML validation response
  const DeploymentYamlValidationSchema = z.object({
    valid: z.boolean(),
    errors: z.array(z.string()),
    warnings: z.array(z.string()),
  });

  fastify.get(
    "/api/internal_mcp_catalog/:id/deployment-yaml-preview",
    {
      schema: {
        operationId: RouteId.GetDeploymentYamlPreview,
        description:
          "Generate a deployment YAML template preview. Requires configure-deployment-spec on this MCP registry entry.",
        tags: ["MCP Catalog"],
        params: z.object({
          id: UuidIdSchema,
        }),
        response: constructResponseSchema(DeploymentYamlPreviewSchema),
      },
    },
    async (request, reply) => {
      const { id } = request.params;
      await assertCanManageMcpDeployment({
        userId: request.user.id,
        organizationId: request.organizationId,
        catalogId: id,
      });
      const isAdmin = await isMcpInstallationAdmin({
        userId: request.user.id,
        organizationId: request.organizationId,
      });
      const catalogItem = await InternalMcpCatalogModel.findById(id, {
        userId: request.user.id,
        isAdmin,
        organizationId: request.organizationId,
      });

      if (!catalogItem) {
        throw new ApiError(404, "Catalog item not found");
      }

      if (catalogItem.serverType !== "local") {
        throw new ApiError(
          400,
          "Deployment YAML preview is only available for local MCP servers",
        );
      }

      // If the catalog item already has a deploymentSpecYaml, return it
      if (catalogItem.deploymentSpecYaml) {
        return reply.send({
          yaml: catalogItem.deploymentSpecYaml,
        });
      }

      // Extract imagePullSecrets names for YAML preview (existing names only,
      // credentials entries use generated names at deploy time)
      const imagePullSecretsForYaml = catalogItem.localConfig?.imagePullSecrets
        ?.filter((s) => s.source === "existing")
        .map((s) => ({ name: s.name }));

      // Generate a default YAML template
      const yamlTemplate = generateDeploymentYamlTemplate({
        serverId: "{server_id}",
        serverName: catalogItem.name,
        namespace: config.orchestrator.kubernetes.namespace,
        dockerImage:
          catalogItem.localConfig?.dockerImage ||
          config.orchestrator.mcpServerBaseImage,
        command: catalogItem.localConfig?.command,
        arguments: catalogItem.localConfig?.arguments,
        environment: catalogItem.localConfig?.environment,
        serviceAccount: catalogItem.localConfig?.serviceAccount,
        transportType: catalogItem.localConfig?.transportType,
        httpPort: catalogItem.localConfig?.httpPort,
        imagePullSecrets: imagePullSecretsForYaml,
        imagePullPolicy: catalogItem.localConfig?.imagePullPolicy,
        catalogId: catalogItem.id,
        resources: catalogItem.localConfig
          ? await InternalMcpCatalogModel.resolveRuntimeResources(
              catalogItem.localConfig,
              request.organizationId,
            )
          : undefined,
      });

      return reply.send({ yaml: yamlTemplate });
    },
  );

  fastify.post(
    "/api/internal_mcp_catalog/validate-deployment-yaml",
    {
      schema: {
        operationId: RouteId.ValidateDeploymentYaml,
        description:
          "Validate a deployment YAML template. Requires configure-deployment-spec on the supplied catalogId, or on all MCP registry entries when catalogId is omitted.",
        tags: ["MCP Catalog"],
        body: z.object({
          catalogId: UuidIdSchema.optional(),
          yaml: z.string().min(1, "YAML content is required"),
        }),
        response: constructResponseSchema(DeploymentYamlValidationSchema),
      },
    },
    async (request, reply) => {
      const { yaml, catalogId } = request.body;
      await assertCanManageMcpDeployment({
        userId: request.user.id,
        organizationId: request.organizationId,
        catalogId,
      });
      const result = validateDeploymentYaml(yaml);
      return reply.send(result);
    },
  );

  fastify.post(
    "/api/internal_mcp_catalog/:id/reset-deployment-yaml",
    {
      schema: {
        operationId: RouteId.ResetDeploymentYaml,
        description:
          "Reset the deployment YAML to default by clearing the custom YAML. Requires configure-deployment-spec on this MCP registry entry.",
        tags: ["MCP Catalog"],
        params: z.object({
          id: UuidIdSchema,
        }),
        response: constructResponseSchema(DeploymentYamlPreviewSchema),
      },
    },
    async (request, reply) => {
      const { id } = request.params;
      await assertCanManageMcpDeployment({
        userId: request.user.id,
        organizationId: request.organizationId,
        catalogId: id,
      });
      const isAdmin = await isMcpInstallationAdmin({
        userId: request.user.id,
        organizationId: request.organizationId,
      });
      const catalogItem = await InternalMcpCatalogModel.findById(id, {
        accessAction: "update",
        userId: request.user.id,
        isAdmin,
        organizationId: request.organizationId,
      });

      if (!catalogItem) {
        throw new ApiError(404, "Catalog item not found");
      }

      if (catalogItem.serverType !== "local") {
        throw new ApiError(
          400,
          "Deployment YAML reset is only available for local MCP servers",
        );
      }
      await assertNotManaged({
        organizationId: request.organizationId,
        kind: "mcpCatalog",
        ids: [id],
      });

      // Clear the custom deployment YAML
      const updated = await InternalMcpCatalogModel.update(id, {
        deploymentSpecYaml: null,
      });

      // Cascade-reinstall installed pods so they pick up the
      // auto-generated manifest. Without this, existing pods would keep
      // running on the (now-cleared) override until another unrelated
      // edit or manual reinstall triggered a restart. The standard
      // gate handles the decision: pods come up with the new template
      // via the auto path (no user re-prompt needed).
      if (updated) {
        await cascadeReinstallForCatalog(
          catalogItem,
          updated,
          broadcastMcpInstallationStatus,
        );
      }

      // Extract imagePullSecrets names for YAML preview
      const imagePullSecretsForYaml = catalogItem.localConfig?.imagePullSecrets
        ?.filter((s) => s.source === "existing")
        .map((s) => ({ name: s.name }));

      // Generate and return a fresh default YAML template
      const yamlTemplate = generateDeploymentYamlTemplate({
        serverId: "{server_id}",
        serverName: catalogItem.name,
        namespace: config.orchestrator.kubernetes.namespace,
        dockerImage:
          catalogItem.localConfig?.dockerImage ||
          config.orchestrator.mcpServerBaseImage,
        command: catalogItem.localConfig?.command,
        arguments: catalogItem.localConfig?.arguments,
        environment: catalogItem.localConfig?.environment,
        serviceAccount: catalogItem.localConfig?.serviceAccount,
        transportType: catalogItem.localConfig?.transportType,
        httpPort: catalogItem.localConfig?.httpPort,
        imagePullSecrets: imagePullSecretsForYaml,
        imagePullPolicy: catalogItem.localConfig?.imagePullPolicy,
        catalogId: catalogItem.id,
        resources: catalogItem.localConfig
          ? await InternalMcpCatalogModel.resolveRuntimeResources(
              catalogItem.localConfig,
              request.organizationId,
            )
          : undefined,
      });

      return reply.send({ yaml: yamlTemplate });
    },
  );

  fastify.get(
    "/api/k8s/image-pull-secrets",
    {
      schema: {
        operationId: RouteId.GetK8sImagePullSecrets,
        description:
          "List Kubernetes docker-registry secrets available for imagePullSecrets",
        tags: ["MCP Catalog"],
        response: constructResponseSchema(
          z.array(
            z.object({
              name: z.string(),
              registryServers: z.array(z.string()),
            }),
          ),
        ),
      },
    },
    async ({ user, organizationId }, reply) => {
      const isMcpServerAdmin = await isMcpInstallationAdmin({
        userId: user.id,
        organizationId,
      });

      const secrets = isMcpServerAdmin
        ? await mcpServerRuntimeManager.listDockerRegistrySecrets({
            isAdmin: true,
          })
        : await mcpServerRuntimeManager.listDockerRegistrySecrets({
            teamIds: await TeamModel.getUserTeamIds(user.id),
          });

      return reply.send(secrets);
    },
  );

  fastify.get(
    "/api/internal_mcp_catalog/labels/keys",
    {
      schema: {
        operationId: RouteId.GetInternalMcpCatalogLabelKeys,
        description: "Get all label keys used by catalog items",
        tags: ["MCP Catalog"],
        response: constructResponseSchema(z.array(z.string())),
      },
    },
    async (_request, reply) => {
      return reply.send(await McpCatalogLabelModel.getAllKeys());
    },
  );

  fastify.get(
    "/api/internal_mcp_catalog/labels/values",
    {
      schema: {
        operationId: RouteId.GetInternalMcpCatalogLabelValues,
        description: "Get all label values for catalog items",
        tags: ["MCP Catalog"],
        querystring: z.object({
          key: z.string().optional().describe("Filter values by label key"),
        }),
        response: constructResponseSchema(z.array(z.string())),
      },
    },
    async ({ query: { key } }, reply) => {
      return reply.send(
        key
          ? await McpCatalogLabelModel.getValuesByKey(key)
          : await McpCatalogLabelModel.getAllValues(),
      );
    },
  );
};

/**
 * Release the auto-reinstall that a gated catalog edit deferred: once an admin
 * approves the image, roll every install onto it. Single-tenant catalogs
 * auto-reinstall each pod; multi-tenant catalogs flag `catalogReinstallRequired`
 * for the admin's "Reinstall catalog" — the non-gated multi-tenant edit path is
 * manual by design too.
 */
async function reinstallApprovedImage(
  catalogItem: InternalMcpCatalog,
): Promise<void> {
  const installedServers = await McpServerModel.findByCatalogId(catalogItem.id);
  if (installedServers.length === 0) return;
  if (catalogItem.multitenant === true && catalogItem.serverType === "local") {
    await InternalMcpCatalogModel.update(catalogItem.id, {
      catalogReinstallRequired: true,
    });
    return;
  }
  autoReinstallInstallsInBackground(
    installedServers,
    catalogItem,
    broadcastMcpInstallationStatus,
  );
}

/**
 * Image approval takes the same grant that exempts an author's own images from
 * the trusted image registries check: `update` on every registry entry.
 */
async function assertImageApprover(params: {
  userId: string;
  organizationId: string;
}): Promise<void> {
  if (!(await isMcpInstallationAdmin(params))) {
    throw new ApiError(
      403,
      "Approving an image requires permission to update every server in the MCP Registry.",
    );
  }
}

/**
 * Resolve a catalog item that is subject to image approval — a local item with a
 * custom image — in the caller's org, or throw. The caller is checked first by
 * {@link assertImageApprover}; this adds the org-scope and "actually gateable"
 * guards.
 */
async function assertImageApprovable(
  id: string,
  organizationId: string,
): Promise<InternalMcpCatalog> {
  const catalogItem = await InternalMcpCatalogModel.findById(id, {
    expandSecrets: false,
  });
  if (!catalogItem || catalogItem.organizationId !== organizationId) {
    throw new ApiError(404, "Catalog item not found");
  }
  if (
    catalogItem.serverType !== "local" ||
    !catalogItem.localConfig?.dockerImage
  ) {
    throw new ApiError(
      400,
      "This catalog item is not subject to image approval.",
    );
  }
  return catalogItem;
}

async function findVisibleCatalogItem(params: {
  catalogId: string;
  request: FastifyRequest;
}): Promise<InternalMcpCatalog> {
  const isAdmin = await isMcpInstallationAdmin({
    userId: params.request.user.id,
    organizationId: params.request.organizationId,
  });
  const item = await InternalMcpCatalogModel.findById(params.catalogId, {
    userId: params.request.user.id,
    isAdmin,
    organizationId: params.request.organizationId,
    expandSecrets: false,
  });
  if (!item) throw new ApiError(404, "Catalog item not found");
  return item;
}

async function assertCurrentCatalogAlertFingerprint(params: {
  catalogItem: InternalMcpCatalog;
  kind: McpServerDismissibleAlertKind;
  issueFingerprint: string;
}): Promise<void> {
  const fingerprints = await currentCatalogAlertFingerprints(params);
  if (!fingerprints.includes(params.issueFingerprint)) {
    throw new ApiError(
      409,
      "This alert changed or cleared. Refresh the registry and try again.",
    );
  }
}

async function currentCatalogAlertFingerprints(params: {
  catalogItem: InternalMcpCatalog;
  kind: McpServerDismissibleAlertKind;
}): Promise<string[]> {
  const { catalogItem, kind } = params;
  const sources: unknown[] = [];
  if (
    catalogItem.multitenant &&
    (kind === "failed-to-start" || kind === "not-running")
  ) {
    const servers = await McpServerModel.findByCatalogId(catalogItem.id);
    if (kind === "failed-to-start") {
      const installErrors = servers
        .filter((server) => server.localInstallationStatus === "error")
        .map((server) => server.localInstallationError ?? "")
        .sort();
      if (installErrors.length > 0) {
        sources.push(
          mcpRuntimeAlertSource({
            serverId: `catalog:${catalogItem.id}`,
            deploymentName: catalogItem.id,
            state: "failed",
            error: JSON.stringify(installErrors),
          }),
        );
      }
    }
    for (const server of servers) {
      const runtime = currentCatalogRuntimeAlert({ server, catalogItem });
      if (runtime?.kind === kind) sources.push(runtime.source);
    }
  }
  return sources.map((source) =>
    createMcpServerAlertFingerprint({
      kind,
      catalogId: catalogItem.id,
      source,
    }),
  );
}

function currentCatalogRuntimeAlert(params: {
  server: McpServer;
  catalogItem: InternalMcpCatalog;
}): {
  kind: "failed-to-start" | "not-running";
  source: string;
} | null {
  const { server, catalogItem } = params;
  const runtime = McpServerRuntimeManager.statusSummary.mcpServers[server.id];
  if (!runtime) return null;
  const kind = classifyMcpRuntimeAlert({
    runtimeState: runtime.state,
    runtimeError: runtime.error,
    installationStatus: server.localInstallationStatus,
  });
  if (!kind) return null;
  return {
    kind,
    source: mcpRuntimeAlertSource({
      serverId: `catalog:${catalogItem.id}`,
      deploymentName: runtime.deploymentName ?? undefined,
      podName: runtime.podName,
      state: runtime.state,
      error: runtime.error,
      restartCount: runtime.restartCount,
    }),
  };
}

export default internalMcpCatalogRoutes;

async function requireCatalogRead({
  request,
  id,
}: {
  request: FastifyRequest;
  id: string;
}): Promise<void> {
  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  // The registry list rule decides: built-ins reach every member, and an app
  // backing catalog follows its app's grants. A built-in may have no row.
  if (isBuiltInCatalogId(id)) return;
  const readable = await McpCatalogTeamModel.userHasCatalogAccess({
    userId: request.user.id,
    catalogId: id,
    organizationId: request.organizationId,
  });
  if (!readable) throw new ApiError(404, "Catalog item not found");
  // SPDX-SnippetEnd
}

/**
 * Who is asking and what they asked for, in the model's terms. Mirrors the
 * full list route's options so a registry page lists exactly the items that
 * route returns.
 */
async function resolveRegistryQuery(
  request: FastifyRequest,
  body: Partial<z.infer<typeof McpRegistryQueryBodySchema>>,
): Promise<{
  lookups: RequestLookups;
  permissions: Permissions;
  options: RegistryListOptions;
  filters: RegistryListFilters;
  sorting: RegistrySorting;
}> {
  // Every ranked or filtered id becomes one bind parameter of the page query.
  const idCount =
    (body.catalogIds?.length ?? 0) +
    (body.rankTiers ?? []).reduce((sum, tier) => sum + tier.length, 0);
  if (idCount > MAX_REGISTRY_QUERY_IDS) {
    throw new ApiError(
      400,
      `At most ${MAX_REGISTRY_QUERY_IDS} catalog ids across catalogIds and rankTiers`,
    );
  }
  const userId = request.user.id;
  const organizationId = request.organizationId;
  // Every check below, and the model and decoration reads after it, resolve
  // the same caller: memoize membership, teams, roles and grants for this
  // request instead of reading them once per check.
  const lookups = new RequestLookups();
  const caller = { userId, organizationId };
  const [isAdmin, predefinedAdmin, permissions] = await Promise.all([
    isMcpInstallationAdmin({ ...caller, lookups }),
    isPredefinedAdmin({ ...caller, lookups }),
    lookups.permissions(caller),
  ]);
  const canReadRegistry = isPermissionActionGranted({
    resource: "mcpRegistry",
    grantedActions: permissions.mcpRegistry ?? [],
    requiredAction: "read",
  });
  // GET /api/mcp_server's permission: without it the caller sees no installs,
  // so nothing derived from them either.
  const canReadInstalls = isPermissionActionGranted({
    resource: "mcpServerInstallation",
    grantedActions: permissions.mcpServerInstallation ?? [],
    requiredAction: "read",
  });
  return {
    lookups,
    permissions,
    options: {
      lookups,
      expandSecrets: false,
      userId,
      isAdmin,
      organizationId,
      access: resourceAccessSelection({
        access: body.access,
        sharedWith: body.sharedWith,
        owner: body.owner,
      }),
      readGrantContext: canReadRegistry
        ? undefined
        : { userId, organizationId },
      installViewer: {
        userId,
        isMcpServerAdmin: isAdmin,
        isPredefinedAdmin: predefinedAdmin,
        canReadInstalls,
      },
    },
    filters: {
      search: body.search,
      searchDescriptions: body.searchDescriptions,
      includeBuiltIn: body.includeBuiltIn,
      includeDefaultEnvironment: body.includeDefaultEnvironment,
      // App backings are gated by `app:read`, as on the full list.
      includeApps:
        body.includeApps === true &&
        (await hasPermission({ app: ["read"] }, request.headers)).success,
      labels: body.labels,
      environmentIds: body.environmentIds,
      authorIds: body.authorIds,
      authorServiceAccountIds: body.authorServiceAccountIds,
      installState: body.installState,
      catalogIds: body.catalogIds,
    },
    sorting: {
      sortBy: body.sortBy,
      sortDirection: body.sortDirection,
      rankTiers: body.rankTiers,
    },
  };
}

/**
 * Per catalog item: how many installs the viewer sees, whether one is theirs
 * to use, and the install that stands in for the item — the registry cards'
 * priority (the viewer's own personal install, then team, then org; never one
 * they cannot use while a usable one exists).
 */
function summarizeRegistryInstalls(
  rows: RegistryInstallRow[],
  userId: string,
): Map<
  string,
  {
    visibleCount: number;
    installedForViewer: boolean;
    primaryServerId: string | null;
  }
> {
  const priority = (row: RegistryInstallRow) => {
    if (!row.usable) return 3;
    if (row.scope === "personal" && row.ownerId === userId) return 0;
    if (row.scope === "team") return 1;
    if (row.scope === "org") return 2;
    return 3;
  };
  const result = new Map<
    string,
    {
      visibleCount: number;
      installedForViewer: boolean;
      primaryServerId: string | null;
      primaryPriority: number;
    }
  >();
  for (const row of rows) {
    const current = result.get(row.catalogId);
    const rowPriority = priority(row);
    if (!current) {
      result.set(row.catalogId, {
        visibleCount: 1,
        installedForViewer: row.usable,
        primaryServerId: row.id,
        primaryPriority: rowPriority,
      });
      continue;
    }
    current.visibleCount += 1;
    current.installedForViewer ||= row.usable;
    if (rowPriority < current.primaryPriority) {
      current.primaryServerId = row.id;
      current.primaryPriority = rowPriority;
    }
  }
  return new Map(
    [...result].map(([catalogId, { primaryPriority: _, ...summary }]) => [
      catalogId,
      summary,
    ]),
  );
}

/**
 * Drops null and empty-array fields, which the issue index declares optional:
 * on a large registry they are most of its bytes.
 */
function withoutEmptyFields<T extends Record<string, unknown>>(
  row: T,
): {
  [K in keyof T]: null extends T[K] ? Exclude<T[K], null> | undefined : T[K];
} {
  return Object.fromEntries(
    Object.entries(row).filter(
      ([, value]) =>
        value !== null && !(Array.isArray(value) && value.length === 0),
    ),
  ) as never;
}

/** Catalog ids one registry list request may name across all its filters. */
const MAX_REGISTRY_QUERY_IDS = 10_000;
/**
 * 10,000 ids are about 390 KB of JSON. The limit also bounds what validation
 * parses before the combined id check (about 13,000 UUIDs).
 */
const REGISTRY_QUERY_BODY_LIMIT_BYTES = 512 * 1024;
