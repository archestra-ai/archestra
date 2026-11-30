import { DEFAULT_INTERNAL_API_BASE_URL } from "@archestra/shared/consts";
import type { PostHogConfig } from "posthog-js";
import { readDocumentBoot } from "@/lib/document-boot";
import {
  REPLAY_BLOCK_SELECTOR,
  sanitizeReplaySnapshots,
  stripTelemetryUrlContent,
} from "@/lib/telemetry-privacy";

const environment: "development" | "production" =
  (process.env.NODE_ENV?.toLowerCase() as "development" | "production") ??
  "development";

export const DEFAULT_BACKEND_URL = DEFAULT_INTERNAL_API_BASE_URL;

/**
 * The backend's address inside the deployment's network, for showing to
 * users who connect in-cluster agents. The browser itself calls the API on
 * its own origin.
 */
export const getBackendBaseUrl = (): string =>
  readDocumentBoot().env.internalApiBaseUrl || DEFAULT_BACKEND_URL;

/**
 * Get the internal proxy URL for in-cluster communication.
 * This is the URL that agents inside the cluster should use to connect to Archestra.
 * Uses getBackendBaseUrl() which reads from ARCHESTRA_INTERNAL_API_BASE_URL.
 */
export const getInternalProxyUrl = (): string => {
  const proxyUrlSuffix = "/v1";
  const baseUrl = getBackendBaseUrl();

  if (baseUrl.endsWith(proxyUrlSuffix)) {
    return baseUrl;
  } else if (baseUrl.endsWith("/")) {
    return `${baseUrl.slice(0, -1)}${proxyUrlSuffix}`;
  }
  return `${baseUrl}${proxyUrlSuffix}`;
};

/**
 * Helper to append /v1 suffix to a base URL.
 */
const appendProxySuffix = (baseUrl: string): string => {
  const proxyUrlSuffix = "/v1";
  if (baseUrl.endsWith(proxyUrlSuffix)) {
    return baseUrl;
  } else if (baseUrl.endsWith("/")) {
    return `${baseUrl.slice(0, -1)}${proxyUrlSuffix}`;
  }
  return `${baseUrl}${proxyUrlSuffix}`;
};

/**
 * Get all configured external proxy URLs (with /v1 suffix).
 * Supports comma-separated list in ARCHESTRA_API_BASE_URL.
 * Returns array of URLs for UI display when multiple URLs are configured.
 */
export const getExternalProxyUrls = (): string[] => {
  const configured = getConfiguredExternalProxyUrls();
  if (configured.length === 0) {
    return [appendProxySuffix(window.location.origin)];
  }
  return configured;
};

/**
 * The external proxy URLs the deployment configures, without the page-origin
 * fallback.
 */
export const getConfiguredExternalProxyUrls = (): string[] =>
  (readDocumentBoot().env.apiBaseUrl ?? "")
    .split(",")
    .map((url) => url.trim())
    .filter((url) => url.length > 0)
    .map(appendProxySuffix);

/** The WebSocket endpoint, on the page's own origin. */
export const getWebSocketUrl = (): string => {
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${window.location.host}/ws`;
};

/**
 * Compute a short hash of a string using djb2 (synchronous, no crypto dependency).
 * Used to derive per-server sandbox subdomains from the server prefix.
 */
function hashPrefix(str: string): string {
  let hash = 5381;
  for (let i = 0; i < str.length; i++) {
    hash = ((hash << 5) + hash + str.charCodeAt(i)) >>> 0;
  }
  return hash.toString(36).padStart(8, "0");
}

/**
 * Swap localhost ↔ 127.0.0.1 in a URL for cross-origin sandbox isolation.
 * Both resolve to loopback but are different origins — enables allow-same-origin
 * without DNS/TLS setup (from MCP Inspector).
 */
function swapLocalhostOrigin(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.hostname === "localhost") {
      parsed.hostname = "127.0.0.1";
      return parsed.origin;
    }
    if (parsed.hostname === "127.0.0.1") {
      parsed.hostname = "localhost";
      return parsed.origin;
    }
  } catch {
    // Invalid URL
  }
  return null;
}

/**
 * Get the MCP sandbox proxy base URL.
 *
 * Three modes:
 * 1. Domain mode (mcpSandboxDomain set): per-server subdomain → real cross-origin
 * 2. Dev mode (localhost): localhost ↔ 127.0.0.1 swap → real cross-origin (Inspector pattern)
 * 3. Fallback (production, no domain): same origin → opaque origin via sandbox attr
 */
export const getMcpSandboxBaseUrl = (
  mcpSandboxDomain?: string | null,
  serverPrefix?: string,
): { baseUrl: string; hasCrossOrigin: boolean } => {
  // Mode 1: Dedicated subdomain
  if (mcpSandboxDomain && serverPrefix) {
    const hash = hashPrefix(serverPrefix);
    return {
      baseUrl: `${window.location.protocol}//${hash}.${mcpSandboxDomain}`,
      hasCrossOrigin: true,
    };
  }

  // Mode 2: localhost ↔ 127.0.0.1 swap (dev/quickstart, zero-config cross-origin).
  // Swap the page's OWN origin, not the backend's internal URL, so the sandbox
  // stays on the port the browser actually reached us on, which is the only
  // one a tunnel forwards (e.g. ssh -L 13000:localhost:3000 → browse
  // localhost:13000).
  const browserHost = window.location.hostname;
  if (browserHost === "localhost" || browserHost === "127.0.0.1") {
    const swapped = swapLocalhostOrigin(window.location.origin);
    if (swapped) {
      return { baseUrl: swapped, hasCrossOrigin: true };
    }
  }

  // Mode 3: Production without sandbox domain — the page's own origin, whose
  // server answers /_sandbox/. Same origin → opaque origin via sandbox attr
  // (no allow-same-origin).
  return { baseUrl: window.location.origin, hasCrossOrigin: false };
};

/**
 * Configuration of the frontend application. Deployment settings come from
 * the document the backend served (see `readDocumentBoot`), so one build runs
 * in every deployment.
 */
export default {
  api: {
    /**
     * All configured external proxy URLs for displaying connection options.
     * Returns array of URLs when multiple URLs are configured via comma-separated list.
     */
    get externalProxyUrls() {
      return getExternalProxyUrls();
    },
    /**
     * Internal URL for in-cluster communication.
     */
    get internalProxyUrl() {
      return getInternalProxyUrl();
    },
    /**
     * Base URL for frontend requests: empty, so requests are relative to the
     * page's origin, whose server answers the API.
     */
    baseUrl: "",
  },
  websocket: {
    /**
     * WebSocket URL for real-time communication
     */
    get url() {
      return getWebSocketUrl();
    },
  },
  debug: process.env.NODE_ENV !== "production",
  environment,
  posthog: {
    config: {
      person_profiles: "identified_only",
      // Errors go to Sentry only. Set explicitly: when unset, the PostHog
      // project's remote setting can turn exception autocapture on.
      capture_exceptions: false,
      // Keep interaction analytics without collecting page content.
      autocapture: false,
      enable_recording_console_log: false,
      before_send: (event) => {
        if (!event) return event;
        if (
          event.event === "$snapshot" &&
          !sanitizeReplaySnapshots(event.properties.$snapshot_data)
        ) {
          return null;
        }
        for (const properties of [
          event.properties,
          event.properties.$set,
          event.properties.$set_once,
        ]) {
          if (!properties || typeof properties !== "object") continue;
          for (const key of [
            "$current_url",
            "$referrer",
            "$initial_current_url",
            "$initial_referrer",
          ]) {
            const value = properties[key];
            if (typeof value === "string") {
              properties[key] = stripTelemetryUrlContent(value);
            }
          }
        }
        return event;
      },
      session_recording: {
        // Sanitize raw events in before_send; transport compression still applies.
        compress_events: false,
        maskAllInputs: true,
        maskTextSelector: "*",
        blockSelector: REPLAY_BLOCK_SELECTOR,
        captureCanvas: { recordCanvas: false },
        recordHeaders: false,
        recordBody: false,
        // This callback also masks replay page URLs and navigation metadata.
        maskCapturedNetworkRequestFn: (data) => ({
          ...data,
          name: stripTelemetryUrlContent(data.name),
        }),
      },
    } satisfies Partial<PostHogConfig>,
  },
  /**
   * Mark enterprise license status to hide Archestra-specific branding and UI sections when enabled.
   */
  enterpriseFeatures: {
    get core() {
      return readDocumentBoot().env.enterpriseLicenseActivated;
    },
    get fullWhiteLabeling() {
      return readDocumentBoot().env.fullWhiteLabeling;
    },
  },
  sentry: {
    /** The deployment's own Sentry project, when it set one. */
    get dsnOverride() {
      return readDocumentBoot().env.sentryFrontendDsn;
    },
    get environmentOverride() {
      return readDocumentBoot().env.sentryEnvironment;
    },
  },
};
