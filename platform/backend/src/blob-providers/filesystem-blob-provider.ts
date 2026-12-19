import { randomUUID } from "node:crypto";
import { type Dirent, constants as fsConstants } from "node:fs";
import * as fs from "node:fs/promises";
import path from "node:path";
import { trimTrailingSlashes } from "@archestra/shared";
import config from "@/config";
import type { FilesystemBlobProviderConfig } from "@/types/blob-provider";
import { type BlobObject, BlobProvider } from "./blob-provider";

/**
 * The volume mounted into the Archestra pods at one fixed directory
 * (`config.blobProviders.filesystemVolume`). Objects are plain files at
 * `<volume>/<organization id>/<folder>/<key>` (`<volume>/<folder>/<key>` for
 * the provider created from the deprecated variables), so an operator can
 * browse them and back them up with the volume.
 *
 * The directory is not configurable per provider: an organization admin only
 * picks a folder inside the organization's own directory, so no admin can
 * point Archestra at other files on the pod or at another organization's.
 * Every path is confined to the volume, lexically and after resolving
 * symlinks; reads refuse a symlink as the final component (`O_NOFOLLOW`). A
 * symlink swapped in between the check and the operation is out of scope:
 * writing to the volume out of band is an operator capability.
 *
 * The volume directory itself is never created: when nothing is mounted
 * there, a write would land on the pod's own disk and vanish with it. Every
 * operation fails with {@link VolumeMissingError} instead, which is not a
 * missing object, so nothing mistakes an unmounted pod for deleted files.
 */
export class FilesystemBlobProvider extends BlobProvider {
  readonly type = "filesystem";
  private readonly root: string;

  constructor(params: {
    organizationId: string;
    config: FilesystemBlobProviderConfig;
  }) {
    const { organizationId, config: providerConfig } = params;
    super(
      providerConfig.scope === "organization"
        ? [organizationId, providerConfig.keyPrefix].filter(Boolean).join("/")
        : providerConfig.keyPrefix,
    );
    this.root = path.resolve(config.blobProviders.filesystemVolume);
  }

  isObjectMissing(error: unknown): boolean {
    // A path that leaves the root, through the key or a symlink, names nothing
    // this provider holds.
    if (error instanceof OutsideRootError) return true;
    const code = (error as NodeJS.ErrnoException | null)?.code;
    // ELOOP: the final component is a symlink, which is never an object.
    return code === "ENOENT" || code === "ELOOP";
  }

  describeError(error: unknown): string {
    if (error instanceof VolumeMissingError) {
      return `No volume is mounted at "${this.root}" on this pod. Mount the volume at that path in every web and worker pod.`;
    }
    const e = error as NodeJS.ErrnoException;
    switch (e?.code) {
      case "EACCES":
      case "EPERM":
      case "EROFS":
        return `${e.code}: the Archestra process can't write to "${this.root}". Check the volume's permissions and that it is not mounted read-only.`;
      case "ENOSPC":
        return `ENOSPC: the volume at "${this.root}" is full.`;
    }
    return error instanceof Error ? error.message : String(error);
  }

  protected isAlreadyExists(error: unknown): boolean {
    return (error as NodeJS.ErrnoException | null)?.code === "EEXIST";
  }

  protected async putObject(params: {
    key: string;
    body: Buffer | string;
    contentType: string;
    ifAbsent: boolean;
  }): Promise<void> {
    const finalPath = this.pathOf(params.key);
    const dir = path.dirname(finalPath);
    await this.requireVolume();
    // Check before creating folders, so none is made behind a symlink that
    // leads out of the volume, and again once they exist.
    await this.assertRealWithinRoot(dir);
    await fs.mkdir(dir, { recursive: true });
    await this.assertRealWithinRoot(dir);

    // Write fully to a temp file, then publish atomically: `link` fails with
    // EEXIST if the name is taken (exclusive create), `rename` swaps the
    // destination in place (overwrite).
    const tmpPath = `${finalPath}.${randomUUID()}.tmp`;
    try {
      const handle = await fs.open(tmpPath, "wx");
      try {
        await handle.writeFile(params.body);
        await handle.sync();
      } finally {
        await handle.close();
      }
      if (!params.ifAbsent) {
        await fs.rename(tmpPath, finalPath);
        return;
      }
      await fs.link(tmpPath, finalPath);
    } catch (error) {
      // Best effort: the temp file may not exist if `open` itself failed.
      await fs.unlink(tmpPath).catch(() => {});
      throw error;
    }
    await fs.unlink(tmpPath);
  }

  protected async getObject(key: string): Promise<Buffer> {
    const full = this.pathOf(key);
    await this.requireVolume();
    await this.assertRealWithinRoot(path.dirname(full));
    const handle = await fs.open(
      full,
      fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW,
    );
    try {
      return await handle.readFile();
    } finally {
      await handle.close();
    }
  }

  protected async deleteObject(key: string): Promise<void> {
    const full = this.pathOf(key);
    const dir = path.dirname(full);
    await this.requireVolume();
    await this.assertRealWithinRoot(dir);
    await fs.unlink(full);
    // Drop the folder once its last object is gone; a folder that still has
    // files (ENOTEMPTY) or is the root itself stays.
    if (dir !== this.root) {
      await fs.rmdir(dir).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOTEMPTY" && error.code !== "ENOENT") throw error;
      });
    }
  }

  protected async listObjects(prefix: string): Promise<BlobObject[]> {
    const folder = trimTrailingSlashes(prefix);
    const dir = this.pathOf(folder);
    await this.requireVolume();
    try {
      await this.assertRealWithinRoot(dir);
    } catch (error) {
      // A symlinked folder leading out of the root holds no objects.
      if (error instanceof OutsideRootError) return [];
      throw error;
    }
    let entries: Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    // Regular files only: subdirectories are other folders, symlinks are never
    // objects, and a `.tmp` file is a write still in flight.
    const names = entries
      .filter((entry) => entry.isFile() && !TEMP_FILE.test(entry.name))
      .map((entry) => entry.name);
    const stats = await Promise.all(
      names.map((name) => fs.lstat(path.join(dir, name))),
    );
    return names.map((name, i) => ({
      key: `${folder}/${name}`,
      size: stats[i].size,
      modifiedAt: stats[i].mtime,
    }));
  }

  protected locationOf(key: string): string {
    return `file://${this.pathOf(key)}`;
  }

  // === internal ===

  /**
   * The absolute path of a key. Every segment must be a plain name, so a key
   * never leaves its provider's folder, and the result stays inside the root.
   */
  private pathOf(key: string): string {
    if (!key || key.includes("\0")) {
      throw new Error("A filesystem object key cannot be empty or contain NUL");
    }
    if (key.split("/").some((part) => !part || part === "." || part === "..")) {
      throw new OutsideRootError(
        `Object key "${key}" has an empty, . or .. segment`,
      );
    }
    const full = path.resolve(this.root, key);
    if (!full.startsWith(this.root + path.sep)) {
      throw new OutsideRootError(`Object key "${key}" escapes the root`);
    }
    return full;
  }

  /**
   * Resolve symlinks in `target` and confirm it is still inside the real
   * root, so a symlinked folder can't lead out of the volume. When `target`
   * does not exist yet, its nearest existing parent is checked instead.
   */
  private async assertRealWithinRoot(target: string): Promise<void> {
    const realRoot = await fs.realpath(this.root);
    let existing = target;
    let real: string;
    for (;;) {
      try {
        real = await fs.realpath(existing);
        break;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "ENOENT" || existing === this.root) throw error;
        existing = path.dirname(existing);
      }
    }
    if (real !== realRoot && !real.startsWith(realRoot + path.sep)) {
      throw new OutsideRootError(`"${target}" resolves outside the root`);
    }
  }

  /** Fail with {@link VolumeMissingError} unless the volume directory exists. */
  private async requireVolume(): Promise<void> {
    let stat: Awaited<ReturnType<typeof fs.stat>>;
    try {
      stat = await fs.stat(this.root);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new VolumeMissingError(this.root);
      }
      throw error;
    }
    if (!stat.isDirectory()) throw new VolumeMissingError(this.root);
  }
}

// === internal ===

/** Nothing is mounted at the volume's path on this pod. */
class VolumeMissingError extends Error {
  constructor(root: string) {
    super(`No volume is mounted at "${root}"`);
  }
}

/** A key or a symlink led outside the provider's root. */
class OutsideRootError extends Error {}

const TEMP_FILE = /\.[0-9a-f-]{36}\.tmp$/;
