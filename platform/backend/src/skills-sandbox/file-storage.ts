import { resolveBlobProvider } from "@/blob-providers/resolve";
import type db from "@/database";
import type { Transaction } from "@/database";
import logger from "@/logging";
import { OrganizationModel } from "@/models";
import type { StoredBlobRow, StoredBytes } from "@/types";
import {
  BlobProviderObjectStore,
  type ReservedFolder,
} from "./blob-provider-object-store";
import { findFileStorageEnvBlobProvider } from "./file-storage-env";
import { FileBytesMissingError } from "./object-store";

export { FileBytesMissingError } from "./object-store";

/**
 * Where an uploaded file's bytes go and come from. New files go to the blob
 * provider the organization picked in its settings, or inline into Postgres
 * when it picked none. A row records the provider it was written to, so reads
 * and deletes follow the row and a file outlives a change of the setting.
 * Postgres `bytea` is not an object store: the bytes are in the row itself.
 */

/** An organization's store for new files, with the blob provider behind it. */
export type ActiveFileStore = {
  store: BlobProviderObjectStore;
  blobProviderId: string;
};

/**
 * Filename a stored file is addressed by: the caller-provided original name when
 * present, else the basename of its container path.
 */
export function storageFilename(params: {
  originalName: string | null;
  path: string;
}): string {
  if (params.originalName) return params.originalName;
  const basename = params.path.split("/").filter(Boolean).pop();
  return basename || "file";
}

/** The store new files are written to, or null when they go into Postgres. */
export async function activeFileStore(
  organizationId: string,
): Promise<ActiveFileStore | null> {
  const blobProviderId =
    await OrganizationModel.getFileStorageBlobProviderId(organizationId);
  if (!blobProviderId) return null;
  return {
    store: await storeOf({ organizationId, blobProviderId }),
    blobProviderId,
  };
}

/**
 * Store a new file's bytes where the organization keeps files, in a
 * feature's reserved folder at `path`, then insert its row with `insert`.
 * When the insert throws or returns null (nothing inserted), the bytes are
 * removed again and the result is that of `insert`.
 */
export async function insertWithBytes<T>(
  params: {
    organizationId: string;
    folder: ReservedFolder;
    path: string[];
    data: Buffer;
  },
  insert: (bytes: StoredBytes) => Promise<T | null>,
): Promise<T | null> {
  const active = await activeFileStore(params.organizationId);
  if (!active) {
    return insert({
      storageProvider: "db",
      data: params.data,
      objectKey: null,
      blobProviderId: null,
    });
  }
  const { key } = await active.store.writeReserved(params);
  const bytes: StoredBytes = {
    storageProvider: "blob_provider",
    data: null,
    objectKey: key,
    blobProviderId: active.blobProviderId,
  };
  const removeBytes = () =>
    removeStoredBytes([{ ...bytes, organizationId: params.organizationId }]);
  let row: T | null;
  try {
    row = await insert(bytes);
  } catch (error) {
    await removeBytes();
    throw error;
  }
  if (row === null) await removeBytes();
  return row;
}

/**
 * Remove the stored bytes of rows that are gone or were never written. A
 * failure leaves an orphaned object, not a broken file, so it is logged with
 * the object's key rather than thrown.
 */
export async function removeStoredBytes(rows: ExternalBytes[]): Promise<void> {
  // Chunked: a room or an organization can hold thousands of files.
  for (let i = 0; i < rows.length; i += STORED_BYTES_REMOVAL_CHUNK) {
    await Promise.all(
      rows.slice(i, i + STORED_BYTES_REMOVAL_CHUNK).map((row) =>
        deleteRowBytes(row).catch((error) => {
          logger.warn(
            { err: error, objectKey: row.objectKey },
            "Could not remove a file's stored bytes; the object is orphaned",
          );
        }),
      ),
    );
  }
}

/** Read a row's bytes: inline (`db`), or from the blob provider it names. */
export async function readRowBytes(row: StoredBlobRow): Promise<Buffer> {
  if (!row.storageProvider || row.storageProvider === "db") {
    // inline db bytes: pg returns Buffer, PGlite returns Uint8Array.
    if (row.data == null) throw new FileBytesMissingError(row.id);
    return Buffer.isBuffer(row.data)
      ? row.data
      : Buffer.from(row.data as unknown as Uint8Array);
  }
  const store = await rowStore(row);
  if (!store || !row.objectKey) throw new FileBytesMissingError(row.id);
  return store.read(row.objectKey);
}

/** Remove a row's external bytes; inline `db` bytes die with the row (no-op). */
export async function deleteRowBytes(row: ExternalBytes): Promise<void> {
  if (row.storageProvider === "db" || !row.objectKey) return;
  const store = await rowStore(row);
  // No provider holds this row's bytes, so there is nothing to remove.
  if (store) await store.remove(row.objectKey);
}

/**
 * The blob provider holding a row's external bytes, or null when none does.
 * A `filesystem` or `s3` row that startup has not yet pointed at a blob
 * provider (a pod of the previous release wrote it during a rolling upgrade)
 * belongs to the provider created from the deprecated
 * ARCHESTRA_FILE_STORAGE_* variables.
 */
export async function blobProviderIdOf(
  row: ExternalBytes,
  executor?: Executor,
): Promise<string | null> {
  if (!row.storageProvider || row.storageProvider === "db") return null;
  if (row.blobProviderId) return row.blobProviderId;
  if (!row.organizationId) {
    throw new Error(
      "A file stored outside the database needs its organization",
    );
  }
  return (
    (await findFileStorageEnvBlobProvider(row.organizationId, executor))?.id ??
    null
  );
}

/**
 * A remover of rows' external bytes whose stores are all found here, through
 * `executor`. For a caller that removes bytes while its transaction is still
 * open: the removals then touch only the stores, never a second database
 * connection that would wait on the transaction's own.
 */
export async function prepareBytesRemoval(
  rows: ExternalBytes[],
  executor: Executor,
): Promise<(row: ExternalBytes) => Promise<void>> {
  const stores = new Map<ExternalBytes, BlobProviderObjectStore | null>();
  // One lookup per provider, however many rows it holds.
  const byProvider = new Map<string, BlobProviderObjectStore>();
  for (const row of rows) {
    if (row.storageProvider === "db" || !row.objectKey) continue;
    const blobProviderId = await blobProviderIdOf(row, executor);
    if (!blobProviderId || !row.organizationId) {
      stores.set(row, null);
      continue;
    }
    let store = byProvider.get(blobProviderId);
    if (!store) {
      store = await storeOf(
        { organizationId: row.organizationId, blobProviderId },
        executor,
      );
      byProvider.set(blobProviderId, store);
    }
    stores.set(row, store);
  }
  return async (row) => {
    const store = stores.get(row);
    if (store && row.objectKey) await store.remove(row.objectKey);
  };
}

/** The columns that say where a row's bytes are. */
export type ExternalBytes = Pick<
  StoredBlobRow,
  "organizationId" | "storageProvider" | "blobProviderId" | "objectKey"
>;

// === internal ===

/** The store holding a row's external bytes, or null when none does. */
async function rowStore(
  row: ExternalBytes,
): Promise<BlobProviderObjectStore | null> {
  const blobProviderId = await blobProviderIdOf(row);
  if (!blobProviderId || !row.organizationId) return null;
  return storeOf({ organizationId: row.organizationId, blobProviderId });
}

type Executor = typeof db | Transaction;

const STORED_BYTES_REMOVAL_CHUNK = 20;

async function storeOf(
  params: { organizationId: string; blobProviderId: string },
  executor?: Executor,
): Promise<BlobProviderObjectStore> {
  return new BlobProviderObjectStore(
    await resolveBlobProvider(
      { id: params.blobProviderId, organizationId: params.organizationId },
      executor,
    ),
  );
}
