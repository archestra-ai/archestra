import { S3Client } from "@aws-sdk/client-s3";
import { vi } from "vitest";
import config from "@/config";
import { OrganizationModel } from "@/models";
import BlobProviderModel from "@/models/blob-provider";
import type { BlobProviderRow } from "@/types";
import { FakeS3Client } from "./fake-s3-client";

/**
 * Test setup for uploaded-file storage in a blob provider. The stores
 * themselves are real: a filesystem provider writes to a temp directory, and
 * an S3 provider talks to an in-memory bucket in place of the network.
 *
 * @public — test helpers, consumed only by tests.
 */

/**
 * Use `dir` as the mounted volume filesystem blob providers write to (what
 * mounting a volume at /data/archestra_results does). Returns the undo.
 */
export function useFilesystemVolume(dir: string): () => void {
  const saved = config.blobProviders.filesystemVolume;
  config.blobProviders.filesystemVolume = dir;
  return () => {
    config.blobProviders.filesystemVolume = saved;
  };
}

/**
 * Store an organization's new files in a filesystem blob provider: in the
 * organization's own directory on the volume, or at the volume's top with
 * `scope: "volume"` (the provider created from the deprecated variables).
 */
export async function storeFilesOnFilesystem(params: {
  organizationId: string;
  keyPrefix?: string;
  scope?: "organization" | "volume";
}): Promise<BlobProviderRow> {
  const provider = await BlobProviderModel.create({
    organizationId: params.organizationId,
    name: `volume-${crypto.randomUUID()}`,
    config: {
      type: "filesystem",
      keyPrefix: params.keyPrefix ?? "",
      scope: params.scope ?? "organization",
    },
    secretId: null,
  });
  await selectFileStorage(params.organizationId, provider.id);
  return provider;
}

/** Send every S3 call of this test to an in-memory bucket, which is returned. */
export function useFakeS3(): FakeS3Client {
  const fake = new FakeS3Client();
  vi.spyOn(S3Client.prototype, "send").mockImplementation(((command: unknown) =>
    fake.send(command)) as never);
  return fake;
}

/** Store an organization's new files in an S3 blob provider. */
export async function storeFilesInS3(params: {
  organizationId: string;
  keyPrefix?: string;
}): Promise<BlobProviderRow> {
  const provider = await BlobProviderModel.create({
    organizationId: params.organizationId,
    name: `bucket-${crypto.randomUUID()}`,
    config: {
      type: "s3",
      bucket: "test-bucket",
      region: "us-east-1",
      keyPrefix: params.keyPrefix ?? "",
      endpoint: null,
      forcePathStyle: false,
      authMethod: "default_chain",
      roleArn: null,
      externalId: null,
    },
    secretId: null,
  });
  await selectFileStorage(params.organizationId, provider.id);
  return provider;
}

/** Point an organization's file storage at a blob provider, or the database. */
export async function selectFileStorage(
  organizationId: string,
  blobProviderId: string | null,
): Promise<void> {
  await OrganizationModel.patch(organizationId, {
    fileStorageBlobProviderId: blobProviderId,
  });
}
