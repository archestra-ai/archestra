import {
  BlobAlreadyExistsError,
  type BlobProvider,
} from "@/blob-providers/blob-provider";
import { safeSegment } from "./file-path";
import {
  type EnumerableObjectStore,
  FileBytesMissingError,
  FilePathConflictError,
  type OwnerScope,
  type StoredObject,
  scopeFolder,
} from "./object-store";

/**
 * Uploaded files in a blob provider, laid out `<folder>/<name>` under the
 * provider's key prefix (the folder is the owner's email, optionally followed
 * by the conversation id, or the project slug). Keys here are relative to that
 * prefix; the provider applies it on every call.
 *
 * Knowledge base and room files sit in {@link RESERVED_FOLDERS} beside them.
 * An owner's folder name never starts with a dot ({@link safeSegment}), so no
 * owner folder is one of them, and no listing of an owner's objects, nor an
 * `obj_` ref bound to one, reaches their files.
 */
export class BlobProviderObjectStore implements EnumerableObjectStore {
  constructor(private readonly provider: BlobProvider) {}

  async write(params: {
    scope: OwnerScope;
    name: string;
    data: Buffer;
    overwrite?: boolean;
  }): Promise<{ key: string }> {
    const key = `${scopeFolder(params.scope)}/${safeSegment(params.name)}`;
    try {
      await this.provider.put({
        key,
        body: params.data,
        // The file's own type lives on its row; the store only holds bytes.
        contentType: "application/octet-stream",
        ifAbsent: !params.overwrite,
      });
    } catch (error) {
      if (error instanceof BlobAlreadyExistsError) {
        throw new FilePathConflictError(key);
      }
      throw error;
    }
    return { key };
  }

  /**
   * Write a new object at `<reserved folder>/<path…>`, for a feature that
   * keeps its files outside every owner's folder. Never overwrites.
   */
  async writeReserved(params: {
    folder: ReservedFolder;
    path: string[];
    data: Buffer;
  }): Promise<{ key: string }> {
    const key = [
      RESERVED_FOLDERS[params.folder],
      ...params.path.map(safeSegment),
    ].join("/");
    await this.provider.put({
      key,
      body: params.data,
      contentType: "application/octet-stream",
      ifAbsent: true,
    });
    return { key };
  }

  async read(key: string): Promise<Buffer> {
    try {
      return await this.provider.get(this.fullKey(key));
    } catch (error) {
      if (this.provider.isObjectMissing(error)) {
        throw new FileBytesMissingError(key);
      }
      throw error;
    }
  }

  async remove(key: string): Promise<void> {
    await this.provider.delete(this.fullKey(key));
  }

  async enumerate(scope: OwnerScope): Promise<StoredObject[]> {
    let folder: string;
    try {
      folder = scopeFolder(scope);
    } catch {
      // A scope whose label can't be a folder name holds no objects.
      return [];
    }
    const objects = await this.provider.list(folder);
    return objects
      .filter((object) => isAddressable(object.name))
      .map((object) => ({
        key: `${folder}/${object.name}`,
        name: object.name,
        size: object.size,
        modifiedAt: object.modifiedAt,
      }));
  }

  // === internal ===

  /**
   * The provider key of a stored key. Every segment is validated, so a key
   * decoded from a caller's object ref can't climb out of its folder.
   */
  private fullKey(key: string): string {
    const [first, ...rest] = key.split("/");
    const head = RESERVED_FOLDER_NAMES.has(first) ? first : safeSegment(first);
    return this.provider.keyFor([head, ...rest.map(safeSegment)].join("/"));
  }
}

/** Folders other features keep their files in, outside every owner's folder. */
const RESERVED_FOLDERS = {
  knowledgeFiles: ".knowledge-files",
  roomFiles: ".room-files",
} as const;
export type ReservedFolder = keyof typeof RESERVED_FOLDERS;

// === internal ===

const RESERVED_FOLDER_NAMES: ReadonlySet<string> = new Set(
  Object.values(RESERVED_FOLDERS),
);

/** Whether a listed name is one a write could have produced. */
function isAddressable(name: string): boolean {
  try {
    return safeSegment(name) === name;
  } catch {
    return false;
  }
}
