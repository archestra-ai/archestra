import type { Plugin } from "vite";

/**
 * In every build, tags every HTML element written in a file that is
 * not part of the design kit with `data-old-ui`, so the "Not kit" marker
 * (`src/app/_parts/not-kit-marker.tsx`) can outline old components that are
 * plain markup, not only the shadcn ones. Kit files and the app shell stay
 * untagged. `/next` page files get a JSX runtime of their own instead
 * (`src/app/_parts/not-kit-jsx.ts`), which marks only what the page styles
 * itself. Unit tests never run it.
 */
export function notKitTags(): Plugin {
  return {
    name: "archestra-not-kit-tags",
    enforce: "post",
    transform(code, id) {
      if (process.env.VITEST) return null;
      const file = id.split("?")[0];
      if (!file.endsWith(".tsx") || !file.includes("/src/")) return null;
      if (KIT_FILES.some((pattern) => pattern.test(file))) return null;
      if (!/jsx(?:s|DEV)?\(/.test(code)) return null;
      if (PAGE_FILES.test(file)) {
        const marked = code.replace(
          /(["'])react\/jsx-(?:dev-)?runtime\1/g,
          JSON.stringify(PAGE_JSX_RUNTIME),
        );
        return marked === code ? null : { code: marked, map: null };
      }
      // `jsx("div", {`, `jsxs(...)` or `jsxDEV(...)`: an HTML element with
      // inline props.
      const tagged = code.replace(
        /(\b_?jsx(?:s|DEV)?\("[a-z][a-z0-9-]*",\s*\{)/g,
        '$1 "data-old-ui": "",',
      );
      // The tags go in on the lines they belong to, so the source map stays
      // right line for line (`map: null` keeps the previous one).
      return tagged === code ? null : { code: tagged, map: null };
    },
  };
}

/** Pages built from the kit: their markup lays it out. */
const PAGE_FILES = /\/src\/app\/next\//;

const PAGE_JSX_RUNTIME = "@/app/_parts/not-kit-jsx";

/** Files whose markup counts as the kit's. */
const KIT_FILES = [
  /\/src\/components\/kit\//,
  // The app shell: sidebar, layout, the marker itself.
  /\/src\/app\/_parts\//,
  /\/src\/app\/app-root\.tsx$/,
  // Used by kit components.
  /\/src\/components\/link\.tsx$/,
  // Icons and images pages hand to kit components, such as `TableRowSelect`.
  /\/src\/components\/image\.tsx$/,
  /\/src\/components\/mcp-catalog-icon\.tsx$/,
  /\/src\/components\/site-announcement-slot\.tsx$/,
];
