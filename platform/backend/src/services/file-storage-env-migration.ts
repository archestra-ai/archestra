import { FILESYSTEM_BLOB_PROVIDER_VOLUME } from "@archestra/shared";
import { and, eq, isNull } from "drizzle-orm";
import config from "@/config";
import { schema } from "@/database";
import logger from "@/logging";
import { FileModel, OrganizationModel } from "@/models";
import BlobProviderModel from "@/models/blob-provider";
import StartupMigrationModel from "@/models/startup-migration";
import { blobProviderService } from "@/services/blob-provider";
import {
  type FileStorageEnvDestination,
  fileStorageEnvDestination,
  findFileStorageEnvBlobProvider,
} from "@/skills-sandbox/file-storage-env";
import type { BlobProviderRow, CreateBlobProviderRequest } from "@/types";

/**
 * Moves a deployment off the deprecated ARCHESTRA_FILE_STORAGE_* variables.
 * At startup, a deployment that sets them gets, per organization:
 *  - a blob provider with the same destination, created once;
 *  - that provider selected for file storage, once, so an admin who later
 *    picks another store is not overridden on the next start;
 *  - its `filesystem` or `s3` file rows pointed at the provider, on every
 *    start, which also picks up rows a pod of the previous release wrote
 *    during a rolling upgrade.
 * Removed in 1.7.0 together with the variables.
 */
export async function migrateFileStorageEnvToBlobProvider(): Promise<void> {
  const destination = fileStorageEnvDestination();
  if (!destination) return;

  for (const organizationId of await OrganizationModel.findAllIds()) {
    const migrationId = `file-storage-env-to-blob-provider-v1:${organizationId}`;
    const selected = await StartupMigrationModel.isCompleted(migrationId);
    let provider = await findFileStorageEnvBlobProvider(organizationId);

    if (!selected) {
      provider ??= await createProvider({ organizationId, destination });
      const blobProviderId = provider.id;
      await StartupMigrationModel.tryRun({
        id: migrationId,
        migrate: async (tx) => {
          await tx
            .update(schema.organizationsTable)
            .set({ fileStorageBlobProviderId: blobProviderId })
            .where(
              and(
                eq(schema.organizationsTable.id, organizationId),
                isNull(schema.organizationsTable.fileStorageBlobProviderId),
              ),
            );
        },
      });
      await OrganizationModel.invalidateSettingsCaches(organizationId);
    }

    // The provider is gone only if an admin deleted it, which is refused
    // while it holds files: then no row is left to point at it.
    if (!provider) continue;
    const rows = await FileModel.assignBlobProviderToEnvRows({
      organizationId,
      storageProvider: destination.storageProvider,
      blobProviderId: provider.id,
    });
    logger.info(
      { organizationId, blobProviderId: provider.id, rows, selected },
      "File storage environment variables: blob provider in place",
    );
  }

  logger.warn(
    `ARCHESTRA_FILE_STORAGE_PROVIDER and the other ARCHESTRA_FILE_STORAGE_* variables are deprecated and will be removed in 1.7.0. Their ${destination.storageProvider === "s3" ? "bucket" : "directory"} is saved as the blob provider "${ENV_PROVIDER_NAME}", selected in Settings for uploaded files. Remove these variables; the Helm chart sets them itself while archestra.fileStorage.provider is "filesystem".`,
  );
  const volume = config.blobProviders.filesystemVolume;
  if (
    destination.storageProvider === "filesystem" &&
    volume !== FILESYSTEM_BLOB_PROVIDER_VOLUME
  ) {
    logger.warn(
      `Filesystem blob providers store files in "${volume}" because ARCHESTRA_FILE_STORAGE_FILESYSTEM_ROOT names it. Without that variable, and from 1.7.0, they use "${FILESYSTEM_BLOB_PROVIDER_VOLUME}": make the directory "${volume}" available at "${FILESYSTEM_BLOB_PROVIDER_VOLUME}" in every web and worker pod before removing the variable, or every stored file will be missing.`,
    );
  }
}

// === internal ===

/** The name of the blob provider created from the variables. */
const ENV_PROVIDER_NAME = "File storage (from environment)";

/**
 * Create the provider. Another replica starting at the same moment may create
 * it first; then that one is used.
 */
async function createProvider(params: {
  organizationId: string;
  destination: FileStorageEnvDestination;
}): Promise<BlobProviderRow> {
  const { organizationId, destination } = params;
  const data: CreateBlobProviderRequest = {
    name: await freeName(organizationId),
    config: destination.config,
    credentials: destination.credentials,
    // Startup must not depend on the store being reachable right now.
    skipConnectionTest: true,
  };
  try {
    await blobProviderService.create({ organizationId, data });
  } catch (error) {
    const existing = await findFileStorageEnvBlobProvider(organizationId);
    if (!existing) throw error;
    return existing;
  }
  const created = await findFileStorageEnvBlobProvider(organizationId);
  if (!created) {
    throw new Error("The blob provider created from the environment is gone");
  }
  return created;
}

/** A provider name not taken in the organization. */
async function freeName(organizationId: string): Promise<string> {
  for (let attempt = 1; ; attempt++) {
    const name =
      attempt === 1 ? ENV_PROVIDER_NAME : `${ENV_PROVIDER_NAME} ${attempt}`;
    if (!(await BlobProviderModel.findByName({ name, organizationId }))) {
      return name;
    }
  }
}
