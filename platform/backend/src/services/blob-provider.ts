import type { BlobProvider } from "@/blob-providers/blob-provider";
import { blobProviderDefinition } from "@/blob-providers/registry";
import {
  forgetBlobProvider,
  readBlobProviderCredentials,
  resolveBlobProvider,
} from "@/blob-providers/resolve";
import logger from "@/logging";
import BlobProviderModel from "@/models/blob-provider";
import CostExportModel from "@/models/cost-export";
import FileModel from "@/models/file";
// oxlint-disable-next-line no-restricted-imports -- dual-licensed; the log archive is enterprise, and without it these tables stay empty
import LogArchiveModel from "@/models/log-archive.ee";
import OrganizationModel from "@/models/organization";
import { secretManager } from "@/secrets-manager";
import {
  ApiError,
  type BlobProviderConfig,
  type BlobProviderCredentials,
  type BlobProviderRow,
  type CreateBlobProviderRequest,
  type PublicBlobProvider,
  type UpdateBlobProviderRequest,
} from "@/types";

/**
 * Organization blob providers: CRUD with credentials kept in the secrets
 * manager, and {@link BlobProviderService.resolve} for features that write
 * files. Features take a provider id and never see credentials.
 */
class BlobProviderService {
  async list(organizationId: string): Promise<PublicBlobProvider[]> {
    const [rows, usage] = await Promise.all([
      BlobProviderModel.findByOrganization(organizationId),
      usageIn(organizationId),
    ]);
    return rows.map((row) => toPublic(row, usage));
  }

  async get(params: {
    id: string;
    organizationId: string;
  }): Promise<PublicBlobProvider> {
    return this.withUsage(await this.require(params));
  }

  async create(params: {
    organizationId: string;
    data: CreateBlobProviderRequest;
  }): Promise<PublicBlobProvider> {
    const { organizationId, data } = params;
    await this.requireUniqueName({ organizationId, name: data.name });
    const credentials = this.credentialsFor(data.config, data.credentials);
    if (!data.skipConnectionTest) {
      await this.requireWorking({
        organizationId,
        config: data.config,
        credentials,
      });
    }
    const secretId = credentials
      ? (await secretManager().createSecret(credentials, secretName(data.name)))
          .id
      : null;
    const row = await BlobProviderModel.create({
      organizationId,
      name: data.name,
      config: data.config,
      secretId,
    });
    return toPublic(row, await usageIn(organizationId));
  }

  async update(params: {
    id: string;
    organizationId: string;
    data: UpdateBlobProviderRequest;
  }): Promise<PublicBlobProvider> {
    const { id, organizationId, data } = params;
    const existing = await this.require({ id, organizationId });
    if (data.name && data.name !== existing.name) {
      await this.requireUniqueName({ organizationId, name: data.name });
    }
    const config = data.config
      ? keepFilesystemScope(data.config, existing.config)
      : existing.config;
    if (config.type !== existing.type) {
      throw new ApiError(400, "A blob provider's type cannot be changed");
    }
    if (
      data.config &&
      destinationKey(config) !== destinationKey(existing.config)
    ) {
      const files =
        (await FileModel.countByBlobProvider(organizationId)).get(id) ?? 0;
      if (files > 0) {
        throw new ApiError(
          409,
          `This blob provider holds ${files} stored file(s) (uploaded, knowledge base, or room files), which are found by its current destination. Create another blob provider for the new destination instead.`,
        );
      }
    }
    const definition = blobProviderDefinition(config);
    const usage = definition.credentials(config);
    const authChanged =
      data.config !== undefined && authKey(config) !== authKey(existing.config);

    // The credentials the saved configuration will use: new ones when sent,
    // else the stored ones, unless they were cleared, are not used, or belong
    // to a different auth method.
    let credentials: BlobProviderCredentials | null = null;
    if (usage !== "unused" && data.credentials) {
      credentials = definition.parseCredentials(config, data.credentials);
    } else if (
      usage !== "unused" &&
      !data.clearCredentials &&
      !authChanged &&
      existing.secretId
    ) {
      credentials = await readBlobProviderCredentials(existing.secretId);
    }
    if (usage === "required" && !credentials) {
      throw new ApiError(400, "This auth method needs credentials");
    }
    if (!data.skipConnectionTest && (data.config || data.credentials)) {
      await this.requireWorking({ organizationId, config, credentials });
    }

    let secretId: string | null = null;
    if (credentials && data.credentials) {
      if (existing.secretId) {
        await secretManager().updateSecret(existing.secretId, credentials);
        secretId = existing.secretId;
      } else {
        secretId = (
          await secretManager().createSecret(
            credentials,
            secretName(data.name ?? existing.name),
          )
        ).id;
      }
    } else if (credentials) {
      secretId = existing.secretId;
    }

    const updated = await BlobProviderModel.update(
      { id, organizationId },
      { name: data.name, config: data.config && config, secretId },
    );
    if (!updated) throw new ApiError(404, "Blob provider not found");
    if (existing.secretId && existing.secretId !== secretId) {
      await removeSecret(existing.secretId);
    }
    return this.withUsage(updated);
  }

  /**
   * Delete a provider. What writes to it (cost exports, the log archive,
   * file storage) moves to `moveTo` first; without one, a provider in use is
   * refused. Content the log archive already wrote there stays in the bucket
   * but can no longer be opened from Logs, which the delete dialog says up
   * front. A provider that holds stored files is always refused: the files
   * would still be listed but could no longer be opened.
   */
  async delete(params: {
    id: string;
    organizationId: string;
    moveTo?: string;
  }): Promise<void> {
    const { id, organizationId, moveTo } = params;
    const existing = await this.require({ id, organizationId });
    const [exports, archive, files, fileStorageId] = await Promise.all([
      CostExportModel.countByBlobProvider(existing.id),
      LogArchiveModel.findByOrganization(organizationId),
      FileModel.countByBlobProvider(organizationId),
      OrganizationModel.getFileStorageBlobProviderId(organizationId),
    ]);
    const storedFiles = files.get(existing.id) ?? 0;
    if (storedFiles > 0) {
      throw new ApiError(
        409,
        `This blob provider holds ${storedFiles} stored file(s) (uploaded, knowledge base, or room files). They could no longer be opened once it is deleted. Delete those files first.`,
      );
    }
    const archiveUses = archive?.blobProviderId === existing.id;
    const fileStorageUses = fileStorageId === existing.id;
    if (exports > 0 || archiveUses || fileStorageUses) {
      if (!moveTo) {
        throw new ApiError(
          409,
          `This blob provider is used by ${describeUsers({ exports, archive: archiveUses, fileStorage: fileStorageUses })}. Move them to another blob provider first.`,
        );
      }
      if (moveTo === existing.id) {
        throw new ApiError(
          400,
          "Pick a different blob provider to move to than the one being deleted",
        );
      }
      await this.require({ id: moveTo, organizationId });
      await CostExportModel.moveBlobProvider({
        organizationId,
        from: existing.id,
        to: moveTo,
      });
      await LogArchiveModel.moveProvider({
        organizationId,
        from: existing.id,
        to: moveTo,
      });
      if (fileStorageUses) {
        await OrganizationModel.patch(organizationId, {
          fileStorageBlobProviderId: moveTo,
        });
      }
    }
    await BlobProviderModel.delete({ id, organizationId });
    forgetBlobProvider(id);
    if (existing.secretId) await removeSecret(existing.secretId);
  }

  /** Write and delete a probe object with the stored configuration. */
  async test(params: {
    id: string;
    organizationId: string;
  }): Promise<{ success: boolean; message: string }> {
    // An unknown provider is a 404, not a failed test.
    const row = await this.require(params);
    const credentials = row.secretId
      ? await readBlobProviderCredentials(row.secretId)
      : null;
    const failure = await connectionFailure({
      organizationId: row.organizationId,
      config: row.config,
      credentials,
    });
    return failure
      ? { success: false, message: failure }
      : { success: true, message: "Wrote and deleted a test object." };
  }

  /** A ready-to-use provider for a feature that stores files. */
  async resolve(params: {
    id: string;
    organizationId: string;
  }): Promise<BlobProvider> {
    return resolveBlobProvider(params);
  }

  // === internal ===

  private async withUsage(row: BlobProviderRow): Promise<PublicBlobProvider> {
    return toPublic(row, await usageIn(row.organizationId));
  }

  private async require(params: {
    id: string;
    organizationId: string;
  }): Promise<BlobProviderRow> {
    const row = await BlobProviderModel.findById(params);
    if (!row) throw new ApiError(404, "Blob provider not found");
    return row;
  }

  private async requireUniqueName(params: {
    organizationId: string;
    name: string;
  }): Promise<void> {
    if (await BlobProviderModel.findByName(params)) {
      throw new ApiError(
        409,
        `A blob provider named "${params.name}" already exists`,
      );
    }
  }

  /** The credentials to store for a new configuration, validated. */
  private credentialsFor(
    config: BlobProviderConfig,
    raw: Record<string, string> | undefined,
  ): BlobProviderCredentials | null {
    const definition = blobProviderDefinition(config);
    const usage = definition.credentials(config);
    if (usage === "required" && !raw) {
      throw new ApiError(400, "This auth method needs credentials");
    }
    if (usage === "unused" || !raw) return null;
    return definition.parseCredentials(config, raw);
  }

  /** Reject a configuration that can't write and delete a test object. */
  private async requireWorking(params: {
    organizationId: string;
    config: BlobProviderConfig;
    credentials: BlobProviderCredentials | null;
  }): Promise<void> {
    const failure = await connectionFailure(params);
    if (failure) {
      throw new ApiError(400, failure, BLOB_PROVIDER_CONNECTION_FAILED_CODE);
    }
  }
}

export const blobProviderService = new BlobProviderService();

// === internal ===

type ProviderUsage = {
  exportNames: Map<string, string[]>;
  archiveProviderId: string | null;
  archived: Map<string, { interactions: number; mcpToolCalls: number }>;
  fileStorageProviderId: string | null;
  storedFiles: Map<string, number>;
};

/** What uses each of an organization's providers, in five queries. */
async function usageIn(organizationId: string): Promise<ProviderUsage> {
  const [exportNames, archive, archived, fileStorageProviderId, storedFiles] =
    await Promise.all([
      CostExportModel.namesByBlobProvider(organizationId),
      LogArchiveModel.findByOrganization(organizationId),
      LogArchiveModel.archivedByProvider(organizationId),
      OrganizationModel.getFileStorageBlobProviderId(organizationId),
      FileModel.countByBlobProvider(organizationId),
    ]);
  return {
    exportNames,
    archiveProviderId: archive?.blobProviderId ?? null,
    archived,
    fileStorageProviderId,
    storedFiles,
  };
}

function toPublic(
  row: BlobProviderRow,
  usage: ProviderUsage,
): PublicBlobProvider {
  const { secretId, ...rest } = row;
  return {
    ...rest,
    hasCredentials: secretId !== null,
    usedBy: {
      costExports: usage.exportNames.get(row.id) ?? [],
      logArchive: usage.archiveProviderId === row.id,
      archivedLogs: usage.archived.get(row.id) ?? {
        interactions: 0,
        mcpToolCalls: 0,
      },
      fileStorage: usage.fileStorageProviderId === row.id,
      storedFiles: usage.storedFiles.get(row.id) ?? 0,
    },
  };
}

function describeUsers(users: {
  exports: number;
  archive: boolean;
  fileStorage: boolean;
}): string {
  return [
    ...(users.exports > 0 ? [`${users.exports} cost export(s)`] : []),
    ...(users.archive ? ["the log archive"] : []),
    ...(users.fileStorage ? ["file storage"] : []),
  ].join(" and ");
}

/**
 * The fields that decide where a configuration's objects are. Uploaded files
 * keep keys relative to the key prefix, so the prefix is part of it.
 */
function destinationKey(config: BlobProviderConfig): string {
  switch (config.type) {
    case "s3":
      return JSON.stringify([
        config.bucket,
        config.region,
        config.endpoint,
        config.keyPrefix,
      ]);
    case "gcs":
      return JSON.stringify([config.bucket, config.keyPrefix]);
    case "azure_blob":
      return JSON.stringify([
        config.accountName,
        config.container,
        config.endpoint,
        config.keyPrefix,
      ]);
    case "filesystem":
      return JSON.stringify([config.scope, config.keyPrefix]);
  }
}

/**
 * An edit's configuration, with a filesystem provider's scope kept: the API
 * can't set it, so a provider created from the deprecated variables stays at
 * the top of the volume where its files are.
 */
function keepFilesystemScope(
  config: BlobProviderConfig,
  existing: BlobProviderConfig,
): BlobProviderConfig {
  if (config.type !== "filesystem" || existing.type !== "filesystem") {
    return config;
  }
  return { ...config, scope: existing.scope };
}

function secretName(providerName: string): string {
  return `blob-provider-${providerName}`;
}

/** Why a configuration can't write and delete a test object, or null. */
async function connectionFailure(params: {
  organizationId: string;
  config: BlobProviderConfig;
  credentials: BlobProviderCredentials | null;
}): Promise<string | null> {
  const { config } = params;
  let provider: BlobProvider;
  try {
    provider = blobProviderDefinition(config).create(params);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  try {
    await provider.testConnection();
    return null;
  } catch (error) {
    logger.info(
      { err: error, type: config.type },
      "Blob provider connection test failed",
    );
    return provider.describeError(error);
  }
}

/** The fields that decide which identity a configuration authenticates as. */
function authKey(config: BlobProviderConfig): string {
  return JSON.stringify([
    config.type,
    config.type === "filesystem" ? null : config.authMethod,
  ]);
}

/** `internal_code` of a create or update rejected by its connection test. */
const BLOB_PROVIDER_CONNECTION_FAILED_CODE = "blob_provider_connection_failed";

async function removeSecret(secretId: string): Promise<void> {
  try {
    await secretManager().deleteSecret(secretId);
  } catch (error) {
    // The row no longer points at it; an orphaned secret is harmless.
    logger.warn(
      { err: error, secretId },
      "Failed to delete blob provider secret",
    );
  }
}
