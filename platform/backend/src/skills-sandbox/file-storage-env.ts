import config from "@/config";
import type db from "@/database";
import type { Transaction } from "@/database";
import BlobProviderModel from "@/models/blob-provider";
import type { BlobProviderConfig, BlobProviderRow } from "@/types";

/**
 * The store the deprecated ARCHESTRA_FILE_STORAGE_* variables name, and the
 * blob provider that stands for it. Startup creates that provider
 * (`services/file-storage-env-migration.ts`); reads use it for file rows that
 * do not name a provider yet. Removed in 1.7.0 together with the variables.
 */

/**
 * The organization's blob provider with the destination the deprecated
 * variables name, or null when they name none or no such provider exists.
 */
export async function findFileStorageEnvBlobProvider(
  organizationId: string,
  executor?: typeof db | Transaction,
): Promise<BlobProviderRow | null> {
  const destination = fileStorageEnvDestination();
  if (!destination) return null;
  const rows = await BlobProviderModel.findByOrganization(
    organizationId,
    executor,
  );
  return (
    rows.find((row) => sameDestination(row.config, destination.config)) ?? null
  );
}

export type FileStorageEnvDestination = {
  /** The `storage_provider` value rows written under the variables carry. */
  storageProvider: "filesystem" | "s3";
  config: BlobProviderConfig;
  credentials?: Record<string, string>;
};

/** The destination the deprecated variables name; null for the database. */
export function fileStorageEnvDestination(): FileStorageEnvDestination | null {
  const { provider, s3 } = config.fileStorage;
  if (provider === "filesystem") {
    // The variable's directory is the volume itself while it is set
    // (`config.blobProviders.filesystemVolume`). 1.5 wrote every
    // organization's files at its top, so the provider is not scoped to one.
    return {
      storageProvider: "filesystem",
      config: { type: "filesystem", keyPrefix: "", scope: "volume" },
    };
  }
  if (provider === "s3") {
    const staticKeys = s3.accessKeyId && s3.secretAccessKey;
    return {
      storageProvider: "s3",
      config: {
        type: "s3",
        bucket: s3.bucket,
        region: s3.region,
        keyPrefix: s3.keyPrefix,
        endpoint: s3.endpoint ?? null,
        forcePathStyle: s3.forcePathStyle,
        // No static keys meant the AWS default credential chain.
        authMethod: staticKeys ? "access_key" : "default_chain",
        roleArn: null,
        externalId: null,
      },
      credentials: staticKeys
        ? {
            accessKeyId: s3.accessKeyId as string,
            secretAccessKey: s3.secretAccessKey as string,
          }
        : undefined,
    };
  }
  return null;
}

// === internal ===

/**
 * Whether a provider writes where the variables did. Rows keep keys relative
 * to the provider's prefix, so the prefix is part of the destination.
 */
function sameDestination(
  a: BlobProviderConfig,
  b: BlobProviderConfig,
): boolean {
  if (a.type === "filesystem" && b.type === "filesystem") {
    return a.keyPrefix === b.keyPrefix && a.scope === b.scope;
  }
  if (a.type === "s3" && b.type === "s3") {
    return (
      a.bucket === b.bucket &&
      a.region === b.region &&
      a.keyPrefix === b.keyPrefix &&
      a.endpoint === b.endpoint &&
      a.forcePathStyle === b.forcePathStyle
    );
  }
  return false;
}
