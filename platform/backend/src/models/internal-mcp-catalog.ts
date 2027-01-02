import { createHash } from "node:crypto";
import {
  ApiError,
  ARCHESTRA_MCP_CATALOG_ID,
  findMcpRuntimeTier,
  grantsAudience,
  type McpServerResources,
  PLAYWRIGHT_MCP_CATALOG_ID,
  type ResourcePermissionAction,
  type ResourcePermissionGrant,
  resolveMcpRuntimeTiers,
} from "@archestra/shared";
import {
  and,
  asc,
  count,
  desc,
  eq,
  exists,
  ilike,
  inArray,
  isNotNull,
  isNull,
  ne,
  notExists,
  or,
  type SQL,
  sql,
  getTableColumns,
} from "drizzle-orm";
import { archestraMcpBranding } from "@/archestra-mcp-server/branding";
import db, { schema, type Transaction, withDbTransaction } from "@/database";
import { PreparedQuery } from "@/database/prepared-query";
import { notDeleted } from "@/database/schemas/soft-deletable-table";
import { hardDelete, restore, softDelete } from "@/database/soft-delete";
import {
  constructLegacyMcpDeploymentName,
  constructLegacyMultitenantMcpDeploymentName,
} from "@/k8s/deployment-names";
import logger from "@/logging";
import { secretManager } from "@/secrets-manager";
import { readConfig } from "@/services/config-cache";
import {
  catalogInEnvironmentPredicate,
  catalogRowInEnvironment,
} from "@/services/environments/environment-isolation";
import type {
  CatalogItemApprovalStatus,
  CatalogTeamInput,
  InsertInternalMcpCatalog,
  InternalMcpCatalog,
  InternalMcpCatalogServerType,
  ListInternalMcpCatalog,
  LocalConfig,
  ResourceVisibilityScope,
  SecretValue,
  SelectSecret,
  UpdateInternalMcpCatalog,
} from "@/types";
import { ENTERPRISE_MANAGED_OVERRIDE_SECRET_FIELDS } from "@/types/enterprise-managed-credentials";
import { SERVABLE_ICON_TYPES } from "@/utils/servable-icon";
import { escapeLikePattern } from "@/utils/sql-search";
import CreatedByModel, { lookupCreator } from "./created-by";
import InternalMcpCatalogSharedEnvironmentModel from "./internal-mcp-catalog-shared-environment";
import LimitModel from "./limit";
import McpCatalogLabelModel from "./mcp-catalog-label";
import McpCatalogTeamModel from "./mcp-catalog-team";
import type { RegistryInstallViewer } from "./mcp-server";
import McpServerModel from "./mcp-server";
import OrganizationModel from "./organization";
import ResourcePermissionPolicyModel from "./resource-permission-policy";
import ResourcePermissionSubjectModel, {
  type GrantPrincipal,
  type PrincipalSource,
  type ResourceAccessSelection,
} from "./resource-permission-subject";
import SecretModel from "./secret";
import ToolModel, { toolUiResourceUriSql } from "./tool";

type CatalogListOptions = {
  /** Restrict a reader without organization-wide discovery to explicit grants. */
  readGrantContext?: { userId: string; organizationId: string };
  expandSecrets?: boolean;
  userId?: string;
  isAdmin?: boolean;
  organizationId?: string;
  /**
   * When set (null = Default environment), restricts results to catalog items
   * visible from that environment: strict match, built-in catalogs exempt.
   * Omit for management surfaces that list every environment (the registry UI,
   * which filters by environment client-side).
   */
  environmentId?: string | null;
  /** The list's "Show", "Shared with", and "Owner" filters, read against `userId`. */
  access?: ResourceAccessSelection;
  /** A request's memoized principal source, so the caller is resolved once. */
  lookups?: PrincipalSource;
  /** Whose installs put an item in the caller's own list (`access.list`). */
  installViewer?: RegistryInstallViewer;
};

export type RegistryListOptions = CatalogListOptions & {
  /** Whose installs decide the "installed" filter and the attention order. */
  installViewer: RegistryInstallViewer;
};

export type RegistryListFilters = {
  /** Name substring, case-insensitive. */
  search?: string;
  /** Match `search` against descriptions too (the pickers); names only otherwise. */
  searchDescriptions?: boolean;
  /** Label key → accepted values; every key must match one of its values. */
  labels?: Record<string, string[]>;
  environmentIds?: string[];
  /** With `environmentIds`: also match items in the Default environment. */
  includeDefaultEnvironment?: boolean;
  /** Items whose author is one of these users (and not a service account). */
  authorIds?: string[];
  /** Items created by one of these service accounts. */
  authorServiceAccountIds?: string[];
  /** Installed means an install the viewer can see and use. */
  installState?: "installed" | "not-installed";
  catalogIds?: string[];
  /** Also list the built-in Archestra entry (the registry page does not). */
  includeBuiltIn?: boolean;
  /** Also list app backing entries; the caller checks `app:read`. */
  includeApps?: boolean;
};

/**
 * Who a name check compares against. `shared` is a server whose grants reach
 * a team, a role, or the organization. A personal server names its author,
 * so only that author's other personal servers conflict with it. An app
 * shares its tool prefix with no one, so every server that carries it
 * conflicts.
 */
export type CatalogNameAudience =
  | { kind: "shared" }
  | { kind: "personal"; authorId: string | null }
  | { kind: "app" };

export type RegistrySorting = {
  sortBy?: "name" | "createdAt" | "toolCount" | "attention" | "issueAge";
  sortDirection?: "asc" | "desc";
  /** Catalog ids ranked by the browser, tier by tier, for the attention orders. */
  rankTiers?: string[][];
};

/**
 * Data-access layer for `internal_mcp_catalog` — the org's private registry
 * of MCP server templates. Owns CRUD, joins against labels and team
 * assignments, and secret expansion. Legacy preset (child) rows may still
 * exist in the DB; they are filtered out of all read paths and torn down
 * alongside their parent on delete.
 */
class InternalMcpCatalogModel {
  static async transferOwnership(params: {
    id: string;
    organizationId: string;
    previousOwnerId: string | null;
    updatedAt: Date;
    ownerId: string;
  }): Promise<boolean> {
    const rows = await db
      .update(schema.internalMcpCatalogTable)
      .set({
        authorId: params.ownerId,
        createdByServiceAccountId: null,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(schema.internalMcpCatalogTable.id, params.id),
          eq(
            schema.internalMcpCatalogTable.organizationId,
            params.organizationId,
          ),
          params.previousOwnerId === null
            ? isNull(schema.internalMcpCatalogTable.authorId)
            : eq(
                schema.internalMcpCatalogTable.authorId,
                params.previousOwnerId,
              ),
          sql`date_trunc('milliseconds', ${schema.internalMcpCatalogTable.updatedAt}) = ${params.updatedAt.toISOString()}::timestamp`,
          notDeleted(schema.internalMcpCatalogTable),
        ),
      )
      .returning({ id: schema.internalMcpCatalogTable.id });
    return rows.length === 1;
  }

  /** Resolve only CPU/RAM; agent workspace, scaleup and warm-pool settings do not apply to MCP servers. */
  static async resolveRuntimeResources(
    localConfig: LocalConfig,
    organizationId: string | null | undefined,
    tx?: Transaction,
    serverType: InternalMcpCatalogServerType = "local",
  ): Promise<McpServerResources | undefined> {
    const tier = await InternalMcpCatalogModel.resolveRuntimeTier(
      localConfig,
      organizationId,
      tx,
      serverType,
    );
    if (!tier) return undefined;
    return {
      cpuRequest: tier.cpuRequest,
      cpuLimit: tier.cpuLimit,
      memoryRequestMiB: tier.memoryRequestMiB,
      memoryLimitMiB: tier.memoryLimitMiB,
    };
  }

  private static async resolveRuntimeTier(
    localConfig: LocalConfig,
    organizationId: string | null | undefined,
    tx?: Transaction,
    serverType: InternalMcpCatalogServerType = "local",
  ) {
    if (!localConfig.runtimeTier) return undefined;
    if (serverType !== "local")
      throw new ApiError(
        400,
        "Runtime tiers are only supported for locally hosted MCP servers",
      );
    if (!organizationId)
      throw new ApiError(
        400,
        "An organization is required to select an MCP runtime tier",
      );
    const organization = await OrganizationModel.getById(organizationId, tx);
    if (!organization) throw new ApiError(400, "Organization not found");
    const { tiers } = resolveMcpRuntimeTiers(organization.mcpRuntimeTiers);
    const tier = findMcpRuntimeTier(tiers, localConfig.runtimeTier);
    if (!tier)
      throw new ApiError(
        400,
        `The runtime tier ${localConfig.runtimeTier} is not one of the organization's runtime tiers: ${tiers.map((entry) => entry.name).join(", ")}`,
      );
    return tier;
  }

  /** Include hidden variants and deleted entries: restoring one must not lose its tier. */
  static async countRuntimeTierReferences(params: {
    organizationId: string;
    name: string;
    tx?: Transaction;
  }): Promise<number> {
    const table = schema.internalMcpCatalogTable;
    const [row] = await (params.tx ?? db)
      .select({ count: sql<number>`count(*)::int` })
      .from(table)
      .where(
        and(
          eq(table.organizationId, params.organizationId),
          sql`${table.localConfig}->>'runtimeTier' = ${params.name}`,
        ),
      );
    return row?.count ?? 0;
  }

  /** Flag CPU/RAM changes without restarting workloads or applying agent disk/pool settings. */
  static async markRuntimeTierResizes(params: {
    organizationId: string;
    names: readonly string[];
    tx: Transaction;
  }): Promise<void> {
    if (!params.names.length) return;
    const catalog = schema.internalMcpCatalogTable;
    const installs = schema.mcpServersTable;
    const affected = and(
      eq(catalog.organizationId, params.organizationId),
      eq(catalog.serverType, "local"),
      // Empty YAML follows the generated deployment path just like null.
      or(
        isNull(catalog.deploymentSpecYaml),
        eq(catalog.deploymentSpecYaml, ""),
      ),
      sql`${catalog.localConfig}->>'runtimeTier' in (${sql.join(
        params.names.map((name) => sql`${name}`),
        sql`, `,
      )})`,
    );
    await params.tx
      .update(installs)
      .set({
        reinstallRequired: true,
        reinstallReason: sql`case when ${installs.reinstallRequired} and ${installs.reinstallReason} = 'new-input' then 'new-input' else 'restart' end`,
      })
      .where(
        inArray(
          installs.catalogId,
          params.tx
            .select({ id: catalog.id })
            .from(catalog)
            .where(and(affected, eq(catalog.multitenant, false))),
        ),
      );
    await params.tx
      .update(catalog)
      .set({ catalogReinstallRequired: true })
      .where(and(affected, eq(catalog.multitenant, true)));
  }

  /** Apply the mapping once per stored name, in the organization's settings transaction. */
  static async renameRuntimeTiers(params: {
    organizationId: string;
    renames: readonly { from: string; to: string }[];
    tx: Transaction;
  }): Promise<void> {
    if (params.renames.length === 0) return;
    const table = schema.internalMcpCatalogTable;
    const stored = sql`${table.localConfig}->>'runtimeTier'`;
    const mapped = sql.join(
      params.renames.map(
        (rename) => sql`when ${rename.from} then ${rename.to}`,
      ),
      sql` `,
    );
    await params.tx
      .update(table)
      .set({
        localConfig: sql`jsonb_set(${table.localConfig}, '{runtimeTier}', to_jsonb((case ${stored} ${mapped} end)::text))`,
      })
      .where(
        and(
          eq(table.organizationId, params.organizationId),
          sql`${stored} in (${sql.join(
            params.renames.map((rename) => sql`${rename.from}`),
            sql`, `,
          )})`,
        ),
      );
  }

  static async create(
    catalogItem: InsertInternalMcpCatalog,
    context?: {
      organizationId: string;
      authorId?: string;
      initialPermissionGrants?: ResourcePermissionGrant[];
      /** A system-seeded catalog can retain its author without an individual grant. */
      grantAuthor?: boolean;
      /** Publish to the whole organization; for system callers only. */
      publishToOrganization?: boolean;
      /**
       * Whether a clone copies the source's stored secrets. Defaults to true;
       * callers pass false when the person cloning may not edit the source.
       */
      inheritSecrets?: boolean;
    },
  ): Promise<InternalMcpCatalog> {
    const { labels, teams, sharedEnvironmentIds, ...dbValues } = catalogItem;

    // Multitenant catalogs own one shared K8s deployment; freeze its name at
    // creation (needs the id up front — supplying one is equivalent to the
    // column's defaultRandom()). Byte-identical to the legacy recompute so
    // pre-existing deployments of this shape never churn. Renames must never
    // touch it.
    const id = dbValues.id ?? crypto.randomUUID();
    const deploymentName = dbValues.multitenant
      ? constructLegacyMultitenantMcpDeploymentName(id, dbValues.name)
      : null;

    const insertValues = {
      ...dbValues,
      id,
      deploymentName,
      ...(context?.organizationId
        ? { organizationId: context.organizationId }
        : {}),
      ...(context?.authorId ? { authorId: context.authorId } : {}),
    };

    let createdItem = await withDbTransaction(async (tx) => {
      if (dbValues.localConfig) {
        if (context?.organizationId)
          await OrganizationModel.lockRowForUpdate(context.organizationId, tx);
        const tier = await InternalMcpCatalogModel.resolveRuntimeTier(
          dbValues.localConfig,
          context?.organizationId,
          tx,
          dbValues.serverType,
        );
        // Persist the configured spelling so SQL never has to reproduce
        // JavaScript's Unicode case folding for reference lifecycle checks.
        if (tier)
          insertValues.localConfig = {
            ...dbValues.localConfig,
            runtimeTier: tier.name,
          };
      }
      const [row] = await tx
        .insert(schema.internalMcpCatalogTable)
        .values(
          await CreatedByModel.forInsert({
            data: insertValues,
            userIdField: "authorId",
            transaction: tx,
          }),
        )
        .returning();
      if (row.organizationId && row.serverType !== "app") {
        // SPDX-SnippetBegin
        // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
        // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
        await ResourcePermissionPolicyModel.createInitial({
          tx,
          organizationId: row.organizationId,
          resource: "mcpRegistry",
          scope: row.id,
          grants: context?.initialPermissionGrants,
          authorId:
            context?.grantAuthor === false
              ? null
              : (CreatedByModel.id(row, row.authorId) ?? null),
          publishToOrganization: context?.publishToOrganization,
        });
        // SPDX-SnippetEnd
      }
      return row;
    });

    if (labels && labels.length > 0) {
      await McpCatalogLabelModel.syncCatalogLabels(
        createdItem.id,
        labels.map((l) => ({ key: l.key, value: l.value })),
      );
    }

    if (teams && teams.length > 0) {
      await McpCatalogTeamModel.syncCatalogTeams(createdItem.id, teams);
    }

    if (sharedEnvironmentIds && sharedEnvironmentIds.length > 0) {
      await InternalMcpCatalogSharedEnvironmentModel.replace({
        catalogId: createdItem.id,
        environmentIds: sharedEnvironmentIds,
      });
    }

    const itemLabels = await McpCatalogLabelModel.getLabelsForCatalogItem(
      createdItem.id,
    );
    const itemTeams = await McpCatalogTeamModel.getTeamDetailsForCatalog(
      createdItem.id,
    );

    // A clone copies the source's tools as provisional rows, and
    // its secrets as independent copies (see cloneSecretsFromSource).
    if (createdItem.clonedFrom) {
      await ToolModel.cloneToolsFromCatalog({
        sourceCatalogId: createdItem.clonedFrom,
        targetCatalogId: createdItem.id,
        targetCatalogName: createdItem.name,
      });
      if (context?.inheritSecrets !== false) {
        createdItem =
          await InternalMcpCatalogModel.cloneSecretsFromSource(createdItem);
      }
    }

    const result: InternalMcpCatalog = {
      ...createdItem,
      labels: itemLabels,
      teams: itemTeams,
      sharedEnvironmentIds:
        await InternalMcpCatalogSharedEnvironmentModel.getEnvironmentIds(
          createdItem.id,
        ),
    };
    await InternalMcpCatalogModel.populateGrantedScope([result]);
    await InternalMcpCatalogModel.populateAuthorNames([result]);
    return result;
  }

  /**
   * Writes the frozen `deployment_name` of a multitenant catalog's shared
   * deployment. Deliberately bypasses the UpdateInternalMcpCatalog
   * type-omit: deployment identity is written exactly once — by `create`,
   * the startup adopt pass, or the rename cascade's freeze-fallback — and
   * never follows the mutable display name.
   */
  static async setDeploymentName(
    params: { id: string; deploymentName: string },
    tx?: Transaction,
  ): Promise<void> {
    await (tx ?? db)
      .update(schema.internalMcpCatalogTable)
      .set({ deploymentName: params.deploymentName })
      .where(eq(schema.internalMcpCatalogTable.id, params.id));
  }

  static async findAll(
    options?: CatalogListOptions,
  ): Promise<ListInternalMcpCatalog[]> {
    return InternalMcpCatalogModel.listAll(options, false);
  }

  /**
   * Like {@link InternalMcpCatalogModel.findAll} but also returns app backing
   * catalogs (`serverType: "app"`). The registry never uses this — only the
   * gateway capabilities picker, where an app's launch tool is assignable like
   * any other tool. Apps stay hidden from the registry list and the
   * agent-callable {@link InternalMcpCatalogModel.searchByQuery}.
   */
  static async findAllWithApps(
    options?: CatalogListOptions,
  ): Promise<ListInternalMcpCatalog[]> {
    return InternalMcpCatalogModel.listAll(options, true);
  }

  /**
   * Ids of the catalogs {@link findAll} would return for this viewer, without
   * the per-item metadata a list read attaches (labels, teams, tool stats,
   * expanded secrets, author names). Backs the batched catalog-tools route, so
   * that route is scoped to exactly the catalogs the caller can already list.
   */
  static async findAccessibleIds(
    options?: CatalogListOptions,
  ): Promise<string[]> {
    const { userId, isAdmin, organizationId } = options ?? {};

    if (userId && !isAdmin && !organizationId) {
      return [];
    }

    const baseListCondition = await InternalMcpCatalogModel.buildListCondition(
      options,
      false,
    );

    if (userId && organizationId) {
      const accessibleIds =
        await McpCatalogTeamModel.getUserAccessibleCatalogIds(
          userId,
          !!isAdmin,
          organizationId,
        );
      if (accessibleIds.length === 0) return [];
      const rows = await db
        .select({ id: schema.internalMcpCatalogTable.id })
        .from(schema.internalMcpCatalogTable)
        .where(
          and(
            inArray(schema.internalMcpCatalogTable.id, accessibleIds),
            baseListCondition,
          ),
        );
      return rows.map((row) => row.id);
    }

    const rows = await db
      .select({ id: schema.internalMcpCatalogTable.id })
      .from(schema.internalMcpCatalogTable)
      .where(baseListCondition);
    return rows.map((row) => row.id);
  }

  /**
   * One page of the MCP registry list. Every filter, the order and the total
   * are decided in SQL over the items the viewer may list (the same set as
   * {@link findAll}, minus the built-in Archestra entry); only the page's
   * items are then decorated with labels, teams, tool stats and author names.
   */
  static async findRegistryPage(params: {
    options: RegistryListOptions;
    filters: RegistryListFilters;
    sorting: RegistrySorting;
    pagination: { limit: number; offset: number };
  }): Promise<{
    items: ListInternalMcpCatalog[];
    total: number;
    /**
     * Matches that have an install the viewer can see (selectable rows). Any
     * visible install, usable or not, can stand in for its item, so this is
     * the number of rows `registry/search/ids` returns before its cap.
     */
    selectableTotal: number;
  }> {
    const catalog = schema.internalMcpCatalogTable;
    const where = await InternalMcpCatalogModel.buildRegistryCondition(
      params.options,
      params.filters,
    );
    const [pageRows, [{ total, selectableTotal }]] = await Promise.all([
      db
        .select({ id: catalog.id })
        .from(catalog)
        .where(where)
        .orderBy(
          ...InternalMcpCatalogModel.registryOrderBy(
            params.sorting,
            params.options.installViewer,
          ),
        )
        .limit(params.pagination.limit)
        .offset(params.pagination.offset),
      db
        .select({
          total: count(),
          selectableTotal: sql<number>`count(*) filter (where ${McpServerModel.visibleInstallExistsCondition(
            {
              viewer: params.options.installViewer,
              catalogIdColumn: catalog.id,
            },
          )})::int`,
        })
        .from(catalog)
        .where(where),
    ]);
    const ids = pageRows.map((row) => row.id);
    if (ids.length === 0) {
      return {
        items: [],
        total: Number(total),
        selectableTotal: Number(selectableTotal),
      };
    }

    const dbItems = await db
      .select({
        ...getTableColumns(catalog),
        sharedEnvironmentIds:
          InternalMcpCatalogSharedEnvironmentModel.environmentIdsColumn(
            catalog.id,
          ),
      })
      .from(catalog)
      .where(inArray(catalog.id, ids));
    const position = new Map(ids.map((id, index) => [id, index]));
    dbItems.sort(
      (a, b) => (position.get(a.id) ?? 0) - (position.get(b.id) ?? 0),
    );
    const items = await InternalMcpCatalogModel.attachListMetadata(dbItems);
    await InternalMcpCatalogModel.populateAuthorNames(items);
    return {
      items,
      total: Number(total),
      selectableTotal: Number(selectableTotal),
    };
  }

  /**
   * What each item the viewer may list connects to: a URL, or the command
   * that runs it. For telling whether a server found elsewhere is one of them.
   */
  static async findConnectionTargets(options: RegistryListOptions): Promise<
    Array<{
      id: string;
      url: string | null;
      command: string | null;
      args: string[];
    }>
  > {
    const catalog = schema.internalMcpCatalogTable;
    const rows = await db
      .select({
        id: catalog.id,
        serverType: catalog.serverType,
        serverUrl: catalog.serverUrl,
        localConfig: catalog.localConfig,
        desktopConfig: catalog.desktopConfig,
      })
      .from(catalog)
      .where(await InternalMcpCatalogModel.buildRegistryCondition(options, {}))
      .orderBy(asc(catalog.createdAt), asc(catalog.id));
    return rows.map((row) => {
      // A server run by us can keep a URL from before it was.
      const local = row.serverType === "local" ? row.localConfig : null;
      const desktop =
        row.serverType === "desktop_mcp" ? row.desktopConfig : null;
      return {
        id: row.id,
        url:
          row.serverType === "remote" ? row.serverUrl : (desktop?.url ?? null),
        command: local?.command ?? desktop?.command ?? null,
        args: local?.arguments ?? [],
      };
    });
  }

  /**
   * Ids and names of every registry item matching the filters, in list
   * order, capped at `limit`. Backs "select all that match": the selection
   * needs identities, not decorated rows.
   */
  static async findRegistryMatchingIds(params: {
    options: RegistryListOptions;
    filters: RegistryListFilters;
    sorting: RegistrySorting;
    limit: number;
    /**
     * Only items with an install the viewer can see, the rows select-all can
     * act on, so the limit counts only those.
     */
    withVisibleInstall?: boolean;
  }): Promise<Array<{ id: string; name: string }>> {
    const catalog = schema.internalMcpCatalogTable;
    const where = and(
      await InternalMcpCatalogModel.buildRegistryCondition(
        params.options,
        params.filters,
      ),
      params.withVisibleInstall
        ? McpServerModel.visibleInstallExistsCondition({
            viewer: params.options.installViewer,
            catalogIdColumn: catalog.id,
          })
        : undefined,
    );
    return db
      .select({ id: catalog.id, name: catalog.name })
      .from(catalog)
      .where(where)
      .orderBy(
        ...InternalMcpCatalogModel.registryOrderBy(
          params.sorting,
          params.options.installViewer,
        ),
      )
      .limit(params.limit);
  }

  /**
   * Every catalog item the viewer may list, reduced to what the registry's
   * issue rule and filter options read. No icons, descriptions or
   * configuration: this is loaded on every page for the sidebar count.
   */
  static async findRegistryIssueIndex(options: CatalogListOptions): Promise<
    Array<{
      id: string;
      name: string;
      toolPrefix: string | null;
      serverType: ListInternalMcpCatalog["serverType"];
      multitenant: boolean;
      dynamicConnectionMcpServerId: string | null;
      environmentId: string | null;
      /** The further environments the item is shared with. */
      sharedEnvironmentIds: string[];
      authorId: string | null;
      createdByServiceAccountId: string | null;
      authorName: string | null;
      /** An emoji icon; null for an image icon or none. */
      emojiIcon: string | null;
      hasImageIcon: boolean;
      updatedAt: Date;
      /**
       * The viewer reaches the item only through Admin access: it is not
       * theirs, not shared with them and not shared with the organization.
       */
      adminAccessOnly: boolean;
    }>
  > {
    const catalog = schema.internalMcpCatalogTable;
    const where = await InternalMcpCatalogModel.buildVisibleCondition(options);
    const adminAccessOnly =
      await InternalMcpCatalogModel.adminAccessOnlyCondition(options);
    const rows = await db
      .select({
        adminAccessOnly,
        id: catalog.id,
        name: catalog.name,
        toolPrefix: catalog.toolPrefix,
        serverType: catalog.serverType,
        multitenant: catalog.multitenant,
        dynamicConnectionMcpServerId: catalog.dynamicConnectionMcpServerId,
        environmentId: catalog.environmentId,
        authorId: catalog.authorId,
        createdByServiceAccountId: catalog.createdByServiceAccountId,
        // The image bytes stay in the database: callers link the icon route,
        // which serves only the image types a browser shows.
        emojiIcon: sql<
          string | null
        >`case when ${catalog.icon} like 'data:%' then null else ${catalog.icon} end`,
        hasImageIcon: sql<boolean>`coalesce(${inArray(
          sql`substring(lower(left(${catalog.icon}, 64)) from '^data:(image/[a-z0-9.+-]+)[;,]')`,
          [...SERVABLE_ICON_TYPES],
        )}, false)`,
        updatedAt: catalog.updatedAt,
      })
      .from(catalog)
      .where(where)
      .orderBy(asc(catalog.name), asc(catalog.id));
    const creatorIds = new Set<string>();
    for (const row of rows) {
      const creatorId = CreatedByModel.id(row, row.authorId);
      if (creatorId) creatorIds.add(creatorId);
    }
    const [creators, sharedEnvironmentIds] = await Promise.all([
      creatorIds.size > 0
        ? CreatedByModel.resolve([...creatorIds])
        : Promise.resolve(new Map()),
      InternalMcpCatalogSharedEnvironmentModel.getEnvironmentIdsForCatalogs(
        rows.map((row) => row.id),
      ),
    ]);
    return rows.map((row) => ({
      ...row,
      sharedEnvironmentIds: sharedEnvironmentIds.get(row.id) ?? [],
      authorName:
        lookupCreator(creators, CreatedByModel.id(row, row.authorId))?.name ??
        null,
    }));
  }

  /**
   * The tool and skill figures a list row carries, for one item. Kept apart
   * from {@link findById} so runtime paths that load an item by id do not pay
   * for the counts; the by-id route asks for them explicitly.
   */
  static async getListStats(id: string): Promise<{
    toolCount: number;
    skillCount: number;
    providesUi: boolean;
    providesSkills: boolean;
  }> {
    const [toolStats, skillStats] = await Promise.all([
      InternalMcpCatalogModel.getToolStats([id]),
      InternalMcpCatalogModel.getSkillStats([id]),
    ]);
    const skillCount = skillStats.get(id) ?? 0;
    return {
      toolCount: toolStats.get(id)?.toolCount ?? 0,
      skillCount,
      providesUi: toolStats.get(id)?.providesUi ?? false,
      providesSkills: skillCount > 0,
    };
  }

  /**
   * The stored icon of one catalog item the viewer may list, with the time it
   * last changed. Null when the item is not visible or has no icon.
   */
  /** A live catalog item's icon, with no visibility check: callers gate access. */
  static async findIconById(id: string): Promise<string | null> {
    const catalog = schema.internalMcpCatalogTable;
    const [row] = await db
      .select({ icon: catalog.icon })
      .from(catalog)
      .where(and(eq(catalog.id, id), notDeleted(catalog)));
    return row?.icon ?? null;
  }

  static async findIconForViewer(params: {
    id: string;
    options: CatalogListOptions;
  }): Promise<{ icon: string; updatedAt: Date } | null> {
    const catalog = schema.internalMcpCatalogTable;
    const where = await InternalMcpCatalogModel.buildVisibleCondition(
      params.options,
    );
    const [row] = await db
      .select({ icon: catalog.icon, updatedAt: catalog.updatedAt })
      .from(catalog)
      .where(and(eq(catalog.id, params.id), where));
    if (!row?.icon) return null;
    return { icon: row.icon, updatedAt: row.updatedAt };
  }

  private static async listAll(
    options: CatalogListOptions | undefined,
    includeApps: boolean,
  ): Promise<ListInternalMcpCatalog[]> {
    const {
      expandSecrets = true,
      userId,
      isAdmin,
      organizationId,
    } = options ?? {};

    let dbItems: Array<typeof schema.internalMcpCatalogTable.$inferSelect>;

    const baseListCondition = await InternalMcpCatalogModel.buildListCondition(
      options,
      includeApps,
    );

    if (userId && !isAdmin && !organizationId) {
      return [];
    }

    if (userId && organizationId) {
      const accessibleIds =
        await McpCatalogTeamModel.getUserAccessibleCatalogIds(
          userId,
          !!isAdmin,
          organizationId,
        );
      if (accessibleIds.length === 0) return [];
      const where = baseListCondition
        ? and(
            inArray(schema.internalMcpCatalogTable.id, accessibleIds),
            baseListCondition,
          )
        : inArray(schema.internalMcpCatalogTable.id, accessibleIds);
      dbItems = await db
        .select()
        .from(schema.internalMcpCatalogTable)
        .where(where)
        .orderBy(desc(schema.internalMcpCatalogTable.createdAt));
    } else {
      const baseQuery = db.select().from(schema.internalMcpCatalogTable);
      dbItems = await (
        baseListCondition ? baseQuery.where(baseListCondition) : baseQuery
      ).orderBy(desc(schema.internalMcpCatalogTable.createdAt));
    }

    const catalogItems =
      await InternalMcpCatalogModel.attachListMetadata(dbItems);

    if (expandSecrets) {
      await InternalMcpCatalogModel.expandSecrets(catalogItems);
    } else {
      InternalMcpCatalogModel.hideInlineSecretValues(catalogItems);
    }

    await InternalMcpCatalogModel.populateAuthorNames(catalogItems);

    return catalogItems;
  }

  static async searchByQuery(
    query: string,
    options?: CatalogListOptions,
  ): Promise<ListInternalMcpCatalog[]> {
    const {
      expandSecrets = true,
      userId,
      isAdmin,
      organizationId,
      environmentId,
    } = options ?? {};

    let dbItems: Array<typeof schema.internalMcpCatalogTable.$inferSelect>;
    const principals =
      await InternalMcpCatalogModel.resolveListPrincipals(options);

    // `%` and `_` in the query are text to find, not wildcards.
    const pattern = `%${escapeLikePattern(query)}%`;
    const baseSearchCondition = or(
      ilike(schema.internalMcpCatalogTable.name, pattern),
      ilike(schema.internalMcpCatalogTable.description, pattern),
    );

    // SPDX-SnippetBegin
    // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
    // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
    const searchCondition = and(
      baseSearchCondition,
      principals.viewer
        ? McpCatalogTeamModel.readCondition(principals.viewer)
        : undefined,
      ...(principals.readGrant
        ? [
            or(
              eq(
                schema.internalMcpCatalogTable.organizationId,
                principals.readGrant.organizationId,
              ),
              isNull(schema.internalMcpCatalogTable.organizationId),
            ),
            ResourcePermissionPolicyModel.grantCondition({
              ...principals.readGrant,
              resource: "mcpRegistry",
              scopeColumn: schema.internalMcpCatalogTable.id,
              action: "read",
            }),
          ]
        : []),
      // Hidden runtime variants and legacy preset rows are never surfaced.
      isNull(schema.internalMcpCatalogTable.parentCatalogItemId),
      // App backing catalogs are never surfaced via registry search.
      ne(schema.internalMcpCatalogTable.serverType, "app"),
      // Hide soft-deleted catalog items.
      notDeleted(schema.internalMcpCatalogTable),
      ...(environmentId !== undefined
        ? [catalogInEnvironmentPredicate(environmentId)]
        : []),
    );
    // SPDX-SnippetEnd

    if (userId && !isAdmin && !organizationId) {
      return [];
    }

    if (userId && organizationId) {
      const accessibleIds =
        await McpCatalogTeamModel.getUserAccessibleCatalogIds(
          userId,
          !!isAdmin,
          organizationId,
        );
      if (accessibleIds.length === 0) return [];
      dbItems = await db
        .select()
        .from(schema.internalMcpCatalogTable)
        .where(
          and(
            inArray(schema.internalMcpCatalogTable.id, accessibleIds),
            searchCondition,
          ),
        );
    } else {
      dbItems = await db
        .select()
        .from(schema.internalMcpCatalogTable)
        .where(searchCondition);
    }

    const catalogItems =
      await InternalMcpCatalogModel.attachListMetadata(dbItems);

    if (expandSecrets) {
      await InternalMcpCatalogModel.expandSecrets(catalogItems);
    } else {
      InternalMcpCatalogModel.hideInlineSecretValues(catalogItems);
    }

    await InternalMcpCatalogModel.populateAuthorNames(catalogItems);

    return catalogItems;
  }

  /**
   * Return the singular catalog shape. Do not add toolCount here: it is list
   * metadata used by registry/card UIs and would require an otherwise-unused
   * COUNT(*) on runtime paths that fetch one catalog item by id.
   */
  static async findById(
    id: string,
    options?: {
      accessAction?: ResourcePermissionAction;
      expandSecrets?: boolean;
      userId?: string;
      isAdmin?: boolean;
      organizationId?: string;
      /** Not a hidden runtime variant or legacy preset row. */
      rootOnly?: boolean;
    },
  ): Promise<InternalMcpCatalog | null> {
    const {
      expandSecrets = true,
      userId,
      isAdmin,
      organizationId,
      rootOnly = false,
    } = options ?? {};

    if (userId && !isAdmin && !organizationId) {
      return null;
    }

    if (userId && organizationId) {
      const hasAccess = await McpCatalogTeamModel.userHasCatalogAccess({
        userId: userId,
        catalogId: id,
        organizationId: organizationId,
        action: options?.accessAction,
      });
      if (!hasAccess) return null;
    }

    const [dbItem] = await db
      .select()
      .from(schema.internalMcpCatalogTable)
      .where(
        and(
          eq(schema.internalMcpCatalogTable.id, id),
          notDeleted(schema.internalMcpCatalogTable),
          rootOnly
            ? isNull(schema.internalMcpCatalogTable.parentCatalogItemId)
            : undefined,
        ),
      );

    if (!dbItem) {
      return null;
    }

    const labels = await McpCatalogLabelModel.getLabelsForCatalogItem(id);
    const teams = await McpCatalogTeamModel.getTeamDetailsForCatalog(id);
    const catalogItem: InternalMcpCatalog = {
      ...dbItem,
      labels,
      teams,
      sharedEnvironmentIds:
        await InternalMcpCatalogSharedEnvironmentModel.getEnvironmentIds(
          dbItem.id,
        ),
    };

    if (expandSecrets) {
      await InternalMcpCatalogModel.expandSecrets([catalogItem]);
    } else {
      InternalMcpCatalogModel.hideInlineSecretValues([catalogItem]);
    }

    await InternalMcpCatalogModel.populateGrantedScope([catalogItem]);
    await InternalMcpCatalogModel.populateAuthorNames([catalogItem]);

    return catalogItem;
  }

  /**
   * The catalog item a tool call runs against, with its secrets expanded.
   * Leaves out what only catalog pages show (labels, teams, granted scope,
   * author), so `labels` and `teams` are empty. The shared environments are
   * real: a call from one of them is held to that environment's network
   * policy.
   */
  static async findForToolCall(id: string): Promise<InternalMcpCatalog | null> {
    const row = await readConfig(`tool-call-catalog\0${id}`, async () => {
      const [item] = await InternalMcpCatalogModel.byId.get().execute({ id });
      if (!item) return null;
      return {
        ...item,
        sharedEnvironmentIds:
          await InternalMcpCatalogSharedEnvironmentModel.getEnvironmentIds(id),
      };
    });
    if (!row) return null;
    const catalogItem: InternalMcpCatalog = { ...row, labels: [], teams: [] };
    await InternalMcpCatalogModel.expandSecrets([catalogItem]);
    return catalogItem;
  }

  private static readonly byId = new PreparedQuery((database) =>
    database
      .select()
      .from(schema.internalMcpCatalogTable)
      .where(
        and(
          eq(schema.internalMcpCatalogTable.id, sql.placeholder("id")),
          notDeleted(schema.internalMcpCatalogTable),
        ),
      )
      .prepare("archestra_internal_mcp_catalog_by_id"),
  );

  /**
   * Resolve only the OAuth client secret of an already authorized catalog.
   * Interactive callers must pass through the OAuth access service first.
   */
  static async resolveOAuthClientSecret(
    catalogItem: InternalMcpCatalog & {
      oauthConfig: NonNullable<InternalMcpCatalog["oauthConfig"]>;
    },
  ) {
    const oauthConfig = { ...catalogItem.oauthConfig };
    if (catalogItem.clientSecretId) {
      const secret = await secretManager().getSecret(
        catalogItem.clientSecretId,
        { skipCache: true },
      );
      const value = secret?.secret.client_secret;
      if (value) oauthConfig.client_secret = String(value);
    }
    return { ...catalogItem, oauthConfig };
  }

  /**
   * Resolve runtime credentials for an existing installation.
   * Interactive OAuth routes use the caller-scoped OAuth access service.
   */
  static async findByIdWithResolvedSecrets(
    id: string,
  ): Promise<InternalMcpCatalog | null> {
    const [dbItem] = await db
      .select()
      .from(schema.internalMcpCatalogTable)
      .where(
        and(
          eq(schema.internalMcpCatalogTable.id, id),
          notDeleted(schema.internalMcpCatalogTable),
        ),
      );

    if (!dbItem) {
      return null;
    }

    const labels = await McpCatalogLabelModel.getLabelsForCatalogItem(id);
    const teams = await McpCatalogTeamModel.getTeamDetailsForCatalog(id);
    const catalogItem: InternalMcpCatalog = {
      ...dbItem,
      labels,
      teams,
      sharedEnvironmentIds:
        await InternalMcpCatalogSharedEnvironmentModel.getEnvironmentIds(
          dbItem.id,
        ),
    };

    await InternalMcpCatalogModel.expandSecretsAndAlwaysResolveValues([
      catalogItem,
    ]);

    return catalogItem;
  }

  /**
   * The columns the name check needs, including the parent id the API type
   * omits, and the environments the server is shared with. Null when the
   * catalog does not exist.
   */
  static async findNameCheckTarget(id: string): Promise<{
    id: string;
    name: string;
    organizationId: string | null;
    authorId: string | null;
    environmentId: string | null;
    sharedEnvironmentIds: string[];
    serverType: InternalMcpCatalogServerType;
    parentCatalogItemId: string | null;
    toolPrefix: string | null;
  } | null> {
    const [row] = await db
      .select({
        id: schema.internalMcpCatalogTable.id,
        name: schema.internalMcpCatalogTable.name,
        organizationId: schema.internalMcpCatalogTable.organizationId,
        authorId: schema.internalMcpCatalogTable.authorId,
        environmentId: schema.internalMcpCatalogTable.environmentId,
        serverType: schema.internalMcpCatalogTable.serverType,
        parentCatalogItemId: schema.internalMcpCatalogTable.parentCatalogItemId,
        toolPrefix: schema.internalMcpCatalogTable.toolPrefix,
      })
      .from(schema.internalMcpCatalogTable)
      .where(
        and(
          eq(schema.internalMcpCatalogTable.id, id),
          notDeleted(schema.internalMcpCatalogTable),
        ),
      )
      .limit(1);
    if (!row) return null;
    return {
      ...row,
      sharedEnvironmentIds:
        await InternalMcpCatalogSharedEnvironmentModel.getEnvironmentIds(id),
    };
  }

  /** Environment of each catalog id (null is Default). Unknown ids are absent. */
  static async findEnvironmentIdsByIds(
    ids: string[],
  ): Promise<Array<{ id: string; environmentId: string | null }>> {
    if (ids.length === 0) return [];
    return db
      .select({
        id: schema.internalMcpCatalogTable.id,
        environmentId: schema.internalMcpCatalogTable.environmentId,
      })
      .from(schema.internalMcpCatalogTable)
      .where(inArray(schema.internalMcpCatalogTable.id, ids));
  }

  /**
   * The environment a catalog item belongs to (null = Default), without the
   * secret expansion and metadata joins {@link InternalMcpCatalogModel.findById}
   * performs. Returns undefined when no such row exists.
   */
  static async findEnvironmentIdById(
    id: string,
  ): Promise<string | null | undefined> {
    const [row] = await db
      .select({ environmentId: schema.internalMcpCatalogTable.environmentId })
      .from(schema.internalMcpCatalogTable)
      .where(eq(schema.internalMcpCatalogTable.id, id))
      .limit(1);

    return row?.environmentId;
  }

  static async findByEnvironmentId(
    environmentId: string,
  ): Promise<{ id: string; multitenant: boolean }[]> {
    return db
      .select({
        id: schema.internalMcpCatalogTable.id,
        multitenant: schema.internalMcpCatalogTable.multitenant,
      })
      .from(schema.internalMcpCatalogTable)
      .where(
        and(
          eq(schema.internalMcpCatalogTable.environmentId, environmentId),
          eq(schema.internalMcpCatalogTable.serverType, "local"),
          notDeleted(schema.internalMcpCatalogTable),
        ),
      );
  }

  /**
   * Self-hosted catalog items whose pods follow the organization's default
   * node pool for MCP servers: those in the Default environment, and those
   * in an environment that names no node pool of its own.
   */
  static async findLocalCatalogsOnDefaultNodePool(
    organizationId: string,
  ): Promise<{ id: string; multitenant: boolean }[]> {
    return db
      .select({
        id: schema.internalMcpCatalogTable.id,
        multitenant: schema.internalMcpCatalogTable.multitenant,
      })
      .from(schema.internalMcpCatalogTable)
      .leftJoin(
        schema.environmentsTable,
        eq(
          schema.environmentsTable.id,
          schema.internalMcpCatalogTable.environmentId,
        ),
      )
      .where(
        and(
          eq(schema.internalMcpCatalogTable.serverType, "local"),
          notDeleted(schema.internalMcpCatalogTable),
          isNull(schema.environmentsTable.nodePool),
          or(
            eq(schema.internalMcpCatalogTable.organizationId, organizationId),
            and(
              isNull(schema.internalMcpCatalogTable.organizationId),
              isNull(schema.internalMcpCatalogTable.environmentId),
            ),
          ),
        ),
      );
  }

  /**
   * Self-hosted catalog items that run under the organization's default
   * network policy: those in the Default environment, and those in an
   * environment without a policy of its own.
   */
  static async findLocalCatalogsOnDefaultNetworkPolicy(
    organizationId: string,
  ): Promise<{ id: string; multitenant: boolean }[]> {
    return db
      .select({
        id: schema.internalMcpCatalogTable.id,
        multitenant: schema.internalMcpCatalogTable.multitenant,
      })
      .from(schema.internalMcpCatalogTable)
      .leftJoin(
        schema.environmentsTable,
        eq(
          schema.environmentsTable.id,
          schema.internalMcpCatalogTable.environmentId,
        ),
      )
      .where(
        and(
          eq(schema.internalMcpCatalogTable.serverType, "local"),
          notDeleted(schema.internalMcpCatalogTable),
          isNull(schema.environmentsTable.networkPolicy),
          or(
            eq(schema.internalMcpCatalogTable.organizationId, organizationId),
            and(
              isNull(schema.internalMcpCatalogTable.organizationId),
              isNull(schema.internalMcpCatalogTable.environmentId),
            ),
          ),
        ),
      );
  }

  static async findDefaultEnvironmentLocalCatalogs(
    organizationId: string,
  ): Promise<{ id: string; multitenant: boolean }[]> {
    return db
      .select({
        id: schema.internalMcpCatalogTable.id,
        multitenant: schema.internalMcpCatalogTable.multitenant,
      })
      .from(schema.internalMcpCatalogTable)
      .where(
        and(
          isNull(schema.internalMcpCatalogTable.environmentId),
          eq(schema.internalMcpCatalogTable.serverType, "local"),
          notDeleted(schema.internalMcpCatalogTable),
          or(
            eq(schema.internalMcpCatalogTable.organizationId, organizationId),
            isNull(schema.internalMcpCatalogTable.organizationId),
          ),
        ),
      );
  }

  /**
   * Batch fetch multiple catalog items by IDs.
   * Returns a Map of catalog ID to catalog item.
   */
  static async getByIds(
    ids: string[],
    options?: { expandSecrets?: boolean },
  ): Promise<Map<string, ListInternalMcpCatalog>> {
    if (ids.length === 0) {
      return new Map();
    }

    const dbItems = await db
      .select()
      .from(schema.internalMcpCatalogTable)
      .where(
        and(
          inArray(schema.internalMcpCatalogTable.id, ids),
          notDeleted(schema.internalMcpCatalogTable),
        ),
      );

    const catalogItems =
      await InternalMcpCatalogModel.attachListMetadata(dbItems);

    if (options?.expandSecrets) {
      await InternalMcpCatalogModel.expandSecrets(catalogItems);
    }

    const result = new Map<string, ListInternalMcpCatalog>();
    for (const item of catalogItems) {
      result.set(item.id, item);
    }

    return result;
  }

  /** Batch fetch only the display icons needed by source-provenance surfaces. */
  static async getIconsByIds(
    ids: string[],
  ): Promise<Map<string, string | null>> {
    if (ids.length === 0) return new Map();

    const rows = await db
      .select({
        id: schema.internalMcpCatalogTable.id,
        icon: schema.internalMcpCatalogTable.icon,
      })
      .from(schema.internalMcpCatalogTable)
      .where(
        and(
          inArray(schema.internalMcpCatalogTable.id, ids),
          notDeleted(schema.internalMcpCatalogTable),
        ),
      );
    return new Map(rows.map((row) => [row.id, row.icon]));
  }

  static async findByName(
    name: string,
    options?: { organizationId?: string },
  ): Promise<InternalMcpCatalog | null> {
    const whereCondition = options?.organizationId
      ? and(
          eq(schema.internalMcpCatalogTable.name, name),
          eq(
            schema.internalMcpCatalogTable.organizationId,
            options.organizationId,
          ),
          notDeleted(schema.internalMcpCatalogTable),
        )
      : and(
          eq(schema.internalMcpCatalogTable.name, name),
          notDeleted(schema.internalMcpCatalogTable),
        );

    const [dbItem] = await db
      .select()
      .from(schema.internalMcpCatalogTable)
      .where(whereCondition);

    if (!dbItem) {
      return null;
    }

    const labels = await McpCatalogLabelModel.getLabelsForCatalogItem(
      dbItem.id,
    );
    const teams = await McpCatalogTeamModel.getTeamDetailsForCatalog(dbItem.id);
    return {
      ...dbItem,
      labels,
      teams,
      sharedEnvironmentIds:
        await InternalMcpCatalogSharedEnvironmentModel.getEnvironmentIds(
          dbItem.id,
        ),
    };
  }

  static async findByNameForAudit(
    name: string,
    organizationId: string,
  ): Promise<Record<string, unknown> | null> {
    const item = await InternalMcpCatalogModel.findByName(name, {
      organizationId,
    });
    if (!item) return null;
    return InternalMcpCatalogModel.findByIdForAudit(item.id, organizationId);
  }

  /**
   * Ids of every catalog an organization's guardrails policy can alias: its own
   * and the global ones. A `aliases.mcp` target is a tool prefix, and these
   * are the catalogs whose tools carry the prefixes it can name.
   */
  static async findIdsVisibleToOrganization(
    organizationId: string,
  ): Promise<string[]> {
    const rows = await db
      .select({ id: schema.internalMcpCatalogTable.id })
      .from(schema.internalMcpCatalogTable)
      .where(
        and(
          or(
            eq(schema.internalMcpCatalogTable.organizationId, organizationId),
            isNull(schema.internalMcpCatalogTable.organizationId),
          ),
          notDeleted(schema.internalMcpCatalogTable),
        ),
      );
    return rows.map((row) => row.id);
  }

  /**
   * Whether a catalog of this name would give its tools the prefix the built-in
   * server's tools carry in every organization.
   */
  static takesBuiltInToolPrefix(name: string): boolean {
    return (
      ToolModel.sanitizeServerNameForSlug(name) ===
      archestraMcpBranding.serverName
    );
  }

  /** Live organization catalogs whose tools take the built-in tools' prefix. */
  static async findTakingBuiltInToolPrefix(): Promise<
    Array<{ id: string; organizationId: string }>
  > {
    const rows = await db
      .select({
        id: schema.internalMcpCatalogTable.id,
        name: schema.internalMcpCatalogTable.name,
        organizationId: schema.internalMcpCatalogTable.organizationId,
      })
      .from(schema.internalMcpCatalogTable)
      .where(
        and(
          isNull(schema.internalMcpCatalogTable.parentCatalogItemId),
          isNotNull(schema.internalMcpCatalogTable.organizationId),
          notDeleted(schema.internalMcpCatalogTable),
        ),
      );
    return rows.flatMap(({ id, name, organizationId }) =>
      organizationId !== null &&
      InternalMcpCatalogModel.takesBuiltInToolPrefix(name)
        ? [{ id, organizationId }]
        : [],
    );
  }

  /**
   * Root-catalog lookup within an organization by sanitized tool-slug prefix.
   * The white-label app-name gate uses this organization-wide form: built-in
   * tools reach every environment, so a prefix any live root already carries
   * is taken. Name checks for a server use
   * {@link InternalMcpCatalogModel.findConflictingRootByName}, which is
   * limited to one environment and one audience.
   */
  static async findRootByNameInOrg(params: {
    name: string;
    organizationId: string;
  }): Promise<{ id: string } | null> {
    const conflict = await InternalMcpCatalogModel.findConflictingRootByName({
      name: params.name,
      organizationId: params.organizationId,
      environmentId: null,
      audience: { kind: "shared" },
      organizationWide: true,
    });
    return conflict ? { id: conflict.id } : null;
  }

  /**
   * A live root server that would carry the same tool prefix as `name` in
   * this environment. Two servers conflict when they are in the same
   * environment (null is Default, a real peer; a server is in its home
   * environment and in each one it is shared with), their tools would carry the
   * same prefix (same name slug, or one's allocated `toolPrefix` equals the
   * other's slug), and either both are shared with a team or the organization,
   * or both are personal servers of the same author. A personal server and a
   * shared server never conflict, and neither do personal servers of two
   * authors. An app in the same environment is a conflict for every audience:
   * its prefix is its own, so a personal copy is not exempt from it. App
   * creation itself is not checked here. For a server that already exists,
   * `toolPrefix` is its allocated prefix, which must be free as well as its
   * name slug. `organizationWide` drops the
   * environment and audience limits and still counts apps, for the built-in
   * tools' prefix and the white-label app name.
   */
  static async findConflictingRootByName(params: {
    name: string;
    organizationId: string;
    environmentId: string | null;
    audience: CatalogNameAudience;
    excludeId?: string;
    toolPrefix?: string | null;
    organizationWide?: boolean;
  }): Promise<{ id: string; kind: "builtin" | "server" } | null> {
    // An app's tools carry only its allocated prefix, which is never the
    // built-in one, so its display name is not compared.
    const checksApp = params.audience.kind === "app";
    if (
      !checksApp &&
      InternalMcpCatalogModel.takesBuiltInToolPrefix(params.name)
    )
      return { id: ARCHESTRA_MCP_CATALOG_ID, kind: "builtin" };
    const nameSlug = ToolModel.sanitizeServerNameForSlug(params.name);
    const targetPrefixes = new Set([
      checksApp ? (params.toolPrefix ?? nameSlug) : nameSlug,
    ]);
    if (params.toolPrefix) targetPrefixes.add(params.toolPrefix);
    const rows = await db
      .select({
        id: schema.internalMcpCatalogTable.id,
        name: schema.internalMcpCatalogTable.name,
        toolPrefix: schema.internalMcpCatalogTable.toolPrefix,
        authorId: schema.internalMcpCatalogTable.authorId,
        serverType: schema.internalMcpCatalogTable.serverType,
        environmentId: schema.internalMcpCatalogTable.environmentId,
      })
      .from(schema.internalMcpCatalogTable)
      .where(
        and(
          isNull(schema.internalMcpCatalogTable.parentCatalogItemId),
          eq(
            schema.internalMcpCatalogTable.organizationId,
            params.organizationId,
          ),
          // Active-only: a soft-deleted catalog must not block re-creating (name
          // reuse) nor register as a restore-time slug collision.
          notDeleted(schema.internalMcpCatalogTable),
          params.organizationWide
            ? undefined
            : catalogRowInEnvironment(params.environmentId),
        ),
      );

    const candidates = rows.filter((row) => {
      if (row.id === params.excludeId) return false;
      // An app's tools carry its allocated prefix and keep it when the app is
      // renamed, so its display name says nothing once it has one. An app
      // that moves collides only with the prefix a server's tools carry, so
      // a server with an allocated prefix is compared by that alone as well.
      if ((row.serverType === "app" || checksApp) && row.toolPrefix !== null)
        return targetPrefixes.has(row.toolPrefix);
      // An allocated prefix (a cut long name) is the prefix a server's tools
      // carry, so it is taken just like a slug.
      return (
        targetPrefixes.has(ToolModel.sanitizeServerNameForSlug(row.name)) ||
        (row.toolPrefix !== null && targetPrefixes.has(row.toolPrefix))
      );
    });
    if (candidates.length === 0) return null;
    if (params.organizationWide)
      return { id: candidates[0].id, kind: "server" };

    // An app that moves is compared with servers only: two apps never have
    // one prefix.
    if (checksApp) {
      const server = candidates.find((row) => row.serverType !== "app");
      return server ? { id: server.id, kind: "server" } : null;
    }

    // An app shares its prefix with nobody, in either audience.
    const app = candidates.find((row) => row.serverType === "app");
    if (app) return { id: app.id, kind: "server" };

    const servers = candidates.filter((row) => row.serverType !== "app");
    const audiences = await ResourcePermissionPolicyModel.findAudiences({
      organizationId: params.organizationId,
      resource: "mcpRegistry",
      scopes: servers.map((row) => row.id),
    });
    for (const row of servers) {
      if (
        catalogNameAudiencesConflict({
          left: params.audience,
          right: catalogNameAudience({
            audience: audiences.get(row.id)?.audience ?? "personal",
            authorId: row.authorId,
          }),
        })
      )
        return { id: row.id, kind: "server" };
    }
    return null;
  }

  /**
   * 409 when this name is already taken under
   * {@link InternalMcpCatalogModel.findConflictingRootByName}. The message
   * names the environment and never a server the caller may not see.
   * `sharedEnvironmentIds` are the environments the server is (or is about
   * to be) shared with: its tools carry the same prefix there, so the name
   * must be free in each of them as well as in `environmentId`.
   */
  static async assertRootNameAvailable(params: {
    name: string;
    organizationId: string;
    environmentId: string | null;
    sharedEnvironmentIds?: string[];
    audience: CatalogNameAudience;
    excludeId?: string;
    toolPrefix?: string | null;
  }): Promise<void> {
    const { sharedEnvironmentIds = [], ...check } = params;
    for (const environmentId of new Set([
      params.environmentId,
      ...sharedEnvironmentIds,
    ])) {
      const conflict = await InternalMcpCatalogModel.findConflictingRootByName({
        ...check,
        environmentId,
      });
      if (!conflict) continue;
      throw new ApiError(
        409,
        conflict.kind === "builtin"
          ? `An MCP server named "${params.name}" would share its tool names with the built-in ${archestraMcpBranding.catalogName} tools. Rename it first.`
          : `An MCP server named "${params.name}" already exists in ${await InternalMcpCatalogModel.environmentDisplayName({ organizationId: params.organizationId, environmentId })} environment. Rename it first.`,
        "catalog_name_conflict",
      );
    }
  }

  /**
   * The name an environment shows in the registry. Default (null) carries the
   * name the organization gave it.
   */
  private static async environmentDisplayName(params: {
    organizationId: string;
    environmentId: string | null;
  }): Promise<string> {
    if (params.environmentId) {
      const [environment] = await db
        .select({ name: schema.environmentsTable.name })
        .from(schema.environmentsTable)
        .where(
          and(
            eq(schema.environmentsTable.id, params.environmentId),
            eq(schema.environmentsTable.organizationId, params.organizationId),
          ),
        )
        .limit(1);
      if (environment) return environment.name;
    }
    const [organization] = await db
      .select({ name: schema.organizationsTable.defaultEnvironmentName })
      .from(schema.organizationsTable)
      .where(eq(schema.organizationsTable.id, params.organizationId))
      .limit(1);
    return organization?.name ?? "Default";
  }

  /**
   * Every live catalog item's tool-prefix inputs, oldest first: what the
   * tool-name allocation (services/mcp-tool-names.ts) weighs one item's
   * prefix against.
   */
  static async listToolPrefixInputs(): Promise<
    Array<{
      id: string;
      name: string;
      toolPrefix: string | null;
      serverType: InternalMcpCatalogServerType;
    }>
  > {
    return db
      .select({
        id: schema.internalMcpCatalogTable.id,
        name: schema.internalMcpCatalogTable.name,
        toolPrefix: schema.internalMcpCatalogTable.toolPrefix,
        serverType: schema.internalMcpCatalogTable.serverType,
      })
      .from(schema.internalMcpCatalogTable)
      .where(notDeleted(schema.internalMcpCatalogTable))
      .orderBy(
        asc(schema.internalMcpCatalogTable.createdAt),
        asc(schema.internalMcpCatalogTable.id),
      );
  }

  /**
   * Give catalog items one tool prefix and re-mint their tools' names under
   * it, renaming the name-keyed limits with them, in one transaction. Tool
   * ids, assignments, and policies keyed by id are untouched. Returns the
   * renamed tools.
   */
  static async applyToolPrefix(params: {
    catalogIds: string[];
    toolPrefix: string;
  }): Promise<Array<{ oldName: string; newName: string }>> {
    if (params.catalogIds.length === 0) return [];
    return withDbTransaction(async (tx) => {
      await tx
        .update(schema.internalMcpCatalogTable)
        .set({ toolPrefix: params.toolPrefix })
        .where(inArray(schema.internalMcpCatalogTable.id, params.catalogIds));
      const toolNamePairs: Array<{ oldName: string; newName: string }> = [];
      for (const catalogId of params.catalogIds) {
        toolNamePairs.push(
          ...(await ToolModel.renameToolPrefixesForCatalog(
            { catalogId, newName: params.toolPrefix },
            tx,
          )),
        );
      }
      await LimitModel.renameNameKeys(
        { serverNamePairs: [], toolNamePairs },
        tx,
      );
      return toolNamePairs;
    });
  }

  /**
   * Renames a root catalog and cascades the new name everywhere it is
   * derived — one transaction, zero K8s interaction:
   *   1. optional freeze-fallback (below)
   *   2. the catalog's `name`
   *   3. every install's derived `mcp_server.name` (constructServerName)
   *   4. tool slugs in place (`<newname>__<tool>`; ids, policies, and agent
   *      assignments untouched)
   *   5. name-string-keyed `limits` rows (server + tool names)
   *
   * Deployment identity is frozen (`deployment_name`), so no pod restarts
   * and no reinstall happens. `flagReinstallRequired` (catalog
   * `deploymentSpecYaml` references the server-name placeholder — the one
   * way the display name can reach a pod spec) additionally marks each
   * install `reinstallRequired`.
   *
   * `freezeDeploymentNames` (pass when the K8s runtime is configured):
   * freezes any still-NULL `deployment_name` from the OLD name before
   * renaming. Only safe after the startup adopt pass completed — the route
   * awaits `deploymentNamesAdopted` first — because post-adopt a still-NULL
   * row provably has no live deployment, so the frozen value cannot orphan
   * anything.
   */
  /** Answers the tool renames it made, which is where tool prefixes moved. */
  static async renameCascade(params: {
    id: string;
    newName: string;
    flagReinstallRequired: boolean;
    freezeDeploymentNames: boolean;
  }): Promise<Array<{ oldName: string; newName: string }>> {
    const { id, newName, flagReinstallRequired, freezeDeploymentNames } =
      params;

    return withDbTransaction(async (tx) => {
      const [catalog] = await tx
        .select()
        .from(schema.internalMcpCatalogTable)
        .where(eq(schema.internalMcpCatalogTable.id, id));
      if (!catalog) {
        throw new Error("Catalog item not found");
      }
      const oldName = catalog.name;
      const installs = await McpServerModel.findByCatalogId(id, tx);

      // (1) Freeze-fallback from the OLD names. Freezing from the new name
      // would hand a pre-rename deployment (e.g. one an in-flight legacy
      // install just created) to the orphan sweep.
      if (freezeDeploymentNames) {
        if (catalog.multitenant && !catalog.deploymentName) {
          await InternalMcpCatalogModel.setDeploymentName(
            {
              id,
              deploymentName: constructLegacyMultitenantMcpDeploymentName(
                id,
                oldName,
              ),
            },
            tx,
          );
        }
        if (!catalog.multitenant) {
          for (const install of installs) {
            if (install.serverType === "local" && !install.deploymentName) {
              await McpServerModel.setDeploymentName(
                {
                  id: install.id,
                  deploymentName: constructLegacyMcpDeploymentName(
                    install.name,
                  ),
                },
                tx,
              );
            }
          }
        }
      }

      // (2) Catalog name — written directly: the generic update() enforces
      // name immutability precisely so renames flow only through this
      // cascade.
      // A prefix allocated for the old name (cut to fit, or counted apart
      // from a look-alike) says nothing about the new one: the new name's
      // slug takes over, and services/mcp-tool-names.ts allocates again
      // when it leaves a tool no room.
      await tx
        .update(schema.internalMcpCatalogTable)
        .set({ name: newName, toolPrefix: null })
        .where(eq(schema.internalMcpCatalogTable.id, id));

      // (3) Install names. Pairs map each install's ACTUAL old name (which
      // may predate the rename-consistency era) to its new derived name.
      // The catalog-level pair covers limits keyed to the base name.
      const serverNamePairs: Array<{ oldName: string; newName: string }> = [
        { oldName, newName },
      ];
      for (const install of installs) {
        const newServerName = McpServerModel.constructServerName({
          baseName: newName,
          serverType: install.serverType,
          scope: install.scope,
          ownerId: install.ownerId,
          teamId: install.teamId,
        });
        const nameChanged = newServerName !== install.name;
        if (nameChanged || flagReinstallRequired) {
          await McpServerModel.update(
            install.id,
            {
              ...(nameChanged ? { name: newServerName } : {}),
              // Pod respec only — the install's stored values stay valid,
              // unless the install already owed input from an earlier edit.
              ...(flagReinstallRequired
                ? {
                    reinstallRequired: true,
                    reinstallReason:
                      install.reinstallRequired &&
                      install.reinstallReason === "new-input"
                        ? ("new-input" as const)
                        : ("restart" as const),
                  }
                : {}),
            },
            tx,
          );
        }
        if (nameChanged) {
          serverNamePairs.push({
            oldName: install.name,
            newName: newServerName,
          });
        }
      }

      // (4) Tool slugs in place.
      const toolNamePairs = await ToolModel.renameToolPrefixesForCatalog(
        { catalogId: id, newName },
        tx,
      );

      // (5) Name-string-keyed limits.
      await LimitModel.renameNameKeys({ serverNamePairs, toolNamePairs }, tx);
      return toolNamePairs;
    });
  }

  static async update(
    id: string,
    catalogItem: Partial<UpdateInternalMcpCatalog> & {
      /**
       * Retired sharing columns. No longer reachable from a request body —
       * access lives in the resource permission policy — but still written by
       * the app-backing sync and by seeding/migration callers.
       */
      scope?: ResourceVisibilityScope;
      teams?: CatalogTeamInput[];
      expectedEnvironmentId?: string | null;
    },
  ): Promise<InternalMcpCatalog | null> {
    const {
      labels,
      teams,
      sharedEnvironmentIds,
      expectedEnvironmentId,
      ...dbValues
    } = catalogItem;
    const condition = and(
      eq(schema.internalMcpCatalogTable.id, id),
      expectedEnvironmentId === undefined
        ? undefined
        : expectedEnvironmentId === null
          ? isNull(schema.internalMcpCatalogTable.environmentId)
          : eq(
              schema.internalMcpCatalogTable.environmentId,
              expectedEnvironmentId,
            ),
    );

    // Name immutability at the generic-update layer: renames flow
    // EXCLUSIVELY through `renameCascade`, which also renames install rows,
    // tool slugs, and name-keyed limits atomically — a bare column update
    // here would silently skip that cascade, so this guard is an invariant,
    // not an obstacle. App backing catalogs are exempt — they have no k8s
    // deployment, and their launch tool's name carries the app's stored tool
    // prefix (stable across renames), so renaming an app's catalog is safe.
    if (dbValues.name !== undefined) {
      const [existing] = await db
        .select({
          name: schema.internalMcpCatalogTable.name,
          serverType: schema.internalMcpCatalogTable.serverType,
        })
        .from(schema.internalMcpCatalogTable)
        .where(eq(schema.internalMcpCatalogTable.id, id));
      if (existing?.serverType !== "app") {
        if (existing && dbValues.name !== existing.name) {
          throw new Error("Catalog item name cannot be changed after creation");
        }
        delete dbValues.name;
      }
    }

    // Drop keys whose value is undefined ("not provided"): drizzle ignores
    // them in .set() anyway, but they'd defeat the empty-set fallback below
    // and make an effectively-empty update throw "No values to set" (e.g. a
    // rename-only PUT, whose name is applied by renameCascade and stripped
    // before reaching this generic update).
    const setValues: Partial<
      typeof schema.internalMcpCatalogTable.$inferInsert
    > = Object.fromEntries(
      Object.entries(dbValues).filter(([, value]) => value !== undefined),
    );

    // Reset a stale image-approval decision when the custom image changes: the
    // new image must be re-vetted by the install-time gate, otherwise a one-time
    // approval would silently carry over to any swapped image.
    if ("localConfig" in dbValues) {
      const [existing] = await db
        .select({ localConfig: schema.internalMcpCatalogTable.localConfig })
        .from(schema.internalMcpCatalogTable)
        .where(eq(schema.internalMcpCatalogTable.id, id));
      const oldImage = existing?.localConfig?.dockerImage ?? null;
      const newImage = dbValues.localConfig?.dockerImage ?? null;
      if (oldImage !== newImage) {
        setValues.catalogItemApprovalStatus = null;
        setValues.catalogItemApprovalReason = null;
        setValues.catalogItemApprovalReviewedBy = null;
        setValues.catalogItemApprovalReviewedAt = null;
      }
    }

    let dbItem: typeof schema.internalMcpCatalogTable.$inferSelect | undefined;

    if (Object.keys(setValues).length > 0) {
      if (
        dbValues.localConfig !== undefined ||
        dbValues.deploymentSpecYaml !== undefined ||
        dbValues.serverType !== undefined
      ) {
        const [owner] = await db
          .select({
            organizationId: schema.internalMcpCatalogTable.organizationId,
          })
          .from(schema.internalMcpCatalogTable)
          .where(eq(schema.internalMcpCatalogTable.id, id));
        dbItem = await withDbTransaction(async (tx) => {
          // Lock the organization before reading either tiers or the current
          // reference, in the same order as tier renames/removals.
          if (owner?.organizationId)
            await OrganizationModel.lockRowForUpdate(owner.organizationId, tx);
          const [current] = await tx
            .select()
            .from(schema.internalMcpCatalogTable)
            .where(eq(schema.internalMcpCatalogTable.id, id));
          if (!current) return undefined;
          const localConfig =
            dbValues.localConfig === undefined
              ? current.localConfig
              : dbValues.localConfig;
          // Custom YAML does not excuse an invalid hidden reference.
          if (localConfig) {
            const tier = await InternalMcpCatalogModel.resolveRuntimeTier(
              localConfig,
              current.organizationId,
              tx,
              dbValues.serverType ?? current.serverType,
            );
            if (tier)
              setValues.localConfig = {
                ...localConfig,
                runtimeTier: tier.name,
              };
          }
          const [updated] = await tx
            .update(schema.internalMcpCatalogTable)
            .set(setValues)
            .where(condition)
            .returning();
          return updated;
        });
      } else {
        [dbItem] = await db
          .update(schema.internalMcpCatalogTable)
          .set(setValues)
          .where(condition)
          .returning();
      }
    } else {
      [dbItem] = await db
        .select()
        .from(schema.internalMcpCatalogTable)
        .where(condition);
    }

    if (!dbItem) {
      return null;
    }

    if (labels !== undefined) {
      await McpCatalogLabelModel.syncCatalogLabels(
        id,
        labels.map((l) => ({ key: l.key, value: l.value })),
      );
    }

    if (teams !== undefined) {
      await McpCatalogTeamModel.syncCatalogTeams(id, teams);
    }

    if (sharedEnvironmentIds !== undefined) {
      await InternalMcpCatalogSharedEnvironmentModel.replace({
        catalogId: id,
        environmentIds: sharedEnvironmentIds,
      });
    } else if (dbValues.environmentId) {
      // The home environment is never in its own shared set: a server that
      // moves into an environment it was shared with stops being shared there.
      await InternalMcpCatalogSharedEnvironmentModel.remove({
        catalogId: id,
        environmentId: dbValues.environmentId,
      });
    }

    const itemLabels = await McpCatalogLabelModel.getLabelsForCatalogItem(id);
    const itemTeams = await McpCatalogTeamModel.getTeamDetailsForCatalog(id);
    const result: InternalMcpCatalog = {
      ...dbItem,
      labels: itemLabels,
      teams: itemTeams,
      sharedEnvironmentIds:
        await InternalMcpCatalogSharedEnvironmentModel.getEnvironmentIds(id),
    };
    await InternalMcpCatalogModel.populateGrantedScope([result]);
    await InternalMcpCatalogModel.populateAuthorNames([result]);
    return result;
  }

  /**
   * Record the catalog item's image as `pending` admin approval. Compare-and-set:
   * only writes when no admin decision exists yet (status NULL or already
   * `pending`), so a concurrent admin approval is never clobbered. Returns the
   * winning status so the caller can re-decide after a race.
   */
  static async markImageApprovalPending(
    id: string,
  ): Promise<{ status: CatalogItemApprovalStatus | null }> {
    const [updated] = await db
      .update(schema.internalMcpCatalogTable)
      .set({ catalogItemApprovalStatus: "pending" })
      .where(
        and(
          eq(schema.internalMcpCatalogTable.id, id),
          or(
            isNull(schema.internalMcpCatalogTable.catalogItemApprovalStatus),
            eq(
              schema.internalMcpCatalogTable.catalogItemApprovalStatus,
              "pending",
            ),
          ),
        ),
      )
      .returning({
        status: schema.internalMcpCatalogTable.catalogItemApprovalStatus,
      });
    if (updated) return updated;

    // Lost the CAS to a concurrent admin approval — read the winning decision.
    const [row] = await db
      .select({
        status: schema.internalMcpCatalogTable.catalogItemApprovalStatus,
      })
      .from(schema.internalMcpCatalogTable)
      .where(eq(schema.internalMcpCatalogTable.id, id));
    return row ?? { status: null };
  }

  /**
   * Clear a stale `pending` flag (e.g. the registry was later added to the
   * trusted list, so the item is no longer gated). Only touches `pending` rows —
   * an explicit `approved` decision is preserved.
   */
  static async clearImageApprovalPending(id: string): Promise<void> {
    await db
      .update(schema.internalMcpCatalogTable)
      .set({
        catalogItemApprovalStatus: null,
        catalogItemApprovalReviewedBy: null,
        catalogItemApprovalReviewedAt: null,
      })
      .where(
        and(
          eq(schema.internalMcpCatalogTable.id, id),
          eq(
            schema.internalMcpCatalogTable.catalogItemApprovalStatus,
            "pending",
          ),
        ),
      );
  }

  /** Mark a catalog item's image approved; future installs proceed. */
  static async approveImage(params: {
    id: string;
    reviewedBy: string;
  }): Promise<InternalMcpCatalog | null> {
    const { id, reviewedBy } = params;
    await db
      .update(schema.internalMcpCatalogTable)
      .set({
        catalogItemApprovalStatus: "approved",
        catalogItemApprovalReviewedBy: reviewedBy,
        catalogItemApprovalReviewedAt: new Date(),
      })
      .where(eq(schema.internalMcpCatalogTable.id, id));
    return InternalMcpCatalogModel.findById(id, { expandSecrets: false });
  }

  /** Catalog items in this org awaiting image approval, newest first. */
  static async listPendingImageApproval(
    organizationId: string,
  ): Promise<InternalMcpCatalog[]> {
    const rows = await db
      .select()
      .from(schema.internalMcpCatalogTable)
      .where(
        and(
          eq(schema.internalMcpCatalogTable.organizationId, organizationId),
          eq(
            schema.internalMcpCatalogTable.catalogItemApprovalStatus,
            "pending",
          ),
          // A soft-deleted catalog is not awaiting approval.
          notDeleted(schema.internalMcpCatalogTable),
        ),
      )
      .orderBy(desc(schema.internalMcpCatalogTable.updatedAt));
    const sharedEnvironmentIds =
      await InternalMcpCatalogSharedEnvironmentModel.getEnvironmentIdsForCatalogs(
        rows.map((row) => row.id),
      );
    const items: InternalMcpCatalog[] = rows.map((dbItem) => ({
      ...dbItem,
      labels: [],
      teams: [],
      sharedEnvironmentIds: sharedEnvironmentIds.get(dbItem.id) ?? [],
    }));
    await InternalMcpCatalogModel.populateAuthorNames(items);
    return items;
  }

  /**
   * Secret ownership when deleting a row:
   *   - clientSecretId / localConfigSecretId / presetSecretId are owned by the
   *     parent row. Deleting a parent removes those bags plus the per-row
   *     presetSecretId bag of any legacy child rows it still owns.
   */
  static async delete(id: string): Promise<boolean> {
    const row = await InternalMcpCatalogModel.findSecretReferences(id);
    if (!row) return false;

    // One shared timestamp stamps the catalog, its installs, and its tools — the
    // correlation key that lets restore revive EXACTLY this cascade. Installs (or
    // tools) deleted individually earlier carry a different timestamp and stay
    // deleted on restore.
    const at = new Date();

    // Cascade across the catalog item and any legacy child (preset) rows.
    const children = await db
      .select({ id: schema.internalMcpCatalogTable.id })
      .from(schema.internalMcpCatalogTable)
      .where(eq(schema.internalMcpCatalogTable.parentCatalogItemId, id));
    const catalogIds = [id, ...children.map((c) => c.id)];

    for (const catalogId of catalogIds) {
      // Soft-delete each ACTIVE install (each runs its own K8s teardown), then
      // the catalog's tool rows — all stamped with the shared timestamp. This
      // external teardown stays OUTSIDE any transaction (irreversible + slow);
      // a partially-completed delete self-heals on retry (softDelete skips rows
      // already stamped).
      const servers = await McpServerModel.findByCatalogId(catalogId);
      for (const server of servers) {
        await McpServerModel.delete(server.id, { at });
      }
      await ToolModel.softDeleteByCatalog(catalogId, at);
    }

    // Soft-delete legacy child catalog rows, then the catalog itself.
    for (const child of children) {
      await softDelete(
        db,
        schema.internalMcpCatalogTable,
        eq(schema.internalMcpCatalogTable.id, child.id),
        at,
      );
    }

    // DB secret bags (clientSecretId/localConfigSecretId/presetSecretId) are
    // intentionally RETAINED on soft-delete so restore recovers stored
    // credentials; only the live per-install K8s Secret was torn down above.

    const count = await softDelete(
      db,
      schema.internalMcpCatalogTable,
      eq(schema.internalMcpCatalogTable.id, id),
      at,
    );
    return count > 0;
  }

  static async findDeleteCascadeSourceIds(id: string): Promise<{
    catalogIds: string[];
    serverIds: string[];
  }> {
    const children = await db
      .select({ id: schema.internalMcpCatalogTable.id })
      .from(schema.internalMcpCatalogTable)
      .where(eq(schema.internalMcpCatalogTable.parentCatalogItemId, id));
    const catalogIds = [id, ...children.map((child) => child.id)];
    const servers = await McpServerModel.findByCatalogIds(catalogIds);
    return { catalogIds, serverIds: servers.map((server) => server.id) };
  }

  /**
   * Restore a soft-deleted catalog item and, cascaded via the shared `deletedAt`
   * timestamp, its tools + installs. TRANSACTIONAL (all-or-nothing): there is no
   * external work, and a partial restore would strand tools under a live catalog
   * (the exact non-resolving-tools failure mode), so catalog + tools + installs
   * must revive together. Flag-only: installs come back flagged for a manual
   * reinstall (single-tenant per-install, multitenant via catalogReinstallRequired).
   */
  static async restore(id: string): Promise<boolean> {
    const [target] = await db
      .select({
        deletedAt: schema.internalMcpCatalogTable.deletedAt,
        multitenant: schema.internalMcpCatalogTable.multitenant,
      })
      .from(schema.internalMcpCatalogTable)
      .where(
        and(
          eq(schema.internalMcpCatalogTable.id, id),
          isNotNull(schema.internalMcpCatalogTable.deletedAt),
        ),
      );
    if (!target?.deletedAt) return false;
    const deletedAt = target.deletedAt;

    const children = await db
      .select({ id: schema.internalMcpCatalogTable.id })
      .from(schema.internalMcpCatalogTable)
      .where(
        and(
          eq(schema.internalMcpCatalogTable.parentCatalogItemId, id),
          eq(schema.internalMcpCatalogTable.deletedAt, deletedAt),
        ),
      );
    const catalogIds = [id, ...children.map((c) => c.id)];

    await withDbTransaction(async (tx) => {
      for (const catalogId of catalogIds) {
        await restore(
          tx,
          schema.internalMcpCatalogTable,
          eq(schema.internalMcpCatalogTable.id, catalogId),
        );
        await ToolModel.restoreByCatalog(catalogId, deletedAt, tx);
        await McpServerModel.restoreCascadedForCatalog(
          { catalogId, deletedAt, multitenant: target.multitenant },
          tx,
        );
      }
      if (target.multitenant) {
        // Multitenant catalogs re-provision at the catalog level, not per-install.
        await tx
          .update(schema.internalMcpCatalogTable)
          .set({ catalogReinstallRequired: true })
          .where(eq(schema.internalMcpCatalogTable.id, id));
      }
    });
    return true;
  }

  /** Physical delete — reserved for purge/rollback flows, never a user action. */
  static async hardDelete(id: string): Promise<boolean> {
    return withDbTransaction(async (tx) => {
      const count = await hardDelete(
        tx,
        schema.internalMcpCatalogTable,
        eq(schema.internalMcpCatalogTable.id, id),
      );
      // SPDX-SnippetBegin
      // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
      // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
      if (count > 0)
        await ResourcePermissionPolicyModel.deleteForTarget({
          tx,
          resources: ["mcpRegistry"],
          scope: id,
        });
      // SPDX-SnippetEnd
      return count > 0;
    });
  }

  /**
   * Restore-conflict guard: 409 when an ACTIVE root catalog already occupies the
   * slug this restore would revive. Uses `findRootByNameInOrg` (now `notDeleted`)
   * so it compares against live rows only, and excludes the catalog being restored.
   */
  static async getRestoreConflictMessage(
    catalog: Pick<
      InternalMcpCatalog,
      | "id"
      | "name"
      | "organizationId"
      | "environmentId"
      | "sharedEnvironmentIds"
      | "authorId"
      | "toolPrefix"
      | "serverType"
    >,
  ): Promise<string | null> {
    if (!catalog.organizationId) return null;
    const audience = await catalogNameAudienceOf(catalog);
    // A restored server comes back into its home environment and into each
    // one it was shared with, so the name must be free in all of them.
    for (const environmentId of new Set([
      catalog.environmentId,
      ...catalog.sharedEnvironmentIds,
    ])) {
      const conflict = await InternalMcpCatalogModel.findConflictingRootByName({
        name: catalog.name,
        organizationId: catalog.organizationId,
        environmentId,
        audience,
        excludeId: catalog.id,
        toolPrefix: catalog.toolPrefix,
      });
      if (conflict?.kind === "builtin") {
        return `Cannot restore because "${catalog.name}" would share its tool names with the built-in ${archestraMcpBranding.catalogName} tools.`;
      }
      if (conflict) {
        return environmentId === catalog.environmentId
          ? "Cannot restore because another active catalog item already uses this name in this environment. Rename it first."
          : "Cannot restore because another active catalog item already uses this name in an environment this server is shared with. Rename it first.";
      }
    }
    return null;
  }

  /**
   * Org-scoped lookup of a SOFT-DELETED catalog item, for the restore route.
   * Does NOT filter `notDeleted` — it is the one read that must see deleted rows.
   */
  static async findDeletedByIdForOrganization(
    id: string,
    organizationId: string,
  ): Promise<InternalMcpCatalog | null> {
    const [dbItem] = await db
      .select()
      .from(schema.internalMcpCatalogTable)
      .where(
        and(
          eq(schema.internalMcpCatalogTable.id, id),
          eq(schema.internalMcpCatalogTable.organizationId, organizationId),
          isNotNull(schema.internalMcpCatalogTable.deletedAt),
        ),
      );
    if (!dbItem) return null;
    const labels = await McpCatalogLabelModel.getLabelsForCatalogItem(id);
    const teams = await McpCatalogTeamModel.getTeamDetailsForCatalog(id);
    return {
      ...dbItem,
      labels,
      teams,
      sharedEnvironmentIds:
        await InternalMcpCatalogSharedEnvironmentModel.getEnvironmentIds(
          dbItem.id,
        ),
    };
  }

  // ===== Private methods =====

  /**
   * Lean lookup used by `delete` to gather the secret-ownership context
   * (clientSecretId / localConfigSecretId / presetSecretId / parent flag)
   * without expanding the row's full secret bags.
   */
  private static async findSecretReferences(id: string): Promise<{
    clientSecretId: string | null;
    localConfigSecretId: string | null;
    presetSecretId: string | null;
    parentCatalogItemId: string | null;
  } | null> {
    const [row] = await db
      .select({
        clientSecretId: schema.internalMcpCatalogTable.clientSecretId,
        localConfigSecretId: schema.internalMcpCatalogTable.localConfigSecretId,
        presetSecretId: schema.internalMcpCatalogTable.presetSecretId,
        parentCatalogItemId: schema.internalMcpCatalogTable.parentCatalogItemId,
      })
      .from(schema.internalMcpCatalogTable)
      .where(eq(schema.internalMcpCatalogTable.id, id));
    return row ?? null;
  }

  /**
   * Copy the clone source's secrets onto the clone, per key. Inherited keys
   * fill in only what the create payload did not already supply, so a value the
   * user entered while cloning wins over the source's. Returns the row with any
   * new secret FK ids applied.
   */
  private static async cloneSecretsFromSource(
    clone: typeof schema.internalMcpCatalogTable.$inferSelect,
  ): Promise<typeof schema.internalMcpCatalogTable.$inferSelect> {
    if (!clone.clonedFrom) return clone;

    const [source] = await db
      .select({
        clientSecretId: schema.internalMcpCatalogTable.clientSecretId,
        localConfigSecretId: schema.internalMcpCatalogTable.localConfigSecretId,
        presetSecretId: schema.internalMcpCatalogTable.presetSecretId,
      })
      .from(schema.internalMcpCatalogTable)
      .where(eq(schema.internalMcpCatalogTable.id, clone.clonedFrom));
    if (!source) return clone;

    const updates: Partial<{
      clientSecretId: string;
      localConfigSecretId: string;
      presetSecretId: string;
    }> = {};

    const clientSecretId = await InternalMcpCatalogModel.cloneSecretSlot({
      sourceSecretId: source.clientSecretId,
      cloneSecretId: clone.clientSecretId,
      name: `${clone.name}-oauth-client-secret`,
    });
    if (clientSecretId) updates.clientSecretId = clientSecretId;

    const localConfigSecretId = await InternalMcpCatalogModel.cloneSecretSlot({
      sourceSecretId: source.localConfigSecretId,
      cloneSecretId: clone.localConfigSecretId,
      name: `${clone.name}-local-config-env`,
    });
    if (localConfigSecretId) updates.localConfigSecretId = localConfigSecretId;

    const presetSecretId = await InternalMcpCatalogModel.cloneSecretSlot({
      sourceSecretId: source.presetSecretId,
      cloneSecretId: clone.presetSecretId,
      name: `${clone.name}-preset-secrets`,
    });
    if (presetSecretId) updates.presetSecretId = presetSecretId;

    if (Object.keys(updates).length === 0) return clone;

    const [updated] = await db
      .update(schema.internalMcpCatalogTable)
      .set(updates)
      .where(eq(schema.internalMcpCatalogTable.id, clone.id))
      .returning();
    return updated ?? clone;
  }

  /**
   * Reconcile one secret slot of a clone against its source. Returns a new
   * secret id to write on the clone, or null if the clone's FK is unchanged
   * (it already had its own secret, or there is nothing to inherit).
   *
   * - Clone already has a secret (create payload supplied values): merge in the
   *   source keys it is missing, so per-key the user's value wins. The clone
   *   keeps its own secret row, so no FK change.
   * - Clone has none: duplicate the whole source bag into a new entry.
   */
  private static async cloneSecretSlot(params: {
    sourceSecretId: string | null;
    cloneSecretId: string | null;
    name: string;
  }): Promise<string | null> {
    const { sourceSecretId, cloneSecretId, name } = params;
    const source =
      await InternalMcpCatalogModel.readClonableSecret(sourceSecretId);
    if (!source) return null;

    if (cloneSecretId) {
      const cloneBag =
        (await secretManager().getSecret(cloneSecretId))?.secret ?? {};
      const merged: SecretValue = { ...cloneBag };
      let added = false;
      for (const [key, value] of Object.entries(source.bag)) {
        if (!(key in cloneBag)) {
          merged[key] = value;
          added = true;
        }
      }
      if (added) await secretManager().updateSecret(cloneSecretId, merged);
      return null;
    }

    if (Object.keys(source.bag).length === 0) return null;
    if (source.isVault) {
      return (await secretManager().createSecret(source.bag, name)).id;
    }
    const copy = await SecretModel.create({
      name,
      secret: source.bag,
      isVault: false,
    });
    return copy.id;
  }

  private static async readClonableSecret(
    secretId: string | null,
  ): Promise<{ bag: SecretValue; isVault: boolean } | null> {
    if (!secretId) return null;
    const source = await SecretModel.findById(secretId);
    if (!source) return null;
    if (source.isVault) {
      const resolved = await secretManager().getSecret(secretId);
      if (!resolved) return null;
      return { bag: resolved.secret, isVault: true };
    }
    return { bag: source.secret, isVault: false };
  }

  /**
   * Entries saved before secrets lost their default (and their value when
   * each installer enters one) may still hold them in plain text: leave them
   * out of what is served.
   */
  private static hideInlineSecretValues(
    catalogItems: Array<Pick<InternalMcpCatalog, "localConfig">>,
  ): void {
    for (const item of catalogItems) {
      const environment = item.localConfig?.environment;
      if (!item.localConfig || !environment) continue;
      item.localConfig = {
        ...item.localConfig,
        environment: environment.map((envVar) => {
          if (envVar.type !== "secret") return envVar;
          const { default: _default, value, ...rest } = envVar;
          return envVar.promptOnInstallation ? rest : { ...rest, value };
        }),
      };
    }
  }

  private static async expandSecrets(
    catalogItems: InternalMcpCatalog[],
  ): Promise<void> {
    // Collect all unique secret IDs
    const secretIds = new Set<string>();
    for (const item of catalogItems) {
      if (item.clientSecretId) secretIds.add(item.clientSecretId);
      if (item.localConfigSecretId) secretIds.add(item.localConfigSecretId);
    }

    if (secretIds.size === 0) return;

    let resolvedSecretMap: Map<string, SelectSecret>;
    try {
      // One query for every catalog's secrets, not one per secret.
      resolvedSecretMap = await secretManager().getSecrets(
        Array.from(secretIds),
      );
    } catch {
      // Read each secret on its own so one failing secret leaves the others.
      const resolvedSecretPromises = Array.from(secretIds).map((id) =>
        secretManager()
          .getSecret(id)
          .then((secret) => [id, secret] as const)
          .catch((error): readonly [string, null] => {
            // A single secret failing to resolve (a transient secrets-manager
            // error, a stale reference, a permission issue) must not fail the
            // whole catalog listing. Treat it as unresolved — the enrichment
            // below already tolerates a missing secret via optional chaining — so
            // read paths (list / findById) degrade gracefully instead of 5xx-ing.
            // Runtime flows that require real values use
            // expandSecretsAndAlwaysResolveValues(), which still propagates errors.
            logger.error(
              { err: error, secretId: id },
              "[InternalMcpCatalog] failed to resolve secret during catalog expansion; continuing without it",
            );
            return [id, null] as const;
          }),
      );
      const resolvedSecretEntries = await Promise.all(resolvedSecretPromises);
      resolvedSecretMap = new Map(
        resolvedSecretEntries.filter(
          (entry): entry is [string, NonNullable<(typeof entry)[1]>] =>
            entry[1] !== null,
        ),
      );
    }

    // Enrich each catalog item
    for (const catalogItem of catalogItems) {
      // Enrich OAuth client_secret
      if (catalogItem.clientSecretId && catalogItem.oauthConfig) {
        const secret = resolvedSecretMap.get(catalogItem.clientSecretId);
        const value = secret?.secret.client_secret;
        if (value) {
          catalogItem.oauthConfig.client_secret = String(value);
        }
      }

      if (catalogItem.clientSecretId && catalogItem.enterpriseManagedConfig) {
        const secret = resolvedSecretMap.get(catalogItem.clientSecretId);
        for (const {
          field,
          key,
        } of ENTERPRISE_MANAGED_OVERRIDE_SECRET_FIELDS) {
          const value = secret?.secret[key];
          if (value) {
            catalogItem.enterpriseManagedConfig[field] = String(value);
          }
        }
      }

      // Enrich local config secret env vars
      if (
        catalogItem.localConfigSecretId &&
        catalogItem.localConfig?.environment
      ) {
        const secret = resolvedSecretMap.get(catalogItem.localConfigSecretId);
        if (secret) {
          for (const envVar of catalogItem.localConfig.environment) {
            const value = secret.secret[envVar.key];
            if (envVar.type === "secret" && value) {
              envVar.value = String(value);
            }
          }
        }
      }
    }
  }

  /**
   * Always resolves all secrets to their actual values.
   * Use this for runtime flows (OAuth, MCP server startup) that need real secret values.
   */
  private static async expandSecretsAndAlwaysResolveValues(
    catalogItems: InternalMcpCatalog[],
  ): Promise<void> {
    const secretIds = new Set<string>();
    for (const item of catalogItems) {
      if (item.clientSecretId) secretIds.add(item.clientSecretId);
      if (item.localConfigSecretId) secretIds.add(item.localConfigSecretId);
    }

    if (secretIds.size === 0) return;

    const secretPromises = Array.from(secretIds).map((id) =>
      secretManager()
        .getSecret(id)
        .then((secret) => [id, secret] as const),
    );
    const secretEntries = await Promise.all(secretPromises);
    const secretMap = new Map(
      secretEntries.filter(
        (entry): entry is [string, NonNullable<(typeof entry)[1]>] =>
          entry[1] !== null,
      ),
    );

    for (const catalogItem of catalogItems) {
      if (catalogItem.clientSecretId && catalogItem.oauthConfig) {
        const secret = secretMap.get(catalogItem.clientSecretId);
        const value = secret?.secret.client_secret;
        if (value) {
          catalogItem.oauthConfig.client_secret = String(value);
        }
      }

      if (catalogItem.clientSecretId && catalogItem.enterpriseManagedConfig) {
        const secret = secretMap.get(catalogItem.clientSecretId);
        for (const {
          field,
          key,
        } of ENTERPRISE_MANAGED_OVERRIDE_SECRET_FIELDS) {
          const value = secret?.secret[key];
          if (value) {
            catalogItem.enterpriseManagedConfig[field] = String(value);
          }
        }
      }

      if (
        catalogItem.localConfigSecretId &&
        catalogItem.localConfig?.environment
      ) {
        const secret = secretMap.get(catalogItem.localConfigSecretId);
        if (secret) {
          for (const envVar of catalogItem.localConfig.environment) {
            const value = secret.secret[envVar.key];
            if (envVar.type === "secret" && value) {
              envVar.value = String(value);
            }
          }
        }
      }
    }
  }

  /**
   * Bulk-load list metadata for an array of DB rows and attach it.
   */
  private static async attachListMetadata(
    dbItems: Array<
      typeof schema.internalMcpCatalogTable.$inferSelect & {
        /** Read with the rows already; looked up here otherwise. */
        sharedEnvironmentIds?: string[];
      }
    >,
  ): Promise<ListInternalMcpCatalog[]> {
    if (dbItems.length === 0) {
      return [];
    }

    const ids = dbItems.map((item) => item.id);
    const [
      labelsMap,
      teamsMap,
      toolStatsMap,
      skillStatsMap,
      sharedEnvironmentIdsMap,
    ] = await Promise.all([
      McpCatalogLabelModel.getLabelsForCatalogItems(ids),
      McpCatalogTeamModel.getTeamDetailsForCatalogs(ids),
      InternalMcpCatalogModel.getToolStats(ids),
      InternalMcpCatalogModel.getSkillStats(ids),
      InternalMcpCatalogSharedEnvironmentModel.getEnvironmentIdsForCatalogs(
        dbItems
          .filter((item) => item.sharedEnvironmentIds === undefined)
          .map((item) => item.id),
      ),
    ]);

    const items = dbItems.map((item) => ({
      ...item,
      labels: labelsMap.get(item.id) || [],
      teams: teamsMap.get(item.id) || [],
      sharedEnvironmentIds:
        item.sharedEnvironmentIds ?? sharedEnvironmentIdsMap.get(item.id) ?? [],
      toolCount: toolStatsMap.get(item.id)?.toolCount ?? 0,
      providesUi: toolStatsMap.get(item.id)?.providesUi ?? false,
      skillCount: skillStatsMap.get(item.id) ?? 0,
      providesSkills: (skillStatsMap.get(item.id) ?? 0) > 0,
    }));
    await InternalMcpCatalogModel.populateGrantedScope(items);
    return items;
  }

  /**
   * Set each catalog item's `scope` from its grants instead of the retired
   * column: `org` when they reach the organization or a role, `team` when
   * they reach a team, `personal` otherwise. A global item (no organization)
   * and an app's backing item (no registry policy; its install scope follows
   * the app) keep their column.
   */
  static async populateGrantedScope(
    items: Array<{
      id: string;
      organizationId: string | null;
      serverType: string;
      scope: ResourceVisibilityScope;
    }>,
  ): Promise<void> {
    const idsByOrganization = new Map<string, string[]>();
    for (const item of items) {
      if (!item.organizationId || item.serverType === "app") continue;
      idsByOrganization.set(item.organizationId, [
        ...(idsByOrganization.get(item.organizationId) ?? []),
        item.id,
      ]);
    }
    const audiences = new Map<string, ResourceVisibilityScope>();
    for (const [organizationId, scopes] of idsByOrganization) {
      const found = await ResourcePermissionPolicyModel.findAudiences({
        organizationId,
        resource: "mcpRegistry",
        scopes,
      });
      for (const [id, { audience }] of found) audiences.set(id, audience);
    }
    for (const item of items) {
      const audience = audiences.get(item.id);
      if (audience) item.scope = audience;
    }
  }

  private static async buildListCondition(
    options: CatalogListOptions | undefined,
    includeApps: boolean,
  ): Promise<SQL | undefined> {
    const { userId, environmentId } = options ?? {};
    const principals =
      await InternalMcpCatalogModel.resolveListPrincipals(options);

    const listConditions = [
      // Hidden runtime variants and legacy preset rows are never surfaced.
      isNull(schema.internalMcpCatalogTable.parentCatalogItemId),
      // Hide soft-deleted catalog items from the registry.
      notDeleted(schema.internalMcpCatalogTable),
    ];
    if (principals.viewer) {
      // SPDX-SnippetBegin
      // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
      // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
      listConditions.push(McpCatalogTeamModel.readCondition(principals.viewer));
      if (userId && options?.access) {
        const accessCondition =
          ResourcePermissionPolicyModel.accessRelationCondition({
            organizationId: principals.viewer.organizationId,
            resource: "mcpRegistry",
            scopeColumn: schema.internalMcpCatalogTable.id,
            ownerColumn: schema.internalMcpCatalogTable.authorId,
            userId,
            subjects: principals.viewer.subjects,
            // Built-in Playwright is already readable by organization members
            // without a per-object grant. Classify it as org, not admin-only.
            intrinsicOrgAudience: eq(
              schema.internalMcpCatalogTable.id,
              PLAYWRIGHT_MCP_CATALOG_ID,
            ),
            installedForCaller: options.installViewer
              ? McpServerModel.installedForViewerCondition({
                  viewer: options.installViewer,
                  catalogIdColumn: schema.internalMcpCatalogTable.id,
                })
              : undefined,
            ...options.access,
          });
        if (accessCondition) listConditions.push(accessCondition);
      }
      // SPDX-SnippetEnd
    }
    if (environmentId !== undefined) {
      listConditions.push(catalogInEnvironmentPredicate(environmentId));
    }
    if (principals.readGrant) {
      listConditions.push(
        or(
          eq(
            schema.internalMcpCatalogTable.organizationId,
            principals.readGrant.organizationId,
          ),
          isNull(schema.internalMcpCatalogTable.organizationId),
        ) as SQL,
      );
      // SPDX-SnippetBegin
      // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
      // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
      listConditions.push(
        ResourcePermissionPolicyModel.grantCondition({
          ...principals.readGrant,
          resource: "mcpRegistry",
          scopeColumn: schema.internalMcpCatalogTable.id,
          action: "read",
        }),
      );
      // SPDX-SnippetEnd
    }

    if (!includeApps) {
      // App backing catalogs are managed on the Apps page, never surfaced in the
      // MCP registry (UI list or the agent-callable registry search).
      listConditions.push(ne(schema.internalMcpCatalogTable.serverType, "app"));
    } else {
      // A disabled app's backing catalog is author-only — never surface
      // someone else's disabled app in the capability picker, even to a
      // registry admin (this overrides the catalog-access admin bypass,
      // matching the Apps-page rule).
      listConditions.push(
        notExists(
          db
            .select({ one: sql`1` })
            .from(schema.appsTable)
            .innerJoin(
              schema.mcpServersTable,
              eq(schema.appsTable.mcpServerId, schema.mcpServersTable.id),
            )
            .where(
              and(
                eq(
                  schema.mcpServersTable.catalogId,
                  schema.internalMcpCatalogTable.id,
                ),
                eq(schema.appsTable.enabled, false),
                notDeleted(schema.appsTable),
                // Keep the caller's own disabled apps (shown greyed as
                // "Disabled"); with no viewer, hide every disabled app.
                userId
                  ? or(
                      ne(schema.appsTable.authorId, userId),
                      isNull(schema.appsTable.authorId),
                    )
                  : undefined,
              ),
            ),
        ),
      );
    }
    return and(...listConditions);
  }

  /**
   * Per-catalog tool stats in a single grouped scan: the tool count and whether
   * any tool exposes a `ui://` MCP App resource (`providesUi`). Runs on every
   * catalog list load via {@link attachListMetadata}, so `providesUi` is folded
   * into this existing scan rather than added as a separate query.
   *
   * `toolCount` counts exactly the rows a catalog's tool picker lists
   * (ToolModel.listableCatalogToolPredicate) rather than every active row, so
   * the "N tools" badge always matches the list behind it — the built-in
   * catalog's meta dispatch tools and undiscovered clones are not offerable
   * and were previously inflating the count. `providesUi` deliberately stays
   * over all active tools: a UI resource on a hidden tool still means the
   * server provides UI.
   */
  /**
   * The items {@link findAll} returns for these options, as one condition:
   * the organization's (or global) entries the viewer can read.
   */
  private static async buildVisibleCondition(
    options: CatalogListOptions,
    includeApps = false,
  ): Promise<SQL | undefined> {
    const catalog = schema.internalMcpCatalogTable;
    const base = await InternalMcpCatalogModel.buildListCondition(
      options,
      includeApps,
    );
    if (!options.organizationId) return base;
    return and(
      or(
        eq(catalog.organizationId, options.organizationId),
        isNull(catalog.organizationId),
      ),
      base,
    );
  }

  private static async buildRegistryCondition(
    options: RegistryListOptions,
    filters: RegistryListFilters,
  ): Promise<SQL | undefined> {
    const catalog = schema.internalMcpCatalogTable;
    const conditions: Array<SQL | undefined> = [
      await InternalMcpCatalogModel.buildVisibleCondition(
        options,
        filters.includeApps,
      ),
      // The registry page never lists the built-in Archestra entry; pickers
      // that offer it opt in.
      filters.includeBuiltIn
        ? undefined
        : ne(catalog.id, ARCHESTRA_MCP_CATALOG_ID),
    ];
    const search = filters.search?.trim();
    if (search) {
      const pattern = `%${escapeLikePattern(search)}%`;
      const byName = ilike(catalog.name, pattern);
      conditions.push(
        filters.searchDescriptions
          ? (or(byName, ilike(catalog.description, pattern)) ?? byName)
          : byName,
      );
    }
    // AND across keys, any of the selected values within one key.
    for (const [key, values] of Object.entries(filters.labels ?? {})) {
      if (values.length === 0) continue;
      conditions.push(
        exists(
          db
            .select({ one: sql`1` })
            .from(schema.mcpCatalogLabelsTable)
            .innerJoin(
              schema.labelKeysTable,
              eq(schema.mcpCatalogLabelsTable.keyId, schema.labelKeysTable.id),
            )
            .innerJoin(
              schema.labelValuesTable,
              eq(
                schema.mcpCatalogLabelsTable.valueId,
                schema.labelValuesTable.id,
              ),
            )
            .where(
              and(
                eq(schema.mcpCatalogLabelsTable.catalogId, catalog.id),
                eq(schema.labelKeysTable.key, key),
                inArray(schema.labelValuesTable.value, values),
              ),
            ),
        ),
      );
    }
    if (filters.environmentIds) {
      // A server is in its home environment and in each one it is shared with.
      const shares = schema.internalMcpCatalogSharedEnvironmentsTable;
      const inEnvironments =
        filters.environmentIds.length > 0
          ? (or(
              inArray(catalog.environmentId, filters.environmentIds),
              exists(
                db
                  .select({ one: sql`1` })
                  .from(shares)
                  .where(
                    and(
                      eq(shares.catalogId, catalog.id),
                      inArray(shares.environmentId, filters.environmentIds),
                    ),
                  ),
              ),
            ) as SQL)
          : sql`false`;
      conditions.push(
        filters.includeDefaultEnvironment
          ? (or(inEnvironments, isNull(catalog.environmentId)) as SQL)
          : inEnvironments,
      );
    }
    // The author a row shows is its service account when it has one, else its
    // human author, so a user id matches only items no service account made.
    if (filters.authorIds || filters.authorServiceAccountIds) {
      conditions.push(
        or(
          and(
            inArray(catalog.authorId, filters.authorIds ?? []),
            isNull(catalog.createdByServiceAccountId),
          ),
          inArray(
            catalog.createdByServiceAccountId,
            filters.authorServiceAccountIds ?? [],
          ),
        ),
      );
    }
    if (filters.catalogIds) {
      conditions.push(inArray(catalog.id, filters.catalogIds));
    }
    if (filters.installState) {
      const installed = McpServerModel.installedForViewerCondition({
        viewer: options.installViewer,
        catalogIdColumn: catalog.id,
      });
      conditions.push(
        filters.installState === "installed"
          ? installed
          : sql`not ${installed}`,
      );
    }
    return and(...conditions);
  }

  /**
   * ORDER BY for a registry page. Every order ends on the id so a page
   * boundary never repeats or skips an item that ties with its neighbour.
   *
   * The attention orders rank by `rankTiers`: the browser classifies issues
   * from the live deployment feed the server does not hold, and sends the
   * catalog ids tier by tier. Unranked items follow the last tier.
   */
  private static registryOrderBy(
    sorting: RegistrySorting,
    viewer: RegistryInstallViewer,
  ): SQL[] {
    const catalog = schema.internalMcpCatalogTable;
    const direction = sorting.sortDirection === "asc" ? asc : desc;
    const byName = [asc(sql`lower(${catalog.name})`), asc(catalog.name)];
    // No tiers means no rank term at all: a bare constant in ORDER BY would
    // be read as a column position.
    const byTier = (): SQL[] => {
      const tiers = (sorting.rankTiers ?? []).filter((t) => t.length > 0);
      if (tiers.length === 0) return [];
      return [
        asc(
          sql`case ${sql.join(
            tiers.map(
              (tier, index) =>
                sql`when ${inArray(catalog.id, tier)} then ${index}::int`,
            ),
            sql` `,
          )} else ${tiers.length}::int end`,
        ),
      ];
    };
    switch (sorting.sortBy) {
      case "name":
        return [
          direction(sql`lower(${catalog.name})`),
          direction(catalog.name),
          asc(catalog.id),
        ];
      case "createdAt":
        return [direction(catalog.createdAt), asc(catalog.id)];
      case "toolCount":
        return [
          direction(sql`(
            select count(*) from ${schema.toolsTable}
            where ${schema.toolsTable.catalogId} = ${catalog.id}
              and ${notDeleted(schema.toolsTable)}
              and ${ToolModel.listableCatalogToolPredicate()}
          )`),
          ...byName,
          asc(catalog.id),
        ];
      case "issueAge":
        return [...byTier(), desc(catalog.createdAt), asc(catalog.id)];
      default:
        return [
          ...byTier(),
          // Without install read access nothing is installed for the viewer;
          // the terms are left out (a constant in ORDER BY is not allowed).
          ...(viewer.canReadInstalls
            ? [
                // An outdated shared pod is restarted by who manages the
                // server, whatever its separate installs wait for.
                desc(
                  sql`CASE WHEN ${catalog.multitenant} AND ${catalog.catalogReinstallRequired} THEN ${
                    viewer.isMcpServerAdmin
                      ? sql`true`
                      : sql`coalesce(${eq(catalog.authorId, viewer.userId)}, false)`
                  } ELSE ${McpServerModel.reinstallOwedByViewerCondition({
                    viewer,
                    catalogIdColumn: catalog.id,
                  })} END`,
                ),
                desc(
                  McpServerModel.installedForViewerCondition({
                    viewer,
                    catalogIdColumn: catalog.id,
                  }),
                ),
              ]
            : []),
          ...byName,
          asc(catalog.id),
        ];
    }
  }

  /**
   * Whether the viewer reaches a row only through Admin access, by the same
   * relations the list's access filter reads. False for every row of a
   * viewer without an identity to relate rows to.
   */
  private static async adminAccessOnlyCondition(
    options: CatalogListOptions,
  ): Promise<SQL<boolean>> {
    const { viewer } =
      await InternalMcpCatalogModel.resolveListPrincipals(options);
    if (!viewer || !options.userId) return sql<boolean>`false`;
    // SPDX-SnippetBegin
    // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
    // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
    return (
      ResourcePermissionPolicyModel.accessRelationCondition({
        organizationId: viewer.organizationId,
        resource: "mcpRegistry",
        scopeColumn: schema.internalMcpCatalogTable.id,
        ownerColumn: schema.internalMcpCatalogTable.authorId,
        userId: options.userId,
        subjects: viewer.subjects,
        intrinsicOrgAudience: eq(
          schema.internalMcpCatalogTable.id,
          PLAYWRIGHT_MCP_CATALOG_ID,
        ),
        relations: ["others"],
      }) ?? sql<boolean>`false`
    );
    // SPDX-SnippetEnd
  }

  private static async resolveListPrincipals(
    options: CatalogListOptions | undefined,
  ): Promise<{
    viewer: GrantPrincipal | null;
    readGrant: GrantPrincipal | null;
  }> {
    const viewer =
      options?.userId && options.organizationId
        ? await ResourcePermissionSubjectModel.resolvePrincipalFrom(
            options.lookups,
            {
              userId: options.userId,
              organizationId: options.organizationId,
            },
          )
        : null;
    const context = options?.readGrantContext;
    if (!context) return { viewer, readGrant: null };
    const sameCaller =
      viewer !== null &&
      context.userId === options?.userId &&
      context.organizationId === viewer.organizationId;
    return {
      viewer,
      readGrant: sameCaller
        ? viewer
        : await ResourcePermissionSubjectModel.resolvePrincipalFrom(
            options?.lookups,
            context,
          ),
    };
  }

  private static async getToolStats(
    catalogIds: string[],
  ): Promise<Map<string, { toolCount: number; providesUi: boolean }>> {
    if (catalogIds.length === 0) {
      return new Map();
    }

    const rows = await db
      .select({
        catalogId: schema.toolsTable.catalogId,
        // `::int` because a bare COUNT comes back from pg as a bigint string,
        // which the route's `z.number()` response schema rejects.
        toolCount: sql<number>`count(*) filter (where ${ToolModel.listableCatalogToolPredicate()})::int`,
        providesUi: sql<boolean>`bool_or(${toolUiResourceUriSql()} is not null)`,
      })
      .from(schema.toolsTable)
      .where(
        and(
          inArray(schema.toolsTable.catalogId, catalogIds),
          notDeleted(schema.toolsTable),
        ),
      )
      .groupBy(schema.toolsTable.catalogId);

    return new Map(
      rows
        .filter(
          (
            row,
          ): row is {
            catalogId: string;
            toolCount: number;
            providesUi: boolean;
          } => row.catalogId !== null,
        )
        .map((row) => [
          row.catalogId,
          { toolCount: row.toolCount, providesUi: row.providesUi ?? false },
        ]),
    );
  }

  private static async getSkillStats(
    catalogIds: string[],
  ): Promise<Map<string, number>> {
    if (catalogIds.length === 0) return new Map();
    const rows = await db
      .select({
        catalogId: schema.mcpCatalogSkillsTable.catalogId,
        skillCount: count(schema.mcpCatalogSkillsTable.id),
      })
      .from(schema.mcpCatalogSkillsTable)
      .where(inArray(schema.mcpCatalogSkillsTable.catalogId, catalogIds))
      .groupBy(schema.mcpCatalogSkillsTable.catalogId);
    return new Map(rows.map((row) => [row.catalogId, row.skillCount]));
  }

  /**
   * Populate the author's display name and the uniform `createdBy` identity
   * for catalog items that have an authorId.
   */
  private static async populateAuthorNames(
    catalogItems: InternalMcpCatalog[],
  ): Promise<void> {
    const authorIds = new Set<string>();
    for (const item of catalogItems) {
      const creatorId = CreatedByModel.id(item, item.authorId);
      if (creatorId) authorIds.add(creatorId);
    }

    if (authorIds.size === 0) return;

    const creators = await CreatedByModel.resolve(Array.from(authorIds));

    for (const item of catalogItems) {
      const creator = lookupCreator(
        creators,
        CreatedByModel.id(item, item.authorId),
      );
      item.authorName = creator?.name ?? null;
      item.createdBy = creator;
    }
  }

  // Org-or-global scoped audit snapshot. Returns data only for catalog rows
  // that belong to the requesting organization OR are global entries
  // (organizationId IS NULL, e.g. the seeded Archestra catalog). Returns null
  // for rows owned by a different org, preventing the snapshot-before-authz
  // cross-tenant leak: this fetcher runs in the audit preHandler before the
  // route handler has a chance to reject the request.
  static async findByIdForAudit(
    id: string,
    organizationId: string,
  ): Promise<Record<string, unknown> | null> {
    const [row] = await db
      .select()
      .from(schema.internalMcpCatalogTable)
      .where(
        and(
          eq(schema.internalMcpCatalogTable.id, id),
          or(
            eq(schema.internalMcpCatalogTable.organizationId, organizationId),
            isNull(schema.internalMcpCatalogTable.organizationId),
          ),
        ),
      )
      .limit(1);

    if (!row) return null;

    const toolCount =
      (await InternalMcpCatalogModel.getToolStats([id])).get(id)?.toolCount ??
      0;
    // Active installs backing this catalog. On a cascade delete/restore these
    // are the installs affected, so the count belongs in the summary snapshot
    // (findByCatalogId is `notDeleted`, so it drops to 0 while soft-deleted and
    // returns on restore — giving the restore diff a non-empty change).
    const installs = await McpServerModel.findByCatalogId(id);
    const installCount = installs.length;
    // SPDX-SnippetBegin
    // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
    // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
    // The PUT cascades the idle-hibernation override onto these rows, so the
    // audit diff for that change must be visible HERE — the catalog row
    // itself never carries the field. Distinct + sorted keeps the snapshot
    // stable however many installs exist.
    const installHibernationModes = [
      ...new Set(installs.map((install) => install.hibernationMode)),
    ].sort();
    // SPDX-SnippetEnd

    const transportType = row.localConfig?.transportType ?? "stdio";
    const envKeys = Array.isArray(row.localConfig?.environment)
      ? row.localConfig.environment.map((e) => e.key).sort()
      : [];
    const userConfigKeys = row.userConfig
      ? Object.keys(row.userConfig).sort()
      : [];
    const authFieldKeys = Array.isArray(row.authFields)
      ? row.authFields.map((f) => f.name).sort()
      : [];

    return {
      // SPDX-SnippetBegin
      // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
      // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
      resourcePermissions:
        (
          await ResourcePermissionPolicyModel.find({
            organizationId,
            resource: "mcpRegistry",
            scope: row.id,
          })
        )?.grants ?? [],
      // SPDX-SnippetEnd
      id: row.id,
      name: row.name,
      version: row.version ?? null,
      description: row.description ?? null,
      serverType: row.serverType,
      scope: row.scope,
      organizationId: row.organizationId ?? null,
      authorId: row.authorId,
      multitenant: row.multitenant,
      // Sorted, so the same set stored in another order is no change.
      sharedEnvironmentIds: (
        await InternalMcpCatalogSharedEnvironmentModel.getEnvironmentIds(id)
      ).sort(),
      serverUrl: row.serverUrl ?? null,
      docsUrl: row.docsUrl ?? null,
      requiresAuth: row.requiresAuth,
      transportType,
      envKeys,
      userConfigKeys,
      authFieldKeys,
      hasOauthConfig: row.oauthConfig !== null,
      hasClientSecret: Boolean(row.clientSecretId),
      hasLocalConfigSecret: Boolean(row.localConfigSecretId),
      credentialReferences: {
        oauth: row.clientSecretId,
        local: row.localConfigSecretId,
      },
      hasDeploymentSpecYaml: Boolean(row.deploymentSpecYaml),
      deploymentSpecYamlHash: row.deploymentSpecYaml
        ? createHash("sha256").update(row.deploymentSpecYaml).digest("hex")
        : null,
      serviceAccount: row.localConfig?.serviceAccount || "default",
      envFrom: row.localConfig?.envFrom ?? [],
      hasEnterpriseManagedConfig: row.enterpriseManagedConfig !== null,
      toolCount,
      installCount,
      // SPDX-SnippetBegin
      // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
      // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
      installHibernationModes,
      // SPDX-SnippetEnd
      // Lifecycle fields so the cascade delete/restore summary diffs: a restore
      // flips deletedAt → null and (multitenant) catalogReinstallRequired → true.
      deletedAt: row.deletedAt ? row.deletedAt.toISOString() : null,
      catalogReinstallRequired: row.catalogReinstallRequired,
      createdAt: row.createdAt.toISOString(),
    };
  }

  /**
   * Org-scoped listing of SOFT-DELETED root catalog items, for the
   * `status=deleted` registry filter (a backend affordance for enumerating
   * restorable ids). Does NOT filter `notDeleted` — it is a deleted-only read.
   * Only root rows (legacy preset children are never surfaced), and app-backed
   * catalogs are excluded (managed via the Apps API, like the active listing).
   */
  static async findDeletedForOrganization(
    organizationId: string,
  ): Promise<ListInternalMcpCatalog[]> {
    const dbItems = await db
      .select()
      .from(schema.internalMcpCatalogTable)
      .where(
        and(
          eq(schema.internalMcpCatalogTable.organizationId, organizationId),
          isNull(schema.internalMcpCatalogTable.parentCatalogItemId),
          ne(schema.internalMcpCatalogTable.serverType, "app"),
          isNotNull(schema.internalMcpCatalogTable.deletedAt),
        ),
      )
      .orderBy(desc(schema.internalMcpCatalogTable.deletedAt));

    const catalogItems =
      await InternalMcpCatalogModel.attachListMetadata(dbItems);
    await InternalMcpCatalogModel.populateAuthorNames(catalogItems);
    return catalogItems;
  }
}

/** The audience a stored catalog's grants give it, for the name check. */
export async function catalogNameAudienceOf(catalog: {
  id: string;
  organizationId: string | null;
  authorId: string | null;
  serverType?: InternalMcpCatalogServerType;
}): Promise<CatalogNameAudience> {
  if (catalog.serverType === "app") return { kind: "app" };
  if (!catalog.organizationId)
    return { kind: "personal", authorId: catalog.authorId };
  const audiences = await ResourcePermissionPolicyModel.findAudiences({
    organizationId: catalog.organizationId,
    resource: "mcpRegistry",
    scopes: [catalog.id],
  });
  return catalogNameAudience({
    audience: audiences.get(catalog.id)?.audience ?? "personal",
    authorId: catalog.authorId,
  });
}

/**
 * The audience a catalog's grants give it, for the name check. A server
 * with no policy of its own (a system row) is personal to its author, so
 * it does not block a shared server of the same name.
 */
function catalogNameAudience(params: {
  audience: "personal" | "team" | "org";
  authorId: string | null;
}): CatalogNameAudience {
  return params.audience === "personal"
    ? { kind: "personal", authorId: params.authorId }
    : { kind: "shared" };
}

/** Shared conflicts with shared; personal conflicts only with the same author. */
function catalogNameAudiencesConflict(params: {
  left: CatalogNameAudience;
  right: CatalogNameAudience;
}): boolean {
  if (params.left.kind === "app" || params.right.kind === "app") return true;
  if (params.left.kind === "shared" || params.right.kind === "shared")
    return params.left.kind === "shared" && params.right.kind === "shared";
  return (
    params.left.authorId !== null &&
    params.left.authorId === params.right.authorId
  );
}

/**
 * The audience `initialGrants` will give a new server. Creation always adds
 * the author's own manage grant, which stays personal, so only a grant that
 * reaches a team, a role, or the organization makes the server shared.
 */
export function catalogNameAudienceFromGrants(params: {
  grants: readonly ResourcePermissionGrant[] | undefined;
  authorId: string | null;
}): CatalogNameAudience {
  return grantsAudience(params.grants ?? []) === "personal"
    ? { kind: "personal", authorId: params.authorId }
    : { kind: "shared" };
}

export default InternalMcpCatalogModel;
