import { createHash } from "node:crypto";
import type { ConnectManifest } from "@archestra/shared/connect";
import { LRUCacheManager } from "@/in-memory-lru-cache";
import logger from "@/logging";
import {
  renderBrandIconFile,
  storedPictureBytes,
} from "@/services/archestra-cli/brand-icon-file";
import type { Organization } from "@/types";

/**
 * The brand icon of this deployment for the `archestra` program: the icon
 * logo of the organization, else its favicon, as an `.ico` file that the tray
 * icon shows in place of the program's own. The icon logo for dark mode is
 * the file for a dark surface. A file is made once for each stored picture
 * and kept in memory.
 */
class BrandIconService {
  /** The file of each stored picture, by the picture's hash; null: not readable. */
  private readonly files = new LRUCacheManager<Promise<BrandIconFile | null>>({
    maxSize: 8,
    // A stored picture never changes under its hash.
    defaultTtl: 0,
  });

  /** What the manifest says about the icon; null: this deployment has none. */
  async describe(
    organization: BrandPictures | null,
  ): Promise<ConnectManifest["icon"]> {
    const light = await this.light(organization);
    if (!light) return null;
    const dark = await this.dark(organization);
    return { sha256: light.sha256, darkSha256: dark?.sha256 ?? null };
  }

  /**
   * The file for a light or a dark surface. With no picture for a dark
   * surface, that one is the light file. Null: this deployment has none.
   */
  async file(
    organization: BrandPictures | null,
    theme: "light" | "dark",
  ): Promise<BrandIconFile | null> {
    const light = await this.light(organization);
    if (!light || theme === "light") return light;
    return (await this.dark(organization)) ?? light;
  }

  /** The icon logo; a deployment with none, or one that cannot be read, has its favicon. */
  private async light(
    organization: BrandPictures | null,
  ): Promise<BrandIconFile | null> {
    return (
      (await this.made(organization?.iconLogo, "iconLogo")) ??
      (await this.made(organization?.favicon, "favicon"))
    );
  }

  private dark(organization: BrandPictures | null) {
    return this.made(organization?.iconLogoDark, "iconLogoDark");
  }

  private made(
    stored: string | null | undefined,
    field: keyof BrandPictures,
  ): Promise<BrandIconFile | null> {
    if (!stored) return Promise.resolve(null);
    const key = createHash("sha256").update(stored).digest("hex");
    const kept = this.files.get(key);
    if (kept) return kept;
    const made = renderBrandIconFile(storedPictureBytes(stored)).then(
      (file) => ({
        file,
        sha256: createHash("sha256").update(file).digest("hex"),
      }),
      (error) => {
        logger.warn(
          { err: error, field },
          "archestra-cli: a picture of the organization cannot be made into the brand icon",
        );
        return null;
      },
    );
    this.files.set(key, made);
    return made;
  }
}

export const brandIconService = new BrandIconService();

// === Internal helpers

/** The pictures of an organization that its brand icon is made from. */
type BrandPictures = Pick<
  Organization,
  "iconLogo" | "iconLogoDark" | "favicon"
>;

/** The brand icon as the program fetches it: the `.ico` file and its SHA-256. */
type BrandIconFile = { file: Buffer; sha256: string };
