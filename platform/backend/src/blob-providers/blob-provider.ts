import { randomUUID } from "node:crypto";
import { type BlobProviderType, trimTrailingSlashes } from "@archestra/shared";

/**
 * A configured object storage destination that features write files to and
 * read them back from.
 *
 * Each provider type implements {@link putObject}, {@link getObject},
 * {@link deleteObject} and {@link listObjects};
 * everything else (key layout, connection tests) is shared here, so a new
 * provider type is one small subclass plus a registry entry
 * (`./registry.ts`). Keys passed in are relative: the provider adds its own
 * configured prefix.
 */
export abstract class BlobProvider {
  /** Which kind of object storage this is. */
  abstract readonly type: BlobProviderType;

  constructor(protected readonly keyPrefix: string) {}

  /**
   * Write one object; returns its full key and a URI for it. An existing
   * object is overwritten unless `ifAbsent` is set, in which case the write
   * fails with {@link BlobAlreadyExistsError} and leaves the object untouched.
   */
  async put(params: {
    key: string;
    body: Buffer | string;
    contentType: string;
    ifAbsent?: boolean;
  }): Promise<{ key: string; location: string }> {
    const key = this.keyFor(params.key);
    try {
      await this.putObject({
        key,
        body: params.body,
        contentType: params.contentType,
        ifAbsent: params.ifAbsent ?? false,
      });
    } catch (error) {
      if (params.ifAbsent && this.isAlreadyExists(error)) {
        throw new BlobAlreadyExistsError(key);
      }
      throw error;
    }
    return { key, location: this.locationOf(key) };
  }

  /** The full key of a relative one: the provider's prefix applied. */
  keyFor(key: string): string {
    const relative = key.replace(/^\/+/, "");
    return this.keyPrefix ? `${this.keyPrefix}/${relative}` : relative;
  }

  /**
   * Read one object back by the full key {@link put} returned. Taking the full
   * key, not a relative one, keeps an object readable after the provider's
   * prefix is changed.
   */
  async get(fullKey: string): Promise<Buffer> {
    return this.getObject(fullKey);
  }

  /** Delete one object by its full key. A missing object is not an error. */
  async delete(fullKey: string): Promise<void> {
    try {
      await this.deleteObject(fullKey);
    } catch (error) {
      if (!this.isObjectMissing(error)) throw error;
    }
  }

  /**
   * The objects directly inside a folder (a relative key prefix), not those
   * of its subfolders. `name` is the object's key within the folder.
   */
  async list(folder: string): Promise<BlobListing[]> {
    const prefix = `${trimTrailingSlashes(this.keyFor(folder))}/`;
    const objects = await this.listObjects(prefix);
    return objects.map((object) => ({
      ...object,
      name: object.key.slice(prefix.length),
    }));
  }

  /**
   * Prove the configuration works the way features use it: write a small
   * object under the provider's prefix and delete it again.
   */
  async testConnection(): Promise<void> {
    const key = this.keyFor(`.archestra-connection-test/${randomUUID()}.txt`);
    await this.putObject({
      key,
      body: "Blob provider connection test. Safe to delete.\n",
      contentType: "text/plain",
      ifAbsent: false,
    });
    await this.deleteObject(key);
  }

  /**
   * A failure from this provider as one line an admin can act on: what went
   * wrong and, where the provider's code makes it clear, what to change.
   */
  describeError(error: unknown): string {
    return describeBlobProviderError(error);
  }

  /**
   * Whether a {@link get} failed because the object itself is gone (deleted,
   * or expired by a lifecycle rule) while the bucket is still there and
   * readable: a state that reading again will not change.
   */
  abstract isObjectMissing(error: unknown): boolean;

  /**
   * Whether a write with `ifAbsent` failed because the object already
   * exists.
   */
  protected abstract isAlreadyExists(error: unknown): boolean;

  /**
   * Write one object at a full key (prefix already applied). With `ifAbsent`
   * the store itself must refuse to replace an existing object, so that two
   * concurrent writers cannot both succeed.
   */
  protected abstract putObject(params: {
    key: string;
    body: Buffer | string;
    contentType: string;
    ifAbsent: boolean;
  }): Promise<void>;

  /** Read one object at a full key (prefix already applied). */
  protected abstract getObject(key: string): Promise<Buffer>;

  /** Delete one object at a full key (prefix already applied). */
  protected abstract deleteObject(key: string): Promise<void>;

  /**
   * Every object whose full key is `prefix` plus a name without a `/`, read
   * to the last page.
   */
  protected abstract listObjects(prefix: string): Promise<BlobObject[]>;

  /** A human-readable URI of an object, e.g. `s3://bucket/key`. */
  protected abstract locationOf(key: string): string;
}

/** One stored object, by its full key. */
export type BlobObject = { key: string; size: number; modifiedAt: Date };

/** A listed object with its name inside the listed folder. */
export type BlobListing = BlobObject & { name: string };

/** A write with `ifAbsent` found an object already at the key. */
export class BlobAlreadyExistsError extends Error {
  constructor(key: string) {
    super(`An object already exists at "${key}"`);
    this.name = "BlobAlreadyExistsError";
  }
}

/** A provider SDK error as one line, without provider-specific hints. */
export function describeBlobProviderError(error: unknown): string {
  const network = networkErrorCode(error);
  if (network) {
    return `${network}: could not reach the storage endpoint (${(error as Error).message}). Check the endpoint, DNS and egress rules.`;
  }
  if (error instanceof Error) {
    const e = error as Error & {
      Code?: string;
      $metadata?: { httpStatusCode?: number };
    };
    const code = e.Code ?? e.name;
    const status = e.$metadata?.httpStatusCode;
    const prefix = [code, status ? `HTTP ${status}` : null]
      .filter(Boolean)
      .join(", ");
    return prefix && !e.message.startsWith(code)
      ? `${prefix}: ${e.message}`
      : e.message;
  }
  return String(error);
}

// === internal ===

const NETWORK_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT",
]);

function networkErrorCode(error: unknown): string | null {
  let current: unknown = error;
  for (let depth = 0; current && depth < 4; depth++) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string" && NETWORK_CODES.has(code)) return code;
    current = (current as { cause?: unknown }).cause;
  }
  return null;
}
