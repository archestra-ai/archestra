import type db from "@/database";
import type { Transaction } from "@/database";
import BlobProviderModel from "@/models/blob-provider";
import { secretManager } from "@/secrets-manager";
import { ApiError, type BlobProviderCredentials } from "@/types";
import type { BlobProvider } from "./blob-provider";
import { blobProviderDefinition } from "./registry";

/**
 * A ready-to-use provider for a feature that stores files, by the id of an
 * organization's blob provider. The instance, with its SDK client and
 * resolved credentials, is reused until the provider is edited or
 * {@link PROVIDER_INSTANCE_TTL_MS} passes, so a feature that reads many
 * objects does not build a client for each. Throws a 404 when the
 * organization has no such provider. A caller inside a transaction passes it
 * as `executor`, so the lookup does not wait for a second connection.
 */
export async function resolveBlobProvider(
  params: { id: string; organizationId: string },
  executor?: typeof db | Transaction,
): Promise<BlobProvider> {
  const row = await BlobProviderModel.findById(params, executor);
  if (!row) throw new ApiError(404, "Blob provider not found");
  // An edit changes `updatedAt`, so an edited provider is rebuilt.
  const version = row.updatedAt.getTime();
  const cached = instances.get(row.id);
  if (cached && cached.version === version && cached.expiresAt > Date.now()) {
    return cached.provider;
  }
  const credentials = row.secretId
    ? await readBlobProviderCredentials(row.secretId)
    : null;
  const provider = blobProviderDefinition(row.config).create({
    organizationId: row.organizationId,
    config: row.config,
    credentials,
  });
  instances.set(row.id, {
    provider,
    version,
    expiresAt: Date.now() + PROVIDER_INSTANCE_TTL_MS,
  });
  return provider;
}

/** Drop the built instance of a provider that was deleted. */
export function forgetBlobProvider(id: string): void {
  instances.delete(id);
}

/** The decrypted credentials behind a provider's secret, or null. */
export async function readBlobProviderCredentials(
  secretId: string,
): Promise<BlobProviderCredentials | null> {
  const secret = await secretManager().getSecret(secretId);
  const value = secret?.secret;
  return value && typeof value === "object"
    ? (value as BlobProviderCredentials)
    : null;
}

// === internal ===

/**
 * How long a built provider is reused. Stored credentials can be rotated in
 * an external secrets manager without the provider row changing, so the
 * instance is rebuilt after this long even when nothing was edited.
 */
const PROVIDER_INSTANCE_TTL_MS = 5 * 60_000;

const instances = new Map<
  string,
  { provider: BlobProvider; version: number; expiresAt: number }
>();
