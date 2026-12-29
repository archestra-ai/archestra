import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { vi } from "vitest";
import config from "@/config";
import db, { schema } from "@/database";
import { FileModel, OrganizationModel } from "@/models";
import BlobProviderModel from "@/models/blob-provider";
import { secretManager } from "@/secrets-manager";
import { fileStore } from "@/skills-sandbox/file-store";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import type { FakeS3Client } from "@/test/fake-s3-client";
import {
  useFilesystemVolume,
  selectFileStorage,
  useFakeS3,
} from "@/test/file-storage";
import { migrateFileStorageEnvToBlobProvider } from "./file-storage-env-migration";

/**
 * A row as a pod of the previous release wrote it: bytes in the store the
 * ARCHESTRA_FILE_STORAGE_* variables named, and no blob provider on the row.
 */
async function insertEnvRow(params: {
  organizationId: string;
  userId: string;
  storageProvider: "s3" | "filesystem";
  objectKey: string;
  filename: string;
}) {
  return FileModel.insertRow({
    organizationId: params.organizationId,
    userId: params.userId,
    projectId: null,
    conversationId: null,
    filename: params.filename,
    mimeType: "text/plain",
    sizeBytes: 3,
    storageProvider: params.storageProvider,
    data: null,
    objectKey: params.objectKey,
    blobProviderId: null,
  });
}

describe("migrateFileStorageEnvToBlobProvider (s3)", () => {
  let fake: FakeS3Client;
  const saved = { ...config.fileStorage };

  beforeEach(() => {
    fake = useFakeS3();
    config.fileStorage.provider = "s3";
    config.fileStorage.s3 = {
      bucket: "legacy-bucket",
      region: "eu-west-1",
      endpoint: "http://minio:9000",
      forcePathStyle: true,
      accessKeyId: undefined,
      secretAccessKey: undefined,
      keyPrefix: "tenant1",
    };
  });
  afterEach(() => {
    vi.restoreAllMocks();
    Object.assign(config.fileStorage, saved);
  });

  test("creates a blob provider with the same destination, selects it, and keeps existing files readable", async ({
    makeOrganization,
    makeUser,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    // Written under the variables: the key is relative to the key prefix.
    fake.putRaw(`tenant1/${user.email}/old.txt`, "old");
    const old = await insertEnvRow({
      organizationId: org.id,
      userId: user.id,
      storageProvider: "s3",
      objectKey: `${user.email}/old.txt`,
      filename: "old.txt",
    });

    await migrateFileStorageEnvToBlobProvider();

    const [provider] = await BlobProviderModel.findByOrganization(org.id);
    expect(provider).toMatchObject({
      name: "File storage (from environment)",
      type: "s3",
      secretId: null,
      config: {
        bucket: "legacy-bucket",
        region: "eu-west-1",
        endpoint: "http://minio:9000",
        forcePathStyle: true,
        keyPrefix: "tenant1",
        authMethod: "default_chain",
      },
    });
    expect(await OrganizationModel.getFileStorageBlobProviderId(org.id)).toBe(
      provider.id,
    );
    // The row keeps its provider value and key, so a pod of the previous
    // release still reads it; it now names the provider that holds it.
    expect(await FileModel.findById(old.id)).toMatchObject({
      storageProvider: "s3",
      objectKey: `${user.email}/old.txt`,
      blobProviderId: provider.id,
    });
    expect(
      (
        await fileStore.get({
          ref: old.id,
          organizationId: org.id,
          userId: user.id,
        })
      )?.data.toString(),
    ).toBe("old");

    // New files land in the same bucket, under the same prefix.
    await fileStore.put({
      organizationId: org.id,
      userId: user.id,
      projectId: null,
      conversationId: null,
      filename: "new.txt",
      mimeType: "text/plain",
      sizeBytes: 3,
      data: Buffer.from("new"),
    });
    expect(fake.read(`tenant1/${user.email}/new.txt`)).toBe("new");
  });

  test("stores static keys as the provider's credentials", async ({
    makeOrganization,
  }) => {
    const org = await makeOrganization();
    config.fileStorage.s3 = {
      ...config.fileStorage.s3,
      accessKeyId: "AKIAEXAMPLE",
      secretAccessKey: "shh",
    };

    await migrateFileStorageEnvToBlobProvider();

    const [provider] = await BlobProviderModel.findByOrganization(org.id);
    expect(provider.config).toMatchObject({ authMethod: "access_key" });
    const secret = await secretManager().getSecret(provider.secretId as string);
    expect(secret?.secret).toEqual({
      accessKeyId: "AKIAEXAMPLE",
      secretAccessKey: "shh",
    });
  });

  test("running again adds nothing, and does not override a later choice of the database", async ({
    makeOrganization,
  }) => {
    const org = await makeOrganization();
    await migrateFileStorageEnvToBlobProvider();
    await selectFileStorage(org.id, null);

    await migrateFileStorageEnvToBlobProvider();

    expect(await BlobProviderModel.findByOrganization(org.id)).toHaveLength(1);
    expect(
      await OrganizationModel.getFileStorageBlobProviderId(org.id),
    ).toBeNull();
  });

  test("a later start picks up rows a pod of the previous release wrote in between", async ({
    makeOrganization,
    makeUser,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    await migrateFileStorageEnvToBlobProvider();
    const [provider] = await BlobProviderModel.findByOrganization(org.id);

    fake.putRaw(`tenant1/${user.email}/late.txt`, "late");
    const late = await insertEnvRow({
      organizationId: org.id,
      userId: user.id,
      storageProvider: "s3",
      objectKey: `${user.email}/late.txt`,
      filename: "late.txt",
    });
    // Readable right away, before any start has pointed it at the provider.
    expect(
      (
        await fileStore.get({
          ref: late.id,
          organizationId: org.id,
          userId: user.id,
        })
      )?.data.toString(),
    ).toBe("late");

    await migrateFileStorageEnvToBlobProvider();

    expect((await FileModel.findById(late.id))?.blobProviderId).toBe(
      provider.id,
    );
  });

  test("leaves an organization's own earlier choice of blob provider in place", async ({
    makeOrganization,
  }) => {
    const org = await makeOrganization();
    const chosen = await BlobProviderModel.create({
      organizationId: org.id,
      name: "chosen",
      config: { ...ENV_LIKE_S3, bucket: "another-bucket" },
      secretId: null,
    });
    await selectFileStorage(org.id, chosen.id);

    await migrateFileStorageEnvToBlobProvider();

    expect(await OrganizationModel.getFileStorageBlobProviderId(org.id)).toBe(
      chosen.id,
    );
  });
});

describe("migrateFileStorageEnvToBlobProvider (filesystem)", () => {
  let root: string;
  let restoreVolume: () => void;
  const saved = { ...config.fileStorage };

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "env-migration-"));
    // While the deprecated root is set, config.ts uses it as the volume.
    restoreVolume = useFilesystemVolume(root);
    config.fileStorage.provider = "filesystem";
  });
  afterEach(async () => {
    restoreVolume();
    Object.assign(config.fileStorage, saved);
    await fs.rm(root, { recursive: true, force: true });
  });

  test("turns the mounted directory into a filesystem blob provider without moving files", async ({
    makeOrganization,
    makeUser,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    const onDisk = path.join(root, user.email, "old.txt");
    await fs.mkdir(path.dirname(onDisk), { recursive: true });
    await fs.writeFile(onDisk, "old");
    const old = await insertEnvRow({
      organizationId: org.id,
      userId: user.id,
      storageProvider: "filesystem",
      objectKey: `${user.email}/old.txt`,
      filename: "old.txt",
    });

    await migrateFileStorageEnvToBlobProvider();

    const [provider] = await BlobProviderModel.findByOrganization(org.id);
    expect(provider).toMatchObject({
      type: "filesystem",
      config: { type: "filesystem", keyPrefix: "", scope: "volume" },
    });
    expect(await OrganizationModel.getFileStorageBlobProviderId(org.id)).toBe(
      provider.id,
    );
    expect(await fs.readFile(onDisk, "utf8")).toBe("old");
    expect(
      (
        await fileStore.get({
          ref: old.id,
          organizationId: org.id,
          userId: user.id,
        })
      )?.data.toString(),
    ).toBe("old");
  });
});

describe("migrateFileStorageEnvToBlobProvider (database)", () => {
  test("does nothing when the variables name no external store", async ({
    makeOrganization,
  }) => {
    const org = await makeOrganization();
    expect(config.fileStorage.provider).toBe("db");

    await migrateFileStorageEnvToBlobProvider();

    expect(await BlobProviderModel.findByOrganization(org.id)).toEqual([]);
    const [row] = await db
      .select({ id: schema.organizationsTable.fileStorageBlobProviderId })
      .from(schema.organizationsTable)
      .where(eq(schema.organizationsTable.id, org.id));
    expect(row.id).toBeNull();
  });
});

const ENV_LIKE_S3 = {
  type: "s3",
  bucket: "legacy-bucket",
  region: "eu-west-1",
  keyPrefix: "tenant1",
  endpoint: "http://minio:9000",
  forcePathStyle: true,
  authMethod: "default_chain",
  roleArn: null,
  externalId: null,
} as const;
