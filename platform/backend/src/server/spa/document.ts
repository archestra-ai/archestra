import { createHash } from "node:crypto";
import {
  DEFAULT_THEME_ID,
  getThemeItemById,
  type OrganizationTheme,
  OrganizationThemeSchema,
} from "@archestra/shared";
import {
  DOCUMENT_BOOT_GLOBAL,
  DOCUMENT_FAVICON_LINK_ID,
  DOCUMENT_HEAD_PLACEHOLDER,
  DOCUMENT_HTML_OPEN_TAG,
  type DocumentBoot,
} from "@archestra/shared/document-boot";

/** What a document's first paint needs from the appearance settings. */
export interface DocumentAppearance {
  /** The organization's favicon as a PNG data URI, or anything else for none. */
  favicon: string | null;
  theme: unknown;
}

export const DEFAULT_FAVICON_PATH = "/default-favicon.ico";
export const FAVICON_PATH = "/favicon.ico";
const PNG_DATA_URI_PREFIX = "data:image/png;base64,";

/**
 * The organization's favicon: its bytes and a version derived from them, so
 * its URL changes when the image does. Null when the organization has none
 * (or the stored value is not a PNG data URI): the default icon is used.
 */
export function parseFavicon(
  favicon: string | null,
): { bytes: Buffer; version: string; href: string } | null {
  if (!favicon?.startsWith(PNG_DATA_URI_PREFIX)) return null;
  const base64 = favicon.slice(PNG_DATA_URI_PREFIX.length);
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) return null;
  const version = createHash("sha256")
    .update(favicon)
    .digest("hex")
    .slice(0, 16);
  return {
    bytes: Buffer.from(base64, "base64"),
    version,
    href: `${FAVICON_PATH}?v=${version}`,
  };
}

/**
 * Whether an `index.html` has the root tag and head placeholder that
 * `renderDocument` fills, as the Archestra frontend's build and dev server
 * write it. Another site's page, or a hand-edited file, lacks them.
 */
export function isFillableTemplate(template: string): boolean {
  return (
    template.includes(DOCUMENT_HTML_OPEN_TAG) &&
    template.includes(DOCUMENT_HEAD_PLACEHOLDER)
  );
}

/**
 * Fills the built `index.html` for one request: the theme's class on the
 * root element, so the first paint is in the organization's theme; the
 * favicon; a preload of the theme's font; and the boot data the app starts
 * from. Everything written into the document is either generated here or
 * escaped (see `escapeAttribute`, `serializeForScript`).
 */
export function renderDocument(params: {
  template: string;
  appearance: DocumentAppearance;
  boot: DocumentBoot;
  /** URL of the built font file for a font family, when the build has one. */
  fontUrl: (family: string) => string | undefined;
  /** URLs of the built scripts and stylesheets the page runs. */
  preloads?: string[];
}): string {
  const { template, appearance, boot } = params;
  const parsedTheme = OrganizationThemeSchema.safeParse(appearance.theme);
  const theme: OrganizationTheme = parsedTheme.success
    ? parsedTheme.data
    : DEFAULT_THEME_ID;
  const favicon = parseFavicon(appearance.favicon);
  const fontFamily = primaryFontFamily(theme);
  const font = fontFamily ? params.fontUrl(fontFamily) : undefined;

  const head = [
    // The page's own code. Otherwise the browser learns of it only once the
    // app's entry has been fetched and run, and fetches it then. `crossorigin`
    // matches how the app asks for these files later; without it the browser
    // would not reuse what it preloaded.
    ...(params.preloads ?? []).map((url) =>
      url.endsWith(".css")
        ? `<link rel="preload" as="style" crossorigin href="${escapeAttribute(url)}">`
        : `<link rel="modulepreload" crossorigin href="${escapeAttribute(url)}">`,
    ),
    // Otherwise the browser finds the font only once the stylesheet applies.
    font &&
      `<link rel="preload" as="font" type="font/woff2" href="${escapeAttribute(font)}" crossorigin="anonymous">`,
    `<script>window[${JSON.stringify(DOCUMENT_BOOT_GLOBAL)}]=${serializeForScript(boot)}</script>`,
    favicon &&
      `<link rel="preload" as="image" href="${favicon.href}" fetchpriority="high">`,
    `<link id="${DOCUMENT_FAVICON_LINK_ID}" rel="icon" href="${favicon?.href ?? DEFAULT_FAVICON_PATH}" data-favicon-version="${favicon?.version ?? "default"}">`,
    favicon && `<script>${ACTIVATE_FAVICON_SCRIPT}</script>`,
  ]
    .filter(Boolean)
    .join("\n    ");

  if (!isFillableTemplate(template)) {
    throw new Error(
      "The frontend's index.html lacks the root tag or head placeholder the backend fills",
    );
  }
  return template
    .replace(DOCUMENT_HTML_OPEN_TAG, `<html lang="en" class="theme-${theme}">`)
    .replace(DOCUMENT_HEAD_PLACEHOLDER, () => head);
}

/**
 * JSON for an inline `<script>`: the characters that could end the script
 * element or start an HTML comment are written as Unicode escapes, which a
 * JSON string holds unchanged, as are the two line separators that are valid
 * JSON but end a JavaScript line in older engines.
 * @public — exported for testability
 */
export function serializeForScript(value: unknown): string {
  return JSON.stringify(value).replace(
    SCRIPT_UNSAFE_CHARACTERS,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

// === Internal helpers

const SCRIPT_UNSAFE_CHARACTERS = new RegExp(
  `[<>&${String.fromCharCode(0x2028, 0x2029)}]`,
  "g",
);

function escapeAttribute(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function primaryFontFamily(theme: OrganizationTheme): string | undefined {
  return getThemeItemById(theme)
    ?.cssVars.theme["font-sans"]?.split(",")[0]
    ?.trim()
    .replace(/^['"]|['"]$/g, "");
}

// A user agent can replay the favicon saved with an exact history URL while a
// new document is loading. Using only widely supported DOM, image, and canvas
// APIs, activate the current content-version during head parsing. Unsupported
// features simply leave the standards-based versioned link in place.
const ACTIVATE_FAVICON_SCRIPT = `(() => {
  const link = document.getElementById(${JSON.stringify(DOCUMENT_FAVICON_LINK_ID)});
  if (!link || link.tagName !== "LINK" || typeof Image === "undefined") return;
  const image = new Image();
  image.addEventListener("load", () => {
    const canvas = document.createElement("canvas");
    const size = 64;
    canvas.width = size;
    canvas.height = size;
    const context = canvas.getContext("2d");
    if (!context || !image.naturalWidth || !image.naturalHeight) return;
    const scale = Math.min(size / image.naturalWidth, size / image.naturalHeight);
    const width = image.naturalWidth * scale;
    const height = image.naturalHeight * scale;
    context.drawImage(image, (size - width) / 2, (size - height) / 2, width, height);
    try {
      link.href = canvas.toDataURL("image/png");
    } catch {
      // Keep the versioned link if this user agent cannot serialize the canvas.
    }
  }, { once: true });
  image.src = link.href;
})();`;
