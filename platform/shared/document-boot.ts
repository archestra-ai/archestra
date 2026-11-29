import type { DocumentSeedEntry } from "./document-seed";
import type { GetBootstrapResponses } from "./hey-api/clients/api/types.gen";

/**
 * The contract between the backend, which serves the app's HTML document, and
 * the frontend that boots from it. The backend replaces
 * {@link DOCUMENT_HEAD_PLACEHOLDER} in the built `index.html` with the
 * document's head tags and a script that assigns {@link DocumentBoot} to
 * `window[DOCUMENT_BOOT_GLOBAL]`.
 */
export const DOCUMENT_BOOT_GLOBAL = "__ARCHESTRA_BOOT__";

/** The comment in `index.html` the backend replaces with the head tags. */
export const DOCUMENT_HEAD_PLACEHOLDER = "<!--archestra-document-head-->";

/**
 * The opening tag in `index.html` the backend replaces to add the theme's
 * class to the root element.
 */
export const DOCUMENT_HTML_OPEN_TAG = '<html lang="en">';

/** The id of the favicon `<link>` the backend writes and the app updates. */
export const DOCUMENT_FAVICON_LINK_ID = "app-favicon";

/** Deployment settings the browser needs before it can call the API. */
export interface DocumentPublicEnv {
  /** Comma-separated public API base URLs, as `ARCHESTRA_API_BASE_URL`. */
  apiBaseUrl?: string;
  /** The backend's in-cluster address, as `ARCHESTRA_INTERNAL_API_BASE_URL`. */
  internalApiBaseUrl?: string;
  sentryFrontendDsn?: string;
  sentryEnvironment?: string;
  enterpriseLicenseActivated: boolean;
  fullWhiteLabeling: boolean;
}

/**
 * The signed-in shell's first data: what the app waits on before it renders a
 * page. The session keeps only the fields the app reads; the token never
 * reaches the document.
 */
export interface DocumentShellSeed {
  session: { user: unknown; session: Record<string, unknown> };
  bootstrap: GetBootstrapResponses["200"];
  /**
   * True when `bootstrap.appearance.favicon` was left out because it equals
   * `bootstrap.organization.favicon`: the image is stored as text and can be
   * large, so the document carries it once. See `withSharedFavicon`.
   */
  faviconShared?: boolean;
  /**
   * What else the page's first screen shows (see `document-seed.ts`). A read
   * that failed, was refused or ran late is absent, and the app makes it.
   */
  seeds: DocumentSeedEntry[];
}

export interface DocumentBoot {
  env: DocumentPublicEnv;
  /**
   * Whether the request carried a session cookie. Presence only: the cookie
   * is not readable from scripts, and nothing is validated for this flag.
   */
  hasSessionCookie: boolean;
  /** Null for a visitor who is not signed in, or when the read failed. */
  shell: DocumentShellSeed | null;
}

/**
 * The seed as the app reads it: with the appearance's favicon put back where
 * the document carried it once (`faviconShared`).
 */
export function withSharedFavicon(seed: DocumentShellSeed): DocumentShellSeed {
  const { organization, appearance } = seed.bootstrap;
  if (!seed.faviconShared || !organization || !appearance) return seed;
  return {
    ...seed,
    bootstrap: {
      ...seed.bootstrap,
      appearance: { ...appearance, favicon: organization.favicon },
    },
  };
}

/**
 * The seed as the document carries it: the favicon once when the appearance
 * and the organization hold the same one. Undone by `withSharedFavicon`.
 */
export function shareFavicon(seed: DocumentShellSeed): DocumentShellSeed {
  const { organization, appearance } = seed.bootstrap;
  if (!appearance?.favicon || appearance.favicon !== organization?.favicon) {
    return seed;
  }
  return {
    ...seed,
    faviconShared: true,
    bootstrap: {
      ...seed.bootstrap,
      appearance: { ...appearance, favicon: null },
    },
  };
}
