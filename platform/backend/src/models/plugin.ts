import { createHash, randomUUID } from "node:crypto";
import {
  type GitProvider,
  type ResourcePermissionGrant,
  urlSlugify,
} from "@archestra/shared";
import {
  and,
  asc,
  count,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  like,
  ne,
  or,
  sql,
} from "drizzle-orm";
import { isServiceAccountUserId } from "@/auth/service-account-user-id";
import db, { schema, type Transaction, withDbTransaction } from "@/database";
import { notDeleted } from "@/database/schemas/soft-deletable-table";
import { restore } from "@/database/soft-delete";
import {
  type ClientType,
  type CreatePlugin,
  PLUGIN_DELIVERY_MAX_COUNT,
  type Plugin,
  type PluginFile,
  type PluginFileInput,
  type PluginListItem,
  type PluginWithFiles,
  type UpdatePlugin,
} from "@/types";
import CreatedByModel, { lookupCreator } from "./created-by";
import { PluginLabelModel } from "./entity-labels";
import PluginTeamModel from "./plugin-team";
import PluginUserModel from "./plugin-user";
import PluginVersionModel from "./plugin-version";
import ResourcePermissionPolicyModel from "./resource-permission-policy";
import type { ResourceAccessFilter } from "./resource-permission-subject";

class PluginModel {
  static async transferOwnership(params: {
    id: string;
    organizationId: string;
    previousOwnerId: string | null;
    updatedAt: Date;
    ownerId: string;
  }): Promise<boolean> {
    const rows = await db
      .update(schema.pluginsTable)
      .set({
        authorId: params.ownerId,
        createdByServiceAccountId: null,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(schema.pluginsTable.id, params.id),
          eq(schema.pluginsTable.organizationId, params.organizationId),
          params.previousOwnerId === null
            ? isNull(schema.pluginsTable.authorId)
            : eq(schema.pluginsTable.authorId, params.previousOwnerId),
          sql`date_trunc('milliseconds', ${schema.pluginsTable.updatedAt}) = ${params.updatedAt.toISOString()}::timestamp`,
          notDeleted(schema.pluginsTable),
        ),
      )
      .returning({ id: schema.pluginsTable.id });
    return rows.length === 1;
  }

  static async findByOrganization(params: {
    organizationId: string;
    accessiblePluginIds?: string[];
    labels?: Record<string, string[]>;
    /** The list's "Show" filter; omit when not filtering. */
    access?: ResourceAccessFilter;
    /** `deleted` lists the trash instead of the live plugins. */
    status?: "active" | "deleted";
  }): Promise<PluginListItem[]> {
    if (params.accessiblePluginIds?.length === 0) return [];

    const labelFilteredIds = params.labels
      ? await PluginLabelModel.getIdsMatchingLabels(params.labels)
      : null;
    if (labelFilteredIds?.length === 0) return [];

    const plugins = await db
      .select()
      .from(schema.pluginsTable)
      .where(
        and(
          eq(schema.pluginsTable.organizationId, params.organizationId),
          params.accessiblePluginIds
            ? inArray(schema.pluginsTable.id, params.accessiblePluginIds)
            : undefined,
          labelFilteredIds
            ? inArray(schema.pluginsTable.id, labelFilteredIds)
            : undefined,
          // SPDX-SnippetBegin
          // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
          // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
          params.access
            ? ResourcePermissionPolicyModel.accessRelationCondition({
                ...params.access,
                organizationId: schema.pluginsTable.organizationId,
                resource: "plugin",
                scopeColumn: schema.pluginsTable.id,
                ownerColumn: schema.pluginsTable.authorId,
              })
            : undefined,
          // SPDX-SnippetEnd
          params.status === "deleted"
            ? isNotNull(schema.pluginsTable.deletedAt)
            : notDeleted(schema.pluginsTable),
        ),
      )
      .orderBy(desc(schema.pluginsTable.updatedAt));

    if (plugins.length === 0) return [];
    const counts = await db
      .select({
        pluginId: schema.pluginFilesTable.pluginId,
        fileCount: count(),
      })
      .from(schema.pluginFilesTable)
      .where(
        inArray(
          schema.pluginFilesTable.pluginId,
          plugins.map((plugin) => plugin.id),
        ),
      )
      .groupBy(schema.pluginFilesTable.pluginId);
    const countById = new Map(
      counts.map(({ pluginId, fileCount }) => [pluginId, fileCount]),
    );
    const visible = await attachVisibility(plugins);
    return visible.map((plugin) => ({
      ...plugin,
      fileCount: countById.get(plugin.id) ?? 0,
    }));
  }

  static async findById(params: {
    id: string;
    organizationId: string;
  }): Promise<PluginWithFiles | null> {
    const plugin = await PluginModel.findRow(params);
    if (!plugin) return null;
    const [visible] = await attachVisibility([plugin]);
    const files = await PluginModel.findFiles(plugin.id);
    return { ...visible, files };
  }

  static async findApprovedByIds(params: {
    ids: string[];
    organizationId: string;
  }): Promise<PluginWithFiles[]> {
    if (params.ids.length === 0) return [];
    const plugins = await db
      .select()
      .from(schema.pluginsTable)
      .where(
        and(
          eq(schema.pluginsTable.organizationId, params.organizationId),
          inArray(schema.pluginsTable.id, params.ids),
          eq(
            schema.pluginsTable.approvedContentHash,
            schema.pluginsTable.contentHash,
          ),
          notDeleted(schema.pluginsTable),
        ),
      );
    return attachFilesAndVisibilityInIdOrder(plugins, params.ids);
  }

  static async findDeliverableForClient(params: {
    organizationId: string;
    clientType: ClientType;
  }): Promise<PluginWithFiles[]> {
    const plugins = await db
      .select()
      .from(schema.pluginsTable)
      .where(
        and(
          eq(schema.pluginsTable.organizationId, params.organizationId),
          eq(schema.pluginsTable.clientType, params.clientType),
          eq(
            schema.pluginsTable.approvedContentHash,
            schema.pluginsTable.contentHash,
          ),
          notDeleted(schema.pluginsTable),
        ),
      )
      .orderBy(asc(schema.pluginsTable.pluginSlug))
      .limit(PLUGIN_DELIVERY_MAX_COUNT + 1);

    return attachFilesAndVisibilityInIdOrder(
      plugins,
      plugins.map((plugin) => plugin.id),
    );
  }

  static async findDeliverableMetadataForClient(params: {
    organizationId: string;
    clientType: ClientType;
    platform: "posix" | "windows";
    /**
     * How the installing user has to reach a plugin for it to be bundled
     * without being named: the Plugins list's own filter, so a setup installs
     * what that list shows.
     */
    access?: ResourceAccessFilter;
  }): Promise<Pick<Plugin, "id" | "supportedPlatforms">[]> {
    return db
      .select({
        id: schema.pluginsTable.id,
        supportedPlatforms: schema.pluginsTable.supportedPlatforms,
      })
      .from(schema.pluginsTable)
      .where(
        and(
          eq(schema.pluginsTable.organizationId, params.organizationId),
          eq(schema.pluginsTable.clientType, params.clientType),
          sql`${params.platform} = any(${schema.pluginsTable.supportedPlatforms})`,
          eq(
            schema.pluginsTable.approvedContentHash,
            schema.pluginsTable.contentHash,
          ),
          // SPDX-SnippetBegin
          // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
          // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
          params.access
            ? ResourcePermissionPolicyModel.accessRelationCondition({
                ...params.access,
                organizationId: schema.pluginsTable.organizationId,
                resource: "plugin",
                scopeColumn: schema.pluginsTable.id,
                ownerColumn: schema.pluginsTable.authorId,
              })
            : undefined,
          // SPDX-SnippetEnd
          notDeleted(schema.pluginsTable),
        ),
      )
      .orderBy(asc(schema.pluginsTable.pluginSlug));
  }

  static async getApprovedDeliveryStats(params: {
    ids: string[];
    organizationId: string;
  }): Promise<{ pluginCount: number; totalBytes: number }> {
    if (params.ids.length === 0) return { pluginCount: 0, totalBytes: 0 };
    const [stats] = await db
      .select({
        pluginCount: sql<number>`count(distinct ${schema.pluginsTable.id})::int`,
        totalBytes: sql<number>`coalesce(sum(case
          when ${schema.pluginFilesTable.encoding} = 'base64'
            then octet_length(decode(${schema.pluginFilesTable.content}, 'base64'))
          else octet_length(${schema.pluginFilesTable.content})
        end), 0)::int`,
      })
      .from(schema.pluginsTable)
      .leftJoin(
        schema.pluginFilesTable,
        eq(schema.pluginFilesTable.pluginId, schema.pluginsTable.id),
      )
      .where(
        and(
          eq(schema.pluginsTable.organizationId, params.organizationId),
          inArray(schema.pluginsTable.id, params.ids),
          eq(
            schema.pluginsTable.approvedContentHash,
            schema.pluginsTable.contentHash,
          ),
          notDeleted(schema.pluginsTable),
        ),
      );
    return {
      pluginCount: stats?.pluginCount ?? 0,
      totalBytes: stats?.totalBytes ?? 0,
    };
  }

  static async findBySourceId(params: {
    organizationId: string;
    sourceId: string;
  }): Promise<PluginWithFiles | null> {
    const [plugin] = await db
      .select()
      .from(schema.pluginsTable)
      .where(
        and(
          eq(schema.pluginsTable.organizationId, params.organizationId),
          eq(schema.pluginsTable.sourceId, params.sourceId),
          notDeleted(schema.pluginsTable),
        ),
      )
      .limit(1);
    if (!plugin) return null;
    const [visible] = await attachVisibility([plugin]);
    return { ...visible, files: await PluginModel.findFiles(plugin.id) };
  }

  static async findByMarketplaceIdentity(params: {
    organizationId: string;
    marketplaceRepo: string;
    marketplacePath: string;
    marketplacePluginName: string;
  }): Promise<Plugin | null> {
    const [plugin] = await db
      .select()
      .from(schema.pluginsTable)
      .where(
        and(
          eq(schema.pluginsTable.organizationId, params.organizationId),
          sql`lower(${schema.pluginsTable.sourceMarketplaceRepo}) = lower(${params.marketplaceRepo})`,
          eq(schema.pluginsTable.sourceMarketplacePath, params.marketplacePath),
          sql`lower(${schema.pluginsTable.sourceMarketplacePluginName}) = lower(${params.marketplacePluginName})`,
        ),
      )
      .limit(1);
    return plugin ?? null;
  }

  static async normalizeDefaultGithubImport(params: {
    id: string;
    organizationId: string;
    sourceRef: string;
    syncInterval: "15m" | "1h" | "1d";
  }): Promise<Plugin | null> {
    const [plugin] = await db
      .update(schema.pluginsTable)
      .set({
        sourceId: null,
        sourceRef: params.sourceRef,
        githubSyncRef: params.sourceRef,
        githubSyncInterval: params.syncInterval,
        lastSyncedAt: new Date(),
      })
      .where(
        and(
          eq(schema.pluginsTable.id, params.id),
          eq(schema.pluginsTable.organizationId, params.organizationId),
          notDeleted(schema.pluginsTable),
        ),
      )
      .returning();
    return plugin ?? null;
  }

  static async create(params: {
    organizationId: string;
    userId: string;
    input: CreatePlugin;
    /** The starting audience beyond the author; omitted means the author only. */
    initialPermissionGrants?: ResourcePermissionGrant[];
    /** Publish to the whole organization; for system callers only. */
    publishToOrganization?: boolean;
    /** Optional stable source identity for platform-owned imports. */
    pluginSlug?: string;
    sourceId?: string;
    source?: {
      repo: string;
      ref: string | null;
      sha: string;
      subdir: string;
      exclude: string[];
      marketplaceRepo?: string | null;
      marketplacePath?: string | null;
      marketplacePluginName?: string | null;
      syncInterval?: "15m" | "1h" | "1d" | null;
      syncRef?: string | null;
      githubAppConfigId?: string | null;
      githubPatId?: string | null;
      gitlabTokenId?: string | null;
      /** Git host; null or omitted means GitHub. */
      sourceProvider?: GitProvider | null;
      /** Web address of a self-hosted source; null means the provider's cloud. */
      sourceOrigin?: string | null;
    };
  }): Promise<PluginWithFiles | null> {
    const created = await withDbTransaction(async (tx) => {
      const id = randomUUID();
      const pluginSlug =
        params.pluginSlug ?? derivePluginSlug(params.input.displayName, id);
      const contentHash = computeContentHash(params.input.files);
      const now = new Date();
      const [plugin] = await tx
        .insert(schema.pluginsTable)
        .values(
          await CreatedByModel.forInsert({
            data: {
              id,
              organizationId: params.organizationId,
              authorId: params.userId,
              // Retired mirror of the audience, kept consistent with the
              // grants written below until the column is dropped.
              scope: params.publishToOrganization ? "org" : "personal",
              clientType: params.input.clientType,
              supportedPlatforms: params.input.supportedPlatforms ?? ["posix"],
              pluginSlug,
              displayName: params.input.displayName,
              description: params.input.description,
              icon: params.input.icon ?? null,
              contentHash,
              sourceKind: params.source ? "github" : "manual",
              sourceRepo: params.source?.repo,
              sourceRef: params.source?.ref,
              sourceSha: params.source?.sha,
              sourceSubdir: params.source?.subdir,
              sourceExclude: params.source?.exclude,
              sourceMarketplaceRepo: params.source?.marketplaceRepo,
              sourceMarketplacePath: params.source?.marketplacePath,
              sourceMarketplacePluginName: params.source?.marketplacePluginName,
              githubSyncInterval: params.source?.syncInterval,
              githubSyncRef: params.source?.syncRef,
              githubAppConfigId: params.source?.githubAppConfigId,
              githubPatId: params.source?.githubPatId,
              gitlabTokenId: params.source?.gitlabTokenId,
              sourceProvider: params.source?.sourceProvider,
              sourceOrigin: params.source?.sourceOrigin,
              lastSyncedAt: params.source?.syncInterval ? now : null,
              sourceId: params.sourceId,
              approvedContentHash: contentHash,
              approvedAt: now,
              approvedBy: isServiceAccountUserId(params.userId)
                ? null
                : params.userId,
            },
            userIdField: "authorId",
            transaction: tx,
          }),
        )
        .onConflictDoNothing()
        .returning();
      if (!plugin) return null;
      // SPDX-SnippetBegin
      // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
      // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
      await ResourcePermissionPolicyModel.createInitial({
        tx,
        organizationId: plugin.organizationId,
        resource: "plugin",
        scope: plugin.id,
        grants: params.initialPermissionGrants,
        authorId: CreatedByModel.id(plugin, plugin.authorId) ?? null,
        publishToOrganization: params.publishToOrganization,
      });
      // SPDX-SnippetEnd

      const files = await insertFiles(tx, plugin.id, params.input.files);
      // Where the plugin's history starts.
      await PluginVersionModel.append(tx, {
        pluginId: plugin.id,
        contentHash,
        files,
        sourceCommit: params.source?.sha,
      });
      return { ...plugin, files };
    });
    if (!created) return null;

    if (params.input.labels?.length) {
      await PluginLabelModel.syncLabels(created.id, params.input.labels);
    }

    return PluginModel.findById({
      id: created.id,
      organizationId: params.organizationId,
    });
  }

  static async update(params: {
    id: string;
    organizationId: string;
    userId: string;
    input: UpdatePlugin;
    /** Set only by the explicit GitHub-update approval route. */
    sourceSha?: string;
    sourceRef?: string | null;
    /** Full provenance refresh used by managed marketplace reconciliation. */
    source?: {
      repo: string;
      ref: string | null;
      sha: string;
      subdir: string;
      exclude: string[];
      marketplaceRepo: string;
      marketplacePath: string;
      marketplacePluginName: string;
    };
    /**
     * Compare-and-set guard for content edits: when set, the update only
     * lands while the plugin's current content hash still matches — a
     * concurrent write since the caller read the files fails the update.
     */
    expectedContentHash?: string;
  }): Promise<PluginWithFiles | null> {
    const updated = await withDbTransaction(async (tx) => {
      // Locked for the transaction: whether this write changes the files, and
      // so adds a version, is decided against the hash read here, and a
      // concurrent write must not move it in between.
      const existing = await findRowWithTransaction(tx, {
        id: params.id,
        organizationId: params.organizationId,
        forUpdate: true,
      });
      if (!existing) return null;

      const fileUpdate = params.input.files;
      const contentHash = fileUpdate
        ? computeContentHash(fileUpdate)
        : existing.contentHash;
      const approval = fileUpdate
        ? {
            contentHash,
            approvedContentHash: contentHash,
            approvedAt: new Date(),
            approvedBy: isServiceAccountUserId(params.userId)
              ? null
              : params.userId,
          }
        : {};
      const sourceUpdate = params.source
        ? {
            sourceKind: "github" as const,
            sourceRepo: params.source.repo,
            sourceRef: params.source.ref,
            sourceSha: params.source.sha,
            sourceSubdir: params.source.subdir,
            sourceExclude: params.source.exclude,
            sourceMarketplaceRepo: params.source.marketplaceRepo,
            sourceMarketplacePath: params.source.marketplacePath,
            sourceMarketplacePluginName: params.source.marketplacePluginName,
          }
        : { sourceSha: params.sourceSha, sourceRef: params.sourceRef };
      const githubSource = params.input.githubSource;
      const githubRepoChanged = githubSource
        ? githubSource.repoUrl.toLowerCase() !==
          existing.sourceRepo?.toLowerCase()
        : false;
      const githubRefChanged = githubSource
        ? githubSource.ref !== existing.githubSyncRef
        : false;
      const githubTrackingChanged = githubRepoChanged || githubRefChanged;
      const githubAuthentication = githubSource?.authentication;
      const githubAuthenticationChanged = githubAuthentication
        ? githubAuthentication.githubAppConfigId !==
            existing.githubAppConfigId ||
          githubAuthentication.githubPatId !== existing.githubPatId ||
          (githubAuthentication.gitlabTokenId ?? null) !==
            existing.gitlabTokenId
        : false;
      const clearGithubCandidate =
        githubTrackingChanged || githubSource?.syncInterval === null;
      const githubSourceUpdate = githubSource
        ? {
            sourceRepo: githubSource.repoUrl,
            sourceRef: githubSource.ref,
            githubSyncRef: githubSource.ref,
            githubSyncInterval: githubSource.syncInterval,
            ...(githubAuthentication
              ? {
                  githubAppConfigId: githubAuthentication.githubAppConfigId,
                  githubPatId: githubAuthentication.githubPatId,
                  gitlabTokenId: githubAuthentication.gitlabTokenId ?? null,
                }
              : {}),
            ...(githubTrackingChanged || githubAuthenticationChanged
              ? { lastSyncedAt: null }
              : {}),
            ...(githubAuthenticationChanged ? { lastSyncError: null } : {}),
            ...(clearGithubCandidate
              ? {
                  pendingSourceSha: null,
                  pendingContentHash: null,
                  pendingDetectedAt: null,
                  lastSyncError: null,
                }
              : {}),
          }
        : {};
      const [plugin] = await tx
        .update(schema.pluginsTable)
        .set({
          displayName: params.input.displayName,
          description: params.input.description,
          icon: params.input.icon,
          supportedPlatforms: params.input.supportedPlatforms,
          clientType: params.input.clientType,
          syncGeneration: sql`${schema.pluginsTable.syncGeneration} + 1`,
          ...sourceUpdate,
          ...githubSourceUpdate,
          ...(params.sourceSha || params.source
            ? {
                pendingSourceSha: null,
                pendingContentHash: null,
                pendingDetectedAt: null,
                lastSyncedAt: new Date(),
                lastSyncError: null,
              }
            : {}),
          ...approval,
        })
        .where(
          and(
            eq(schema.pluginsTable.id, params.id),
            eq(schema.pluginsTable.organizationId, params.organizationId),
            params.expectedContentHash !== undefined
              ? eq(schema.pluginsTable.contentHash, params.expectedContentHash)
              : undefined,
            notDeleted(schema.pluginsTable),
          ),
        )
        .returning();
      if (!plugin) return null;

      if (fileUpdate) {
        if (contentHash !== existing.contentHash) {
          await startHistoryIfMissing(tx, existing);
        }
        await tx
          .delete(schema.pluginFilesTable)
          .where(eq(schema.pluginFilesTable.pluginId, plugin.id));
        const written = await insertFiles(tx, plugin.id, fileUpdate);
        // A version per change to the files. A save that sends the same
        // files again (a settings-only edit resends them) adds none.
        if (contentHash !== existing.contentHash) {
          await PluginVersionModel.append(tx, {
            pluginId: plugin.id,
            contentHash,
            files: written,
            sourceCommit: params.source?.sha ?? params.sourceSha,
          });
        }
      }
      const files = await findFilesWithTransaction(tx, plugin.id);
      return { ...plugin, files };
    });
    if (!updated) return null;

    // Only touch labels when the caller sent them, so an update that omits the
    // field leaves existing labels alone.
    if (params.input.labels !== undefined) {
      await PluginLabelModel.syncLabels(updated.id, params.input.labels);
    }

    return PluginModel.findById({
      id: updated.id,
      organizationId: params.organizationId,
    });
  }

  /**
   * The ids of the plugins of `clientType` that `slugs` name, in the
   * organization. The caller still checks that the person may use each.
   */
  static async findIdsBySlugs(params: {
    organizationId: string;
    clientType: ClientType;
    slugs: string[];
  }): Promise<string[]> {
    if (params.slugs.length === 0) return [];
    const rows = await db
      .select({ id: schema.pluginsTable.id })
      .from(schema.pluginsTable)
      .where(
        and(
          eq(schema.pluginsTable.organizationId, params.organizationId),
          eq(schema.pluginsTable.clientType, params.clientType),
          inArray(schema.pluginsTable.pluginSlug, params.slugs),
          isNull(schema.pluginsTable.deletedAt),
        ),
      );
    return rows.map((row) => row.id);
  }

  /**
   * The display name of another live plugin of the same owner, for the same
   * client, that equals `displayName` ignoring letter case. Null when there
   * is none.
   *
   * Clients install a plugin by its slug, which is unique on its own, so the
   * database does not constrain the display name. What this guards is the
   * list: two of one person's plugins for one client under one name cannot be
   * told apart. It is asked only when a manual plugin is named or renamed.
   * Imports are not asked (two marketplaces may ship the same name), other
   * owners' plugins are not compared (the caller may not be able to see
   * them), and stored duplicates keep saving their other fields.
   *
   * `owner` is who the plugin belongs to: the acting principal on create
   * (see {@link PluginModel.ownerOfPrincipal}), the stored owner on a rename.
   */
  static async findOwnNameTwin(params: {
    organizationId: string;
    owner: PluginOwner;
    clientType: ClientType;
    displayName: string;
    /** The plugin being renamed, which never conflicts with itself. */
    excludeId?: string;
  }): Promise<string | null> {
    const { owner } = params;
    const ownedBy = owner.authorId
      ? eq(schema.pluginsTable.authorId, owner.authorId)
      : owner.createdByServiceAccountId
        ? eq(
            schema.pluginsTable.createdByServiceAccountId,
            owner.createdByServiceAccountId,
          )
        : null;
    if (!ownedBy) return null;
    const [twin] = await db
      .select({ displayName: schema.pluginsTable.displayName })
      .from(schema.pluginsTable)
      .where(
        and(
          eq(schema.pluginsTable.organizationId, params.organizationId),
          ownedBy,
          eq(schema.pluginsTable.clientType, params.clientType),
          sql`lower(${schema.pluginsTable.displayName}) = lower(${params.displayName.trim()})`,
          ...(params.excludeId
            ? [ne(schema.pluginsTable.id, params.excludeId)]
            : []),
          notDeleted(schema.pluginsTable),
        ),
      )
      .limit(1);
    return twin?.displayName ?? null;
  }

  /**
   * The owner columns a plugin created by this principal gets: the user, or
   * the service account behind a service account principal.
   */
  static async ownerOfPrincipal(params: {
    organizationId: string;
    userId: string;
  }): Promise<PluginOwner> {
    const owner = await CreatedByModel.forInsert({
      data: { organizationId: params.organizationId, authorId: params.userId },
      userIdField: "authorId",
    });
    return {
      authorId: owner.authorId ?? null,
      createdByServiceAccountId: owner.createdByServiceAccountId,
    };
  }

  static async delete(params: {
    id: string;
    organizationId: string;
  }): Promise<Plugin | null> {
    const [plugin] = await db
      .update(schema.pluginsTable)
      .set({
        deletedAt: new Date(),
        githubSyncInterval: null,
        githubAppConfigId: null,
        githubPatId: null,
        gitlabTokenId: null,
        pendingSourceSha: null,
        pendingContentHash: null,
        pendingDetectedAt: null,
        syncGeneration: sql`${schema.pluginsTable.syncGeneration} + 1`,
      })
      .where(
        and(
          eq(schema.pluginsTable.id, params.id),
          eq(schema.pluginsTable.organizationId, params.organizationId),
          notDeleted(schema.pluginsTable),
        ),
      )
      .returning();
    return plugin ?? null;
  }

  /** A plugin in the organization's trash, or null. */
  static async findDeletedById(params: {
    id: string;
    organizationId: string;
  }): Promise<Plugin | null> {
    const [plugin] = await db
      .select()
      .from(schema.pluginsTable)
      .where(
        and(
          eq(schema.pluginsTable.id, params.id),
          eq(schema.pluginsTable.organizationId, params.organizationId),
          isNotNull(schema.pluginsTable.deletedAt),
        ),
      )
      .limit(1);
    return plugin ?? null;
  }

  /**
   * Make a deleted plugin live again. False when it is not in the trash.
   *
   * What the delete cleared stays cleared: the plugin comes back not syncing
   * and without a stored credential, so a Git plugin has to be connected
   * again by someone who may use that credential.
   *
   * Throws the unique violation when a live plugin has since taken the
   * deleted one's place (the same marketplace entry imported again, say);
   * the caller turns that into its refusal.
   */
  static async restore(params: {
    id: string;
    organizationId: string;
  }): Promise<boolean> {
    const restored = await restore(
      db,
      schema.pluginsTable,
      and(
        eq(schema.pluginsTable.id, params.id),
        eq(schema.pluginsTable.organizationId, params.organizationId),
      ),
    );
    return restored > 0;
  }

  /**
   * Destroy a deleted plugin for good: the row, by cascade its files,
   * versions, labels, usage events and share links, and its permission
   * policy, which no foreign key ties to the plugin. False when it is not in
   * the trash, which is also how a restore that won the race reports itself.
   */
  static async purge(params: {
    id: string;
    organizationId: string;
  }): Promise<boolean> {
    return await withDbTransaction(async (tx) => {
      const purged = await tx
        .delete(schema.pluginsTable)
        .where(
          and(
            eq(schema.pluginsTable.id, params.id),
            eq(schema.pluginsTable.organizationId, params.organizationId),
            isNotNull(schema.pluginsTable.deletedAt),
          ),
        )
        .returning({ id: schema.pluginsTable.id });
      if (purged.length === 0) return false;
      // SPDX-SnippetBegin
      // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
      // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
      await ResourcePermissionPolicyModel.deleteForTarget({
        tx,
        resources: ["plugin"],
        scope: params.id,
      });
      // SPDX-SnippetEnd
      return true;
    });
  }

  static async applyGithubUpdate(params: {
    id: string;
    organizationId: string;
    userId: string;
    expectedPendingSha: string;
    files: PluginFileInput[];
  }): Promise<PluginWithFiles | null> {
    const applied = await withDbTransaction(async (tx) => {
      const contentHash = computeContentHash(params.files);
      // As it is before the update, for a history that starts here. Locked,
      // so the files it describes are the ones still there below.
      const existing = await findRowWithTransaction(tx, {
        id: params.id,
        organizationId: params.organizationId,
        forUpdate: true,
      });
      if (!existing) return null;
      const [plugin] = await tx
        .update(schema.pluginsTable)
        .set({
          contentHash,
          approvedContentHash: contentHash,
          approvedAt: new Date(),
          approvedBy: isServiceAccountUserId(params.userId)
            ? null
            : params.userId,
          sourceSha: params.expectedPendingSha,
          pendingSourceSha: null,
          pendingContentHash: null,
          pendingDetectedAt: null,
          lastSyncedAt: new Date(),
          lastSyncError: null,
          syncGeneration: sql`${schema.pluginsTable.syncGeneration} + 1`,
        })
        .where(
          and(
            eq(schema.pluginsTable.id, params.id),
            eq(schema.pluginsTable.organizationId, params.organizationId),
            eq(schema.pluginsTable.pendingSourceSha, params.expectedPendingSha),
            notDeleted(schema.pluginsTable),
          ),
        )
        .returning({ id: schema.pluginsTable.id });
      if (!plugin) return null;
      // A new commit is offered as an update whatever it changed. One that
      // touched nothing this plugin imports (a file outside its folder) moves
      // the plugin to that commit and leaves its files, and its history, as
      // they are.
      if (contentHash === existing.contentHash) return plugin;
      await startHistoryIfMissing(tx, existing);
      await tx
        .delete(schema.pluginFilesTable)
        .where(eq(schema.pluginFilesTable.pluginId, params.id));
      const written = await insertFiles(tx, params.id, params.files);
      // The applied update is a version, with the commit it came from.
      await PluginVersionModel.append(tx, {
        pluginId: params.id,
        contentHash,
        files: written,
        sourceCommit: params.expectedPendingSha,
      });
      return plugin;
    });
    if (!applied) return null;
    return PluginModel.findById({
      id: params.id,
      organizationId: params.organizationId,
    });
  }

  static async findDueGithubSyncs(): Promise<Plugin[]> {
    return db
      .select()
      .from(schema.pluginsTable)
      .where(
        and(
          isNotNull(schema.pluginsTable.githubSyncInterval),
          notDeleted(schema.pluginsTable),
          sql`(${schema.pluginsTable.lastSyncedAt} IS NULL OR ${schema.pluginsTable.lastSyncedAt} <= now() - CASE ${schema.pluginsTable.githubSyncInterval}
            WHEN '15m' THEN interval '15 minutes'
            WHEN '1h' THEN interval '1 hour'
            ELSE interval '1 day'
          END)`,
        ),
      );
  }

  /**
   * Plugins visible to the caller that carry at least one SKILL.md file,
   * with only the manifest bytes and the file paths loaded — the list
   * projection never pays for the full payload.
   */
  static async findSkillManifestCandidates(params: {
    organizationId: string;
    accessiblePluginIds?: string[];
  }): Promise<
    Array<{
      plugin: Plugin;
      manifests: Array<Pick<PluginFile, "path" | "content" | "encoding">>;
      filePaths: string[];
    }>
  > {
    if (params.accessiblePluginIds?.length === 0) return [];
    const plugins = await db
      .select()
      .from(schema.pluginsTable)
      .where(
        and(
          eq(schema.pluginsTable.organizationId, params.organizationId),
          params.accessiblePluginIds
            ? inArray(schema.pluginsTable.id, params.accessiblePluginIds)
            : undefined,
          notDeleted(schema.pluginsTable),
        ),
      )
      .orderBy(asc(schema.pluginsTable.displayName));
    if (plugins.length === 0) return [];
    const pluginIds = plugins.map((plugin) => plugin.id);
    const [manifests, paths] = await Promise.all([
      db
        .select({
          pluginId: schema.pluginFilesTable.pluginId,
          path: schema.pluginFilesTable.path,
          content: schema.pluginFilesTable.content,
          encoding: schema.pluginFilesTable.encoding,
        })
        .from(schema.pluginFilesTable)
        .where(
          and(
            inArray(schema.pluginFilesTable.pluginId, pluginIds),
            or(
              eq(schema.pluginFilesTable.path, "SKILL.md"),
              like(schema.pluginFilesTable.path, "%/SKILL.md"),
            ),
          ),
        )
        .orderBy(asc(schema.pluginFilesTable.path)),
      db
        .select({
          pluginId: schema.pluginFilesTable.pluginId,
          path: schema.pluginFilesTable.path,
        })
        .from(schema.pluginFilesTable)
        .where(inArray(schema.pluginFilesTable.pluginId, pluginIds))
        .orderBy(asc(schema.pluginFilesTable.path)),
    ]);
    const manifestsByPlugin = new Map<string, typeof manifests>();
    for (const manifest of manifests) {
      const list = manifestsByPlugin.get(manifest.pluginId) ?? [];
      list.push(manifest);
      manifestsByPlugin.set(manifest.pluginId, list);
    }
    const pathsByPlugin = new Map<string, string[]>();
    for (const file of paths) {
      const list = pathsByPlugin.get(file.pluginId) ?? [];
      list.push(file.path);
      pathsByPlugin.set(file.pluginId, list);
    }
    return plugins.flatMap((plugin) => {
      const candidates = manifestsByPlugin.get(plugin.id);
      if (!candidates || candidates.length === 0) return [];
      return [
        {
          plugin,
          manifests: candidates.map(({ path, content, encoding }) => ({
            path,
            content,
            encoding,
          })),
          filePaths: pathsByPlugin.get(plugin.id) ?? [],
        },
      ];
    });
  }

  static async findByIdForSync(id: string): Promise<Plugin | null> {
    const [plugin] = await db
      .select()
      .from(schema.pluginsTable)
      .where(
        and(eq(schema.pluginsTable.id, id), notDeleted(schema.pluginsTable)),
      )
      .limit(1);
    return plugin ?? null;
  }

  static async markGithubSyncResult(params: {
    id: string;
    expectedSyncGeneration: number;
    expectedPendingSourceSha: string | null;
    sourceSha?: string;
    files?: PluginFileInput[];
    error: string | null;
  }): Promise<boolean> {
    const candidateHash =
      params.sourceSha === undefined
        ? null
        : computeContentHash(params.files ?? []);
    const [updated] = await db
      .update(schema.pluginsTable)
      .set({
        lastSyncedAt: new Date(),
        lastSyncError: params.error,
        ...(params.error === null && params.sourceSha !== undefined
          ? {
              pendingSourceSha: sql`case when ${params.sourceSha} is distinct from ${schema.pluginsTable.sourceSha} then ${params.sourceSha} else null end`,
              pendingContentHash: sql`case when ${params.sourceSha} is distinct from ${schema.pluginsTable.sourceSha} then ${candidateHash} else null end`,
              pendingDetectedAt: sql`case when ${params.sourceSha} is distinct from ${schema.pluginsTable.sourceSha} then now() else null end`,
            }
          : {}),
      })
      .where(
        and(
          eq(schema.pluginsTable.id, params.id),
          eq(schema.pluginsTable.syncGeneration, params.expectedSyncGeneration),
          sql`${schema.pluginsTable.pendingSourceSha} is not distinct from ${params.expectedPendingSourceSha}`,
        ),
      )
      .returning({ id: schema.pluginsTable.id });
    return updated !== undefined;
  }

  static async setGithubSync(params: {
    id: string;
    interval: "15m" | "1h" | "1d" | null;
  }): Promise<Plugin | null> {
    const [plugin] = await db
      .update(schema.pluginsTable)
      .set({
        ...(params.interval
          ? {
              githubSyncInterval: params.interval,
              githubSyncRef: sql`coalesce(${schema.pluginsTable.githubSyncRef}, ${schema.pluginsTable.sourceRef})`,
            }
          : {
              githubSyncInterval: null,
              lastSyncError: null,
              pendingSourceSha: null,
              pendingContentHash: null,
              pendingDetectedAt: null,
            }),
        syncGeneration: sql`${schema.pluginsTable.syncGeneration} + 1`,
      })
      .where(
        and(
          eq(schema.pluginsTable.id, params.id),
          notDeleted(schema.pluginsTable),
        ),
      )
      .returning();
    return plugin ?? null;
  }

  static async countSyncedReferencingGithubPat(id: string): Promise<number> {
    const [result] = await db
      .select({ count: count() })
      .from(schema.pluginsTable)
      .where(
        and(
          eq(schema.pluginsTable.githubPatId, id),
          notDeleted(schema.pluginsTable),
        ),
      );
    return result?.count ?? 0;
  }

  static async countSyncedReferencingGithubAppConfig(
    id: string,
  ): Promise<number> {
    const [result] = await db
      .select({ count: count() })
      .from(schema.pluginsTable)
      .where(
        and(
          eq(schema.pluginsTable.githubAppConfigId, id),
          notDeleted(schema.pluginsTable),
        ),
      );
    return result?.count ?? 0;
  }

  static async findByIdForAudit(
    id: string,
    organizationId: string,
  ): Promise<Record<string, unknown> | null> {
    const [plugin] = await db
      .select()
      .from(schema.pluginsTable)
      .where(
        and(
          eq(schema.pluginsTable.id, id),
          eq(schema.pluginsTable.organizationId, organizationId),
        ),
      )
      .limit(1);
    if (!plugin) return null;
    const files = await PluginModel.findFiles(plugin.id);
    const [teamsByPlugin, usersByPlugin] = await Promise.all([
      PluginTeamModel.getTeamDetailsForPlugins([plugin.id]),
      PluginUserModel.getUserDetailsForPlugins([plugin.id]),
    ]);
    return {
      ...plugin,
      teams: teamsByPlugin.get(plugin.id) ?? [],
      users: usersByPlugin.get(plugin.id) ?? [],
      files: files.map(({ path, encoding, mode, digest }) => ({
        path,
        encoding,
        mode,
        digest,
      })),
    };
  }

  private static async findRow(params: {
    id: string;
    organizationId: string;
  }): Promise<Plugin | null> {
    return findRowWithTransaction(db, params);
  }

  private static async findFiles(pluginId: string): Promise<PluginFile[]> {
    return findFilesWithTransaction(db, pluginId);
  }
}

export default PluginModel;

// === Internal helpers ===

/** Who a plugin belongs to: a user, or the service account that created it. */
interface PluginOwner {
  authorId: string | null;
  createdByServiceAccountId: string | null;
}

function derivePluginSlug(displayName: string, id: string): string {
  const base =
    urlSlugify(displayName).slice(0, 39).replace(/-+$/g, "") || "plugin";
  return `${base}-${id.replaceAll("-", "").slice(0, 8)}`;
}

function computeContentHash(files: PluginFileInput[]): string {
  const hash = createHash("sha256");
  for (const file of [...files].sort((a, b) => a.path.localeCompare(b.path))) {
    hash.update(file.path);
    hash.update("\0");
    hash.update(file.mode);
    hash.update("\0");
    hash.update(file.encoding);
    hash.update("\0");
    hash.update(file.content);
    hash.update("\0");
  }
  return hash.digest("hex");
}

function computeFileDigest(file: PluginFileInput): string {
  const bytes =
    file.encoding === "base64"
      ? Buffer.from(file.content, "base64")
      : Buffer.from(file.content, "utf8");
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

async function insertFiles(
  tx: Transaction,
  pluginId: string,
  files: PluginFileInput[],
): Promise<PluginFile[]> {
  return await tx
    .insert(schema.pluginFilesTable)
    .values(
      files.map((file) => ({
        ...file,
        pluginId,
        digest: computeFileDigest(file),
      })),
    )
    .returning();
}

async function attachFilesAndVisibilityInIdOrder(
  plugins: Plugin[],
  orderedIds: string[],
): Promise<PluginWithFiles[]> {
  if (plugins.length === 0) return [];
  const pluginIds = plugins.map((plugin) => plugin.id);
  const files = await db
    .select()
    .from(schema.pluginFilesTable)
    .where(inArray(schema.pluginFilesTable.pluginId, pluginIds))
    .orderBy(
      asc(schema.pluginFilesTable.pluginId),
      asc(schema.pluginFilesTable.path),
    );
  const filesByPlugin = new Map<string, PluginFile[]>();
  for (const file of files) {
    const list = filesByPlugin.get(file.pluginId) ?? [];
    list.push(file);
    filesByPlugin.set(file.pluginId, list);
  }
  const visible = await attachVisibility(plugins);
  const pluginById = new Map(visible.map((plugin) => [plugin.id, plugin]));
  return orderedIds.flatMap((id) => {
    const plugin = pluginById.get(id);
    return plugin ? [{ ...plugin, files: filesByPlugin.get(id) ?? [] }] : [];
  });
}

/**
 * Everything a route hands back is hydrated here, so resolving the creator in
 * this one place is what makes `createdBy` present on the read, the create, the
 * update and the GitHub apply alike, rather than on whichever of them somebody
 * remembered.
 */
async function attachVisibility(plugins: Plugin[]) {
  const ids = plugins.map((plugin) => plugin.id);
  const [teamsByPlugin, usersByPlugin, creators, labelsByPlugin] =
    await Promise.all([
      PluginTeamModel.getTeamDetailsForPlugins(ids),
      PluginUserModel.getUserDetailsForPlugins(ids),
      CreatedByModel.resolve(
        plugins.map((plugin) => CreatedByModel.id(plugin, plugin.authorId)),
      ),
      PluginLabelModel.getLabelsForMany(ids),
    ]);
  return plugins.map((plugin) => ({
    ...plugin,
    teams: teamsByPlugin.get(plugin.id) ?? [],
    users: usersByPlugin.get(plugin.id) ?? [],
    createdBy: lookupCreator(
      creators,
      CreatedByModel.id(plugin, plugin.authorId),
    ),
    labels: labelsByPlugin.get(plugin.id) ?? [],
  }));
}

/**
 * Start the history of a plugin that has none, with the files it holds now.
 *
 * A plugin created before versions were kept has no version. Its history
 * starts at the first write that changes its files: that write calls this
 * before it replaces them, so what the plugin held until then is version 1
 * and can be read and restored. Nothing is written for a plugin that already
 * has a history.
 *
 * The caller has updated the plugin row in this transaction, which holds the
 * row's lock, so two writers cannot both start the history.
 */
async function startHistoryIfMissing(
  tx: Transaction,
  plugin: Pick<Plugin, "id" | "contentHash" | "sourceSha" | "updatedAt">,
): Promise<void> {
  if (await PluginVersionModel.hasAny(tx, plugin.id)) return;
  await PluginVersionModel.append(tx, {
    pluginId: plugin.id,
    contentHash: plugin.contentHash,
    files: await findFilesWithTransaction(tx, plugin.id),
    sourceCommit: plugin.sourceSha,
    createdAt: plugin.updatedAt,
  });
}

async function findRowWithTransaction(
  tx: Pick<typeof db, "select">,
  params: {
    id: string;
    organizationId: string;
    /** Hold the row's lock until the transaction ends. */
    forUpdate?: boolean;
  },
): Promise<Plugin | null> {
  const query = tx
    .select()
    .from(schema.pluginsTable)
    .where(
      and(
        eq(schema.pluginsTable.id, params.id),
        eq(schema.pluginsTable.organizationId, params.organizationId),
        notDeleted(schema.pluginsTable),
      ),
    )
    .limit(1);
  const [plugin] = await (params.forUpdate ? query.for("update") : query);
  return plugin ?? null;
}

async function findFilesWithTransaction(
  tx: Pick<typeof db, "select">,
  pluginId: string,
): Promise<PluginFile[]> {
  return await tx
    .select()
    .from(schema.pluginFilesTable)
    .where(eq(schema.pluginFilesTable.pluginId, pluginId))
    .orderBy(asc(schema.pluginFilesTable.path));
}
