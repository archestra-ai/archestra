import type { Plugin } from "vite";

/**
 * `virtual:service-icons`: the brand icons the logo picker offers, as a module
 * of its own.
 *
 * The picker needs every icon of the `simple-icons` package (a few thousand,
 * about 5 MB), while the rest of the app imports a handful by name. Importing
 * the package whole from app code would put all of it in whichever chunk
 * holds those few, which is the entry chunk. This module is a separate copy
 * of the set's data, so it becomes a chunk that is downloaded only when a
 * picker opens.
 */
export function serviceIcons(): Plugin {
  return {
    name: "archestra-service-icons",
    resolveId(id) {
      return id === MODULE_ID ? RESOLVED_ID : undefined;
    },
    async load(id) {
      if (id !== RESOLVED_ID) return undefined;
      const all = (await import("simple-icons")) as Record<string, unknown>;
      const icons: Record<string, ServiceIconData> = {};
      for (const value of Object.values(all)) {
        if (!isIcon(value)) continue;
        icons[value.slug] = {
          title: value.title,
          slug: value.slug,
          hex: value.hex,
          path: value.path,
        };
      }
      return `export default ${JSON.stringify(icons)};`;
    },
  };
}

// === Internal helpers

const MODULE_ID = "virtual:service-icons";
const RESOLVED_ID = `\0${MODULE_ID}`;

interface ServiceIconData {
  title: string;
  slug: string;
  hex: string;
  path: string;
}

function isIcon(value: unknown): value is ServiceIconData {
  return (
    typeof value === "object" &&
    value !== null &&
    "path" in value &&
    "slug" in value
  );
}
