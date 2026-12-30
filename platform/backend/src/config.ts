import { createHmac } from "node:crypto";
import { isIP } from "node:net";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  AGENT_CATALOG_IMAGE_REGISTRY,
  BM25_B_DEFAULT,
  BM25_B_MAX,
  BM25_B_MIN,
  BM25_K1_DEFAULT,
  BM25_K1_MAX,
  BM25_K1_MIN,
  DEFAULT_ADMIN_EMAIL,
  DEFAULT_ADMIN_EMAIL_ENV_VAR_NAME,
  DEFAULT_ADMIN_PASSWORD,
  DEFAULT_ADMIN_PASSWORD_ENV_VAR_NAME,
  DEFAULT_APP_NAME,
  DEFAULT_AUTH_COOKIE_PREFIX,
  DEFAULT_CHAT_ATTACHMENT_INLINE_BYTES,
  DEFAULT_CHAT_ATTACHMENT_STORAGE_BYTES,
  DEFAULT_CHILD_CHUNK_SIZE_TOKENS,
  DEFAULT_CHUNK_SIZE_TOKENS,
  DEFAULT_CONTEXT_EXPANSION_RADIUS,
  DEFAULT_SEARCH_RESULT_COUNT,
  DEFAULT_VAULT_TOKEN,
  getAgentCatalogImages,
  gibFromMiB,
  isValidK8sCpuQuantity,
  isValidK8sMemoryQuantity,
  type LogContentMode,
  MAX_CHUNK_SIZE_TOKENS,
  MAX_CONTEXT_EXPANSION_RADIUS,
  MAX_SEARCH_RESULT_COUNT,
  MCP_ORCHESTRATOR_DEFAULTS,
  MIN_CHILD_CHUNK_SIZE_TOKENS,
  MIN_CHUNK_SIZE_TOKENS,
  parsePublicHostSchemes,
  pinReleaseImage,
  providerSupportsChat,
  type ReleaseImageDigests,
  type SupportedProvider,
  SupportedProviders,
  FILESYSTEM_BLOB_PROVIDER_VOLUME,
} from "@archestra/shared";
import {
  isAnalyticsEnabled,
  resolveErrorReporting,
} from "@archestra/shared/error-reporting";
import { normalizeVersion } from "@archestra/shared/version";
import type { OTLPExporterNodeConfigBase } from "@opentelemetry/otlp-exporter-base";
import dotenv from "dotenv";
import { getAppVersion } from "@/app-version";
import logger from "@/logging";
import { parseLogContentMode as parseApplicationLogContentMode } from "@/logging/content-mode";
import { SKILL_MARKETPLACE_PREFIX } from "@/routes/route-paths";
import {
  type EmailProviderType,
  EmailProviderTypeSchema,
} from "@/types/email-provider-type";
import {
  type NodePlacement,
  NodePlacementSchema,
} from "@/types/node-placement";
import { isValidCidr } from "@/utils/network";
import {
  type PrivateDestinationAllowlist,
  parsePrivateDestinationAllowlist,
} from "@/utils/private-destination-allowlist";
import { DEFAULT_TOOL_RESULT_CONTEXT_BYTES } from "@/utils/tool-result-cap";

type ProcessType = "web" | "worker" | "all";
type FileStorageProviderType = "db" | "filesystem" | "s3";

/**
 * Resolved S3 byte-store config (validated only when provider === "s3").
 * @public — consumed by the S3 file-storage provider in a later task
 */
export type FileStorageS3Config = {
  bucket: string;
  region: string;
  endpoint: string | undefined;
  forcePathStyle: boolean;
  accessKeyId: string | undefined;
  secretAccessKey: string | undefined;
  keyPrefix: string;
};

/**
 * Load .env from platform root
 *
 * This is a bit of a hack for now to avoid having to have a duplicate .env file in the backend subdirectory
 */
const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Tests read .env.example, as CI does (it copies .env.example to .env): a
// developer's own settings, such as API keys, URLs or a kubeconfig, would
// make tests behave differently locally than in CI.
dotenv.config({
  path: path.resolve(
    __dirname,
    process.env.VITEST ? "../../.env.example" : "../../.env",
  ),
  quiet: true,
});

const environment = process.env.NODE_ENV?.toLowerCase() ?? "";
const isProduction = ["production", "prod"].includes(environment);
const isDevelopment = !isProduction;

const appVersion = getAppVersion();

/**
 * Developer-only convenience: when set (and NOT in production), the login screen
 * is skipped by minting a real session for the user with this email (see the
 * dev-auto-login Better Auth plugin). Hard-disabled in production so it can never
 * bypass authentication on a real deployment. The session is an ordinary one for
 * that user — RBAC is unchanged.
 */
const devAutoAuthenticateEmail = isProduction
  ? undefined
  : process.env.ARCHESTRA_AUTH_DEV_AUTO_AUTHENTICATE_EMAIL?.trim() || undefined;

// Settlement is no longer optional; an old deployment may still set the mode.
if (process.env.ARCHESTRA_LLM_PROXY_USAGE_ACCOUNTING_MODE !== undefined) {
  logger.warn(
    "[config] ARCHESTRA_LLM_PROXY_USAGE_ACCOUNTING_MODE is no longer used: every request is settled and charged to its budgets. Remove it from your configuration.",
  );
}

if (devAutoAuthenticateEmail) {
  logger.warn(
    { email: devAutoAuthenticateEmail },
    "[config] ARCHESTRA_AUTH_DEV_AUTO_AUTHENTICATE_EMAIL is set: the login screen is skipped by auto-minting a session for this user. Developer-only, ignored in production.",
  );
}

/**
 * Parse `ARCHESTRA_FRONTEND_URL` into the canonical frontend base URL.
 *
 * Trailing slashes are stripped: every consumer appends its own path
 * (`${frontendBaseUrl}/settings`), and the OAuth issuer identifier is this
 * exact string — RFC 8414 requires the metadata issuer to be byte-identical
 * to the URL clients resolved the well-known document from, and better-auth
 * derives the RFC 9207 `iss` authorization-response parameter from it with
 * any trailing slash stripped. A slashed value here would re-introduce the
 * issuer mismatch that makes strict clients abort authorization.
 * @public — exported for testability
 */
export function parseFrontendBaseUrl(rawValue: string | undefined): string {
  const trimmed = rawValue?.trim();
  return (trimmed || "http://localhost:3000").replace(/\/+$/, "");
}

const frontendBaseUrl = parseFrontendBaseUrl(
  process.env.ARCHESTRA_FRONTEND_URL,
);

/**
 * Parse `ARCHESTRA_AGENT_IDENTITY_SPIFFE_TRUST_DOMAIN`, the SPIFFE trust domain
 * agents' SPIFFE IDs live in (`spiffe://<trust domain>/agent/<id>`). Defaults
 * to the frontend's hostname. A trust domain is lowercase letters, digits,
 * dots, dashes and underscores (SPIFFE ID standard, section 2.1).
 * @public — exported for testability
 */
export function parseSpiffeTrustDomain(params: {
  rawValue: string | undefined;
  frontendBaseUrl: string;
}): string {
  const trustDomain =
    params.rawValue?.trim() || new URL(params.frontendBaseUrl).hostname;
  if (!/^[a-z0-9._-]+$/.test(trustDomain)) {
    throw new Error(
      `ARCHESTRA_AGENT_IDENTITY_SPIFFE_TRUST_DOMAIN must be a SPIFFE trust domain: lowercase letters, digits, dots, dashes and underscores (got "${trustDomain}")`,
    );
  }
  return trustDomain;
}

/** @public — validates an operator-provided webhook base URL. */
export function parseChatopsWebhookBaseUrl(rawValue: string | undefined) {
  const trimmed = rawValue?.trim();
  if (!trimmed) return undefined;
  const url = new URL(trimmed);
  if (
    !["https:", "http:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error(
      "ARCHESTRA_CHATOPS_WEBHOOK_BASE_URL must be an HTTP(S) base URL without credentials, query or fragment",
    );
  }
  return url.toString().replace(/\/+$/, "");
}

/**
 * Parse `ARCHESTRA_MCP_OAUTH_CLIENT_METADATA_URL`, a public URL at which this
 * instance's OAuth Client ID Metadata Document can be fetched. It becomes the
 * `client_id` Archestra presents to remote MCP authorization servers, so it
 * must be a valid client ID URL (draft-ietf-oauth-client-id-metadata-document,
 * section 3): HTTPS, a path, and no fragment, credentials or dot segments.
 * Plain HTTP is accepted on loopback hosts, for a local authorization server.
 *
 * The value is kept exactly as written: the authorization server compares the
 * document's `client_id` with the URL it fetched, byte for byte.
 * @public — exported for testability
 */
export function parseMcpOAuthClientMetadataUrl(
  rawValue: string | undefined,
): string | undefined {
  const trimmed = rawValue?.trim();
  if (!trimmed) return undefined;
  const fail = (reason: string): never => {
    throw new Error(
      `ARCHESTRA_MCP_OAUTH_CLIENT_METADATA_URL must be a public HTTPS URL of the client metadata document: ${reason} (got "${trimmed}")`,
    );
  };
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return fail("it is not a URL");
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    fail("it does not use https");
  }
  if (url.username || url.password) fail("it contains credentials");
  if (url.hash || trimmed.includes("#")) fail("it contains a fragment");
  if (url.pathname === "/") fail("it has no path");
  // The URL parser resolves dot segments, so look for them in the raw value.
  const rawPath = trimmed
    .replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i, "")
    .split(/[?#]/)[0];
  if (
    rawPath.split("/").some((segment) => segment === "." || segment === "..")
  ) {
    fail('its path contains a "." or ".." segment');
  }
  return trimmed;
}

/**
 * Parse `ARCHESTRA_MCP_OAUTH_CLIENT_NAME`, the `client_name` of this
 * instance's Client ID Metadata Document. Unset keeps the instance's brand.
 * @public — exported for testability
 */
export function parseMcpOAuthClientName(
  rawValue: string | undefined,
): string | undefined {
  return rawValue?.trim() || undefined;
}

const DEFAULT_POSTHOG_KEY = "phc_FFZO7LacnsvX2exKFWehLDAVaXLBfoBaJypdOuYoTk7";
const DEFAULT_POSTHOG_HOST = "https://eu.i.posthog.com";

/**
 * Archestra's Sentry project for backend errors. A DSN only allows sending
 * events to the project, so it is public by design.
 */
const DEFAULT_SENTRY_BACKEND_DSN =
  "https://33391b7f4919317c107830148766998a@o4509825927479296.ingest.de.sentry.io/4510381680689232";

/**
 * Determines OTLP authentication headers based on environment variables
 * Returns undefined if authentication is not properly configured
 * @public — exported for testability
 */
export const getOtlpAuthHeaders = (): Record<string, string> | undefined =>
  buildOtlpAuthHeaders("ARCHESTRA_OTEL_EXPORTER_OTLP_AUTH");

/**
 * OTLP authentication headers for the RUM (product-usage telemetry) export
 * pipeline — same contract as getOtlpAuthHeaders, separate credentials.
 * @public — exported for testability
 */
export const getRumOtlpAuthHeaders = (): Record<string, string> | undefined =>
  buildOtlpAuthHeaders("ARCHESTRA_RUM_EXPORTER_OTLP_AUTH");

/**
 * The audit log's own OTLP log exporter, or null when
 * ARCHESTRA_AUDIT_LOG_OTEL_ENDPOINT is unset and audit records share the
 * backend's log pipeline. A dedicated collector gets only its own credentials:
 * the shared OTLP credentials belong to a different destination.
 * @public — exported for testability
 */
export const getAuditLogOtelExporter = (
  envValue: string | undefined = process.env.ARCHESTRA_AUDIT_LOG_OTEL_ENDPOINT,
): Pick<OTLPExporterNodeConfigBase, "url" | "headers"> | null => {
  const endpoint = envValue?.trim();
  if (!endpoint) return null;
  return {
    url: getOtelExporterOtlpLogEndpoint(endpoint),
    headers: buildOtlpAuthHeaders("ARCHESTRA_AUDIT_LOG_OTEL_AUTH"),
  };
};

const buildOtlpAuthHeaders = (
  envPrefix: string,
): Record<string, string> | undefined => {
  const username = process.env[`${envPrefix}_USERNAME`]?.trim();
  const password = process.env[`${envPrefix}_PASSWORD`]?.trim();
  const bearer = process.env[`${envPrefix}_BEARER`]?.trim();

  // Bearer token takes precedence
  if (bearer) {
    return {
      Authorization: `Bearer ${bearer}`,
    };
  }

  // Basic auth requires both username and password
  if (username || password) {
    if (!username || !password) {
      logger.warn(
        `OTEL authentication misconfigured: both ${envPrefix}_USERNAME and ${envPrefix}_PASSWORD must be provided for basic auth`,
      );
      return undefined;
    }

    const credentials = Buffer.from(`${username}:${password}`).toString(
      "base64",
    );
    return {
      Authorization: `Basic ${credentials}`,
    };
  }

  // No authentication configured
  return undefined;
};

/**
 * Get database URL (prefer ARCHESTRA_DATABASE_URL, fallback to DATABASE_URL)
 * @public — exported for testability
 */
export const getDatabaseUrl = (): string => {
  const databaseUrl =
    process.env.ARCHESTRA_DATABASE_URL || process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error(
      "Database URL is not set. Please set ARCHESTRA_DATABASE_URL or DATABASE_URL",
    );
  }
  return databaseUrl;
};

/** The port the server listens on when ARCHESTRA_PORT is not set. */
const DEFAULT_LISTEN_PORT = 3000;

/**
 * The ports the server listens on.
 *
 * `port` answers the web app and the API: 3000, or ARCHESTRA_PORT.
 *
 * `deprecatedPorts` are further ports the same server answers on, so that a
 * deployment set up when the API had a port of its own keeps working: the
 * port named by ARCHESTRA_DEPRECATED_API_PORT (the container image sets
 * 9000, the API's former port), and the port in
 * ARCHESTRA_INTERNAL_API_BASE_URL, which used to decide the API's port. See
 * `server/deprecated-port.ts`.
 * @public — exported for testability
 */
export function parseListenPorts(env: {
  port: string | undefined;
  deprecatedApiPort: string | undefined;
  internalApiBaseUrl: string | undefined;
}): { port: number; deprecatedPorts: number[] } {
  const port = parsePort("ARCHESTRA_PORT", env.port) ?? DEFAULT_LISTEN_PORT;
  const candidates = [
    parsePort("ARCHESTRA_DEPRECATED_API_PORT", env.deprecatedApiPort),
    portOfUrl(env.internalApiBaseUrl),
  ];
  const deprecatedPorts = [
    ...new Set(
      candidates.filter(
        (candidate): candidate is number =>
          candidate !== undefined && candidate !== port,
      ),
    ),
  ];
  return { port, deprecatedPorts };
}

/**
 * The prefix of the auth cookie names (`<prefix>.session_token` etc.).
 *
 * Browsers scope a cookie to its host and ignore the port. Two servers on one
 * host that use the same cookie names therefore end each other's sessions:
 * a sign-in to one replaces the cookie of the other.
 *
 * ARCHESTRA_AUTH_COOKIE_PREFIX always wins. Without it, a development run
 * that listens on a port other than the default one gets a prefix with its
 * port, so that local stacks side by side never share a cookie name. A
 * production run keeps the default prefix on every port: a new name would
 * sign every person out once at the upgrade.
 * @public — exported for testability
 */
export function resolveAuthCookiePrefix(params: {
  configured: string | undefined;
  port: number;
  production: boolean;
}): string {
  const configured = params.configured?.trim();
  if (configured) return configured;
  if (params.production || params.port === DEFAULT_LISTEN_PORT) {
    return DEFAULT_AUTH_COOKIE_PREFIX;
  }
  return `${DEFAULT_AUTH_COOKIE_PREFIX}_${params.port}`;
}

function parsePort(name: string, rawValue: string | undefined) {
  const trimmed = rawValue?.trim();
  if (!trimmed) return undefined;
  const port = Number(trimmed);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${name} must be a port number, got "${rawValue}"`);
  }
  return port;
}

function portOfUrl(rawValue: string | undefined): number | undefined {
  if (!rawValue?.trim()) return undefined;
  try {
    const { port } = new URL(rawValue);
    return port ? Number.parseInt(port, 10) : undefined;
  } catch {
    return undefined;
  }
}

const listenPorts = parseListenPorts({
  port: process.env.ARCHESTRA_PORT,
  deprecatedApiPort: process.env.ARCHESTRA_DEPRECATED_API_PORT,
  internalApiBaseUrl: process.env.ARCHESTRA_INTERNAL_API_BASE_URL,
});

/**
 * Networking & Origin Validation Strategy
 * ========================================
 *
 * Unconfigured (dev, quickstart, any deployment without the variables below):
 *   - Only the request's own origin is allowed, so the app works on whatever
 *     hostname it is reached by (LAN IP, phone, tunnel) while foreign sites
 *     cannot make credentialed requests. See resolveAllowedOrigins.
 *
 * Configured:
 *   - Origin checks are enforced against:
 *       ARCHESTRA_FRONTEND_URL              — primary frontend origin
 *       ARCHESTRA_AUTH_ADDITIONAL_TRUSTED_ORIGINS — comma-separated extra origins
 *   - Only the configured origins will be allowed.
 */

/**
 * Collect all explicitly configured origins from environment variables.
 */
const getConfiguredOrigins = (): string[] => {
  const origins: string[] = [];

  const frontendUrl = process.env.ARCHESTRA_FRONTEND_URL?.trim();
  if (frontendUrl) {
    origins.push(frontendUrl);
  }

  const ngrokDomain = process.env.ARCHESTRA_NGROK_DOMAIN?.trim();
  if (ngrokDomain) {
    origins.push(ngrokDomain);
  }

  const additional =
    process.env.ARCHESTRA_AUTH_ADDITIONAL_TRUSTED_ORIGINS?.trim();
  if (additional) {
    origins.push(
      ...additional
        .split(",")
        .map((o) => o.trim())
        .filter((o) => o.length > 0),
    );
  }

  return origins;
};

/**
 * For each origin containing "localhost", add the equivalent "127.0.0.1" origin (and vice versa).
 */
const addLoopbackEquivalents = (origins: string[]): string[] => {
  const result = new Set(origins);
  for (const origin of origins) {
    if (origin.includes("localhost")) {
      result.add(origin.replace("localhost", "127.0.0.1"));
    } else if (origin.includes("127.0.0.1")) {
      result.add(origin.replace("127.0.0.1", "localhost"));
    }
  }
  return [...result];
};

/**
 * Base URL for the `ollama-native` transport.
 *
 * Same Ollama server as the OpenAI-compatible provider, different endpoint: the
 * native API is rooted at `/`, not `/v1`. So the native URL defaults from
 * `ARCHESTRA_OLLAMA_BASE_URL` with any trailing slashes and `/v1` suffix
 * stripped, letting a deployment configure one variable and get both providers.
 *
 * @public — exported for testability
 */
export function deriveOllamaNativeBaseUrl(params: {
  nativeBaseUrl: string | undefined;
  ollamaBaseUrl: string | undefined;
}): string {
  return stripOllamaV1Suffix(
    params.nativeBaseUrl ?? params.ollamaBaseUrl ?? "http://localhost:11434",
  );
}

/**
 * Strip a trailing `/v1` (and any trailing slashes) so an OpenAI-compatible
 * Ollama URL becomes the native root. Shared with the model fetcher, which
 * normalizes the same way.
 *
 * @public — exported for testability
 */
export function stripOllamaV1Suffix(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, "").replace(/\/v1$/, "");
}

/**
 * Explicitly configured origins for CORS and better-auth, with loopback
 * equivalents. Empty when none are configured; see resolveAllowedOrigins.
 * @public — exported for testability
 */
export const getCorsOrigins = (): string[] =>
  addLoopbackEquivalents(getConfiguredOrigins());

/**
 * @public — exported for testability
 */
export const getTrustedOrigins = (): string[] =>
  addLoopbackEquivalents(getConfiguredOrigins());

/**
 * Origins allowed for one request: the configured ones, or — when none are
 * configured — only the origin the request was addressed to. The frontend
 * proxy sets X-Forwarded-Host to the browser-facing host; a cross-origin page
 * cannot set it without a preflight, which this same policy rejects.
 */
export const resolveAllowedOrigins = (params: {
  configuredOrigins: string[];
  forwardedHost: string | null | undefined;
  host: string | null | undefined;
}): string[] => {
  if (params.configuredOrigins.length > 0) {
    return params.configuredOrigins;
  }
  const requestHost =
    params.forwardedHost?.split(",")[0]?.trim() || params.host?.trim();
  if (!requestHost) {
    return [];
  }
  return addLoopbackEquivalents([
    `http://${requestHost}`,
    `https://${requestHost}`,
  ]);
};

/**
 * Parse incoming email provider from environment variable
 */
const parseIncomingEmailProvider = (): EmailProviderType | undefined => {
  const provider =
    process.env.ARCHESTRA_AGENTS_INCOMING_EMAIL_PROVIDER?.toLowerCase();
  const result = EmailProviderTypeSchema.safeParse(provider);
  return result.success ? result.data : undefined;
};

/**
 * Parse body limit from environment variable.
 * Supports numeric bytes (e.g., "52428800") or human-readable format (e.g., "50MB", "100KB").
 * @public — exported for testability
 */
export const parseBodyLimit = (
  envValue: string | undefined,
  defaultValue: number,
): number => {
  if (!envValue) {
    return defaultValue;
  }

  const trimmed = envValue.trim();

  // Try parsing human-readable format first (e.g., "50MB", "100KB")
  // This must come first because parseInt("50MB") would return 50
  const match = trimmed.match(/^(\d+)(KB|MB|GB)$/i);
  if (match) {
    const value = Number.parseInt(match[1], 10);
    const unit = match[2].toUpperCase();
    switch (unit) {
      case "KB":
        return value * 1024;
      case "MB":
        return value * 1024 * 1024;
      case "GB":
        return value * 1024 * 1024 * 1024;
    }
  }

  // Try parsing as plain number (bytes) - must be all digits
  if (/^\d+$/.test(trimmed)) {
    return Number.parseInt(trimmed, 10);
  }

  return defaultValue;
};

/**
 * Parse the idle keep-alive timeout (ms) an HTTP server holds a connection open
 * for after finishing a response.
 *
 * This is a "must be longer than whatever proxies you" setting, not a tuning
 * knob: when a reverse proxy or cloud load balancer pools connections to the
 * origin, and the origin closes an idle one first, the proxy can dispatch a
 * request onto a socket that is being torn down at that instant. That race
 * surfaces to the end client as an intermittent dropped connection or 502 on a
 * request that would otherwise have succeeded — rare enough to look like a flaky
 * network, frequent enough to interrupt long agent sessions.
 *
 * Only a positive integer is honoured. Zero cannot express "never close" here
 * (Fastify coerces a falsy `keepAliveTimeout` back to its own default), so any
 * non-positive or
 * unparsable value falls back to the default rather than silently producing a
 * different timeout than the operator asked for.
 *
 * Digits only, rather than parseInt, and it matters more here than it does for
 * `parseOutputTokenCeiling`: parseInt stops at the first non-digit, so a
 * plausible typo — "620_000", "620s", "1.5" — would yield a sub-second
 * keep-alive rather than the default. That is not a mildly wrong value; it is two orders of
 * magnitude below Node's own 5s default, so a typo would make the very failure
 * this setting exists to prevent dramatically worse, silently. Invalid input is
 * logged rather than swallowed, because the symptom (an occasional dropped
 * request) gives an operator nothing to trace back to the typo.
 *
 * @public — exported for testability
 */
export const parseKeepAliveTimeoutMs = (
  envValue: string | undefined,
  defaultValue: number,
): number => {
  const value = envValue?.trim();
  if (!value) {
    return defaultValue;
  }

  // Digits only, like `parseBodyLimit`'s plain-number path. Number() alone
  // would still admit two hazards it reads as valid integers: "0x1" parses to
  // a 1ms keep-alive — the very sub-second window this guard exists to reject —
  // and "1e6" parses to 1000000 while the container entrypoint, which screens
  // on the same digits-only rule, rejects it and exports the default. Accepting
  // a form the entrypoint refuses reintroduces the split between the two
  // servers that normalizing there was meant to close.
  if (!/^\d+$/.test(value)) {
    logger.warn(
      `Invalid ARCHESTRA_HTTP_KEEP_ALIVE_TIMEOUT_MS value "${value}", using default ${defaultValue}ms`,
    );
    return defaultValue;
  }

  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    logger.warn(
      `Invalid ARCHESTRA_HTTP_KEEP_ALIVE_TIMEOUT_MS value "${value}", using default ${defaultValue}ms`,
    );
    return defaultValue;
  }

  return parsed;
};

// 70MB body limit: accommodates the 50MB user-facing file cap with
// headroom for base64 encoding overhead (~33%) on chat attachment uploads.
const DEFAULT_BODY_LIMIT = 70 * 1024 * 1024;

/**
 * Idle keep-alive window for the HTTP server, on every port it listens on.
 *
 * Node's own default is 5s and Fastify's is 72s — both below the keep-alive
 * timeout used by common load balancers, which is what makes the reuse race
 * described on {@link parseKeepAliveTimeoutMs} reachable. The Google Cloud
 * external Application Load Balancer is the strictest of the usual suspects: it
 * holds backend connections for a fixed 600s and does not let you lower that, so
 * the origin has to outlast it. 620s clears 600s with enough margin to absorb
 * scheduling jitter, and comfortably clears the shorter windows used by AWS ALB
 * (60s) and nginx (75s).
 */
const DEFAULT_KEEP_ALIVE_TIMEOUT_MS = 620_000;

/**
 * Longest the LLM proxy lets an already-committed `text/event-stream`
 * response go without a byte before it writes an SSE comment. The proxy
 * withholds client tool-call events until the turn ends and tool-invocation
 * policy has run, so a large tool payload is a stretch of upstream traffic the
 * client hears nothing of. Streaming clients run byte-clock watchdogs against
 * exactly that: Claude Code flags a stream as stalled after ~20s of silence
 * and aborts and retries it after a few minutes. 10s keeps at least one
 * keep-alive inside the 20s window with margin for scheduling jitter. 0
 * disables the keep-alive.
 */
const DEFAULT_LLM_PROXY_STREAM_KEEPALIVE_INTERVAL_MS = 10_000;

const DEFAULT_DATABASE_POOL_MAX = 50;
const MAX_DATABASE_POOL_MAX = 500;

// Upper bound applied to every agent turn's output-token budget. Defaults high
// enough to unblock large tool-call payloads while capping cost; the real
// per-model output ceiling still applies when it is lower.
const DEFAULT_CHAT_MAX_OUTPUT_TOKENS = 32_768;
const MAX_CHAT_MAX_OUTPUT_TOKENS = 1_000_000;

// Output-token budget for providers that charge a request's `max_tokens`
// reservation against a per-minute token bucket (see the provider set in
// agents/agent-output-budget.ts). Sized to leave prompt room inside the small
// buckets those providers' entry tiers hand out — at 32_768 a single one-word
// message is rejected before generating a token, and no amount of shortening
// the conversation helps. Operators on higher tiers should raise it: the cost
// of this cap is truncated long generations, the cost of not having it is that
// every request fails.
const DEFAULT_CHAT_RATE_METERED_MAX_OUTPUT_TOKENS = 4_096;

// Per-connection statement timeout (ms). Defense-in-depth: kills runaway
// queries instead of letting them hang a connection indefinitely. 0 disables.
const DEFAULT_DATABASE_STATEMENT_TIMEOUT_MILLIS = 30000;

// Default OTEL OTLP endpoint for HTTP/Protobuf (4318). For gRPC, the typical port is 4317.
const DEFAULT_OTEL_ENDPOINT = "http://localhost:4318";
const DEFAULT_OTEL_CONTENT_MAX_LENGTH = 10_000; // 10KB
const DEFAULT_REFRESH_TOKEN_REUSE_GRACE_SECONDS = 60;
const DEFAULT_METRICS_PORT = 9050;
const DEFAULT_ACTIVE_USERS_REFRESH_INTERVAL_MS = 5 * 60 * 1000;
const MIN_ACTIVE_USERS_REFRESH_INTERVAL_MS = 30 * 1000;
const MIN_TCP_PORT = 1;
const MAX_TCP_PORT = 65_535;
const OTEL_TRACES_PATH = "/v1/traces";
const OTEL_LOGS_PATH = "/v1/logs";

// RUM export is opt-in: no endpoint means the feature is off entirely (the
// frontend never loads its RUM module, the ingest route accepts nothing).
const rumExporterOtlpEndpoint =
  process.env.ARCHESTRA_RUM_EXPORTER_OTLP_ENDPOINT?.trim() || "";

/**
 * Get OTEL exporter endpoint for traces.
 * Reads from ARCHESTRA_OTEL_EXPORTER_OTLP_ENDPOINT and intelligently ensures
 * the URL ends with /v1/traces.
 *
 * @param envValue - The environment variable value (for testing)
 * @returns The full OTEL endpoint URL with /v1/traces suffix
 * @public — exported for testability
 */
export const getOtelExporterOtlpEndpoint = (
  envValue?: string | undefined,
): string => {
  const rawValue =
    envValue ?? process.env.ARCHESTRA_OTEL_EXPORTER_OTLP_ENDPOINT;
  const value = rawValue?.trim();

  if (!value) {
    return `${DEFAULT_OTEL_ENDPOINT}${OTEL_TRACES_PATH}`;
  }

  // Remove trailing slashes for consistent comparison
  const normalizedUrl = value.replace(/\/+$/, "");

  // If already ends with /v1/traces, return as-is
  if (normalizedUrl.endsWith(OTEL_TRACES_PATH)) {
    return normalizedUrl;
  }

  // Fix common typo: /v1/trace (missing 's') -> /v1/traces
  if (normalizedUrl.endsWith("/v1/trace")) {
    return `${normalizedUrl}s`;
  }

  // If ends with /v1, just append /traces
  if (normalizedUrl.endsWith("/v1")) {
    return `${normalizedUrl}/traces`;
  }

  // Otherwise, append the full /v1/traces path
  return `${normalizedUrl}${OTEL_TRACES_PATH}`;
};

/**
 * Get OTEL exporter endpoint for logs.
 * Reuses the same base ARCHESTRA_OTEL_EXPORTER_OTLP_ENDPOINT env var, but appends /v1/logs.
 *
 * @param envValue - The environment variable value (for testing)
 * @returns The full OTEL endpoint URL with /v1/logs suffix
 * @public — exported for testability
 */
export const getOtelExporterOtlpLogEndpoint = (
  envValue?: string | undefined,
): string => {
  const rawValue =
    envValue ?? process.env.ARCHESTRA_OTEL_EXPORTER_OTLP_ENDPOINT;
  const value = rawValue?.trim();

  if (!value) {
    return `${DEFAULT_OTEL_ENDPOINT}${OTEL_LOGS_PATH}`;
  }

  const normalizedUrl = value.replace(/\/+$/, "");

  if (normalizedUrl.endsWith(OTEL_LOGS_PATH)) {
    return normalizedUrl;
  }

  // The same variable is accepted as a traces URL; logs share its base.
  if (normalizedUrl.endsWith(OTEL_TRACES_PATH)) {
    return `${normalizedUrl.slice(0, -OTEL_TRACES_PATH.length)}${OTEL_LOGS_PATH}`;
  }

  if (normalizedUrl.endsWith("/v1")) {
    return `${normalizedUrl}/logs`;
  }

  return `${normalizedUrl}${OTEL_LOGS_PATH}`;
};

/** @public — exported for testability */
export const parseContentMaxLength = (
  envValue?: string | undefined,
): number => {
  const value = envValue?.trim();
  if (!value) {
    return DEFAULT_OTEL_CONTENT_MAX_LENGTH;
  }

  const parsed = Number.parseInt(value, 10);
  if (Number.isNaN(parsed) || parsed <= 0) {
    logger.warn(
      `Invalid ARCHESTRA_OTEL_CONTENT_MAX_LENGTH value "${value}", using default ${DEFAULT_OTEL_CONTENT_MAX_LENGTH}`,
    );
    return DEFAULT_OTEL_CONTENT_MAX_LENGTH;
  }

  return parsed;
};

/**
 * Fraction of RUM sessions to record, 0–1. Invalid or out-of-range values
 * fall back to 1 (record everything) so a typo never silently disables RUM.
 *
 * @public — exercised by config.rum.test.ts
 */
export const parseRumSampleRate = (value?: string): number => {
  if (!value) return 1;
  const parsed = Number.parseFloat(value);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) return 1;
  return parsed;
};

/**
 * A positive-integer RUM setting (batch tuning, ingest budget); anything
 * else falls back to the given default.
 *
 * @public — exercised by config.rum.test.ts
 */
export const parseRumBatchSetting = (
  value: string | undefined,
  defaultValue: number,
): number => {
  if (!value) return defaultValue;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return defaultValue;
  return parsed;
};

/**
 * Grace window (seconds) during which a replayed — i.e. already-rotated —
 * refresh token is treated as a benign rotation race (a lost token-exchange
 * response the client retried) and a fresh pair is re-issued, rather than a
 * reuse attack. See services/oauth-refresh-replay.ts. `0` disables the grace,
 * so every replay is treated as reuse immediately.
 *
 * @public — exercised by config.test.ts
 */
export const parseRefreshTokenReuseGraceSeconds = (
  envValue?: string | undefined,
): number => {
  const value = envValue?.trim();
  if (!value) {
    return DEFAULT_REFRESH_TOKEN_REUSE_GRACE_SECONDS;
  }

  const parsed = Number.parseInt(value, 10);
  if (Number.isNaN(parsed) || parsed < 0) {
    logger.warn(
      `Invalid ARCHESTRA_AUTH_REFRESH_TOKEN_REUSE_GRACE_SECONDS value "${value}", using default ${DEFAULT_REFRESH_TOKEN_REUSE_GRACE_SECONDS}`,
    );
    return DEFAULT_REFRESH_TOKEN_REUSE_GRACE_SECONDS;
  }

  return parsed;
};

/** @public — exported for testability */
export const parseLogFormat = (
  envValue?: string | undefined,
): "json" | "pretty" => {
  const value = envValue?.toLowerCase().trim();
  if (value === "pretty" || value === "json") return value;
  if (value && value.length > 0) {
    logger.warn(
      `Invalid ARCHESTRA_LOGGING_FORMAT value "${envValue}", using default "json"`,
    );
  }
  return "json";
};

/**
 * Parse `ARCHESTRA_LOGS_CONTENT_MODE`. Unset means `full`. An unrecognized
 * value fails closed to `metadata_only`: a typo must never store content an
 * operator asked the platform to keep out of the logs.
 * @public — exported for testability
 */
export const parseLogContentMode = (
  envValue?: string | undefined,
): LogContentMode => {
  return parseApplicationLogContentMode(envValue, () => {
    logger.warn("Invalid ARCHESTRA_LOGS_CONTENT_MODE, storing metadata only");
  });
};

/** @public — exported for testability */
export const parseDatabasePoolMax = (envValue?: string | undefined): number =>
  parsePoolSize({
    envValue,
    envName: "ARCHESTRA_DATABASE_POOL_MAX",
    defaultValue: DEFAULT_DATABASE_POOL_MAX,
    maxValue: MAX_DATABASE_POOL_MAX,
  });

function parsePoolSize(params: {
  envValue: string | undefined;
  envName: string;
  defaultValue: number;
  maxValue: number;
}): number {
  const value = params.envValue?.trim();
  if (!value) {
    return params.defaultValue;
  }

  const parsed = Number.parseInt(value, 10);
  if (Number.isNaN(parsed) || parsed < 1 || parsed > params.maxValue) {
    logger.warn(
      `Invalid ${params.envName} value "${value}", using default ${params.defaultValue}`,
    );
    return params.defaultValue;
  }

  return parsed;
}

// The floor leaves room for the notices a cut result carries; the ceiling keeps
// one result from filling a context window.
const MIN_CHAT_TOOL_RESULT_MAX_BYTES = 4_096;
const MAX_CHAT_TOOL_RESULT_MAX_BYTES = 1_048_576;

/** @public — exported for testability */
export const isChatMaxOutputTokensConfigured = (envValue?: string): boolean => {
  if (!envValue?.trim()) return false;
  const parsed = Number(envValue.trim());
  return (
    Number.isInteger(parsed) &&
    parsed >= 1 &&
    parsed <= MAX_CHAT_MAX_OUTPUT_TOKENS
  );
};

/** @public — exported for testability */
export const parseChatMaxOutputTokens = (
  envValue?: string | undefined,
): number =>
  parseOutputTokenCeiling({
    envValue,
    envName: "ARCHESTRA_CHAT_MAX_OUTPUT_TOKENS",
    fallback: DEFAULT_CHAT_MAX_OUTPUT_TOKENS,
  });

/** @public — exported for testability */
export const parseChatRateMeteredMaxOutputTokens = (
  envValue?: string | undefined,
): number =>
  parseOutputTokenCeiling({
    envValue,
    envName: "ARCHESTRA_CHAT_RATE_METERED_MAX_OUTPUT_TOKENS",
    fallback: DEFAULT_CHAT_RATE_METERED_MAX_OUTPUT_TOKENS,
  });

const parseOutputTokenCeiling = (params: {
  envValue: string | undefined;
  envName: string;
  fallback: number;
}): number => {
  const { envValue, envName, fallback } = params;
  const value = envValue?.trim();
  if (!value) {
    return fallback;
  }

  // Number() (not parseInt) so trailing garbage ("32768abc") and fractions
  // ("1.5") are rejected rather than silently truncated to a tiny cap.
  const parsed = Number(value);
  if (!isChatMaxOutputTokensConfigured(value)) {
    logger.warn(
      `Invalid ${envName} value "${value}", using default ${fallback}`,
    );
    return fallback;
  }

  return parsed;
};

/** @public — exported for testability */
export const parseDatabaseStatementTimeoutMillis = (
  envValue?: string | undefined,
): number => {
  const value = envValue?.trim();
  if (!value) {
    return DEFAULT_DATABASE_STATEMENT_TIMEOUT_MILLIS;
  }

  const parsed = Number.parseInt(value, 10);
  // 0 disables the timeout; negative/NaN falls back to the default.
  if (Number.isNaN(parsed) || parsed < 0) {
    logger.warn(
      `Invalid ARCHESTRA_DATABASE_STATEMENT_TIMEOUT_MILLIS value "${value}", using default ${DEFAULT_DATABASE_STATEMENT_TIMEOUT_MILLIS}`,
    );
    return DEFAULT_DATABASE_STATEMENT_TIMEOUT_MILLIS;
  }

  return parsed;
};

/** @public — exported for testability */
export interface AnthropicWifConfig {
  federationRuleId: string;
  organizationId: string;
  serviceAccountId: string;
  workspaceId?: string;
  identityTokenFile?: string;
  /**
   * Inline identity token (a JWT). Held in the config singleton, so prefer
   * `identityTokenFile` in production — only the path is stored, not the secret,
   * and the file is re-read on every exchange to pick up rotation.
   */
  identityToken?: string;
}

/**
 * Parse Anthropic Workload Identity Federation (keyless auth) configuration.
 * Enabled only when the federation rule ID, organization ID, service account
 * ID, and an identity token source are all present; a partial configuration
 * logs a warning and disables WIF rather than failing at request time.
 *
 * @public — exported for testability
 */
export const parseAnthropicWifConfig = (env: {
  federationRuleId?: string | undefined;
  organizationId?: string | undefined;
  serviceAccountId?: string | undefined;
  workspaceId?: string | undefined;
  identityTokenFile?: string | undefined;
  identityToken?: string | undefined;
}): AnthropicWifConfig | null => {
  const federationRuleId = env.federationRuleId?.trim();
  const organizationId = env.organizationId?.trim();
  const serviceAccountId = env.serviceAccountId?.trim();
  const workspaceId = env.workspaceId?.trim();
  const identityTokenFile = env.identityTokenFile?.trim();
  const identityToken = env.identityToken?.trim();

  const anySet = Boolean(
    federationRuleId ||
    organizationId ||
    serviceAccountId ||
    workspaceId ||
    identityTokenFile ||
    identityToken,
  );
  if (!anySet) {
    return null;
  }

  if (
    !federationRuleId ||
    !organizationId ||
    !serviceAccountId ||
    !(identityTokenFile || identityToken)
  ) {
    logger.warn(
      "Anthropic Workload Identity Federation is partially configured and will be disabled. Set ARCHESTRA_ANTHROPIC_FEDERATION_RULE_ID, ARCHESTRA_ANTHROPIC_ORGANIZATION_ID, ARCHESTRA_ANTHROPIC_SERVICE_ACCOUNT_ID, and one of ARCHESTRA_ANTHROPIC_IDENTITY_TOKEN_FILE or ARCHESTRA_ANTHROPIC_IDENTITY_TOKEN.",
    );
    return null;
  }

  return {
    federationRuleId,
    organizationId,
    serviceAccountId,
    ...(workspaceId ? { workspaceId } : {}),
    ...(identityTokenFile ? { identityTokenFile } : {}),
    ...(identityToken ? { identityToken } : {}),
  };
};

/**
 * Parse an optional dedicated-port env var (e.g. ARCHESTRA_PUBLIC_ENDPOINTS_PORT).
 * Unset/empty means the feature is disabled (returns undefined); an invalid
 * value also disables it (with a warning) rather than falling back to a
 * default, since accidentally listening on a wrong port would silently
 * expose endpoints somewhere unintended.
 * @public — exported for testability
 */
export const parseOptionalPort = (params: {
  envVarName: string;
  envValue: string | undefined;
}): number | undefined => {
  const value = params.envValue?.trim();
  if (!value) {
    return undefined;
  }

  const parsed = Number.parseInt(value, 10);
  if (Number.isNaN(parsed) || parsed < MIN_TCP_PORT || parsed > MAX_TCP_PORT) {
    logger.warn(
      `Invalid ${params.envVarName} value "${value}", the dedicated listener will not be started`,
    );
    return undefined;
  }

  return parsed;
};

/** @public — exported for testability */
export const parseMetricsPort = (envValue?: string | undefined): number => {
  const value = envValue?.trim();
  if (!value) {
    return DEFAULT_METRICS_PORT;
  }

  const parsed = Number.parseInt(value, 10);
  if (Number.isNaN(parsed) || parsed < MIN_TCP_PORT || parsed > MAX_TCP_PORT) {
    logger.warn(
      `Invalid ARCHESTRA_METRICS_PORT value "${value}", using default ${DEFAULT_METRICS_PORT}`,
    );
    return DEFAULT_METRICS_PORT;
  }

  return parsed;
};

/**
 * Parse the refresh interval for the `llm_active_users` gauge (milliseconds).
 * `0` disables collection entirely. The value is clamped to a floor because the
 * underlying query is a DISTINCT count over the (very large) interactions
 * table, and every replica runs it — a small interval turns into steady
 * background load for a number that barely moves.
 * @public — exported for testability
 */
export const parseActiveUsersRefreshIntervalMs = (
  envValue?: string | undefined,
): number => {
  const value = envValue?.trim();
  if (!value) {
    return DEFAULT_ACTIVE_USERS_REFRESH_INTERVAL_MS;
  }

  const parsed = Number.parseInt(value, 10);
  if (Number.isNaN(parsed) || parsed < 0) {
    logger.warn(
      `Invalid ARCHESTRA_METRICS_ACTIVE_USERS_REFRESH_INTERVAL_MS value "${value}", using default ${DEFAULT_ACTIVE_USERS_REFRESH_INTERVAL_MS}`,
    );
    return DEFAULT_ACTIVE_USERS_REFRESH_INTERVAL_MS;
  }

  if (parsed === 0) {
    return 0;
  }

  if (parsed < MIN_ACTIVE_USERS_REFRESH_INTERVAL_MS) {
    logger.warn(
      `ARCHESTRA_METRICS_ACTIVE_USERS_REFRESH_INTERVAL_MS value "${value}" is below the ${MIN_ACTIVE_USERS_REFRESH_INTERVAL_MS}ms floor, using the floor`,
    );
    return MIN_ACTIVE_USERS_REFRESH_INTERVAL_MS;
  }

  return parsed;
};

/**
 * Parse virtual key default expiration from environment variable.
 * Must be a non-negative integer (seconds). 0 means "never expires".
 * Returns the default (30 days) for invalid or negative values.
 * Capped at 1 year (31,536,000 seconds) to prevent unreasonably long expirations.
 * @public — exported for testability
 */
export const parseVirtualKeyDefaultExpiration = (
  envValue: string | undefined,
): number => {
  const DEFAULT_EXPIRATION = 2592000; // 30 days in seconds
  const MAX_EXPIRATION = 31_536_000; // 1 year in seconds
  if (!envValue) return DEFAULT_EXPIRATION;

  const trimmed = envValue.trim();
  if (!trimmed) return DEFAULT_EXPIRATION;

  const parsed = Number.parseInt(trimmed, 10);
  if (Number.isNaN(parsed) || parsed < 0) {
    logger.warn(
      `Invalid ARCHESTRA_LLM_PROXY_VIRTUAL_KEYS_DEFAULT_EXPIRATION_SECONDS value "${trimmed}", using default ${DEFAULT_EXPIRATION}`,
    );
    return DEFAULT_EXPIRATION;
  }

  if (parsed === 0) {
    logger.info(
      "ARCHESTRA_LLM_PROXY_VIRTUAL_KEYS_DEFAULT_EXPIRATION_SECONDS set to 0: virtual keys will not expire by default",
    );
    return 0;
  }

  if (parsed > MAX_EXPIRATION) {
    logger.warn(
      `ARCHESTRA_LLM_PROXY_VIRTUAL_KEYS_DEFAULT_EXPIRATION_SECONDS value "${trimmed}" exceeds maximum (${MAX_EXPIRATION}s / 1 year), capping to ${MAX_EXPIRATION}`,
    );
    return MAX_EXPIRATION;
  }

  return parsed;
};

/**
 * Parse a positive integer from an environment variable string, with a default fallback.
 */
const parsePositiveInt = (
  envValue: string | undefined,
  defaultValue: number,
): number => {
  if (!envValue) return defaultValue;
  const parsed = Number.parseInt(envValue, 10);
  return !Number.isNaN(parsed) && parsed > 0 ? parsed : defaultValue;
};

/**
 * Minutes without model activity that stop a working Agent Runtime turn as
 * stalled. 0 turns the check off; an unset or invalid value uses the default.
 *
 * @public — validated directly by configuration tests.
 */
export function parseStallTimeoutMinutes(envValue: string | undefined): number {
  const DEFAULT_MINUTES = 120;
  if (envValue === undefined || envValue.trim() === "") return DEFAULT_MINUTES;
  const trimmed = envValue.trim();
  if (!/^\d+$/.test(trimmed)) return DEFAULT_MINUTES;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) ? parsed : DEFAULT_MINUTES;
}

/**
 * A whole number of milliseconds that `setTimeout` can schedule, or 0 to
 * disable the timer. Delays above 2^31-1 collapse to 1ms, so invalid and
 * oversized values use the default instead.
 */
const parseBoundedTimeoutMs = (
  envValue: string | undefined,
  defaultValue: number,
): number => {
  if (!envValue || !/^[0-9]+$/.test(envValue)) return defaultValue;
  const parsed = Number(envValue);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > 2_147_483_647) {
    return defaultValue;
  }
  return parsed;
};

/**
 * Like {@link parsePositiveInt} but accepts 0, for knobs where zero is a
 * meaningful setting rather than a missing one — a retention window of 0
 * means "keep forever", not "use the default".
 *
 * @public — exported for testability
 */
export const parseNonNegativeInt = (
  envValue: string | undefined,
  defaultValue: number,
): number => {
  if (!envValue) return defaultValue;
  const parsed = Number.parseInt(envValue, 10);
  return !Number.isNaN(parsed) && parsed >= 0 ? parsed : defaultValue;
};

/**
 * Parse an integer knob that only makes sense inside a fixed range, clamping
 * out-of-range values to the nearest bound rather than falling back to the
 * default. A chunk size of 8 is a typo, not a request for 512 — clamping keeps
 * the corpus indexable and the intent ("smaller") visible, where a silent
 * fallback to the default would look like the setting was ignored.
 *
 * @public — exported for testability
 */
export const parseClampedInt = (
  envValue: string | undefined,
  defaultValue: number,
  min: number,
  max: number,
): number => {
  if (!envValue) return defaultValue;
  const parsed = Number.parseInt(envValue, 10);
  if (Number.isNaN(parsed)) return defaultValue;
  return Math.min(Math.max(parsed, min), max);
};

/**
 * The default and the maximum number of results of one knowledge search. An
 * unset maximum is the default, so a deployment that sets neither keeps
 * returning what it always did; a maximum below the default is raised to it.
 *
 * @public — exported for testability
 */
export const parseSearchResultCount = (params: {
  defaultValue: string | undefined;
  maxValue: string | undefined;
}): { default: number; max: number } => {
  const defaultCount = parseClampedInt(
    params.defaultValue,
    DEFAULT_SEARCH_RESULT_COUNT,
    1,
    MAX_SEARCH_RESULT_COUNT,
  );
  const maxCount = parseClampedInt(
    params.maxValue,
    defaultCount,
    1,
    MAX_SEARCH_RESULT_COUNT,
  );
  return { default: defaultCount, max: Math.max(defaultCount, maxCount) };
};

/**
 * Like {@link parseClampedInt} for a setting whose "off" value sits outside its
 * own valid range — a child-chunk size of 0 means "do not subdivide", while any
 * size that IS set has a floor below which a chunk cannot carry a coherent
 * passage.
 *
 * Clamping alone cannot express that: a plain clamp into [min, max] would turn
 * an explicit 0 into the floor and silently switch the feature ON. So 0 is
 * honoured exactly, and every other value is clamped into [min, max] — which
 * also means a too-small non-zero value is corrected upward rather than
 * disabling the feature by accident.
 *
 * @public — exported for the config unit tests; used within this module.
 */
export const parseClampedIntOrZero = (
  envValue: string | undefined,
  defaultValue: number,
  min: number,
  max: number,
): number => {
  if (!envValue) return defaultValue;
  const parsed = Number.parseInt(envValue, 10);
  if (Number.isNaN(parsed)) return defaultValue;
  if (parsed <= 0) return 0;
  return Math.min(Math.max(parsed, min), max);
};

/**
 * Like {@link parseClampedInt} for values that are genuinely fractional — the
 * BM25 tuning constants, where `b` lives entirely in [0, 1] and rounding to an
 * integer would collapse it to "off" or "full".
 *
 * Non-finite input (`Infinity`, `NaN`) falls back to the default rather than
 * clamping, because clamping `NaN` silently yields `NaN` and would poison every
 * score computed from it.
 *
 * @public — exported for testability
 */
export const parseClampedFloat = (
  envValue: string | undefined,
  defaultValue: number,
  min: number,
  max: number,
): number => {
  if (!envValue) return defaultValue;
  const parsed = Number.parseFloat(envValue);
  if (!Number.isFinite(parsed)) return defaultValue;
  return Math.min(Math.max(parsed, min), max);
};

// SPDX-SnippetBegin
// SPDX-SnippetCopyrightText: 2026 Archestra Inc.
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
/**
 * Parses `ARCHESTRA_ORCHESTRATOR_MCP_IDLE_HIBERNATION_SECONDS`.
 *
 * The env var is no longer the on/off switch — idle hibernation is an
 * enterprise feature an organization opts into. What is left here is the
 * operator's two decisions:
 *
 *  - an explicit "0" is a HARD kill switch: hibernation is off platform-wide
 *    no matter what the organization has enabled, for deployments that must
 *    never see a scaled-to-zero MCP pod;
 *  - anything else configures the idle WINDOW. Unset or unparseable falls
 *    back to 30 minutes; a parsed value is floored at 120 seconds, because a
 *    lower threshold could hibernate a server in the gap between normal
 *    consecutive tool calls of one conversation and thrash pods. The optional
 *    lower minimum is used only by the E2E-gated config builder below.
 *
 * @public — exported for testability
 */
export const parseMcpIdleHibernationSeconds = (
  envValue: string | undefined,
  minimumSeconds = 120,
): { windowSeconds: number; hardDisabled: boolean } => {
  // Parse BEFORE testing for zero: "00", "0.0" and "+0" are all an operator
  // writing zero, and a numerically-zero spelling that silently ARMED
  // hibernation with the default window — instead of killing it — would be
  // the worst possible reading of their intent.
  if (envValue?.trim() && Number.parseInt(envValue, 10) === 0) {
    return {
      windowSeconds: DEFAULT_MCP_IDLE_HIBERNATION_SECONDS,
      hardDisabled: true,
    };
  }
  const parsed = parsePositiveInt(envValue, 0);
  return {
    windowSeconds:
      parsed === 0
        ? DEFAULT_MCP_IDLE_HIBERNATION_SECONDS
        : Math.max(minimumSeconds, parsed),
    hardDisabled: false,
  };
};

/** 30 minutes — the idle window when the operator configures none. */
const DEFAULT_MCP_IDLE_HIBERNATION_SECONDS = 1800;

function getMcpIdleHibernationConfig() {
  const e2eTestEndpointsEnabled =
    process.env.ENABLE_E2E_TEST_ENDPOINTS === "true";
  const parsed = parseMcpIdleHibernationSeconds(
    process.env.ARCHESTRA_ORCHESTRATOR_MCP_IDLE_HIBERNATION_SECONDS,
    e2eTestEndpointsEnabled ? 8 : 120,
  );
  const acceleratedE2eTiming =
    e2eTestEndpointsEnabled && parsed.windowSeconds < 120;

  return {
    ...parsed,
    lastUsedRefreshIntervalMs: acceleratedE2eTiming ? 1_000 : 30_000,
    demandHeartbeatIntervalMs: acceleratedE2eTiming ? 500 : 15_000,
  };
}
// SPDX-SnippetEnd

/** @public — exported for testability */
export const parseSampleRate = (
  envValue: string | undefined,
  defaultRate: number,
): number => {
  if (!envValue) return defaultRate;
  const parsed = Number.parseFloat(envValue);
  if (Number.isNaN(parsed) || parsed < 0 || parsed > 1) return defaultRate;
  return parsed;
};

/** @public — exported for testability */
export function parseActiveChatRunPollIntervalMs(params: {
  value: string | undefined;
  defaultValue: number;
  envName: string;
}): number {
  const trimmed = params.value?.trim();
  if (!trimmed) {
    return params.defaultValue;
  }

  const parsed = Number.parseInt(trimmed, 10);
  if (Number.isNaN(parsed) || parsed <= 0) {
    logger.warn(
      `Invalid ${params.envName} value "${trimmed}", using default ${params.defaultValue}`,
    );
    return params.defaultValue;
  }

  return parsed;
}

/**
 * Hostnames that `getPublicRequestOrigin` is willing to return when forwarded
 * headers are trusted. Always contains the frontend origin (`frontendBaseUrl`,
 * which defaults to http://localhost:3000 when ARCHESTRA_FRONTEND_URL is
 * unset) plus every URL in `ARCHESTRA_API_BASE_URL` — the same
 * comma-separated list the frontend's `getExternalProxyUrls` reads from the
 * document this server writes.
 *
 * Returned as a set of normalized `host` strings (lowercased; default ports
 * stripped — i.e. matching what `new URL(...).host` produces).
 * @public — exported for testability
 */
/**
 * Raw URL sources a /connection setup baseUrl may come from: the frontend
 * origin, every URL in `ARCHESTRA_API_BASE_URL`, and the in-cluster
 * `ARCHESTRA_INTERNAL_API_BASE_URL` (the connection page falls back to the
 * internal URL when every external URL is hidden). Returned unparsed; callers
 * normalize and compare full URLs, not just hosts.
 * @public — exported for testability
 */
export const getConnectionBaseUrlSources = (): string[] => {
  const sources = [frontendBaseUrl];
  const internalUrl = process.env.ARCHESTRA_INTERNAL_API_BASE_URL?.trim();
  if (internalUrl) sources.push(internalUrl);
  const externalUrls = process.env.ARCHESTRA_API_BASE_URL?.trim();
  if (externalUrls) {
    for (const url of externalUrls.split(",")) {
      const trimmed = url.trim();
      if (trimmed) sources.push(trimmed);
    }
  }
  return sources;
};

/**
 * Absolute origin the backend serves its `/_sandbox/*` assets on. Used to build
 * absolute SDK/stylesheet URLs in the owned-app envelope so they resolve from a
 * foreign MCP host's opaque-origin iframe (a relative `/_sandbox/...` has no
 * base there). This URL is handed to the browser as a script source and CSP
 * source, so it must be the public origin the app is viewed on.
 *
 * Resolution order:
 *  1. A public `https://` entry in `ARCHESTRA_API_BASE_URL` — that var is an
 *     internal-first list (e.g. `http://archestra.default.svc:9000,https://api…`),
 *     so a public entry is preferred over a cluster-internal one.
 *  2. Any `ARCHESTRA_API_BASE_URL` entry.
 *  3. `frontendBaseUrl` (`ARCHESTRA_FRONTEND_URL`) — the origin the browser
 *     actually loads the app on, which also answers `/_sandbox/*`. Falling
 *     back here (rather than to a loopback API origin)
 *     keeps the assets same-origin with the page, so the browser's Private
 *     Network Access policy never blocks them when the app is served over a
 *     tunnel or any public origin. The old loopback fallback only ever loaded
 *     when the browser itself was on localhost; over a public origin it was
 *     refused, taking the injected recorder/replay SDK down with it.
 *
 * This only widens the CSP's fixed asset-URL host from loopback to the trusted,
 * operator-configured frontend origin — it does not touch the network lockdown
 * (`connect-src 'none'`, CDN allowlist), and is never request-derived (those are
 * spoofable, see request-origin.ts). Each candidate is parsed to its
 * `URL.origin` (dropping any path). Foreign-host renders inline their assets
 * (`selfContained`) and set `ARCHESTRA_API_BASE_URL` explicitly, so this
 * fallback is confined to Archestra's own session render.
 * @public — consumed by the owned-app SDK injection
 */
export const getAppAssetBaseOrigin = (): string => {
  const entries =
    process.env.ARCHESTRA_API_BASE_URL?.split(",")
      .map((entry) => entry.trim())
      .filter(Boolean) ?? [];
  const candidates = [
    ...entries.filter((entry) => entry.startsWith("https://")),
    ...entries,
    frontendBaseUrl,
  ];
  for (const candidate of candidates) {
    try {
      return new URL(candidate).origin;
    } catch {
      // skip a malformed entry and try the next candidate
    }
  }
  // `frontendBaseUrl` itself defaults to http://localhost:3000, so this is only
  // reached if it was overridden with a malformed value.
  return new URL("http://localhost:3000").origin;
};

export const getMCPGatewayOauthAllowedPublicHosts = (): Set<string> =>
  new Set(getMCPGatewayOauthPublicHostSchemes().keys());

/**
 * Map every configured public host to the scheme it was configured with.
 *
 * An operator names the platform's public origins in ARCHESTRA_FRONTEND_URL and
 * ARCHESTRA_API_BASE_URL. When one of those is https, that host is reachable
 * over https by definition, so OAuth metadata for it must never be advertised
 * over http — even when the proxy in front strips X-Forwarded-Proto (a layer-4
 * route cannot set that header at all). The scheme recorded here is the
 * operator's own declaration, never caller-supplied input.
 */
export const getMCPGatewayOauthPublicHostSchemes = (): Map<string, string> =>
  parsePublicHostSchemes([
    frontendBaseUrl,

    // In local development the app is served on
    // http://localhost:3000, even when ARCHESTRA_FRONTEND_URL points elsewhere
    // (e.g. an ngrok tunnel configured for webhooks). Allow-list it so an MCP
    // client connecting to the local origin can still complete the gateway
    // OAuth handshake without extra config. Never enabled in production, where
    // the allowlist must stay restricted to the configured public hosts.
    ...(isDevelopment
      ? ["http://localhost:3000", "http://127.0.0.1:3000"]
      : []),

    process.env.ARCHESTRA_API_BASE_URL,
  ]);

/**
 * Parse ARCHESTRA_TRUST_PROXY into the value Fastify's trustProxy option accepts.
 *
 * Fastify supports:
 *   - true  – trust all proxies
 *   - false – trust no proxies (default)
 *   - a comma-separated string of IPs/CIDRs – trust specific proxies
 *
 * This maps the env var as follows:
 *   undefined / ""  → false
 *   "true"          → true
 *   "false"         → false
 *   anything else   → the trimmed IP/CIDR list, with `loopback` added
 *
 * Why `loopback` joins any list: the bundled frontend runs in the backend's
 * container and its rewrites reach the API over 127.0.0.1, passing the load
 * balancer's X-Forwarded-For on unchanged. Without trusting that hop, every
 * request from the web UI resolves to 127.0.0.1, so audit records and per-IP
 * rate limits never see the client the operator configured the list for.
 * Only processes inside the pod connect from loopback, and trust decisions
 * that must not honor forwarded headers read the raw socket peer
 * (`isLoopbackRequest`), not `request.ip`.
 * @public — exported for testability
 */
export const parseTrustProxy = (
  envValue: string | undefined,
): boolean | string => {
  const trimmed = envValue?.trim();
  if (!trimmed || trimmed === "false") return false;
  if (trimmed === "true") return true;
  const proxies = trimmed
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  // proxy-addr's name for 127.0.0.0/8 and ::1.
  if (!proxies.includes("loopback")) proxies.unshift("loopback");
  return proxies.join(",");
};

/** @public — exported for testability */
export function parseFileStorageProvider(
  value: string | undefined,
): FileStorageProviderType {
  const normalized = value?.trim().toLowerCase();
  if (normalized === "filesystem") return "filesystem";
  if (normalized === "s3") return "s3";
  return "db";
}

/**
 * The directory filesystem blob providers store files in: the fixed volume
 * path, or the deprecated ARCHESTRA_FILE_STORAGE_FILESYSTEM_ROOT while
 * ARCHESTRA_FILE_STORAGE_PROVIDER=filesystem, validated (required + absolute)
 * so a misconfigured deployment fails boot loudly.
 *
 * @public — exported for testability
 */
export function parseFilesystemBlobProviderVolume(params: {
  provider: FileStorageProviderType;
  value: string | undefined;
}): string {
  if (params.provider !== "filesystem") return FILESYSTEM_BLOB_PROVIDER_VOLUME;
  const root = params.value?.trim() ?? "";
  if (!root) {
    throw new Error(
      "ARCHESTRA_FILE_STORAGE_FILESYSTEM_ROOT is required when ARCHESTRA_FILE_STORAGE_PROVIDER=filesystem",
    );
  }
  if (!path.isAbsolute(root)) {
    throw new Error(
      "ARCHESTRA_FILE_STORAGE_FILESYSTEM_ROOT must be an absolute path",
    );
  }
  return path.resolve(root);
}

/** @public — exported for testability */
export function parseFileStorageS3Config(params: {
  provider: FileStorageProviderType;
  env: {
    bucket: string | undefined;
    region: string | undefined;
    endpoint: string | undefined;
    forcePathStyle: string | undefined;
    accessKeyId: string | undefined;
    secretAccessKey: string | undefined;
    keyPrefix: string | undefined;
  };
}): FileStorageS3Config {
  const { env } = params;
  const bucket = env.bucket?.trim() ?? "";
  if (params.provider === "s3" && !bucket) {
    throw new Error(
      "ARCHESTRA_FILE_STORAGE_S3_BUCKET is required when ARCHESTRA_FILE_STORAGE_PROVIDER=s3",
    );
  }
  const accessKeyId = env.accessKeyId?.trim() || undefined;
  const secretAccessKey = env.secretAccessKey?.trim() || undefined;
  // Static credentials are all-or-nothing: a half-set pair would silently fall
  // back to the AWS default credential chain (a different identity), so reject it
  // loudly rather than resolve an unintended identity against the bucket.
  if (
    params.provider === "s3" &&
    Boolean(accessKeyId) !== Boolean(secretAccessKey)
  ) {
    throw new Error(
      "ARCHESTRA_FILE_STORAGE_S3_ACCESS_KEY_ID and ARCHESTRA_FILE_STORAGE_S3_SECRET_ACCESS_KEY must be set together, or both omitted to use the AWS default credential chain",
    );
  }
  return {
    bucket,
    region: env.region?.trim() || "us-east-1",
    endpoint: env.endpoint?.trim() || undefined,
    forcePathStyle: env.forcePathStyle?.trim().toLowerCase() === "true",
    accessKeyId,
    secretAccessKey,
    keyPrefix: env.keyPrefix?.trim().replace(/^\/+|\/+$/g, "") ?? "",
  };
}

/**
 * Parse the per-run sync work budget (seconds). A run stops at ~90% of this,
 * checkpoints, and a continuation resumes from there. Invalid or non-positive
 * values disable the budget (a run then goes to completion in one pass).
 * @public — exported for testability
 */
export function parseConnectorSyncMaxDuration(
  value: string | undefined,
): number | undefined {
  const DEFAULT = 3300; // 55 minutes
  const seconds = Number.parseInt(value || String(DEFAULT), 10);
  if (Number.isNaN(seconds) || seconds <= 0) return undefined;
  return seconds;
}

/**
 * How the Nocturne's curator agent is confined. `process`: an env-scrubbed
 * child whose only way out is the relay socket. `sandbox`: the same inside
 * bubblewrap (Linux), which must work or the run fails. A typo must not
 * quietly weaken the confinement, so other values stop startup.
 * @public — exported for testability
 */
export function parseNocturneCuratorIsolation(
  value: string | undefined,
): "process" | "sandbox" {
  const normalized = value?.trim().toLowerCase() || "process";
  if (normalized === "process" || normalized === "sandbox") return normalized;
  throw new Error(
    `ARCHESTRA_NOCTURNE_CURATOR_ISOLATION must be "process" or "sandbox", got "${value}"`,
  );
}

/**
 * What runs the local MCP servers. A typo must not start them somewhere the
 * operator did not choose, so other values stop startup.
 * @public — exported for testability
 */
export function parseOrchestratorBackend(
  value: string | undefined,
): "kubernetes" | "docker" {
  const normalized = value?.trim().toLowerCase() || "kubernetes";
  if (normalized === "kubernetes" || normalized === "docker") return normalized;
  throw new Error(
    `ARCHESTRA_ORCHESTRATOR_BACKEND must be "kubernetes" or "docker", got "${value}"`,
  );
}

/** @public — exported for testability */
export function parseProcessType(value: string | undefined): ProcessType {
  const normalized = value?.toLowerCase();
  if (normalized === "web" || normalized === "worker") {
    return normalized;
  }
  return "all";
}

/** Parses `ARCHESTRA_AGENT_RUNTIME_IMAGE_PREFETCH_SCOPE`: `all` or `in-use`. */
const parseAgentImagePrefetchScope = (
  value: string | undefined,
): "all" | "in-use" => {
  const scope = value?.trim().toLowerCase();
  if (!scope || scope === "all") return "all";
  if (scope === "in-use") return "in-use";
  logger.warn(
    `Invalid ARCHESTRA_AGENT_RUNTIME_IMAGE_PREFETCH_SCOPE value "${value}", using "all"`,
  );
  return "all";
};

/**
 * Parse a `*_RETENTION_DAYS` env var into a non-negative integer.
 * Default is 0 (retention disabled — rows are never auto-deleted).
 * Operators opt in by setting a positive number of days.
 * @public — exported for testability
 */
export const parseRetentionDays = (
  envVarName: string,
  envValue: string | undefined,
): number => {
  const DEFAULT_RETENTION_DAYS = 0;
  const value = envValue?.trim();
  if (!value) return DEFAULT_RETENTION_DAYS;
  // Strictly digits: retention drives deletion, so a typo like "30days" or
  // "1.5" must disable the sweep, never silently truncate to an unintended
  // window.
  if (!/^\d+$/.test(value)) {
    logger.warn(
      `Invalid ${envVarName} value "${value}", using default ${DEFAULT_RETENTION_DAYS} (disabled)`,
    );
    return DEFAULT_RETENTION_DAYS;
  }
  return Number.parseInt(value, 10);
};

// SPDX-SnippetBegin
// SPDX-SnippetCopyrightText: 2026 Archestra Inc.
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
/**
 * Whether OTel spans may carry message/tool content (gen_ai.content.*).
 *
 * Content encryption at rest flips the DEFAULT to false: exporting the same
 * content in plaintext to a telemetry backend would bypass the at-rest
 * guarantee through a side door. An EXPLICIT `true` still wins — the operator
 * may run an equally protected telemetry pipeline — and the encryption boot
 * guard logs a warning for that combination so the choice is always visible.
 * @public — exported for testability
 */
export const parseOtelCaptureContent = (params: {
  envValue: string | undefined;
  contentEncryptionConfigured: boolean;
}): boolean => {
  const value = params.envValue?.trim();
  if (value === "true") return true;
  if (value === "false") return false;
  return !params.contentEncryptionConfigured;
};
// SPDX-SnippetEnd

/**
 * Parse a Kubernetes resource quantity (memory/CPU/ephemeral-storage) from an
 * environment variable, falling back to the default when unset or invalid.
 *
 * @public — exported for testability
 */
export function parseK8sResourceQuantity(params: {
  envName: string;
  value: string | undefined;
  validator: (value: string) => boolean;
  defaultValue: string;
}): string {
  const trimmed = params.value?.trim();
  if (!trimmed) {
    return params.defaultValue;
  }
  if (!params.validator(trimmed)) {
    logger.warn(
      `Invalid ${params.envName} value "${trimmed}", using default "${params.defaultValue}"`,
    );
    return params.defaultValue;
  }
  return trimmed;
}

/** @public — consumed by config.test.ts */
export function parseCommaSeparatedList(value: string): string[] {
  return value
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/** @public — exported for testability */
export const getAnalyticsConfig = () => {
  return {
    // Analytics (PostHog product analytics, instance heartbeats, and error
    // reports to Archestra's Sentry) defaults to on only in production builds
    // without an activated enterprise license. Local dev and test runs (bare
    // `pnpm dev`, vitest — where NODE_ENV isn't "production") and enterprise
    // deployments stay silent unless ARCHESTRA_ANALYTICS is explicitly set,
    // which always wins in both directions ("disabled" → off, any other value
    // → on). Evaluated at call time so tests can exercise both environments.
    enabled: isAnalyticsEnabled({
      analytics: process.env.ARCHESTRA_ANALYTICS,
      nodeEnv: process.env.NODE_ENV,
      enterpriseLicenseActivated:
        process.env.ARCHESTRA_ENTERPRISE_LICENSE_ACTIVATED === "true",
    }),
    posthog: {
      key:
        process.env.ARCHESTRA_ANALYTICS_POSTHOG_KEY?.trim() ||
        DEFAULT_POSTHOG_KEY,
      host:
        process.env.ARCHESTRA_ANALYTICS_POSTHOG_HOST?.trim() ||
        DEFAULT_POSTHOG_HOST,
    },
  };
};

/**
 * Backend error reporting. Without ARCHESTRA_SENTRY_BACKEND_DSN, errors (and
 * only errors) go to Archestra's Sentry project while analytics is on. An
 * explicit DSN reports to that project with full diagnostics, independent of
 * ARCHESTRA_ANALYTICS.
 * @public — exported for testability
 */
export const getSentryConfig = () =>
  resolveErrorReporting({
    dsnOverride: process.env.ARCHESTRA_SENTRY_BACKEND_DSN,
    defaultDsn: DEFAULT_SENTRY_BACKEND_DSN,
    environmentOverride: process.env.ARCHESTRA_SENTRY_ENVIRONMENT,
    nodeEnv: process.env.NODE_ENV,
    analyticsEnabled: getAnalyticsConfig().enabled,
  });

/**
 * Parse `ARCHESTRA_RELEASE_IMAGE_DIGESTS`, the digests the release pipeline
 * writes into the Helm chart: `{"version": "<platform version>", "images":
 * {"<image name>": "sha256:<hex>"}}`. Digests recorded for another version
 * (a chart run with a different platform image) are ignored, so the default
 * images fall back to their version tags. Unset, as in development builds,
 * there is nothing to pin. A malformed value fails startup.
 * @public — exported for testability
 */
export function parseReleaseImageDigests(params: {
  rawValue: string | undefined;
  appVersion: string;
}): ReleaseImageDigests | null {
  const raw = params.rawValue?.trim();
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("ARCHESTRA_RELEASE_IMAGE_DIGESTS must be JSON");
  }
  if (!isReleaseImageDigests(parsed)) {
    throw new Error(
      'ARCHESTRA_RELEASE_IMAGE_DIGESTS must look like {"version": "1.2.3", "images": {"mcp-server-base": "sha256:<64 hex>"}}',
    );
  }
  return parsed.version === params.appVersion ? parsed : null;
}

/**
 * Parse `ARCHESTRA_AUTH_SERVICE_ACCOUNT_BOOTSTRAP`: a JSON array of service
 * accounts to create on startup (the Helm chart renders it from
 * `archestra.bootstrap.serviceAccounts`). Only the JSON shape is checked here;
 * the bootstrap validates each entry against the service account schemas.
 * Unset or `[]` declares nothing. A malformed value fails startup.
 * @public — exported for testability
 */
export function parseServiceAccountBootstrap(
  rawValue: string | undefined,
): unknown[] | null {
  const raw = rawValue?.trim();
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("ARCHESTRA_AUTH_SERVICE_ACCOUNT_BOOTSTRAP must be JSON");
  }
  if (!Array.isArray(parsed)) {
    throw new Error(
      "ARCHESTRA_AUTH_SERVICE_ACCOUNT_BOOTSTRAP must be a JSON array of service accounts",
    );
  }
  return parsed.length > 0 ? parsed : null;
}

/**
 * Parse `ARCHESTRA_ORCHESTRATOR_NODE_PLACEMENTS`: a JSON array of the named
 * node placements Environments may choose (the Helm chart renders it from
 * `archestra.orchestrator.kubernetes.nodePlacements`). Unset or `[]` declares
 * none. A malformed entry or a repeated name fails startup: a placement that
 * was silently dropped would let its Environment's pods run on shared nodes.
 * @public — exported for testability
 */
export function parseNodePlacements(
  rawValue: string | undefined,
): NodePlacement[] {
  const raw = rawValue?.trim();
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("ARCHESTRA_ORCHESTRATOR_NODE_PLACEMENTS must be JSON");
  }
  if (!Array.isArray(parsed)) {
    throw new Error(
      'ARCHESTRA_ORCHESTRATOR_NODE_PLACEMENTS must be a JSON array of node placements, such as [{"name": "untrusted", "nodeSelector": {"pool": "untrusted"}}]',
    );
  }
  const placements = parsed.map((entry, index) => {
    const result = NodePlacementSchema.safeParse(entry);
    if (!result.success) {
      const [issue] = result.error.issues;
      const field = issue.path.join(".");
      throw new Error(
        `ARCHESTRA_ORCHESTRATOR_NODE_PLACEMENTS entry ${index + 1} is not a node placement: ${field ? `${field}: ` : ""}${issue.message}`,
      );
    }
    return result.data;
  });
  const names = new Set<string>();
  for (const { name } of placements) {
    if (names.has(name)) {
      throw new Error(
        `ARCHESTRA_ORCHESTRATOR_NODE_PLACEMENTS declares the node placement "${name}" more than once`,
      );
    }
    names.add(name);
  }
  return placements;
}

/**
 * The node placements the deprecated Agent Runtime scheduling variables stand
 * for, so a deployment that still sets them keeps its runs on the same nodes
 * while those choices move to settings. Each is left out when the variables
 * say nothing for it, or when the operator declares a placement of that name,
 * which then takes its place. Removed in 1.7.0 together with the variables.
 * @public — exported for testability
 */
export function legacyAgentRuntimePlacements(params: {
  nodeSelector: string | undefined;
  privilegedNodeSelector: string | undefined;
  runtimeClassName: string | undefined;
  declared: NodePlacement[];
}): NodePlacement[] {
  const nodeSelector = parseLabelSelector(
    params.nodeSelector,
    {},
    "ARCHESTRA_AGENT_RUNTIME_NODE_SELECTOR",
  );
  const privilegedNodeSelector = parseLabelSelector(
    params.privilegedNodeSelector,
    {},
    "ARCHESTRA_AGENT_RUNTIME_PRIVILEGED_NODE_SELECTOR",
  );
  const runtimeClassName = params.runtimeClassName?.trim() || undefined;
  const placements: NodePlacement[] = [];
  if (Object.keys(nodeSelector).length > 0 || runtimeClassName) {
    placements.push({
      name: LEGACY_AGENT_RUNTIME_PLACEMENT,
      nodeSelector,
      runtimeClassName,
      // Whether privileged runs start at all was, and still is, up to
      // ARCHESTRA_AGENT_RUNTIME_ALLOW_PRIVILEGED alone.
      allowPrivileged: true,
    });
  }
  if (Object.keys(privilegedNodeSelector).length > 0) {
    placements.push({
      name: LEGACY_AGENT_RUNTIME_PRIVILEGED_PLACEMENT,
      nodeSelector: privilegedNodeSelector,
      runtimeClassName,
      allowPrivileged: true,
    });
  }
  return placements.filter((legacy) => {
    const declared = params.declared.find(({ name }) => name === legacy.name);
    if (!declared) return true;
    // The operator took the name over. Only the same nodes and runtime may
    // stand behind it while the variables are still set: a different pool
    // would quietly move every run that follows the copied default.
    if (
      JSON.stringify(Object.entries(declared.nodeSelector).sort()) !==
        JSON.stringify(Object.entries(legacy.nodeSelector).sort()) ||
      declared.runtimeClassName !== legacy.runtimeClassName
    ) {
      throw new Error(
        `ARCHESTRA_ORCHESTRATOR_NODE_PLACEMENTS declares the node placement "${legacy.name}", the name that stands for the deprecated ARCHESTRA_AGENT_RUNTIME_* scheduling variables, with a different nodeSelector or runtimeClassName than those variables set. Make them the same, or remove the variables.`,
      );
    }
    return false;
  });
}

/** Names of the node placements made from the deprecated variables. */
export const LEGACY_AGENT_RUNTIME_PLACEMENT = "agent-runtime";
export const LEGACY_AGENT_RUNTIME_PRIVILEGED_PLACEMENT =
  "agent-runtime-privileged";

const declaredNodePlacements = parseNodePlacements(
  process.env.ARCHESTRA_ORCHESTRATOR_NODE_PLACEMENTS,
);
const legacyAgentRuntimeEnv = {
  nodeSelector: process.env.ARCHESTRA_AGENT_RUNTIME_NODE_SELECTOR,
  privilegedNodeSelector:
    process.env.ARCHESTRA_AGENT_RUNTIME_PRIVILEGED_NODE_SELECTOR,
  runtimeClassName: process.env.ARCHESTRA_AGENT_RUNTIME_RUNTIME_CLASS_NAME,
};
const legacyNodePlacements = legacyAgentRuntimePlacements({
  ...legacyAgentRuntimeEnv,
  declared: declaredNodePlacements,
});
/**
 * The names the deprecated variables stand for, including one the operator
 * already declares with the same nodes: its organization default is still
 * copied from the variables.
 */
const legacyNodePlacementNames = legacyAgentRuntimePlacements({
  ...legacyAgentRuntimeEnv,
  declared: [],
}).map(({ name }) => name);

const agentRuntimeImageRegistry =
  process.env.ARCHESTRA_AGENT_RUNTIME_IMAGE_REGISTRY?.trim() ||
  AGENT_CATALOG_IMAGE_REGISTRY;
const agentRuntimeImageTag =
  process.env.ARCHESTRA_AGENT_RUNTIME_IMAGE_TAG?.trim() || appVersion;

const releaseImageDigests = parseReleaseImageDigests({
  rawValue: process.env.ARCHESTRA_RELEASE_IMAGE_DIGESTS,
  appVersion,
});

const mcpServerBaseImage =
  process.env.ARCHESTRA_ORCHESTRATOR_MCP_SERVER_BASE_IMAGE ||
  pinReleaseImage({
    image: `ghcr.io/archestra-ai/mcp-server-base:${appVersion}`,
    digests: releaseImageDigests,
  });

/**
 * Default resource requests/limits applied to generated MCP server
 * containers. Ephemeral-storage governance is required so the scheduler
 * accounts for disk usage — without it nodes get over-packed until kubelet
 * DiskPressure eviction cascades kick in.
 */
const mcpServerResources = {
  requests: {
    cpu: parseK8sResourceQuantity({
      envName: "ARCHESTRA_ORCHESTRATOR_MCP_SERVER_CPU_REQUEST",
      value: process.env.ARCHESTRA_ORCHESTRATOR_MCP_SERVER_CPU_REQUEST,
      validator: isValidK8sCpuQuantity,
      defaultValue: MCP_ORCHESTRATOR_DEFAULTS.resourceRequestCpu,
    }),
    memory: parseK8sResourceQuantity({
      envName: "ARCHESTRA_ORCHESTRATOR_MCP_SERVER_MEMORY_REQUEST",
      value: process.env.ARCHESTRA_ORCHESTRATOR_MCP_SERVER_MEMORY_REQUEST,
      validator: isValidK8sMemoryQuantity,
      defaultValue: MCP_ORCHESTRATOR_DEFAULTS.resourceRequestMemory,
    }),
    ephemeralStorage: parseK8sResourceQuantity({
      envName: "ARCHESTRA_ORCHESTRATOR_MCP_SERVER_EPHEMERAL_STORAGE_REQUEST",
      value:
        process.env.ARCHESTRA_ORCHESTRATOR_MCP_SERVER_EPHEMERAL_STORAGE_REQUEST,
      validator: isValidK8sMemoryQuantity,
      defaultValue: MCP_ORCHESTRATOR_DEFAULTS.resourceRequestEphemeralStorage,
    }),
  },
  limits: {
    memory: parseK8sResourceQuantity({
      envName: "ARCHESTRA_ORCHESTRATOR_MCP_SERVER_MEMORY_LIMIT",
      value: process.env.ARCHESTRA_ORCHESTRATOR_MCP_SERVER_MEMORY_LIMIT,
      validator: isValidK8sMemoryQuantity,
      defaultValue: MCP_ORCHESTRATOR_DEFAULTS.resourceLimitMemory,
    }),
    ephemeralStorage: parseK8sResourceQuantity({
      envName: "ARCHESTRA_ORCHESTRATOR_MCP_SERVER_EPHEMERAL_STORAGE_LIMIT",
      value:
        process.env.ARCHESTRA_ORCHESTRATOR_MCP_SERVER_EPHEMERAL_STORAGE_LIMIT,
      validator: isValidK8sMemoryQuantity,
      defaultValue: MCP_ORCHESTRATOR_DEFAULTS.resourceLimitEphemeralStorage,
    }),
  },
};

// SPDX-SnippetBegin
// SPDX-SnippetCopyrightText: 2026 Archestra Inc.
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
/**
 * The pre-pull DaemonSet's own footprint. It runs `true` once per image and
 * then sleeps, so the requests are deliberately minimal — they are paid on
 * EVERY node in the cluster, and anything larger would distort scheduling for
 * the real workloads pre-pulling exists to serve.
 */
const MCP_IMAGE_PREPULL_DEFAULTS = {
  // Copied into arbitrary MCP images, so this must be static rather than
  // inheriting the chart's generic init-container BusyBox.
  bootstrapImage: "docker.io/library/busybox:1.36-musl",
  resourceRequestCpu: "10m",
  resourceRequestMemory: "16Mi",
  resourceLimitMemory: "64Mi",
} as const;

/**
 * The OPERATOR half of MCP image pre-pulling: the DaemonSet that keeps every
 * node's image cache warm so a hibernated MCP server can wake without reaching
 * the container registry.
 *
 * `enabled` is a KILL SWITCH, not a feature gate — pre-pulling follows idle
 * hibernation (operator kill switch + enterprise licence + organization
 * toggle), and this only lets an operator turn the extra per-node pod off
 * while keeping hibernation on. Hence default-on and an explicit `"false"` to
 * disable.
 *
 * `priorityClassName` is unset by default (the namespace default applies).
 * Point it at a low or negative-priority class so warming a cache can never
 * preempt a real workload.
 *
 * @public — exported for testability
 */
export const getMcpImagePrepullConfig = () => ({
  enabled:
    process.env.ARCHESTRA_ORCHESTRATOR_MCP_IMAGE_PREPULL_ENABLED?.trim() !==
    "false",
  /**
   * Image for the DaemonSet's OWN containers — the noop bootstrap and the
   * keepalive. Deliberately independent of the configurable MCP server base
   * image: that one is an operator's choice (a pinned older release, a custom
   * derivative), and assuming anything about its contents wedges every
   * pre-pull pod in init. Override alongside
   * `archestra.initContainers.busyboxImage` on clusters that mirror images.
   */
  bootstrapImage:
    process.env.ARCHESTRA_ORCHESTRATOR_MCP_IMAGE_PREPULL_BOOTSTRAP_IMAGE?.trim() ||
    MCP_IMAGE_PREPULL_DEFAULTS.bootstrapImage,
  bootstrapImagePullSecrets: Array.from(
    new Set(
      parseCommaSeparatedList(
        process.env
          .ARCHESTRA_ORCHESTRATOR_MCP_IMAGE_PREPULL_BOOTSTRAP_IMAGE_PULL_SECRETS ??
          "",
      ),
    ),
  ),
  priorityClassName:
    process.env.ARCHESTRA_ORCHESTRATOR_MCP_IMAGE_PREPULL_PRIORITY_CLASS_NAME?.trim() ||
    undefined,
  resources: {
    requests: {
      cpu: parseK8sResourceQuantity({
        envName: "ARCHESTRA_ORCHESTRATOR_MCP_IMAGE_PREPULL_CPU_REQUEST",
        value: process.env.ARCHESTRA_ORCHESTRATOR_MCP_IMAGE_PREPULL_CPU_REQUEST,
        validator: isValidK8sCpuQuantity,
        defaultValue: MCP_IMAGE_PREPULL_DEFAULTS.resourceRequestCpu,
      }),
      memory: parseK8sResourceQuantity({
        envName: "ARCHESTRA_ORCHESTRATOR_MCP_IMAGE_PREPULL_MEMORY_REQUEST",
        value:
          process.env.ARCHESTRA_ORCHESTRATOR_MCP_IMAGE_PREPULL_MEMORY_REQUEST,
        validator: isValidK8sMemoryQuantity,
        defaultValue: MCP_IMAGE_PREPULL_DEFAULTS.resourceRequestMemory,
      }),
    },
    limits: {
      memory: parseK8sResourceQuantity({
        envName: "ARCHESTRA_ORCHESTRATOR_MCP_IMAGE_PREPULL_MEMORY_LIMIT",
        value:
          process.env.ARCHESTRA_ORCHESTRATOR_MCP_IMAGE_PREPULL_MEMORY_LIMIT,
        validator: isValidK8sMemoryQuantity,
        defaultValue: MCP_IMAGE_PREPULL_DEFAULTS.resourceLimitMemory,
      }),
    },
  },
});
// SPDX-SnippetEnd

// SPDX-SnippetBegin
// SPDX-SnippetCopyrightText: 2026 Archestra Inc.
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
/**
 * The Helm release this platform was installed as, injected by the chart
 * (`ARCHESTRA_ORCHESTRATOR_HELM_RELEASE_NAME`) rather than inferred from the
 * cluster. It names cluster objects the platform creates for itself but Helm
 * does not template — today the MCP image pre-pull DaemonSet — so that two
 * releases sharing a namespace never fight over one object.
 *
 * A name that is not a valid Helm release name resolves to `undefined` rather
 * than to something approximate: the consumers of this value name a cluster
 * object with it, and a name guessed from a bad value creates a SECOND object
 * that nothing afterwards will ever look for, delete, or upgrade. Not knowing
 * is a state they can handle; being wrong is not.
 *
 * @public — exported for testability
 */
export const parseHelmReleaseName = (
  envValue: string | undefined,
): string | undefined => {
  const releaseName = envValue?.trim();
  if (!releaseName) return undefined;
  // Helm's own rule: a DNS-1123 label, at most 53 characters so the release
  // name still fits the names generated from it.
  if (!/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/.test(releaseName)) {
    logger.warn(
      `Ignoring ARCHESTRA_ORCHESTRATOR_HELM_RELEASE_NAME "${releaseName}": not a valid Helm release name (lowercase alphanumerics and "-")`,
    );
    return undefined;
  }
  if (releaseName.length > 53) {
    logger.warn(
      `Ignoring ARCHESTRA_ORCHESTRATOR_HELM_RELEASE_NAME "${releaseName}": longer than the 53 characters Helm allows`,
    );
    return undefined;
  }
  return releaseName;
};
// SPDX-SnippetEnd

/**
 * Parses an optional workload namespace setting such as
 * ARCHESTRA_AGENT_RUNTIME_K8S_NAMESPACE. A value that is not a valid Kubernetes
 * namespace name (a DNS-1123 label) is ignored with a warning, so workloads
 * keep their namespace instead of failing on every launch.
 *
 * @public — exported for testability
 */
export const parseOptionalNamespace = (
  envValue: string | undefined,
  envName: string,
): string | undefined => {
  const namespace = envValue?.trim();
  if (!namespace) return undefined;
  if (
    namespace.length > 63 ||
    !/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/.test(namespace)
  ) {
    logger.warn(
      `Ignoring ${envName} "${namespace}": not a valid Kubernetes namespace name (lowercase alphanumerics and "-", at most 63 characters)`,
    );
    return undefined;
  }
  return namespace;
};

/**
 * Private hosts and CIDRs that MCP OAuth may reach while
 * ARCHESTRA_MCP_OAUTH_ENFORCE_OUTBOUND_VALIDATION is on. Bad entries are
 * dropped loudly; the rest still apply.
 *
 * @public — exported for testability
 */
export const parseMcpOAuthAllowedPrivateDestinations = (
  envValue: string | undefined,
): PrivateDestinationAllowlist => {
  const { allowlist, invalid } = parsePrivateDestinationAllowlist(
    parseCommaSeparatedList(envValue ?? ""),
  );
  if (invalid.length > 0) {
    logger.error(
      `ARCHESTRA_MCP_OAUTH_ALLOWED_PRIVATE_DESTINATIONS ignoring entries that are not a hostname, *.domain or CIDR: ${invalid.join(", ")}`,
    );
  }
  return allowlist;
};

/**
 * Extra IPv4 CIDRs an unrestricted code sandbox may not reach. A malformed
 * entry would be rejected by the Kubernetes API when the egress NetworkPolicy
 * is applied, so drop the bad entries loudly instead: the sandbox still gets its
 * built-in RFC1918, link-local and metadata denials, and the operator sees
 * what was ignored.
 *
 * @public — exported for testability
 */
export const parseSandboxDeniedCidrs = (
  envValue: string | undefined,
): string[] => {
  const entries = parseCommaSeparatedList(envValue ?? "");
  const valid = entries.filter((entry) => IPV4_CIDR.test(entry));
  const invalid = entries.filter((entry) => !IPV4_CIDR.test(entry));
  if (invalid.length > 0) {
    logger.error(
      `ARCHESTRA_CODE_RUNTIME_ADDITIONAL_DENIED_CIDRS ignoring invalid IPv4 CIDRs: ${invalid.join(", ")}`,
    );
  }
  return valid;
};

/**
 * The Kubernetes API server CIDRs the SRE agent's MCP server may reach. Invalid
 * entries are dropped loudly: one bad entry would otherwise make the API
 * server reject the environment's whole egress policy.
 *
 * @public — exported for testability
 */
export const parseSreApiServerCidrs = (
  envValue: string | undefined,
): string[] => {
  const entries = parseCommaSeparatedList(envValue ?? "");
  const invalid = entries.filter((entry) => !isValidCidr(entry));
  if (invalid.length > 0) {
    logger.error(
      `ARCHESTRA_SRE_APISERVER_CIDRS ignoring invalid CIDRs: ${invalid.join(", ")}`,
    );
  }
  return [...new Set(entries.filter(isValidCidr))];
};

/**
 * Parses `ARCHESTRA_ORCHESTRATOR_K8S_CLUSTER_DNS_IPS`: the cluster resolver
 * address(es) MCP, agent and sandbox egress policies allow DNS to. Each entry
 * becomes a single-host ipBlock on port 53, so anything that is not one IP
 * address (a CIDR, a hostname) is dropped loudly rather than widening the rule.
 *
 * @public — exported for testability
 */
export const parseClusterDnsIps = (envValue: string | undefined): string[] => {
  const entries = parseCommaSeparatedList(envValue ?? "");
  const invalid = entries.filter((entry) => isIP(entry) === 0);
  if (invalid.length > 0) {
    logger.error(
      `ARCHESTRA_ORCHESTRATOR_K8S_CLUSTER_DNS_IPS ignoring entries that are not IP addresses: ${invalid.join(", ")}`,
    );
  }
  return entries.filter((entry) => isIP(entry) !== 0);
};

/**
 * The default workspace volume of Agent Runtime runs, read once: the
 * Kubernetes quantity a volume claim takes, and the same size in GiB.
 *
 * @public — exported for testability
 */
export function agentRuntimeWorkspaceStorage(value: string | undefined): {
  workspaceStorageSize: string;
  workspaceStorageGiB: number;
} {
  const workspaceStorageSize = parseK8sResourceQuantity({
    envName: "ARCHESTRA_AGENT_RUNTIME_WORKSPACE_STORAGE_SIZE",
    value,
    validator: isValidK8sMemoryQuantity,
    defaultValue: "20Gi",
  });
  // The validator and the parser accept the same suffixes, so a validated
  // quantity always has a byte count.
  const bytes = k8sMemoryQuantityToBytes(workspaceStorageSize) ?? 0;
  return {
    workspaceStorageSize,
    workspaceStorageGiB: gibFromMiB(bytes / 1024 ** 2),
  };
}

/**
 * Bytes in a Kubernetes memory quantity (`4Gi`, `512Mi`, `1G`, `1048576`), or
 * undefined when it is not one. Reads every suffix `isValidK8sMemoryQuantity`
 * accepts, so a validated setting always has a byte count.
 *
 * @public — exported for testability
 */
export const k8sMemoryQuantityToBytes = (
  quantity: string,
): number | undefined => {
  const match = quantity
    .trim()
    .match(/^(\d+(?:\.\d+)?)(Ki|Mi|Gi|Ti|Pi|Ei|k|K|M|G|T|P|E)?$/);
  if (!match) return undefined;
  const multipliers: Record<string, number> = {
    Ki: 1024,
    Mi: 1024 ** 2,
    Gi: 1024 ** 3,
    Ti: 1024 ** 4,
    Pi: 1024 ** 5,
    Ei: 1024 ** 6,
    k: 1000,
    K: 1000,
    M: 1000 ** 2,
    G: 1000 ** 3,
    T: 1000 ** 4,
    P: 1000 ** 5,
    E: 1000 ** 6,
  };
  // Floored because the only consumers are a cgroup limit and a byte
  // comparison, neither of which takes a fraction.
  return Math.floor(Number(match[1]) * (match[2] ? multipliers[match[2]] : 1));
};

/**
 * Parse a `key=value,key2=value2` label selector into matchLabels. A malformed
 * entry falls back to the default rather than silently producing a selector
 * that matches nothing — an egress policy selecting no destination would leave
 * every runner unable to reach the platform.
 *
 * @public — exported for testability
 */
export function parseLabelSelector(
  value: string | undefined,
  defaultValue: Record<string, string>,
  envName = "ARCHESTRA_AGENT_RUNTIME_PLATFORM_POD_SELECTOR",
): Record<string, string> {
  const raw = value?.trim();
  if (!raw) return defaultValue;
  const parsed: Record<string, string> = {};
  for (const pair of raw.split(",")) {
    const [key, ...rest] = pair.split("=");
    const label = key?.trim();
    const labelValue = rest.join("=").trim();
    if (!label || !labelValue) {
      logger.error(
        `${envName} is not a key=value list (${raw}); using the default`,
      );
      return defaultValue;
    }
    parsed[label] = labelValue;
  }
  return parsed;
}

const IPV4_CIDR =
  /^((25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\/(3[0-2]|[12]?\d)$/;

/**
 * Whether the code execution sandbox is enabled: `ARCHESTRA_CODE_RUNTIME_ENABLED`
 * is `true` and the orchestrator (Kubernetes) is configured, since every
 * sandbox is a pod. Requiring the explicit flag keeps an orchestrator set up
 * only for MCP server pods from starting sandboxes.
 *
 * The K8s-configured test mirrors `isK8sConfigured()` (`k8s/shared.ts`) but is
 * computed from raw env here: `k8s/shared.ts` imports this config module at load,
 * so importing it back would be a circular dependency.
 *
 * @public — exported for testability
 */
export const isCodeRuntimeEnabled = ({
  codeRuntimeEnabledEnv,
  kubeconfig,
  loadKubeconfigFromCurrentCluster,
  orchestratorEnabledEnv,
  orchestratorBackend = "kubernetes",
}: {
  codeRuntimeEnabledEnv: string | undefined;
  kubeconfig: string | undefined;
  loadKubeconfigFromCurrentCluster: string | undefined;
  orchestratorEnabledEnv?: string | undefined;
  orchestratorBackend?: "kubernetes" | "docker";
}): boolean => {
  const k8sConfigured =
    orchestratorBackend === "kubernetes" &&
    orchestratorEnabledEnv !== "false" &&
    (loadKubeconfigFromCurrentCluster === "true" ||
      (kubeconfig?.trim().length ?? 0) > 0);
  return codeRuntimeEnabledEnv === "true" && k8sConfigured;
};

const LLM_PROXY_PLUGIN_NAMES = ["appa"] as const;
type LlmProxyPluginName = (typeof LLM_PROXY_PLUGIN_NAMES)[number];

/**
 * Parses the startup-only allowlist and always registers APPA.
 * @public — exported for testability
 */
export function parseLlmProxyPlugins(
  value: string | undefined,
): LlmProxyPluginName[] {
  const plugins = parseCommaSeparatedList(value ?? "");
  const invalid = plugins.filter(
    (plugin) => !(LLM_PROXY_PLUGIN_NAMES as readonly string[]).includes(plugin),
  );
  if (invalid.length > 0) {
    throw new Error(
      `ARCHESTRA_LLM_PROXY_PLUGINS contains unsupported plugin names: ${invalid.join(", ")}. Supported values: ${LLM_PROXY_PLUGIN_NAMES.join(", ")}`,
    );
  }
  if (new Set(plugins).size !== plugins.length) {
    throw new Error("ARCHESTRA_LLM_PROXY_PLUGINS must not contain duplicates");
  }
  if (!plugins.includes("appa")) plugins.push("appa");
  return plugins as LlmProxyPluginName[];
}

const MIN_OPENAPPA_OFFER_SIGNING_SECRET_LENGTH = 32;
const OFFER_SIGNING_DOMAIN = "archestra.openappa.offer-signing.v1";

/**
 * OpenAPPA is available on every deployment, independently of beta features.
 * Enforcement is controlled separately by the deployment's Guardrails setting.
 * @public — exported for testability
 */
export function parseOpenAppaConfig({
  yellEnabled,
  yellForwardingEnabled,
  offerSigningSecret,
  postgresMaxConnections,
  cacheMaxBytes,
  reviewSummaryProvider,
  reviewSummaryModel,
  authSecret,
  humanApprovalMode,
  policyCheckName,
  selfService,
  selfServiceAutoMerge,
}: {
  humanApprovalMode?: string;
  policyCheckName?: string;
  selfService?: string;
  selfServiceAutoMerge?: string;
  yellEnabled?: string;
  yellForwardingEnabled?: string;
  offerSigningSecret?: string;
  postgresMaxConnections?: string;
  cacheMaxBytes?: string;
  reviewSummaryProvider?: string;
  reviewSummaryModel?: string;
  authSecret?: string;
} = {}) {
  const forwarding = yellForwardingEnabled?.trim() ?? "";
  if (forwarding !== "" && forwarding !== "true" && forwarding !== "false") {
    throw new Error(
      "ARCHESTRA_OPENAPPA_YELL_FORWARDING_ENABLED must be true or false",
    );
  }
  const dedicated = offerSigningSecret ?? "";
  if (
    dedicated.length > 0 &&
    dedicated.length < MIN_OPENAPPA_OFFER_SIGNING_SECRET_LENGTH
  ) {
    throw new Error(
      `ARCHESTRA_OPENAPPA_OFFER_SIGNING_SECRET must be at least ${MIN_OPENAPPA_OFFER_SIGNING_SECRET_LENGTH} characters`,
    );
  }
  // Derives from the session authentication secret when no dedicated key is set.
  // Uses a domain-separated HMAC so the key never collides with session or MRTR keys.
  const secret = dedicated || deriveOfferSigningSecret(authSecret);
  if (secret.length === 0) {
    logger.warn(
      "OpenAPPA is enabled without a signing key. Signed delegation, history-based trajectory recovery, and peer inbox calls are unavailable. Set ARCHESTRA_OPENAPPA_OFFER_SIGNING_SECRET or configure an auth secret to use those paths.",
    );
  }
  // Release 1.4 sets the person approval only here. While set it overrides
  // the stored setting, so a cluster upgraded from 1.4 keeps the behaviour it
  // was configured for.
  const humanApprovalModeOverride = optionalChoice(
    "humanApprovalModeOverride",
    OPENAPPA_HUMAN_APPROVAL_MODE_VARIABLE,
    humanApprovalMode,
    ["block", "unattended", "everywhere"] as const,
  );
  const reviewSummary = parseOpenAppaReviewSummary({
    provider: reviewSummaryProvider,
    model: reviewSummaryModel,
  });
  // Whether an MCP server's editors change its own Guardrails rules through
  // Git sync. Release 1.4 sets it only here; from 1.5 on, while it is set it
  // overrides the setting saved with the Git sync source, so a cluster
  // upgraded from 1.4 keeps the behaviour it was configured for.
  const selfServiceOverride = optionalChoice(
    "selfService",
    OPENAPPA_SELF_SERVICE_VARIABLE,
    selfService,
    ["enabled", "disabled"] as const,
  );
  // Whether the GitHub App merges a self-served rules pull request once its
  // policy check passes. While set, it overrides the saved setting.
  const selfServiceAutoMergeOverride = optionalChoice(
    "selfServiceAutoMerge",
    OPENAPPA_SELF_SERVICE_AUTO_MERGE_VARIABLE,
    selfServiceAutoMerge,
    ["enabled", "disabled"] as const,
  );
  return {
    enabled: true,
    policyCheckName: parseOpenAppaPolicyCheckName(policyCheckName),
    ...humanApprovalModeOverride,
    ...selfServiceOverride,
    ...selfServiceAutoMergeOverride,
    yellEnabled: (yellEnabled ?? "true") === "true",
    // External diagnostic delivery requires its own opt-in in every environment.
    yellForwardingEnabled: forwarding === "true",
    offerSigningSecret: secret,
    cacheMaxBytes: parseOpenAppaCacheMaxBytes(cacheMaxBytes),
    postgresMaxConnections: parseOpenAppaPostgresMaxConnections(
      postgresMaxConnections,
    ),
    // Omitted (not `undefined`) when disabled so exact-shape consumers and
    // tests do not observe a key for a feature that is off.
    ...(reviewSummary ? { reviewSummary } : {}),
  };
}

/** The variable that overrides the deployment's person approval while set. */
export const OPENAPPA_HUMAN_APPROVAL_MODE_VARIABLE =
  "ARCHESTRA_OPENAPPA_HUMAN_APPROVAL_MODE";

/** The variable that turns self-service Guardrails on or off for the deployment. */
export const OPENAPPA_SELF_SERVICE_VARIABLE = "ARCHESTRA_OPENAPPA_SELF_SERVICE";

/** The variable that turns auto-merge of self-served pull requests on or off. */
export const OPENAPPA_SELF_SERVICE_AUTO_MERGE_VARIABLE =
  "ARCHESTRA_OPENAPPA_SELF_SERVICE_AUTO_MERGE";

/** An unset or empty variable sets nothing; any other value must be a choice. */
function optionalChoice<
  K extends string,
  const T extends readonly [string, ...string[]],
>(
  key: K,
  name: string,
  value: string | undefined,
  choices: T,
): { [P in K]?: T[number] } {
  const trimmed = value?.trim() ?? "";
  if (trimmed === "") return {};
  if (!choices.includes(trimmed)) {
    throw new Error(`${name} must be one of: ${choices.join(", ")}`);
  }
  return { [key]: trimmed } as { [P in K]?: T[number] };
}

function deriveOfferSigningSecret(authSecret: string | undefined): string {
  if (!authSecret) return "";
  return createHmac("sha256", authSecret)
    .update(OFFER_SIGNING_DOMAIN)
    .digest("base64url");
}

const DEFAULT_OPENAPPA_POSTGRES_MAX_CONNECTIONS = 12;
const MAX_OPENAPPA_POSTGRES_MAX_CONNECTIONS = 64;

function parseOpenAppaCacheMaxBytes(value?: string): number {
  const defaultBytes = 256 * 1024 * 1024;
  const trimmed = value?.trim();
  if (!trimmed) return defaultBytes;

  const bytes = Number(trimmed);
  if (/^\d+$/.test(trimmed) && bytes <= 0xffff_ffff) return bytes;

  logger.warn(
    `Invalid ARCHESTRA_OPENAPPA_CACHE_MAX_BYTES, using default ${defaultBytes}`,
  );
  return defaultBytes;
}

function parseOpenAppaPostgresMaxConnections(envValue?: string): number {
  return parsePoolSize({
    envValue,
    envName: "ARCHESTRA_OPENAPPA_POSTGRES_MAX_CONNECTIONS",
    defaultValue: DEFAULT_OPENAPPA_POSTGRES_MAX_CONNECTIONS,
    maxValue: MAX_OPENAPPA_POSTGRES_MAX_CONNECTIONS,
  });
}

/**
 * @deprecated Removed in 1.6.0; the review summary model is picked in
 * Guardrails settings, which wins over these variables. At startup the pair is
 * saved there when an organization key serves the model
 * (migrateReviewSummaryEnvSelection).
 *
 * Explicit opt-in model for OpenAPPA review summaries. Both variables must be
 * set together; both blank keeps summaries disabled. The provider must be a
 * chat-capable supported provider, and its credentials come from the existing
 * provider configuration (e.g. ARCHESTRA_CHAT_KIMI_API_KEY) — never inferred
 * from the organization's default provider. Validation errors name variables
 * only, never credential values.
 */
/**
 * The name of the check Archestra posts on the policy repository's pull
 * requests, and of the branch ruleset that requires it. Carries no product
 * name by default, so a white-labeled deployment shows its users none.
 * @public — exported for testability
 */
export function parseOpenAppaPolicyCheckName(value?: string): string {
  const name = value?.trim() ?? "";
  if (name === "") return "Check OpenAPPA Guardrails";
  if (name.length > 100)
    throw new Error(
      "ARCHESTRA_OPENAPPA_POLICY_CHECK_NAME must be at most 100 characters",
    );
  return name;
}

function parseOpenAppaReviewSummary({
  provider,
  model,
}: {
  provider?: string;
  model?: string;
}): { provider: SupportedProvider; model: string } | undefined {
  const trimmedProvider = provider?.trim() ?? "";
  const trimmedModel = model?.trim() ?? "";
  if (trimmedProvider.length === 0 && trimmedModel.length === 0) {
    return undefined;
  }
  if (trimmedProvider.length === 0 || trimmedModel.length === 0) {
    throw new Error(
      "ARCHESTRA_OPENAPPA_REVIEW_SUMMARY_PROVIDER and ARCHESTRA_OPENAPPA_REVIEW_SUMMARY_MODEL must be set together. Set both to enable review summaries, or unset both to keep them disabled.",
    );
  }
  if (!(SupportedProviders as readonly string[]).includes(trimmedProvider)) {
    throw new Error(
      `ARCHESTRA_OPENAPPA_REVIEW_SUMMARY_PROVIDER "${trimmedProvider}" is not a supported provider. Supported values: ${SupportedProviders.join(", ")}`,
    );
  }
  const supportedProvider = trimmedProvider as SupportedProvider;
  if (!providerSupportsChat(supportedProvider)) {
    throw new Error(
      `ARCHESTRA_OPENAPPA_REVIEW_SUMMARY_PROVIDER "${trimmedProvider}" does not support chat completions. Choose a chat provider such as anthropic, openai, or kimi.`,
    );
  }
  return { provider: supportedProvider, model: trimmedModel };
}

const orchestratorBackend = parseOrchestratorBackend(
  process.env.ARCHESTRA_ORCHESTRATOR_BACKEND,
);
const orchestratorEnabled =
  process.env.ARCHESTRA_ORCHESTRATOR_ENABLED !== "false";

// The code execution sandbox (run_command / upload_file / download_file, plus
// skill activation-mounts) runs each sandbox as a pod. It is independent of the
// skills *read* feature: skills can be listed/activated/read with it off.
const codeRuntimeEnabled = isCodeRuntimeEnabled({
  codeRuntimeEnabledEnv: process.env.ARCHESTRA_CODE_RUNTIME_ENABLED,
  kubeconfig: process.env.ARCHESTRA_ORCHESTRATOR_KUBECONFIG,
  loadKubeconfigFromCurrentCluster:
    process.env.ARCHESTRA_ORCHESTRATOR_LOAD_KUBECONFIG_FROM_CURRENT_CLUSTER,
  orchestratorEnabledEnv: process.env.ARCHESTRA_ORCHESTRATOR_ENABLED,
  orchestratorBackend,
});

// Deprecated ARCHESTRA_FILE_STORAGE_* selection, read only to create a blob
// provider from it at startup.
const fileStorageProvider = parseFileStorageProvider(
  process.env.ARCHESTRA_FILE_STORAGE_PROVIDER,
);
const fileStorageS3Config = parseFileStorageS3Config({
  provider: fileStorageProvider,
  env: {
    bucket: process.env.ARCHESTRA_FILE_STORAGE_S3_BUCKET,
    region: process.env.ARCHESTRA_FILE_STORAGE_S3_REGION,
    endpoint: process.env.ARCHESTRA_FILE_STORAGE_S3_ENDPOINT,
    forcePathStyle: process.env.ARCHESTRA_FILE_STORAGE_S3_FORCE_PATH_STYLE,
    accessKeyId: process.env.ARCHESTRA_FILE_STORAGE_S3_ACCESS_KEY_ID,
    secretAccessKey: process.env.ARCHESTRA_FILE_STORAGE_S3_SECRET_ACCESS_KEY,
    keyPrefix: process.env.ARCHESTRA_FILE_STORAGE_S3_KEY_PREFIX,
  },
});

const authSessionSecret =
  process.env.ARCHESTRA_AUTH_SESSION_SECRET?.trim() ||
  process.env.ARCHESTRA_AUTH_SECRET;

const openappa = parseOpenAppaConfig({
  yellEnabled: process.env.ARCHESTRA_OPENAPPA_YELL_ENABLED,
  humanApprovalMode: process.env.ARCHESTRA_OPENAPPA_HUMAN_APPROVAL_MODE,
  policyCheckName: process.env.ARCHESTRA_OPENAPPA_POLICY_CHECK_NAME,
  selfService: process.env.ARCHESTRA_OPENAPPA_SELF_SERVICE,
  selfServiceAutoMerge: process.env.ARCHESTRA_OPENAPPA_SELF_SERVICE_AUTO_MERGE,
  yellForwardingEnabled: process.env.ARCHESTRA_OPENAPPA_YELL_FORWARDING_ENABLED,
  offerSigningSecret: process.env.ARCHESTRA_OPENAPPA_OFFER_SIGNING_SECRET,
  postgresMaxConnections:
    process.env.ARCHESTRA_OPENAPPA_POSTGRES_MAX_CONNECTIONS,
  cacheMaxBytes: process.env.ARCHESTRA_OPENAPPA_CACHE_MAX_BYTES,
  reviewSummaryProvider: process.env.ARCHESTRA_OPENAPPA_REVIEW_SUMMARY_PROVIDER,
  reviewSummaryModel: process.env.ARCHESTRA_OPENAPPA_REVIEW_SUMMARY_MODEL,
  authSecret: authSessionSecret,
});
const llmProxyPlugins = parseLlmProxyPlugins(
  process.env.ARCHESTRA_LLM_PROXY_PLUGINS,
);

/** @public — validated directly by configuration tests. */
export function parseShutdownSeconds(
  value: string | undefined,
  fallback: number,
  minimum = 1,
  maximum = 86400,
): number {
  if (value === undefined) return fallback;
  if (
    !/^\d+$/.test(value) ||
    !Number.isSafeInteger(Number(value)) ||
    Number(value) < minimum ||
    Number(value) > maximum
  ) {
    throw new Error(
      `Shutdown durations must be integer seconds between ${minimum} and ${maximum}`,
    );
  }
  return Number(value);
}

/** Validate resolved Secret/ConfigMap values before the server accepts work. */
export function validateShutdownPodGrace(
  podGraceSeconds: number | undefined,
  drainSeconds: number,
  cleanupSeconds: number,
  workerSeconds: number,
): void {
  if (podGraceSeconds === undefined) return;
  const required = Math.max(drainSeconds, workerSeconds) + cleanupSeconds + 40;
  if (podGraceSeconds < required) {
    throw new Error(
      `Pod shutdown grace is ${podGraceSeconds}s but resolved shutdown durations require at least ${required}s. Increase archestra.terminationGracePeriodSeconds or reduce the configured shutdown durations.`,
    );
  }
}

const config = {
  shutdown: {
    podGraceSeconds:
      process.env.ARCHESTRA_SERVER_POD_GRACE_SECONDS === undefined
        ? undefined
        : parseShutdownSeconds(
            process.env.ARCHESTRA_SERVER_POD_GRACE_SECONDS,
            120,
            1,
            Number.MAX_SAFE_INTEGER,
          ),
    drainSeconds: parseShutdownSeconds(
      process.env.ARCHESTRA_SERVER_REQUEST_DRAIN_SECONDS,
      60,
    ),
    cleanupSeconds: parseShutdownSeconds(
      process.env.ARCHESTRA_SERVER_SHUTDOWN_CLEANUP_SECONDS,
      20,
      5,
    ),
  },
  openappa,
  frontendBaseUrl,
  agentIdentity: {
    spiffeTrustDomain: parseSpiffeTrustDomain({
      rawValue: process.env.ARCHESTRA_AGENT_IDENTITY_SPIFFE_TRUST_DOMAIN,
      frontendBaseUrl,
    }),
  },
  api: {
    host: isDevelopment ? "127.0.0.1" : "0.0.0.0",
    /** See {@link parseListenPorts}. */
    port: listenPorts.port,
    deprecatedPorts: listenPorts.deprecatedPorts,
    name: DEFAULT_APP_NAME,
    version: normalizeVersion(appVersion),
    corsOrigins: getCorsOrigins(),
    apiKeyAuthorizationHeaderName: "Authorization",
    /**
     * Maximum request body size for LLM proxy and chat routes.
     * Default Fastify limit is 1MB, which is too small for long conversations
     * with large context windows (100k+ tokens) or file attachments.
     * Configurable via ARCHESTRA_API_BODY_LIMIT environment variable.
     */
    bodyLimit: parseBodyLimit(
      process.env.ARCHESTRA_API_BODY_LIMIT,
      DEFAULT_BODY_LIMIT,
    ),
    trustProxy: parseTrustProxy(process.env.ARCHESTRA_TRUST_PROXY),
    /**
     * How long an idle keep-alive connection is held open before the server
     * closes it. Must stay above the keep-alive timeout of anything proxying
     * this server — see {@link parseKeepAliveTimeoutMs}. Configurable via
     * ARCHESTRA_HTTP_KEEP_ALIVE_TIMEOUT_MS.
     */
    keepAliveTimeoutMs: parseKeepAliveTimeoutMs(
      process.env.ARCHESTRA_HTTP_KEEP_ALIVE_TIMEOUT_MS,
      DEFAULT_KEEP_ALIVE_TIMEOUT_MS,
    ),
    /**
     * When set, a dedicated Fastify listener additionally serves the
     * publicly-exposable endpoints (currently the MS Teams incoming webhook)
     * on this port. Same handlers as the main API port — just an alias, so a
     * firewall can expose only these endpoints publicly without exposing the
     * whole API. The main API port keeps serving them either way.
     */
    publicEndpointsPort: parseOptionalPort({
      envVarName: "ARCHESTRA_PUBLIC_ENDPOINTS_PORT",
      envValue: process.env.ARCHESTRA_PUBLIC_ENDPOINTS_PORT,
    }),
  },
  websocket: {
    path: "/ws",
  },
  mcpOAuth: {
    // Deployment-operator opt-in; compatibility must remain the default.
    enforceOutboundValidation:
      process.env.ARCHESTRA_MCP_OAUTH_ENFORCE_OUTBOUND_VALIDATION === "true",
    // Private destinations the enforced mode may still reach; unused without it.
    allowedPrivateDestinations: parseMcpOAuthAllowedPrivateDestinations(
      process.env.ARCHESTRA_MCP_OAUTH_ALLOWED_PRIVATE_DESTINATIONS,
    ),
    /**
     * Public URL of this instance's Client ID Metadata Document, for an
     * instance whose frontend URL authorization servers cannot reach. Unset:
     * the document's own URL under the frontend URL.
     */
    clientMetadataUrl: parseMcpOAuthClientMetadataUrl(
      process.env.ARCHESTRA_MCP_OAUTH_CLIENT_METADATA_URL,
    ),
    /** `client_name` of the document. Unset: the instance's brand name. */
    clientName: parseMcpOAuthClientName(
      process.env.ARCHESTRA_MCP_OAUTH_CLIENT_NAME,
    ),
  },
  mcpGateway: {
    endpoint: "/v1/mcp",
    /**
     * Per-request timeout (ms) for an upstream MCP tool call made through the
     * gateway. The MCP SDK defaults to 60s, which is too short for tools that
     * do slow work (long-running scrapers, report builders, etc.). Raise this
     * env var to give such tools more time before the request times out.
     */
    toolCallTimeoutMs: parsePositiveInt(
      process.env.ARCHESTRA_MCP_GATEWAY_TOOL_CALL_TIMEOUT_MS,
      60000,
    ),
    /**
     * Largest single JSON-RPC message (bytes) accepted from a stdio MCP server
     * running in Kubernetes. A larger reply fails only the tool call it
     * answers. The default matches the MCP SDK's stdio buffer limit.
     */
    stdioMaxMessageBytes: parsePositiveInt(
      process.env.ARCHESTRA_MCP_GATEWAY_STDIO_MAX_MESSAGE_BYTES,
      10 * 1024 * 1024,
    ),
    // SPDX-SnippetBegin
    // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
    // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
    /**
     * How long (ms) a tool call holds its reply open while the MCP server
     * behind it wakes from idle hibernation, before being answered with the
     * retryable "still starting, retry shortly" result. Deliberately
     * independent of `toolCallTimeoutMs`, which governs the dispatched call
     * and only starts counting once the woken server has accepted it. Keep
     * this under the calling clients' own request timeouts, or the client
     * aborts first and sees a transport error instead of the retryable
     * answer.
     */
    wakeWaitTimeoutMs: parsePositiveInt(
      process.env.ARCHESTRA_MCP_GATEWAY_WAKE_WAIT_TIMEOUT_MS,
      30_000,
    ),
    // SPDX-SnippetEnd
    /**
     * How long (ms) one `subscriptions/listen` stream stays open before the
     * gateway ends it with a complete result. 0, the default, leaves the
     * stream open until the client disconnects. A positive value is a limited
     * mitigation for a proxy hard cap, not a universal fix: a client may open
     * another listen, but the protocol does not require it, and a client can
     * stop after repeated ends. This process does not know the proxy maximum.
     * Keep a positive value strictly below that cap. Invalid and oversized
     * values fall back to 0 rather than collapsing to 1ms.
     */
    subscriptionMaxDurationMs: parseBoundedTimeoutMs(
      process.env.ARCHESTRA_MCP_GATEWAY_SUBSCRIPTION_MAX_DURATION_MS,
      0,
    ),
  },
  mcpBridge: {
    /**
     * Longest time (ms) a tunnel client's poll is held open while its queue is
     * empty. Keep it below the timeout of the load balancer in front of the
     * API, or the load balancer cuts every idle poll.
     */
    pollMaxWaitMs: parsePositiveInt(
      process.env.ARCHESTRA_MCP_BRIDGE_POLL_MAX_WAIT_MS,
      8000,
    ),
  },
  archestraCli: {
    /**
     * Folder with the `archestra` programs the Connect page offers for
     * download, one file per target named `archestra-<target>` (for example
     * `archestra-darwin-arm64`, or `archestra-windows-x86_64.exe` on Windows),
     * and `manifest.json` with their version. The default is where the
     * platform image puts them; a deployment that runs outside the image (a
     * dev stack) has no such folder and offers no download.
     */
    downloadDir: process.env.ARCHESTRA_CLI_DIR?.trim() || "/app/archestra-cli",
    /**
     * Serve the newest `archestra-desktop-v*` release on GitHub instead of
     * the one the image pins, as soon as it is published. For an internal
     * deployment that tracks main (staging); a customer deployment keeps the
     * pinned release, which works without GitHub. A release older than the
     * pinned one is never served.
     */
    followLatestRelease:
      process.env.ARCHESTRA_CLI_FOLLOW_LATEST_RELEASE?.trim().toLowerCase() ===
      "true",
  },
  mcpServer: {
    /**
     * Opt-in periodic re-discovery of installed MCP servers' tools. Every N
     * minutes each installed server's catalog tool snapshot is re-synced from
     * the live server (add/update/remove — same as the reload-tools endpoint,
     * no pod restart). Unset or 0 disables the refresher (the default).
     */
    toolsRefreshIntervalMinutes: parsePositiveInt(
      process.env.ARCHESTRA_MCP_SERVER_TOOLS_REFRESH_INTERVAL_MINUTES,
      0,
    ),
  },
  skillMarketplace: {
    endpoint: SKILL_MARKETPLACE_PREFIX,
    /**
     * Cache directory for materialized share-link git repos. The cache is a
     * derived view of the `skill_share_link_revision` history — wiping it is
     * safe and replays produce byte-identical SHAs. For prod, point this at a
     * persistent volume so reboots don't trigger an unnecessary rebuild.
     */
    cacheDir:
      process.env.ARCHESTRA_SKILL_MARKETPLACE_CACHE_DIR?.trim() ||
      path.join(homedir(), ".archestra", "skill-marketplace-cache"),
  },
  /**
   * Agent Runtime: delegated Agent tasks run in one Kubernetes pod each and
   * remain attachable and steerable while they run. Available whenever the
   * orchestrator's cluster answers (see `k8s/agent-runtime/sandbox-api`).
   */
  agentRuntime: {
    /**
     * Deprecated: the namespace for Agent Runtime pods is an organization
     * setting now. At startup this value is copied into that setting once
     * (services/agent-runtime-placement-env-migration.ts); it stays one of
     * the namespaces the platform may use. Removed in 1.7.0.
     */
    namespace: parseOptionalNamespace(
      process.env.ARCHESTRA_AGENT_RUNTIME_K8S_NAMESPACE,
      "ARCHESTRA_AGENT_RUNTIME_K8S_NAMESPACE",
    ),
    /** Ready spare workspaces per compatible runtime configuration. */
    warmPoolSize: parseNonNegativeInt(
      process.env.ARCHESTRA_AGENT_RUNTIME_WARM_POOL_SIZE,
      0,
    ),
    warmPoolMaxPools: parsePositiveInt(
      process.env.ARCHESTRA_AGENT_RUNTIME_WARM_POOL_MAX_POOLS,
      4,
    ),
    /**
     * Privileged pods have node-level impact. Agent administrators cannot
     * enable them unless the deployment operator explicitly opts in too.
     */
    allowPrivileged:
      process.env.ARCHESTRA_AGENT_RUNTIME_ALLOW_PRIVILEGED === "true",
    /**
     * Maintained catalog images (Claude Code, Codex, ...). Operators mirroring
     * them can move the registry and pin the tag; the tag otherwise is the
     * platform version, pinned to the digest its release shipped with.
     */
    catalogImages: Object.fromEntries(
      Object.entries(
        getAgentCatalogImages({
          registry: agentRuntimeImageRegistry,
          tag: agentRuntimeImageTag,
        }),
      ).map(([id, image]) => [
        id,
        pinReleaseImage({ image, digests: releaseImageDigests }),
      ]),
    ) as ReturnType<typeof getAgentCatalogImages>,
    /**
     * Pre-pull catalog images onto every runtime node at startup and on
     * each platform version, so a cold-started Agent does not wait on a
     * multi-GB pull. See `imagePrefetchScope` for which images.
     */
    imagePrefetchEnabled:
      process.env.ARCHESTRA_AGENT_RUNTIME_IMAGE_PREFETCH_ENABLED !== "false",
    /**
     * Which catalog images the prefetch pulls: `all` (the default) pulls the
     * whole catalog, so a first run of any template starts warm; `in-use`
     * pulls only the catalog images some Agent launches, which keeps a
     * single-node cluster (Tilt) from pulling eight multi-GB images.
     */
    imagePrefetchScope: parseAgentImagePrefetchScope(
      process.env.ARCHESTRA_AGENT_RUNTIME_IMAGE_PREFETCH_SCOPE,
    ),
    /** Fallback lifetime cap for Agent Runtime runs whose agent sets none. */
    defaultTtlHours: parsePositiveInt(
      process.env.ARCHESTRA_AGENT_RUNTIME_DEFAULT_TTL_HOURS,
      24,
    ),
    /**
     * Fallback idle stop for Agent Runtime runs whose agent sets none. An idle run is
     * stopped rather than scaled to zero: its in-memory session state cannot
     * survive the pod, so the loss is made explicit instead of silent. The
     * workspace volume stays, so continuing the run starts a pod on the same
     * files; a short default gives an idle run's CPU and memory back soon.
     */
    defaultIdleTimeoutMinutes: parsePositiveInt(
      process.env.ARCHESTRA_AGENT_RUNTIME_DEFAULT_IDLE_TIMEOUT_MINUTES,
      15,
    ),
    /**
     * Continue a turn whose pod was lost (a node reclaimed or drained, an
     * eviction) with a new turn in the same workspace, instead of leaving the
     * run failed until someone continues it. See `auto-continue.ts`.
     */
    autoContinueInterruptedTurns:
      process.env.ARCHESTRA_AGENT_RUNTIME_AUTO_CONTINUE_INTERRUPTED_TURNS ===
      "true",
    // `workspaceStorageSize` (the quantity a volume claim takes) and
    // `workspaceStorageGiB` (the same size in GiB, which runs and the tier
    // settings are told): the volume of a run whose tier sets none.
    ...agentRuntimeWorkspaceStorage(
      process.env.ARCHESTRA_AGENT_RUNTIME_WORKSPACE_STORAGE_SIZE,
    ),
    workspaceStorageClass:
      process.env.ARCHESTRA_AGENT_RUNTIME_WORKSPACE_STORAGE_CLASS?.trim() ||
      undefined,
    /**
     * The sidecar in every run Pod that holds the run's Archestra credentials,
     * so the agent container never does. It comes from the same registry and
     * tag as the maintained Agent images, so a mirror or a development build
     * of those carries it too, and is pinned to the digest its release
     * shipped with.
     */
    egressImage:
      process.env.ARCHESTRA_AGENT_RUNTIME_EGRESS_IMAGE?.trim() ||
      pinReleaseImage({
        image: `${agentRuntimeImageRegistry.replace(/\/+$/, "")}/runtime-egress:${agentRuntimeImageTag}`,
        digests: releaseImageDigests,
      }),
    /**
     * Base URL an Agent Runtime pod uses to reach this deployment's LLM
     * proxy and MCP gateway. Must be reachable from inside the cluster, so it
     * defaults to the internal API URL rather than the browser-facing one.
     *
     * Empty means Agent Runtime runs cannot start: a session which silently
     * bypasses the proxy loses all observability, so a missing URL fails the
     * spawn loudly instead of falling back to a direct provider call.
     */
    platformBaseUrl:
      process.env.ARCHESTRA_AGENT_RUNTIME_PLATFORM_BASE_URL?.trim() ||
      process.env.ARCHESTRA_INTERNAL_API_BASE_URL?.trim() ||
      "",
    /**
     * Selects the platform's own API-serving pods, so a run's egress policy
     * can allow exactly that destination and nothing else. The default is the
     * dedicated label the Helm chart stamps on the platform API deployment.
     * Override it if your deployment labels API pods differently. Worker pods
     * are not API destinations.
     */
    platformPodSelector: parseLabelSelector(
      process.env.ARCHESTRA_AGENT_RUNTIME_PLATFORM_POD_SELECTOR,
      { "archestra.io/platform-api": "true" },
    ),
    /**
     * How long a launched run may stay Pending before it is declared failed.
     * Covers node scale-up of a dedicated (scale-to-zero) Agent Runtime pool plus a
     * cold multi-GB image pull, which together overran the old fixed 5-minute
     * limit; a genuinely unavailable image just takes this long to surface.
     */
    podStartTimeoutSeconds: parsePositiveInt(
      process.env.ARCHESTRA_AGENT_RUNTIME_POD_START_TIMEOUT_SECONDS,
      600,
    ),
    /**
     * Minutes a working turn may go without the agent reaching a model before
     * the turn is stopped as stalled; 0 turns the check off. An agent that
     * hangs keeps its pod healthy and writes no result, so without this the
     * run holds its pod until its maximum duration. See `stall-watch.ts`.
     */
    stallTimeoutMinutes: parseStallTimeoutMinutes(
      process.env.ARCHESTRA_AGENT_RUNTIME_STALL_TIMEOUT_MINUTES,
    ),
    /** How often the reconciler syncs run state and applies TTL/idle stops. */
    reconcileIntervalSeconds: parsePositiveInt(
      process.env.ARCHESTRA_AGENT_RUNTIME_RECONCILE_INTERVAL_SECONDS,
      30,
    ),
    /**
     * Maximum uncompressed PTY bytes retained as a complete transcript. Runs
     * beyond it keep the bounded tail and report that the full transcript was
     * truncated instead of allowing one noisy TUI to exhaust backend memory.
     */
    transcriptMaxBytes: parsePositiveInt(
      process.env.ARCHESTRA_AGENT_RUNTIME_TRANSCRIPT_MAX_BYTES,
      250 * 1024 * 1024,
    ),
  },
  git: {
    binaryPath: process.env.ARCHESTRA_GIT_BINARY_PATH?.trim() || "git",
  },
  a2aGateway: {
    endpoint: "/v1/a2a",
  },
  a2aV2Gateway: {
    endpoint: "/v2/a2a",
    /**
     * How long a terminal A2A task is retained before the reaper deletes it
     * (with its artifacts and stream events). Its messages are detached
     * first, so the conversation history they belong to is never affected.
     * 0 keeps tasks forever.
     */
    taskRetentionDays: parseNonNegativeInt(
      process.env.ARCHESTRA_A2A_TASK_RETENTION_DAYS,
      90,
    ),
  },
  agents: {
    incomingEmail: {
      provider: parseIncomingEmailProvider(),
      outlook: {
        tenantId:
          process.env.ARCHESTRA_AGENTS_INCOMING_EMAIL_OUTLOOK_TENANT_ID || "",
        clientId:
          process.env.ARCHESTRA_AGENTS_INCOMING_EMAIL_OUTLOOK_CLIENT_ID || "",
        clientSecret:
          process.env.ARCHESTRA_AGENTS_INCOMING_EMAIL_OUTLOOK_CLIENT_SECRET ||
          "",
        mailboxAddress:
          process.env.ARCHESTRA_AGENTS_INCOMING_EMAIL_OUTLOOK_MAILBOX_ADDRESS ||
          "",
        emailDomain:
          process.env.ARCHESTRA_AGENTS_INCOMING_EMAIL_OUTLOOK_EMAIL_DOMAIN ||
          undefined,
        webhookUrl:
          process.env.ARCHESTRA_AGENTS_INCOMING_EMAIL_OUTLOOK_WEBHOOK_URL ||
          undefined,
      },
    },
  },
  auth: {
    // Session-signing secret (better-auth session/cookie HMAC). Prefer the
    // dedicated ARCHESTRA_AUTH_SESSION_SECRET; fall back to the legacy combined
    // ARCHESTRA_AUTH_SECRET so existing single-secret deployments keep working.
    // The new var is trimmed; the legacy fallback is deliberately left as-is —
    // trimming it would change the key existing deployments already derive from
    // it and break decryption of already-stored data. (Same for the
    // encryption secrets below.)
    secret: authSessionSecret,
    trustedOrigins: getTrustedOrigins(),
    adminDefaultEmail:
      process.env[DEFAULT_ADMIN_EMAIL_ENV_VAR_NAME] || DEFAULT_ADMIN_EMAIL,
    adminDefaultPassword:
      process.env[DEFAULT_ADMIN_PASSWORD_ENV_VAR_NAME] ||
      DEFAULT_ADMIN_PASSWORD,
    cookieDomain: process.env.ARCHESTRA_AUTH_COOKIE_DOMAIN,
    /** Service accounts to create on startup; see parseServiceAccountBootstrap. */
    serviceAccountBootstrap: parseServiceAccountBootstrap(
      process.env.ARCHESTRA_AUTH_SERVICE_ACCOUNT_BOOTSTRAP,
    ),
    /**
     * Prefix for auth cookie names (`<prefix>.session_token` etc.): see
     * `resolveAuthCookiePrefix`.
     */
    cookiePrefix: resolveAuthCookiePrefix({
      configured: process.env.ARCHESTRA_AUTH_COOKIE_PREFIX,
      port: listenPorts.port,
      production: isProduction,
    }),
    disableBasicAuth: process.env.ARCHESTRA_AUTH_DISABLE_BASIC_AUTH === "true",
    disableInvitations:
      process.env.ARCHESTRA_AUTH_DISABLE_INVITATIONS === "true",
    /**
     * Kill switch for user impersonation ("View as user" role debugging).
     * Blocks starting new impersonated sessions and hides the pickers;
     * stopping an in-flight impersonation always stays possible.
     */
    disableImpersonation:
      process.env.ARCHESTRA_AUTH_DISABLE_IMPERSONATION === "true",
    /**
     * OAuth Dynamic Client Registration (DCR, RFC 7591) and CIMD auto-registration.
     * Enabled by default. Set ARCHESTRA_AUTH_DCR_ENABLED=false to allow only
     * pre-registered OAuth clients (e.g. manually registered MCP OAuth clients) to
     * run OAuth flows — runtime self-registration is then rejected. Instance-level
     * because unauthenticated DCR has no org to scope a per-org toggle to.
     */
    dynamicClientRegistrationEnabled:
      process.env.ARCHESTRA_AUTH_DCR_ENABLED !== "false",
    /**
     * Grace window (seconds) for the OAuth refresh-token replay shield: a
     * replayed refresh token revoked within this window is treated as a benign
     * rotation race and re-issued instead of triggering reuse invalidation.
     * See services/oauth-refresh-replay.ts.
     */
    refreshTokenReuseGraceSeconds: parseRefreshTokenReuseGraceSeconds(
      process.env.ARCHESTRA_AUTH_REFRESH_TOKEN_REUSE_GRACE_SECONDS,
    ),
    devAutoAuthenticateEmail,
  },
  analytics: getAnalyticsConfig(),
  database: {
    url: getDatabaseUrl(),
    poolMax: parseDatabasePoolMax(process.env.ARCHESTRA_DATABASE_POOL_MAX),
    statementTimeoutMillis: parseDatabaseStatementTimeoutMillis(
      process.env.ARCHESTRA_DATABASE_STATEMENT_TIMEOUT_MILLIS,
    ),
    iamAuthEnabled: process.env.ARCHESTRA_DATABASE_IAM_AUTH_ENABLED === "true",
    entraAuthEnabled:
      process.env.ARCHESTRA_DATABASE_ENTRA_AUTH_ENABLED === "true",
    awsRegion: process.env.ARCHESTRA_DATABASE_AWS_REGION?.trim() || "",
  },
  // Cost/billing behavior for LLM interactions. Kept separate from `llm` (which
  // is a per-provider config map iterated as provider descriptors).
  usage: {
    // When on (default), traffic robustly attributed to a Claude client AND
    // forwarding an OAuth Bearer token (Claude Code/Desktop on a Max/Pro
    // subscription) is classified `subscription` and reported as $0 billed spend
    // while retaining its list-price estimate. Set to "false" to treat all
    // raw-passthrough traffic as metered and rely solely on the per-provider-key
    // billing-mode override. See resolveInteractionBillingMode.
    subscriptionAutodetect:
      process.env.ARCHESTRA_LLM_COST_SUBSCRIPTION_AUTODETECT !== "false",
  },
  // The automatic keys of keyless providers (Vertex AI, Entra ID, IAM). Kept
  // out of `llm` for the same reason as `usage`.
  llmSystemKeys: {
    // On (default): this deployment deletes a provider's system key once the
    // provider is no longer enabled in its environment. Off: it never deletes
    // one. For deployments sharing a database, where a provider enabled in
    // only one of them would otherwise lose its key, virtual key mappings and
    // model pool members whenever another one starts.
    autoDeleteEnabled:
      process.env.ARCHESTRA_LLM_SYSTEM_KEYS_AUTO_DELETE_ENABLED !== "false",
  },
  llm: {
    openai: {
      baseUrl:
        process.env.ARCHESTRA_OPENAI_BASE_URL || "https://api.openai.com/v1",
      /**
       * "ChatGPT subscription" (Codex) auth mode on the OpenAI provider: reuse a
       * user's ChatGPT/Codex subscription for chat instead of a static API key.
       * The defaults are the first-party Codex CLI values (the same OAuth client
       * and endpoints the `codex` CLI uses), overridable for testing.
       */
      codex: {
        /** Codex backend serving the subscription Responses API (`/responses`). */
        apiBaseUrl:
          process.env.ARCHESTRA_OPENAI_CODEX_API_BASE_URL ||
          "https://chatgpt.com/backend-api/codex",
        /** OAuth issuer hosting the authorize/token/device endpoints. */
        issuer:
          process.env.ARCHESTRA_OPENAI_CODEX_ISSUER ||
          "https://auth.openai.com",
        /** Public OAuth client id used for the ChatGPT/Codex login flow. */
        clientId:
          process.env.ARCHESTRA_OPENAI_CODEX_CLIENT_ID ||
          "app_EMoamEEZ73f0CkXaXp7hrann",
        /**
         * `originator` header value the Codex backend attributes traffic by.
         * Defaults to Archestra's own identity — matching OpenCode, which sends
         * its own `opencode` originator rather than impersonating the CLI (proof
         * the backend accepts non-CLI originators). Overridable to `codex_cli_rs`
         * if OpenAI ever restricts unknown originators.
         */
        originator:
          process.env.ARCHESTRA_OPENAI_CODEX_ORIGINATOR || "archestra",
      },
    },
    openrouter: {
      baseUrl:
        process.env.ARCHESTRA_OPENROUTER_BASE_URL ||
        "https://openrouter.ai/api/v1",
      // OpenRouter attribution must always identify the product, never the
      // deployment host (which would leak `localhost`/internal URLs).
      referer:
        process.env.ARCHESTRA_OPENROUTER_REFERER?.trim() ||
        "https://archestra.ai",
      title: process.env.ARCHESTRA_OPENROUTER_TITLE || DEFAULT_APP_NAME,
      // Comma-separated OpenRouter marketplace categories for app attribution.
      categories:
        process.env.ARCHESTRA_OPENROUTER_CATEGORIES?.trim() ||
        "general-chat,personal-agent",
    },
    anthropic: {
      baseUrl:
        process.env.ARCHESTRA_ANTHROPIC_BASE_URL || "https://api.anthropic.com",
      azureFoundryEntraIdEnabled:
        process.env.ARCHESTRA_ANTHROPIC_AZURE_FOUNDRY_ENTRA_ID_ENABLED ===
        "true",
      // Workload Identity Federation (keyless upstream auth); null when not configured.
      wif: parseAnthropicWifConfig({
        federationRuleId: process.env.ARCHESTRA_ANTHROPIC_FEDERATION_RULE_ID,
        organizationId: process.env.ARCHESTRA_ANTHROPIC_ORGANIZATION_ID,
        serviceAccountId: process.env.ARCHESTRA_ANTHROPIC_SERVICE_ACCOUNT_ID,
        workspaceId: process.env.ARCHESTRA_ANTHROPIC_WORKSPACE_ID,
        identityTokenFile: process.env.ARCHESTRA_ANTHROPIC_IDENTITY_TOKEN_FILE,
        identityToken: process.env.ARCHESTRA_ANTHROPIC_IDENTITY_TOKEN,
      }),
      vertexAi: {
        enabled: Boolean(
          process.env.ARCHESTRA_ANTHROPIC_VERTEX_AI_PROJECT?.trim(),
        ),
        project:
          process.env.ARCHESTRA_ANTHROPIC_VERTEX_AI_PROJECT?.trim() || "",
        location:
          process.env.ARCHESTRA_ANTHROPIC_VERTEX_AI_LOCATION || "global",
        credentialsFile:
          process.env.ARCHESTRA_ANTHROPIC_VERTEX_AI_CREDENTIALS_FILE || "",
      },
    },
    gemini: {
      baseUrl:
        process.env.ARCHESTRA_GEMINI_BASE_URL ||
        "https://generativelanguage.googleapis.com",
      vertexAi: {
        enabled: process.env.ARCHESTRA_GEMINI_VERTEX_AI_ENABLED === "true",
        project: process.env.ARCHESTRA_GEMINI_VERTEX_AI_PROJECT || "",
        location:
          process.env.ARCHESTRA_GEMINI_VERTEX_AI_LOCATION || "us-central1",
        /**
         * Whether models Vertex AI serves only from `locations/global` (the
         * Gemini 3+ generations) may be reached there while `location` stays
         * pinned to an ordinary region for everything else.
         *
         * Off by default and deliberately opt-in: the global endpoint gives up
         * any control over which region processes a request, so turning it on
         * for a deployment that pinned a region for data-residency reasons
         * would quietly move part of its traffic offshore. Left off, global-only
         * models simply stay out of the catalog.
         */
        allowGlobalEndpoint:
          process.env.ARCHESTRA_GEMINI_VERTEX_AI_ALLOW_GLOBAL_ENDPOINT ===
          "true",
        // Path to service account JSON key file for authentication (optional)
        // If not set, uses default ADC (Workload Identity, attached service account, etc.)
        credentialsFile:
          process.env.ARCHESTRA_GEMINI_VERTEX_AI_CREDENTIALS_FILE || "",
        /**
         * The token a connection that names a workload identity provider
         * exchanges for Google Cloud credentials: an OIDC token in a file the
         * platform keeps current, such as a Kubernetes projected service
         * account token. Set by the deployment, never by a connection, so a
         * connection cannot send any other file to Google.
         */
        workloadIdentityTokenFile:
          process.env.ARCHESTRA_GEMINI_VERTEX_AI_WORKLOAD_IDENTITY_TOKEN_FILE?.trim() ||
          "",
      },
    },
    cohere: {
      enabled: Boolean(process.env.ARCHESTRA_COHERE_BASE_URL),
      baseUrl: process.env.ARCHESTRA_COHERE_BASE_URL || "https://api.cohere.ai",
    },
    // Embeddings-only provider: this base URL roots both /v1/embeddings and
    // /v1/multimodalembeddings; there is no chat endpoint to configure.
    voyage: {
      enabled: Boolean(process.env.ARCHESTRA_VOYAGE_BASE_URL),
      baseUrl:
        process.env.ARCHESTRA_VOYAGE_BASE_URL || "https://api.voyageai.com/v1",
    },
    jev: {
      // The full decisions endpoint the proxy posts to, not an API root.
      baseUrl:
        process.env.ARCHESTRA_JEV_BASE_URL ||
        "https://api.typesafe.ai/v1/systemone",
    },
    cerebras: {
      baseUrl:
        process.env.ARCHESTRA_CEREBRAS_BASE_URL || "https://api.cerebras.ai/v1",
    },
    mistral: {
      baseUrl:
        process.env.ARCHESTRA_MISTRAL_BASE_URL || "https://api.mistral.ai/v1",
    },
    perplexity: {
      baseUrl:
        process.env.ARCHESTRA_PERPLEXITY_BASE_URL ||
        "https://api.perplexity.ai",
    },
    groq: {
      baseUrl:
        process.env.ARCHESTRA_GROQ_BASE_URL || "https://api.groq.com/openai/v1",
    },
    xai: {
      baseUrl: process.env.ARCHESTRA_XAI_BASE_URL || "https://api.x.ai/v1",
      /**
       * "SuperGrok" subscription auth mode on the xAI provider:
       * reuse a user's SuperGrok subscription for chat instead of a metered
       * console API key. xAI serves OAuth sessions through the Grok CLI chat
       * proxy, separately from the metered `api.x.ai` API-key surface above.
       */
      subscription: {
        /** OpenAI-compatible inference/model endpoint for OAuth sessions. */
        baseUrl:
          process.env.ARCHESTRA_XAI_SUBSCRIPTION_BASE_URL ||
          "https://cli-chat-proxy.grok.com/v1",
        /** OAuth issuer; its OIDC discovery document supplies the endpoints. */
        issuer:
          process.env.ARCHESTRA_XAI_SUBSCRIPTION_ISSUER || "https://auth.x.ai",
        /** Browser origin allowed for the device-flow verification page. */
        verificationOrigin:
          process.env.ARCHESTRA_XAI_SUBSCRIPTION_VERIFICATION_ORIGIN ||
          "https://accounts.x.ai",
        /**
         * Optional override for the Grok CLI version reported to the session
         * proxy. Unset, the version pinned in services/xai-subscription-token
         * applies.
         */
        clientVersion:
          process.env.ARCHESTRA_XAI_SUBSCRIPTION_CLIENT_VERSION?.trim() ||
          undefined,
        /** Public OAuth client id used for the SuperGrok device-code login. */
        clientId:
          process.env.ARCHESTRA_XAI_SUBSCRIPTION_CLIENT_ID ||
          "b1a00492-073a-47ea-816f-4c329264a828",
        /**
         * Scopes requested at device-authorization time, space-separated.
         * `offline_access` is what yields the long-lived refresh token the
         * provider key stores; `grok-cli:access` authorizes the session proxy.
         * Overridable because xAI gates some
         * scopes by plan — an operator whose accounts are refused
         * `grok-cli:access` can drop it without a code change.
         */
        scopes:
          process.env.ARCHESTRA_XAI_SUBSCRIPTION_SCOPES ||
          "openid profile email offline_access api:access grok-cli:access",
      },
    },
    vllm: {
      enabled: Boolean(process.env.ARCHESTRA_VLLM_BASE_URL),
      baseUrl: process.env.ARCHESTRA_VLLM_BASE_URL,
    },
    ollama: {
      // Always on: unlike vLLM (which has no usable default endpoint, hence
      // `Boolean(env)` above), Ollama falls back to localhost, so there is
      // always a base URL to try. Stated literally — `Boolean(env ?? literal)`
      // read as a real check while being unconditionally true.
      enabled: true,
      baseUrl:
        process.env.ARCHESTRA_OLLAMA_BASE_URL ?? "http://localhost:11434/v1",
    },
    // Ollama native `/api/chat` transport. Same server as `ollama`, different
    // endpoint (root, no `/v1`), so it defaults from the Ollama base URL with the
    // `/v1` suffix stripped. Lets Archestra send/display num_ctx, num_predict,
    // top_k, think, etc. that the OpenAI-compatible `/v1` endpoint discards.
    "ollama-native": {
      baseUrl: deriveOllamaNativeBaseUrl({
        nativeBaseUrl: process.env.ARCHESTRA_OLLAMA_NATIVE_BASE_URL,
        ollamaBaseUrl: process.env.ARCHESTRA_OLLAMA_BASE_URL,
      }),
    },
    zhipuai: {
      baseUrl:
        process.env.ARCHESTRA_ZHIPUAI_BASE_URL ||
        "https://api.z.ai/api/paas/v4",
    },
    deepseek: {
      baseUrl:
        process.env.ARCHESTRA_DEEPSEEK_BASE_URL || "https://api.deepseek.com",
    },
    archestra: {
      // The "archestra" provider targets another Archestra instance's OpenAI-
      // compatible LLM proxy. There is no meaningful global default — the
      // upstream endpoint is supplied per key as a base URL. A global base URL
      // only enables raw passthrough at the /v1/archestra proxy prefix.
      enabled: Boolean(process.env.ARCHESTRA_ARCHESTRA_BASE_URL),
      baseUrl: process.env.ARCHESTRA_ARCHESTRA_BASE_URL,
    },
    kimi: {
      baseUrl:
        process.env.ARCHESTRA_KIMI_BASE_URL || "https://api.moonshot.ai/v1",
    },
    // Kimi Code membership keys answer only on the Kimi Code endpoint. The
    // default is the overseas host; China accounts use
    // https://api.kimi.com/coding/v1.
    "kimi-code": {
      baseUrl:
        process.env.ARCHESTRA_KIMI_CODE_BASE_URL ||
        "https://api.kimi.ai/coding/v1",
    },
    "github-copilot": {
      baseUrl:
        process.env.ARCHESTRA_GITHUB_COPILOT_BASE_URL ||
        "https://api.githubcopilot.com",
      /**
       * Endpoint exchanging a long-lived GitHub OAuth token for a short-lived
       * Copilot API bearer. Overridable for GitHub Enterprise
       * (https://copilot-api.<ghe-domain>/copilot_internal/v2/token) and e2e tests.
       */
      tokenExchangeUrl:
        process.env.ARCHESTRA_GITHUB_COPILOT_TOKEN_EXCHANGE_URL ||
        "https://api.github.com/copilot_internal/v2/token",
      /**
       * Host serving the GitHub OAuth device-flow endpoints
       * (/login/device/code and /login/oauth/access_token).
       */
      deviceAuthBaseUrl:
        process.env.ARCHESTRA_GITHUB_COPILOT_DEVICE_AUTH_BASE_URL ||
        "https://github.com",
      /**
       * GitHub App client id used for the device flow. Defaults to the
       * community-standard VS Code client id accepted by the Copilot token
       * exchange; organizations with their own GitHub App can override it.
       */
      clientId:
        process.env.ARCHESTRA_GITHUB_COPILOT_CLIENT_ID ||
        "Iv1.b507a08c87ecfe98",
    },
    "microsoft-365-copilot": {
      /** Microsoft Graph base URL serving the Microsoft 365 Copilot Chat API (beta). */
      baseUrl:
        process.env.ARCHESTRA_MICROSOFT_365_COPILOT_BASE_URL ||
        "https://graph.microsoft.com/beta",
      /**
       * Host serving the Entra ID OAuth endpoints
       * (/{tenant}/oauth2/v2.0/devicecode and /{tenant}/oauth2/v2.0/token).
       * Overridable for sovereign clouds and e2e tests.
       */
      authBaseUrl:
        process.env.ARCHESTRA_MICROSOFT_365_COPILOT_AUTH_BASE_URL ||
        "https://login.microsoftonline.com",
      /**
       * Entra tenant segment of the OAuth endpoints. "organizations" allows any
       * work/school account; operators can pin their own tenant id to restrict
       * sign-in to one directory.
       */
      tenantId:
        process.env.ARCHESTRA_MICROSOFT_365_COPILOT_TENANT_ID ||
        "organizations",
      /**
       * Application (client) ID of the operator's Entra app registration (a
       * public client with "Allow public client flows" enabled and the Graph
       * delegated scopes the Chat API requires). No community default exists,
       * so device-flow sign-in is unavailable until this is set.
       */
      clientId: process.env.ARCHESTRA_MICROSOFT_365_COPILOT_CLIENT_ID || "",
    },
    bedrock: {
      enabled: Boolean(process.env.ARCHESTRA_BEDROCK_BASE_URL),
      baseUrl: process.env.ARCHESTRA_BEDROCK_BASE_URL || "",
      /** Enable AWS IAM authentication (IRSA, env vars, instance profile) instead of API key */
      iamAuthEnabled: process.env.ARCHESTRA_BEDROCK_IAM_AUTH_ENABLED === "true",
      /** Explicit AWS region override; falls back to extracting from base URL */
      region: process.env.ARCHESTRA_BEDROCK_REGION || "",
      /** Comma-separated list of provider prefixes to include (e.g., "anthropic,amazon"). Empty = allow all. */
      allowedProviders: parseCommaSeparatedList(
        process.env.ARCHESTRA_BEDROCK_ALLOWED_PROVIDERS || "",
      ),
      /** Comma-separated list of inference region prefixes to include (e.g., "us,global"). Empty = allow all. */
      allowedInferenceRegions: parseCommaSeparatedList(
        process.env.ARCHESTRA_BEDROCK_ALLOWED_INFERENCE_REGIONS || "",
      ),
    },
    minimax: {
      baseUrl:
        process.env.ARCHESTRA_MINIMAX_BASE_URL || "https://api.minimax.io/v1",
    },
    azure: {
      baseUrl: process.env.ARCHESTRA_AZURE_OPENAI_BASE_URL || "",
      apiVersion:
        process.env.ARCHESTRA_AZURE_OPENAI_API_VERSION || "2024-02-01",
      responsesApiVersion:
        process.env.ARCHESTRA_AZURE_OPENAI_RESPONSES_API_VERSION ||
        "2025-04-01-preview",
      entraIdEnabled:
        process.env.ARCHESTRA_AZURE_OPENAI_ENTRA_ID_ENABLED === "true",
    },
  },
  chat: {
    openai: {
      apiKey: process.env.ARCHESTRA_CHAT_OPENAI_API_KEY || "",
    },
    openrouter: {
      apiKey: process.env.ARCHESTRA_CHAT_OPENROUTER_API_KEY || "",
    },
    anthropic: {
      apiKey: process.env.ARCHESTRA_CHAT_ANTHROPIC_API_KEY || "",
    },
    gemini: {
      apiKey: process.env.ARCHESTRA_CHAT_GEMINI_API_KEY || "",
    },
    cerebras: {
      apiKey: process.env.ARCHESTRA_CHAT_CEREBRAS_API_KEY || "",
    },
    mistral: {
      apiKey: process.env.ARCHESTRA_CHAT_MISTRAL_API_KEY || "",
    },
    perplexity: {
      apiKey: process.env.ARCHESTRA_CHAT_PERPLEXITY_API_KEY || "",
    },
    groq: {
      apiKey: process.env.ARCHESTRA_CHAT_GROQ_API_KEY || "",
    },
    xai: {
      apiKey: process.env.ARCHESTRA_CHAT_XAI_API_KEY || "",
    },
    vllm: {
      apiKey: process.env.ARCHESTRA_CHAT_VLLM_API_KEY || "",
    },
    ollama: {
      apiKey: process.env.ARCHESTRA_CHAT_OLLAMA_API_KEY || "",
    },
    "ollama-native": {
      apiKey: process.env.ARCHESTRA_CHAT_OLLAMA_API_KEY || "",
    },
    cohere: {
      apiKey: process.env.ARCHESTRA_CHAT_COHERE_API_KEY || "",
    },
    // Keeps the env-seeded-key naming uniform across providers even though
    // Voyage serves embeddings rather than chat.
    voyage: {
      apiKey: process.env.ARCHESTRA_CHAT_VOYAGE_API_KEY || "",
    },
    zhipuai: {
      apiKey: process.env.ARCHESTRA_CHAT_ZHIPUAI_API_KEY || "",
    },
    deepseek: {
      apiKey: process.env.ARCHESTRA_CHAT_DEEPSEEK_API_KEY || "",
    },
    archestra: {
      apiKey: process.env.ARCHESTRA_CHAT_ARCHESTRA_API_KEY || "",
    },
    kimi: {
      apiKey: process.env.ARCHESTRA_CHAT_KIMI_API_KEY || "",
    },
    "kimi-code": {
      apiKey: process.env.ARCHESTRA_CHAT_KIMI_CODE_API_KEY || "",
    },
    "github-copilot": {
      apiKey: process.env.ARCHESTRA_CHAT_GITHUB_COPILOT_API_KEY || "",
    },
    "microsoft-365-copilot": {
      // Per-user provider: every env-key consumer skips it (resolution
      // fallback, env seeding, system defaults), so no env var is read.
      apiKey: "",
    },
    bedrock: {
      apiKey: process.env.ARCHESTRA_CHAT_BEDROCK_API_KEY || "",
    },
    minimax: {
      apiKey: process.env.ARCHESTRA_CHAT_MINIMAX_API_KEY || "",
    },
    azure: {
      apiKey: process.env.ARCHESTRA_CHAT_AZURE_OPENAI_API_KEY || "",
    },
    activeRun: {
      replayPollIntervalMs: parseActiveChatRunPollIntervalMs({
        value: process.env.ARCHESTRA_CHAT_ACTIVE_RUN_REPLAY_POLL_INTERVAL_MS,
        defaultValue: 500,
        envName: "ARCHESTRA_CHAT_ACTIVE_RUN_REPLAY_POLL_INTERVAL_MS",
      }),
      // One value, not one per mode: this is the fallback a stream wants when
      // notifications are being delivered. When they are not, the notify hub
      // tightens its own fallback, so nothing here has to know whether the
      // database endpoint can hold a listener.
      stopPollIntervalMs: parseActiveChatRunPollIntervalMs({
        value: process.env.ARCHESTRA_CHAT_ACTIVE_RUN_STOP_POLL_INTERVAL_MS,
        defaultValue: 30_000,
        envName: "ARCHESTRA_CHAT_ACTIVE_RUN_STOP_POLL_INTERVAL_MS",
      }),
      pollingCompatibilityEnabled:
        process.env.ARCHESTRA_CHAT_ACTIVE_RUN_POLLING_COMPATIBILITY_ENABLED ===
        "true",
      notifyDatabaseUrl:
        process.env.ARCHESTRA_CHAT_ACTIVE_RUN_NOTIFY_DATABASE_URL?.trim() || "",
    },
    // Generous by default: hidden-reasoning models can think for minutes
    // before their first visible chunk.
    modelStreamIdleTimeoutMs: parsePositiveInt(
      process.env.ARCHESTRA_CHAT_MODEL_STREAM_IDLE_TIMEOUT_MS,
      5 * 60_000,
    ),
    secretScanEnabled:
      process.env.ARCHESTRA_CHAT_SECRET_SCAN_ENABLED !== "false",
    // Nova high cannot send maxTokens. Distinguish the automatic default from
    // an operator's explicit cap without adding another configuration option.
    maxOutputTokensExplicitlyConfigured: isChatMaxOutputTokensConfigured(
      process.env.ARCHESTRA_CHAT_MAX_OUTPUT_TOKENS,
    ),
    maxOutputTokensCeiling: parseChatMaxOutputTokens(
      process.env.ARCHESTRA_CHAT_MAX_OUTPUT_TOKENS,
    ),
    rateMeteredMaxOutputTokensCeiling: parseChatRateMeteredMaxOutputTokens(
      process.env.ARCHESTRA_CHAT_RATE_METERED_MAX_OUTPUT_TOKENS,
    ),
    /**
     * How much of one tool result the model reads, in UTF-8 bytes. The rest
     * stays in the sandbox, or is cut when there is none. It bounds model
     * context only and is independent of the policy's result cap
     * (`max_body_bytes`).
     */
    toolResultMaxBytes: parseClampedInt(
      process.env.ARCHESTRA_CHAT_TOOL_RESULT_MAX_BYTES,
      DEFAULT_TOOL_RESULT_CONTEXT_BYTES,
      MIN_CHAT_TOOL_RESULT_MAX_BYTES,
      MAX_CHAT_TOOL_RESULT_MAX_BYTES,
    ),
    /**
     * Largest single upload a chat turn may store as a conversation
     * attachment. Independent of the sandbox artifact limit: bigger files skip
     * sandbox staging but still land in the Files panel. Raising this needs
     * `ARCHESTRA_API_BODY_LIMIT` raised too — uploads arrive base64-encoded
     * (~4/3 of the byte size) alongside the conversation JSON.
     */
    attachmentStorageBytesLimit: parsePositiveInt(
      process.env.ARCHESTRA_CHAT_ATTACHMENT_STORAGE_BYTES_LIMIT,
      DEFAULT_CHAT_ATTACHMENT_STORAGE_BYTES,
    ),
    /**
     * Largest attachment that may be embedded in a provider request. Separate
     * from the storage cap on purpose: a file over this is still stored and
     * downloadable, it just never reaches the model. Keeps a big upload from
     * inflating a request past what the provider accepts.
     */
    attachmentInlineBytesLimit: parsePositiveInt(
      process.env.ARCHESTRA_CHAT_ATTACHMENT_INLINE_BYTES_LIMIT,
      DEFAULT_CHAT_ATTACHMENT_INLINE_BYTES,
    ),
  },
  /**
   * The frontend this server serves (see `server/spa`). A deployment serves
   * the built files in `distDir`. In development, `devServerUrl` names the
   * frontend's dev server instead: the browser still talks to this server,
   * which fetches the app's files from the dev server, and the page list
   * comes from the source folder. `devServerStartCommand` is a shell
   * command that starts that dev server: with it, the dev server is started
   * by the first request for a page instead of beside this server.
   */
  frontend: {
    /**
     * `false` starts a process that serves the API only: no pages and no
     * built files. For a harness that never opens the app.
     */
    enabled: process.env.ARCHESTRA_FRONTEND_ENABLED !== "false",
    distDir:
      process.env.ARCHESTRA_FRONTEND_DIST_DIR?.trim() ||
      path.resolve(process.cwd(), "../frontend/dist"),
    devServerUrl:
      process.env.ARCHESTRA_FRONTEND_DEV_SERVER_URL?.trim().replace(
        /\/+$/,
        "",
      ) || undefined,
    devServerStartCommand:
      process.env.ARCHESTRA_FRONTEND_DEV_SERVER_START_COMMAND?.trim() ||
      undefined,
    sourceDir: path.resolve(process.cwd(), "../frontend"),
  },
  enterpriseFeatures: {
    core: process.env.ARCHESTRA_ENTERPRISE_LICENSE_ACTIVATED === "true",
    knowledgeBase:
      process.env.ARCHESTRA_ENTERPRISE_LICENSE_KNOWLEDGE_BASE_ACTIVATED ===
      "true",
    fullWhiteLabeling:
      process.env.ARCHESTRA_ENTERPRISE_LICENSE_FULL_WHITE_LABELING === "true",
  },
  /**
   * Codegen mode is set when running `pnpm codegen` via turbo.
   * This ensures enterprise routes are always included in generated API specs,
   * regardless of whether the enterprise license is activated locally.
   */
  codegenMode: process.env.CODEGEN === "true",
  orchestrator: {
    /** What runs the local MCP servers. */
    backend: orchestratorBackend,
    /**
     * Whether this process may use Kubernetes at all. When false, no kubeconfig
     * is loaded (not even the in-cluster service account) and nothing in the
     * cluster is read, created, changed or deleted. False with the Docker
     * backend, and with `ARCHESTRA_ORCHESTRATOR_ENABLED=false`: that is for an
     * install that shares its database with another install that owns the
     * workloads.
     */
    kubernetesEnabled:
      orchestratorEnabled && orchestratorBackend === "kubernetes",
    /** Whether this process may use Docker. */
    dockerEnabled: orchestratorEnabled && orchestratorBackend === "docker",
    mcpServerBaseImage,
    mcpServerResources,
    /**
     * How often (in seconds) to sweep Failed/Evicted MCP server pods.
     * DiskPressure eviction cascades can leave hundreds of Failed pod
     * corpses behind that nothing else cleans up. Set to 0 to disable.
     */
    failedPodReapIntervalSeconds:
      process.env.ARCHESTRA_ORCHESTRATOR_FAILED_POD_REAP_INTERVAL_SECONDS?.trim() ===
      "0"
        ? 0
        : parsePositiveInt(
            process.env.ARCHESTRA_ORCHESTRATOR_FAILED_POD_REAP_INTERVAL_SECONDS,
            600,
          ),
    /**
     * How often (in minutes) to check whether a running local MCP server's
     * mutable image tag (`:latest` or untagged) now points at a different
     * image in its registry, and roll the server onto it when it does.
     * Defaults to 15; 0 disables the check.
     */
    mcpImageUpdateCheckIntervalMinutes: parseNonNegativeInt(
      process.env
        .ARCHESTRA_ORCHESTRATOR_MCP_IMAGE_UPDATE_CHECK_INTERVAL_MINUTES,
      15,
    ),
    // SPDX-SnippetBegin
    // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
    // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
    /**
     * The OPERATOR half of idle hibernation: `windowSeconds` is how long an
     * MCP server must sit unused before it is scaled to zero (default 30 min,
     * floored at 120 s), `hardDisabled` is the kill switch set by an explicit
     * `…MCP_IDLE_HIBERNATION_SECONDS=0`. Whether hibernation runs at all is
     * decided together with the enterprise licence and the organization's own
     * toggle — see `k8s/mcp-server-runtime/hibernation.ee`.
     */
    mcpIdleHibernation: getMcpIdleHibernationConfig(),
    /**
     * The pre-pull DaemonSet's kill switch, priority class and footprint — see
     * {@link getMcpImagePrepullConfig}. The reconciler that acts on it lives in
     * `k8s/mcp-server-runtime/image-prepuller.ee`.
     */
    mcpImagePrepull: getMcpImagePrepullConfig(),
    // SPDX-SnippetEnd
    kubernetes: {
      namespace: process.env.ARCHESTRA_ORCHESTRATOR_K8S_NAMESPACE || "default",
      runtimeOwnerRoleName:
        process.env.ARCHESTRA_ORCHESTRATOR_MCP_RUNTIME_OWNER_ROLE?.trim() ||
        undefined,
      // SPDX-SnippetBegin
      // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
      // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
      /**
       * The Helm release this platform was installed as — see
       * {@link parseHelmReleaseName}. `undefined` when the chart did not inject
       * it (a non-Helm deployment, or local development), which is a state the
       * features that name objects after it must handle by doing nothing.
       */
      helmReleaseName: parseHelmReleaseName(
        process.env.ARCHESTRA_ORCHESTRATOR_HELM_RELEASE_NAME,
      ),
      // SPDX-SnippetEnd
      kubeconfig: process.env.ARCHESTRA_ORCHESTRATOR_KUBECONFIG,
      loadKubeconfigFromCurrentCluster:
        process.env
          .ARCHESTRA_ORCHESTRATOR_LOAD_KUBECONFIG_FROM_CURRENT_CLUSTER ===
        "true",
      k8sNodeHost:
        process.env.ARCHESTRA_ORCHESTRATOR_K8S_NODE_HOST || undefined,
      clusterDomain:
        process.env.ARCHESTRA_ORCHESTRATOR_K8S_CLUSTER_DOMAIN ||
        "cluster.local",
      // Cluster resolver IP(s) for egress-policy DNS rules. When set, they are
      // used instead of discovering the kube-dns Service.
      clusterDnsIps: parseClusterDnsIps(
        process.env.ARCHESTRA_ORCHESTRATOR_K8S_CLUSTER_DNS_IPS,
      ),
      // Namespaces the platform ServiceAccount is granted RBAC in (Helm
      // rbac.environmentNamespaces). Surfaced to the UI so the environment
      // editor can offer a namespace dropdown instead of free text.
      environmentNamespaces: parseCommaSeparatedList(
        process.env.ARCHESTRA_ORCHESTRATOR_ENVIRONMENT_NAMESPACES ?? "",
      ),
      /**
       * Named node placements an Environment may choose (Helm
       * orchestrator.kubernetes.nodePlacements). An Environment that names
       * one runs its Agent Runtime and MCP server pods on the nodes it
       * selects. The names are surfaced to the UI for the environment editor.
       */
      nodePlacements: [...declaredNodePlacements, ...legacyNodePlacements],
      /**
       * Names of the placements above that stand for the deprecated Agent
       * Runtime scheduling variables. Removed in 1.7.0.
       */
      legacyNodePlacementNames,
      // Namespaces workloads ran in before a namespace change (Helm
      // rbac.retiredNamespaces). The platform removes what it left there and
      // lets Agent Runtime sessions finish, then logs that it is done.
      retiredNamespaces: parseCommaSeparatedList(
        process.env.ARCHESTRA_ORCHESTRATOR_K8S_RETIRED_NAMESPACES ?? "",
      ),
    },
  },
  /**
   * The pre-installed read-only Kubernetes MCP server and the SRE agent that
   * uses it (see services/sre-agent). Off by default; turning it off removes
   * what it seeded.
   */
  sreAgent: {
    enabled: process.env.ARCHESTRA_SRE_AGENT_ENABLED === "true",
    k8sServiceAccount:
      process.env.ARCHESTRA_SRE_K8S_SERVICE_ACCOUNT?.trim() || undefined,
    apiServerCidrs: parseSreApiServerCidrs(
      process.env.ARCHESTRA_SRE_APISERVER_CIDRS,
    ),
  },
  /**
   * Knowledge file repository. Uploads are held as Postgres bytea, so the cap
   * bounds a single request's memory as well as row size.
   */
  knowledgeFiles: {
    maxUploadBytes: parsePositiveInt(
      process.env.ARCHESTRA_KNOWLEDGE_FILES_MAX_UPLOAD_BYTES,
      25 * 1024 * 1024,
    ),
    /** Ceiling on how many files one directory selection expands to. */
    maxFilesPerIndexRequest: parsePositiveInt(
      process.env.ARCHESTRA_KNOWLEDGE_FILES_MAX_FILES_PER_INDEX_REQUEST,
      500,
    ),
  },
  skillsSandbox: {
    enabled: codeRuntimeEnabled,
    cpuLimit: parsePositiveInt(
      process.env.ARCHESTRA_SKILLS_SANDBOX_CPU_LIMIT_SECONDS,
      30,
    ),
    memoryLimit: parsePositiveInt(
      process.env.ARCHESTRA_SKILLS_SANDBOX_MEMORY_LIMIT_BYTES,
      1024 * 1024 * 1024,
    ),
    wallClockSeconds: parsePositiveInt(
      process.env.ARCHESTRA_SKILLS_SANDBOX_WALL_CLOCK_SECONDS,
      120,
    ),
    outputBytesLimit: parsePositiveInt(
      process.env.ARCHESTRA_SKILLS_SANDBOX_OUTPUT_BYTES_LIMIT,
      256 * 1024,
    ),
    /**
     * Per-file byte cap at the sandbox boundary: attachment staging, uploads,
     * saves/edits, inline reads, and artifact export. Defaults to the chat
     * attachment storage cap so any stored attachment can be staged for the
     * agent; tune independently via env.
     */
    artifactBytesLimit: parsePositiveInt(
      process.env.ARCHESTRA_SKILLS_SANDBOX_ARTIFACT_BYTES_LIMIT,
      DEFAULT_CHAT_ATTACHMENT_STORAGE_BYTES,
    ),
    /**
     * Days a headless (conversation-less, non-app) sandbox is kept after its
     * last activity before the sweep deletes it. 0 keeps them forever.
     */
    headlessRetentionDays: parseNonNegativeInt(
      process.env.ARCHESTRA_SKILLS_SANDBOX_HEADLESS_RETENTION_DAYS,
      7,
    ),
  },
  /**
   * agent lifecycle hooks — user scripts run at chat lifecycle events.
   * Available whenever the agent runtime (the code execution sandbox) is on,
   * since hooks execute in the conversation sandbox; off otherwise. This
   * `enabled` is the fully-resolved flag — the dispatcher, the `/debug` toggle,
   * and the chip read-gate all key off it.
   */
  hooks: {
    enabled: codeRuntimeEnabled,
  },
  /**
   * The code execution sandbox: one unprivileged Kubernetes pod per sandbox,
   * running commands, holding uploaded files and mounting activated skills.
   */
  codeRuntime: {
    enabled: codeRuntimeEnabled,
    /**
     * Image of a sandbox pod. It must be the baked sandbox base: a pod runs as
     * an unprivileged user, so nothing can be installed into it at start. It
     * ships with each release, at the platform's version.
     */
    image:
      process.env.ARCHESTRA_CODE_RUNTIME_IMAGE?.trim() ||
      pinReleaseImage({
        image: `ghcr.io/archestra-ai/sandbox-base:${appVersion}`,
        digests: releaseImageDigests,
      }),
    /**
     * Spare pods kept running per environment, so a new sandbox takes one
     * without waiting for a pod to start. 0 starts every pod on demand.
     */
    warmPoolSize: parseNonNegativeInt(
      process.env.ARCHESTRA_CODE_RUNTIME_WARM_POOL_SIZE,
      1,
    ),
    /**
     * How long a sandbox's pod waits for its next command before it exits.
     * The next command after that starts a new pod from the sandbox's
     * snapshot. Pods that sit idle reserve little, and the idlest give way
     * when a node is full.
     */
    idleTimeoutMinutes: parsePositiveInt(
      process.env.ARCHESTRA_CODE_RUNTIME_IDLE_TIMEOUT_MINUTES,
      60,
    ),
    /**
     * What each sandbox pod reserves on its node. A sandbox sits idle between
     * commands for up to its idle timeout, so the default is small:
     * reservations, not use, decide how many sandboxes a node takes.
     */
    cpuRequest: process.env.ARCHESTRA_CODE_RUNTIME_CPU_REQUEST?.trim() || "10m",
    memoryRequest:
      process.env.ARCHESTRA_CODE_RUNTIME_MEMORY_REQUEST?.trim() || "64Mi",
    /**
     * Each namespace's snapshot store: what a sandbox's commands changed,
     * kept so a sandbox that loses its pod comes back without running any of
     * them again.
     */
    snapshots: {
      /** The store's disk. The least recently used sandboxes go when full. */
      storageSize:
        process.env.ARCHESTRA_CODE_RUNTIME_SNAPSHOT_STORAGE_SIZE?.trim() ||
        "20Gi",
      storageClass:
        process.env.ARCHESTRA_CODE_RUNTIME_SNAPSHOT_STORAGE_CLASS?.trim() ||
        undefined,
      /** A sandbox unused this long loses its snapshot. */
      retentionDays: parsePositiveInt(
        process.env.ARCHESTRA_CODE_RUNTIME_SNAPSHOT_RETENTION_DAYS,
        7,
      ),
      /** What one command may change and still be kept, uncompressed. */
      maxLayerBytes: parsePositiveInt(
        process.env.ARCHESTRA_CODE_RUNTIME_SNAPSHOT_MAX_LAYER_BYTES,
        4 * 1024 * 1024 * 1024,
      ),
    },
    /**
     * Namespace for every sandbox pod and snapshot store, apart from MCP
     * servers. Each Environment still gets its own egress policy. Unset keeps
     * sandboxes in their Environment's namespace (or the orchestrator's).
     */
    namespace: parseOptionalNamespace(
      process.env.ARCHESTRA_CODE_RUNTIME_K8S_NAMESPACE,
      "ARCHESTRA_CODE_RUNTIME_K8S_NAMESPACE",
    ),
    maxConcurrent: parsePositiveInt(
      process.env.ARCHESTRA_CODE_RUNTIME_MAX_CONCURRENT,
      10,
    ),
    maxQueueLength: parsePositiveInt(
      process.env.ARCHESTRA_CODE_RUNTIME_MAX_QUEUE_LENGTH,
      50,
    ),
    /**
     * Extra IPv4 CIDRs an unrestricted sandbox may not reach, on top of the
     * built-in RFC1918, link-local and metadata ranges. Set to the cluster's
     * Service and Pod CIDRs when they fall outside RFC1918, so sandboxed code
     * cannot reach in-cluster ClusterIP services.
     */
    additionalDeniedCidrs: parseSandboxDeniedCidrs(
      process.env.ARCHESTRA_CODE_RUNTIME_ADDITIONAL_DENIED_CIDRS,
    ),
    /**
     * Steers sandbox pods onto a dedicated node pool: a key=value list that
     * becomes each pod's nodeSelector, plus one matching NoSchedule
     * toleration per entry. Empty (the default) inherits the platform pod's
     * nodeSelector and tolerations, like MCP server pods.
     */
    nodeSelector: parseLabelSelector(
      process.env.ARCHESTRA_CODE_RUNTIME_NODE_SELECTOR,
      {},
      "ARCHESTRA_CODE_RUNTIME_NODE_SELECTOR",
    ),
  },
  blobProviders: {
    /**
     * The directory filesystem blob providers store files in: where the
     * deployment mounts a volume. Fixed, so no admin can point Archestra at
     * other files on the pod. While the deprecated
     * ARCHESTRA_FILE_STORAGE_FILESYSTEM_ROOT is set it takes its place, so a
     * volume mounted elsewhere keeps working until it is removed in 1.7.0.
     */
    filesystemVolume: parseFilesystemBlobProviderVolume({
      provider: fileStorageProvider,
      value: process.env.ARCHESTRA_FILE_STORAGE_FILESYSTEM_ROOT,
    }),
  },
  /**
   * @deprecated Removed in 1.7.0. Uploaded files are stored in the blob
   * provider an organization picks in its settings. At startup a deployment
   * that sets these variables gets a blob provider created from them
   * (`migrateFileStorageEnvToBlobProvider`); nothing else reads them.
   */
  fileStorage: {
    provider: fileStorageProvider,
    s3: fileStorageS3Config,
  },
  vault: {
    token: process.env.ARCHESTRA_HASHICORP_VAULT_TOKEN || DEFAULT_VAULT_TOKEN,
  },
  mcpSandbox: {
    /**
     * Optional wildcard domain for per-server sandbox origins.
     * When set (e.g. "mcp.example.com"), each MCP server gets a hash-based
     * subdomain (e.g. "a1b2c3d4e5f6.mcp.example.com") with a real origin,
     * enabling localStorage, CORS, and OAuth for MCP Apps.
     * Requires wildcard DNS + TLS for *.{domain}.
     * When null (default), sandbox uses opaque origin (single-port, zero config).
     */
    domain: process.env.ARCHESTRA_MCP_SANDBOX_DOMAIN || null,
    /** Path to the sandbox proxy HTML file (co-located in backend static dir). */
    filePath: path.resolve(__dirname, "static/mcp-sandbox-proxy.html"),
    /**
     * Explicitly configured origins that are allowed to embed the sandbox iframe.
     * Empty array means no restriction (open / dev deployment).
     * Mirrors the CORS/trusted-origin configuration so all three stay in sync.
     */
    allowedOrigins: addLoopbackEquivalents(getConfiguredOrigins()),
  },
  logging: {
    format: parseLogFormat(process.env.ARCHESTRA_LOGGING_FORMAT),
  },
  logs: {
    /**
     * What the LLM Logs, MCP Logs and guardrail consult rows record.
     * `metadata_only` never writes prompts, responses, tool arguments or
     * results; see `backend/src/log-content`.
     */
    contentMode: parseLogContentMode(process.env.ARCHESTRA_LOGS_CONTENT_MODE),
  },
  observability: {
    otel: {
      captureContent: parseOtelCaptureContent({
        envValue: process.env.ARCHESTRA_OTEL_CAPTURE_CONTENT,
        contentEncryptionConfigured: Boolean(
          process.env.ARCHESTRA_CONTENT_ENCRYPTION_SECRET,
        ),
      }),
      contentMaxLength: parseContentMaxLength(
        process.env.ARCHESTRA_OTEL_CONTENT_MAX_LENGTH,
      ),
      tracesSampleRate: parseSampleRate(
        process.env.ARCHESTRA_OTEL_TRACES_SAMPLE_RATE,
        1.0,
      ),
      verboseTracing: process.env.ARCHESTRA_OTEL_VERBOSE_TRACING === "true",
      /**
       * Whether traces and logs are exported over OTLP: only when an endpoint
       * is configured. Without one, spans for the OTLP pipeline are not
       * recorded and nothing is sent; trace IDs still exist for log
       * correlation.
       */
      exportEnabled: Boolean(
        process.env.ARCHESTRA_OTEL_EXPORTER_OTLP_ENDPOINT?.trim(),
      ),
      traceExporter: {
        url: getOtelExporterOtlpEndpoint(),
        headers: getOtlpAuthHeaders(),
      } satisfies Partial<OTLPExporterNodeConfigBase>,
      logExporter: {
        url: getOtelExporterOtlpLogEndpoint(),
        headers: getOtlpAuthHeaders(),
      } satisfies Partial<OTLPExporterNodeConfigBase>,
    },
    /**
     * RUM (Real User Monitoring): product-usage events emitted by the web
     * frontend, forwarded as OTLP log records to a customer-controlled
     * collector. Off unless an endpoint is configured, and deliberately a
     * separate pipeline from `otel` above — that one carries this backend's
     * traces/logs, this one carries browser usage events.
     */
    rum: {
      enabled: Boolean(rumExporterOtlpEndpoint),
      sampleRate: parseRumSampleRate(process.env.ARCHESTRA_RUM_SAMPLE_RATE),
      logExporter: {
        url: rumExporterOtlpEndpoint
          ? getOtelExporterOtlpLogEndpoint(rumExporterOtlpEndpoint)
          : "",
        headers: getRumOtlpAuthHeaders(),
        // OTLP/HTTP with gzip: log-record batches are highly repetitive and
        // compress roughly an order of magnitude.
        compression: "gzip" as OTLPExporterNodeConfigBase["compression"],
      } satisfies Partial<OTLPExporterNodeConfigBase>,
      // BatchLogRecordProcessor knobs. The SDK defaults drain ~100 records/s;
      // large deployments raise batch size / lower the delay to keep up.
      batchProcessor: {
        maxQueueSize: parseRumBatchSetting(
          process.env.ARCHESTRA_RUM_EXPORTER_MAX_QUEUE_SIZE,
          2048,
        ),
        maxExportBatchSize: parseRumBatchSetting(
          process.env.ARCHESTRA_RUM_EXPORTER_MAX_EXPORT_BATCH_SIZE,
          512,
        ),
        scheduledDelayMillis: parseRumBatchSetting(
          process.env.ARCHESTRA_RUM_EXPORTER_SCHEDULE_DELAY_MS,
          5000,
        ),
      },
      // Per-user ceiling on accepted ingest batches; with the per-batch event
      // cap this bounds what one runaway client can push to the collector.
      ingestMaxBatchesPerMinute: parseRumBatchSetting(
        process.env.ARCHESTRA_RUM_INGEST_MAX_BATCHES_PER_MINUTE,
        120,
      ),
    },
    metrics: {
      endpoint: "/metrics",
      port: parseMetricsPort(process.env.ARCHESTRA_METRICS_PORT),
      secret: process.env.ARCHESTRA_METRICS_SECRET,
      activeUsersRefreshIntervalMs: parseActiveUsersRefreshIntervalMs(
        process.env.ARCHESTRA_METRICS_ACTIVE_USERS_REFRESH_INTERVAL_MS,
      ),
    },
    sentry: {
      ...getSentryConfig(),
      tracesSampleRate: parseSampleRate(
        process.env.ARCHESTRA_SENTRY_TRACES_SAMPLE_RATE,
        0.1,
      ),
      mcpGatewayTracesSampleRate: parseSampleRate(
        process.env.ARCHESTRA_SENTRY_MCP_GATEWAY_TRACES_SAMPLE_RATE,
        0.01,
      ),
      profilesSampleRate: parseSampleRate(
        process.env.ARCHESTRA_SENTRY_PROFILES_SAMPLE_RATE,
        0.2,
      ),
    },
  },
  debug: isDevelopment,
  production: isProduction,
  environment,
  llmProxy: {
    plugins: llmProxyPlugins,
    maxVirtualKeysPerApiKey: parsePositiveInt(
      process.env.ARCHESTRA_LLM_PROXY_MAX_VIRTUAL_KEYS,
      10,
    ),
    virtualKeyDefaultExpirationSeconds: parseVirtualKeyDefaultExpiration(
      process.env.ARCHESTRA_LLM_PROXY_VIRTUAL_KEYS_DEFAULT_EXPIRATION_SECONDS,
    ),
    upstreamTimeoutMs: process.env.ARCHESTRA_LLM_PROXY_UPSTREAM_TIMEOUT_MS
      ? parsePositiveInt(
          process.env.ARCHESTRA_LLM_PROXY_UPSTREAM_TIMEOUT_MS,
          300000,
        )
      : undefined,
    streamKeepAliveIntervalMs: parseNonNegativeInt(
      process.env.ARCHESTRA_LLM_PROXY_STREAM_KEEPALIVE_INTERVAL_MS,
      DEFAULT_LLM_PROXY_STREAM_KEEPALIVE_INTERVAL_MS,
    ),
  },
  autoRouting: {
    /**
     * Budget (ms) for one session-scoring call before the router falls back.
     * A keyless Azure decision key's Microsoft Entra ID token, fetched only
     * when none is cached, gets a budget of its own.
     */
    scorerTimeoutMs: parsePositiveInt(
      process.env.ARCHESTRA_AUTO_ROUTING_SCORER_TIMEOUT_MS,
      2000,
    ),
    /** Idle sessions (live, plus scored past ones) a fit needs before it publishes a plan; fewer keep the organization in cold start. */
    minSessions: parsePositiveInt(
      process.env.ARCHESTRA_AUTO_ROUTING_MIN_SESSIONS,
      1000,
    ),
  },
  kb: {
    crawlerChromiumPath:
      process.env.ARCHESTRA_KNOWLEDGE_BASE_CRAWLER_CHROMIUM_PATH?.trim() ||
      undefined,
    // BETA gate for the M-Files connector: hides the connector type in the
    // frontend, rejects creating connectors of the type, and disables the VAF
    // Add On distribution endpoints. Off unless set to "true".
    mfilesConnectorEnabled:
      process.env.ARCHESTRA_KNOWLEDGE_BASE_MFILES_CONNECTOR_ENABLED === "true",
    // Gate for the M-Files Application Account (OAuth client-credentials)
    // auth method. The method stays hidden until this flag is set explicitly.
    // Intentionally undocumented while the method is being validated.
    mfilesOauthEnabled:
      process.env.ARCHESTRA_KNOWLEDGE_BASE_MFILES_OAUTH_ENABLED === "true",
    /**
     * The p4 shim: the in-cluster pod that executes allowlisted Perforce CLI
     * commands for Perforce permission sync (k8s/p4-shim-runtime). The image
     * contains no Perforce software; the backend downloads the pinned `p4`
     * binary from `p4Binary.<arch>.url`, verifies its sha256, and pushes it to
     * the pod at provision time. Air-gapped installs point the URL at an
     * internal mirror (the checksum must then match that mirror's binary).
     */
    perforceShim: {
      image:
        process.env.ARCHESTRA_KNOWLEDGE_BASE_PERFORCE_SHIM_IMAGE ||
        pinReleaseImage({
          image: `ghcr.io/archestra-ai/p4-shim:${appVersion}`,
          digests: releaseImageDigests,
        }),
      p4Binary: {
        x64: {
          url:
            process.env.ARCHESTRA_KNOWLEDGE_BASE_PERFORCE_P4_URL_AMD64 ||
            "https://ftp.perforce.com/perforce/r25.2/bin.linux26x86_64/p4",
          sha256:
            process.env.ARCHESTRA_KNOWLEDGE_BASE_PERFORCE_P4_SHA256_AMD64 ||
            "8fdaee81e28b5a46e0c241acd97ddeceea388af374cadd57221c2e01b4cb0489",
        },
        arm64: {
          url:
            process.env.ARCHESTRA_KNOWLEDGE_BASE_PERFORCE_P4_URL_ARM64 ||
            "https://ftp.perforce.com/perforce/r25.2/bin.linux26aarch64/p4",
          sha256:
            process.env.ARCHESTRA_KNOWLEDGE_BASE_PERFORCE_P4_SHA256_ARM64 ||
            "b533066632ba80a7a39699d698b89e114af86805c4f3a6c6b40242c5afabdbe3",
        },
      },
    },
    hybridSearchEnabled:
      process.env.ARCHESTRA_KNOWLEDGE_BASE_HYBRID_SEARCH_ENABLED !== "false",
    /**
     * Verifiable citations (issue #7161): in the internal chat, check the
     * verbatim quotes the model tags with a chunk ref against the chunks
     * `query_knowledge_sources` returned, and log + meter any quote that matches
     * no returned chunk. Log-only — never blocks or alters the answer — so it is
     * safe on by default; set to "false" to disable the pass entirely.
     */
    quoteVerificationEnabled:
      process.env.ARCHESTRA_KNOWLEDGE_BASE_QUOTE_VERIFICATION_ENABLED !==
      "false",
    /**
     * Token budget for one chunk, inclusive of its title prefix and metadata
     * suffix. Applies at ingest only: existing chunks keep the size they were
     * written at until their connector re-syncs.
     */
    chunkSizeTokens: parseClampedInt(
      process.env.ARCHESTRA_KNOWLEDGE_BASE_CHUNK_SIZE_TOKENS,
      DEFAULT_CHUNK_SIZE_TOKENS,
      MIN_CHUNK_SIZE_TOKENS,
      MAX_CHUNK_SIZE_TOKENS,
    ),
    /**
     * Parent/child (multi-granularity) indexing. When set, each chunk produced
     * at `chunkSizeTokens` is subdivided into children of this size, and only
     * the children are indexed and embedded. A search hit then resolves back to
     * its parent, so matching happens at the finer size while the model reads
     * the same passage it would have read before.
     *
     * 0 (the default) disables the second pass entirely: one chunk per parent,
     * byte-for-byte the single-pass behaviour.
     *
     * Ingest-only, like `chunkSizeTokens`: chunks already written keep their
     * granularity until their connector re-syncs, and a chunk written without a
     * parent link is served through context expansion as before.
     */
    childChunkSizeTokens: parseClampedIntOrZero(
      process.env.ARCHESTRA_KNOWLEDGE_BASE_CHILD_CHUNK_SIZE_TOKENS,
      DEFAULT_CHILD_CHUNK_SIZE_TOKENS,
      MIN_CHILD_CHUNK_SIZE_TOKENS,
      MAX_CHUNK_SIZE_TOKENS,
    ),
    /**
     * How many neighbouring chunks either side of a search hit are stitched
     * back onto it before the result is returned. Retrieval still ranks single
     * chunks — this only widens what the model gets to read, so a hit that
     * lands mid-sentence or mid-table still arrives with the passage around it.
     * 0 disables it and returns bare chunks.
     */
    contextExpansionRadius: parseClampedInt(
      process.env.ARCHESTRA_KNOWLEDGE_BASE_CONTEXT_EXPANSION_RADIUS,
      DEFAULT_CONTEXT_EXPANSION_RADIUS,
      0,
      MAX_CONTEXT_EXPANSION_RADIUS,
    ),
    /**
     * How many results a knowledge search returns: the number used when the
     * caller names none, and the most a caller may ask for. The reranker scores
     * a candidate window sized from the number returned, so a larger search
     * costs proportionally more.
     */
    searchResultCount: parseSearchResultCount({
      defaultValue: process.env.ARCHESTRA_KNOWLEDGE_BASE_SEARCH_DEFAULT_RESULTS,
      maxValue: process.env.ARCHESTRA_KNOWLEDGE_BASE_SEARCH_MAX_RESULTS,
    }),
    /**
     * Contextual retrieval: summarize each document once at ingest and index
     * that summary alongside every one of its chunks, so a chunk that never
     * names its subject still matches a query that does. Costs one LLM call per
     * document per sync, billed against the configured reranking model.
     */
    contextualRetrievalEnabled:
      process.env.ARCHESTRA_KNOWLEDGE_BASE_CONTEXTUAL_RETRIEVAL_ENABLED ===
      "true",
    /**
     * Ceiling on how many textless pages of a single PDF the OCR pass will
     * transcribe. Each page is one vision-model request billed against the
     * organization's configured OCR model, so this bounds the worst-case cost
     * of one document (a 500-page scan stops at this many pages and the
     * document is indexed with an honest partial-extraction warning).
     */
    ocrMaxPagesPerDocument: parsePositiveInt(
      process.env.ARCHESTRA_KNOWLEDGE_BASE_OCR_MAX_PAGES_PER_DOCUMENT,
      100,
    ),
    taskWorkerPollIntervalSeconds: parsePositiveInt(
      process.env.ARCHESTRA_KNOWLEDGE_BASE_TASK_WORKER_POLL_INTERVAL_SECONDS,
      5,
    ),
    taskWorkerMaxConcurrent: parsePositiveInt(
      process.env.ARCHESTRA_KNOWLEDGE_BASE_TASK_WORKER_MAX_CONCURRENT,
      2,
    ),
    // Concurrency cap for the runtime-isolated permission-sync lane. Separate
    // from the content lane so permission passes can neither starve nor be
    // starved by content ingestion.
    permissionSyncWorkerMaxConcurrent: parsePositiveInt(
      process.env
        .ARCHESTRA_KNOWLEDGE_BASE_PERMISSION_SYNC_WORKER_MAX_CONCURRENT,
      1,
    ),
    taskWorkerShutdownTimeoutSeconds: parseShutdownSeconds(
      process.env.ARCHESTRA_KNOWLEDGE_BASE_TASK_WORKER_SHUTDOWN_TIMEOUT_SECONDS,
      30,
    ),
    /**
     * Per-statement timeout for the chunk search lanes (vector + keyword),
     * tighter than the pool-wide statement_timeout. Retrieval fans out into
     * several parallel search statements per tool call, so a corpus where one
     * lane degenerates (e.g. a keyword query matching most of a large corpus)
     * would otherwise burn the full pool timeout once per lane and fail the
     * whole call. A lane that exceeds this budget is dropped and the remaining
     * lanes' results are merged instead. 0 disables the override (lanes
     * inherit the pool-wide statement_timeout).
     */
    searchStatementTimeoutMillis: parseClampedInt(
      process.env.ARCHESTRA_KNOWLEDGE_BASE_SEARCH_STATEMENT_TIMEOUT_MILLIS,
      8_000,
      0,
      120_000,
    ),
    /**
     * Deployment default for BM25 term-frequency saturation. Higher means
     * repeated terms keep earning score for longer; 0 makes a term's
     * contribution binary (present/absent). 1.2 is the Lucene/Elasticsearch
     * default. An organization can override it from Knowledge settings
     * (`organization.kb_bm25_k1`); this applies where that is unset.
     */
    bm25K1: parseClampedFloat(
      process.env.ARCHESTRA_KNOWLEDGE_BASE_BM25_K1,
      BM25_K1_DEFAULT,
      BM25_K1_MIN,
      BM25_K1_MAX,
    ),
    /**
     * Deployment default for BM25 document-length normalization. 0 ignores
     * chunk length entirely (which is what `ts_rank` does today); 1 normalizes
     * fully. 0.75 is the Lucene/Elasticsearch default. An organization can
     * override it from Knowledge settings (`organization.kb_bm25_b`); this
     * applies where that is unset.
     */
    bm25B: parseClampedFloat(
      process.env.ARCHESTRA_KNOWLEDGE_BASE_BM25_B,
      BM25_B_DEFAULT,
      BM25_B_MIN,
      BM25_B_MAX,
    ),
    /**
     * How many candidates the BM25 ranker rescores per query.
     *
     * BM25 is a scoring function, not an index: the GIN index finds candidates
     * and this bounds how many of them get scored. Cost is linear in the cap
     * (~0.03 ms per candidate measured on a 60k-chunk corpus), so this trades
     * latency against fidelity. Uncapped, the ranking is exactly BM25; capped,
     * a query matching more chunks than the cap can only reorder what
     * `ts_rank` surfaced first. 2000 keeps the rescoring near 60 ms while
     * covering all but pathologically broad queries.
     *
     * It bounds the rescoring only. Choosing the candidates still ranks every
     * matching chunk with `ts_rank`, which the GIN index cannot do for us, so
     * a query whose terms match a large fraction of the corpus stays expensive
     * however low this is set — the per-statement search timeout is what
     * bounds that half.
     */
    bm25RecallCap: parseClampedInt(
      process.env.ARCHESTRA_KNOWLEDGE_BASE_BM25_RECALL_CAP,
      2_000,
      10,
      100_000,
    ),
    /**
     * Statement timeout for one statistics rebuild.
     *
     * Deliberately far above the pool default: the rebuild is a full,
     * read-only corpus scan on a timer, not a request, and a rebuild killed by
     * the request-path timeout would leave keyword search on the `ts_rank`
     * fallback indefinitely — it never gets further on the next attempt.
     */
    bm25StatsRefreshTimeoutMillis: parseClampedInt(
      process.env.ARCHESTRA_KNOWLEDGE_BASE_BM25_STATS_REFRESH_TIMEOUT_MS,
      15 * 60 * 1_000,
      30_000,
      6 * 60 * 60 * 1_000,
    ),
    /**
     * How often the BM25 corpus statistics are rebuilt.
     *
     * The statistics are a derived cache and may lag the corpus: stale values
     * perturb scores slightly rather than making them wrong (measured: 20%
     * corpus growth without a refresh left 99.2% of top-10 results unchanged),
     * which is why nothing maintains them on the ingestion hot path. The
     * refresh is a full read-only scan, so its cost scales with the corpus.
     */
    bm25StatsRefreshIntervalSeconds: parseClampedInt(
      process.env.ARCHESTRA_KNOWLEDGE_BASE_BM25_STATS_REFRESH_INTERVAL_SECONDS,
      3_600,
      60,
      86_400,
    ),
    // Liveness lease for connector sync runs. The owning worker renews the
    // lease every `heartbeatInterval`; a run whose lease is not renewed within
    // `leaseTtl` is treated as orphaned and reclaimed. TTL must be several times
    // the heartbeat interval so a missed beat (GC pause, slow batch) doesn't
    // falsely expire a live run.
    connectorRunLeaseTtlSeconds: parsePositiveInt(
      process.env.ARCHESTRA_KNOWLEDGE_BASE_CONNECTOR_RUN_LEASE_TTL_SECONDS,
      300,
    ),
    connectorRunHeartbeatIntervalSeconds: parsePositiveInt(
      process.env
        .ARCHESTRA_KNOWLEDGE_BASE_CONNECTOR_RUN_HEARTBEAT_INTERVAL_SECONDS,
      90,
    ),
    // Max wall-clock time a single sync run works before it checkpoints and
    // yields; a continuation then resumes from that checkpoint. This bounds how
    // long one run holds a worker and chunks large syncs into resumable pieces.
    // A run stops at ~90% of this, so 3300s (55m) yields ~49m of work per run.
    // Liveness is enforced by the lease/heartbeat, not by this budget. (Retains
    // the older env var name so existing custom configs keep working.)
    connectorSyncMaxDurationSeconds: parseConnectorSyncMaxDuration(
      process.env.ARCHESTRA_KNOWLEDGE_BASE_CONNECTOR_SYNC_MAX_DURATION_SECONDS,
    ),
    /**
     * Directory holding the VAF Add On package compiled into the platform
     * image (a versioned `archestra-m-files-vaf-add-on-<version>.mfappx`
     * plus a stable-named copy — see the vaf-add-on-builder stage in
     * platform/Dockerfile). The backend serves the install script and the
     * connector form's download from it, with no GitHub dependency. The
     * default matches where the image puts it; deployments running outside
     * the image (dev stacks) have no such directory, and the installer then
     * compiles the add-on from source.
     */
    mfilesVafAddOnPackageDir:
      process.env.ARCHESTRA_KNOWLEDGE_BASE_MFILES_VAF_ADD_ON_PACKAGE_DIR?.trim() ||
      "/app/mfiles-vaf-add-on",
    // A document still `pending`/`processing` this long after its last touch has
    // no live `batch_embedding` task behind it: a task exhausts its 5 retries in
    // ~8 min (30s * 2^(attempt-1) backoff), so past that it is stalled and the
    // recovery sweep re-enqueues it. Kept comfortably above that ~8 min span (not
    // at it) so a slow-but-live embedding batch is never reset out from under its
    // worker, which would double-embed and waste embedding-API cost.
    stalledEmbeddingAgeSeconds: parsePositiveInt(
      process.env.ARCHESTRA_KNOWLEDGE_BASE_STALLED_EMBEDDING_AGE_SECONDS,
      15 * 60,
    ),
    /**
     * Google OAuth client backing the Google Drive connector's individual
     * ("connect my own Drive") auth mode. Deployment-level rather than
     * per-connector because the redirect URI has to be registered against one
     * client in the Google Cloud Console anyway — so every Drive connector on
     * this deployment authorizes through the same client, and whoever connects
     * only has to click a button.
     *
     * Either one unset ⇒ the mode is unavailable, and the UI names the
     * variables to set rather than failing at connect time. The
     * service-account modes do not use this and are unaffected.
     *
     * Only the client id is stored per connector (next to the refresh token,
     * so a client swap is detectable); the secret is read from here on every
     * refresh, so rotating just the secret needs no reconnect.
     */
    googleDriveOAuth: {
      clientId:
        process.env.ARCHESTRA_KNOWLEDGE_BASE_GOOGLE_DRIVE_OAUTH_CLIENT_ID?.trim() ||
        undefined,
      clientSecret:
        process.env.ARCHESTRA_KNOWLEDGE_BASE_GOOGLE_DRIVE_OAUTH_CLIENT_SECRET?.trim() ||
        undefined,
    },
  },
  secretsManager: {
    type: process.env.ARCHESTRA_SECRETS_MANAGER?.toUpperCase() || "DB",
    vaultKvVersion: process.env.ARCHESTRA_HASHICORP_VAULT_KV_VERSION || "2",
    /**
     * Secret from which the AES key that encrypts DB-stored secrets is derived.
     * Split out from the session-signing secret so the two rotate
     * independently; falls back to the legacy combined ARCHESTRA_AUTH_SECRET so
     * existing deployments are unchanged until they opt into the split.
     */
    encryptionSecret:
      process.env.ARCHESTRA_SECRETS_ENCRYPTION_SECRET?.trim() ||
      process.env.ARCHESTRA_AUTH_SECRET,
    /**
     * Previous encryption secret — used ONLY by the re-encryption migration to
     * decrypt rows written under the prior key. Falls back to
     * ARCHESTRA_AUTH_SECRET (the combined secret in use before the split).
     */
    encryptionSecretPrevious:
      process.env.ARCHESTRA_SECRETS_ENCRYPTION_SECRET_PREVIOUS?.trim() ||
      process.env.ARCHESTRA_AUTH_SECRET,
    /**
     * One-boot escape hatch for a deliberate encryption-secret rotation:
     * lets startup accept an encryption key that cannot decrypt previously
     * stored secrets instead of aborting.
     */
    acceptNewEncryptionKey:
      process.env.ARCHESTRA_SECRETS_ACCEPT_NEW_ENCRYPTION_KEY === "true",
  },
  /**
   * Enterprise content-encryption-at-rest for interactions and chat messages
   * (content-encryption/). Both secrets are operator-supplied with NO
   * fallback: an unset current secret means the feature is off for writes,
   * deliberately unlike the secrets-manager key. `secretPrevious` is an
   * additional decrypt-only key — it makes enabling and rotating safe across
   * rolling deployments (distribute a key to every replica as decrypt-capable
   * first, then activate it for writes) and lets the backfill re-encrypt
   * rotated rows.
   */
  contentEncryption: {
    secret:
      process.env.ARCHESTRA_CONTENT_ENCRYPTION_SECRET?.trim() || undefined,
    secretPrevious:
      process.env.ARCHESTRA_CONTENT_ENCRYPTION_SECRET_PREVIOUS?.trim() ||
      undefined,
  },
  /**
   * Encrypted chats: per-conversation encryption under a browser-held key.
   * Configuring `escrowPublicKey` is the whole switch — the feature is off
   * until one is set, and unsetting it turns the feature off again.
   */
  encryptedChat: {
    /**
     * The PEM (or base64-of-PEM) public key conversation keys are escrowed
     * to for break-glass recovery; the private half stays offline with the
     * customer's security team. RSA (>= 2048 bits) or, quantum-resistant,
     * ML-KEM-1024. Setting it enables encrypted chats; an unparseable,
     * undersized or unsupported key fails startup (see
     * verifyEncryptedChatConfig).
     */
    escrowPublicKey:
      process.env.ARCHESTRA_ENCRYPTED_CHAT_ESCROW_PUBLIC_KEY?.trim() ||
      // Former names, still honored so an existing deployment does not silently
      // lose the feature between the config rollout and the image rollout.
      process.env.ARCHESTRA_LOCKED_CHAT_ESCROW_PUBLIC_KEY?.trim() ||
      process.env.ARCHESTRA_CHAT_INCOGNITO_ESCROW_PUBLIC_KEY?.trim() ||
      undefined,
  },
  test: {
    enableE2eTestEndpoints: process.env.ENABLE_E2E_TEST_ENDPOINTS === "true",
    enableTestMcpServer: process.env.ENABLE_TEST_MCP_SERVER === "true",
    testValue: process.env.TEST_VALUE ?? null,
  },
  authRateLimitDisabled:
    process.env.ARCHESTRA_AUTH_RATE_LIMIT_DISABLED === "true",
  isQuickstart: process.env.ARCHESTRA_QUICKSTART === "true",
  /**
   * Internal UI feedback overlay for the team's own deployments: pin a comment
   * on an element and post it, with a screenshot and an optional screen clip,
   * to a Slack channel. Slack is the only storage. It posts as a chatops
   * Slack bot; which one, and the channel, are picked in the UI on first use.
   */
  devFeedback: {
    enabled: process.env.ARCHESTRA_DEV_FEEDBACK_ENABLED === "true",
  },
  /**
   * Rooms: feeds of messages and files that coding sessions of several people
   * share, read and written through `/api/rooms` by a client on each machine.
   * Files are held as Postgres bytea,
   * so the cap bounds a single request's memory as well as row size.
   */
  rooms: {
    maxFileBytes: parsePositiveInt(
      process.env.ARCHESTRA_ROOMS_MAX_FILE_BYTES,
      25 * 1024 * 1024,
    ),
  },
  /**
   * Nocturne: each person's CLI sends a record of each of their coding
   * sessions to `/api/nocturne`, and people read and rate what the nocturne job
   * finds in them.
   */
  nocturne: {
    /**
     * The emails of the people who see every insight and proposal, with all
     * their entries, as if each were shared. Comma separated.
     */
    admins: (process.env.ARCHESTRA_NOCTURNE_ADMIN ?? "")
      .split(",")
      .map((email) => email.trim().toLowerCase())
      .filter(Boolean),
    curatorIsolation: parseNocturneCuratorIsolation(
      process.env.ARCHESTRA_NOCTURNE_CURATOR_ISOLATION,
    ),
    /**
     * Where the curator's read-only repository checkouts are cached, one per
     * (repo, commit). Must be writable: the chart's /tmp emptyDir by default.
     */
    repoCacheDir: path.join(tmpdir(), "archestra-nocturne-repos"),
    /**
     * The most bytes the cached checkouts may hold. Past it, the least
     * recently used checkouts no scope is reading are removed.
     */
    repoCacheMaxBytes: 5 * 1024 ** 3,
  },
  ngrok: {
    // When set, the backend brings up an ngrok tunnel in-process (via the ngrok
    // agent SDK) so the instance is reachable from the Internet for inbound
    // chatops webhooks (MS Teams, Slack).
    authToken: process.env.ARCHESTRA_NGROK_AUTH_TOKEN || "",
    // Optional reserved domain for a stable public URL across restarts. Without
    // it ngrok assigns an ephemeral domain that rotates on each restart.
    domain: process.env.ARCHESTRA_NGROK_DOMAIN || "",
  },
  chatops: {
    // Provider-to-server delivery can use a public listener while the UI and
    // browser OAuth callback stay on the frontend origin.
    webhookBaseUrl: parseChatopsWebhookBaseUrl(
      process.env.ARCHESTRA_CHATOPS_WEBHOOK_BASE_URL,
    ),
    // The Telegram integration is generally available: on by default, with
    // ARCHESTRA_CHATOPS_TELEGRAM_ENABLED=false as the operator opt-out.
    // Off = the provider never starts (even with a token saved in the DB),
    // the config endpoint rejects updates, and the frontend hides the
    // Telegram messaging channel.
    telegramEnabled: process.env.ARCHESTRA_CHATOPS_TELEGRAM_ENABLED !== "false",
    // Signup welcome for auto-provisioned chatops users: on by default, with
    // ARCHESTRA_CHATOPS_SIGNUP_WELCOME_ENABLED=false as the operator opt-out
    // for deployments whose chatops users don't get web app access — the
    // "finish signing up to use the web app" DM/link is just noise there.
    // Off = users are still auto-provisioned, but no welcome message is ever
    // sent. See resolveSignupWelcomeMode for how the welcome adapts to SSO
    // and disabled invitations/basic sign-in when this is on.
    signupWelcomeEnabled:
      process.env.ARCHESTRA_CHATOPS_SIGNUP_WELCOME_ENABLED !== "false",
    // Per-process cap on concurrent chatops file downloads + image shrinking.
    // Chatops events are acked to the provider before processing, so an OOM
    // during a burst of attachment-heavy messages means silent message loss —
    // this bounds the transient memory (JS buffer + native copy + decode
    // alloc) a burst can hold. 4 matches libuv's default threadpool, which
    // already serializes the native image decodes. Currently gates Slack only:
    // MS Teams has no image-shrink path and enforces a flat 10 MB per-file cap.
    maxConcurrentFileTransfers: parsePositiveInt(
      process.env.ARCHESTRA_CHATOPS_MAX_CONCURRENT_FILE_TRANSFERS,
      4,
    ),
  },
  processType: parseProcessType(process.env.ARCHESTRA_PROCESS_TYPE),
  maintenanceMode: process.env.ARCHESTRA_MAINTENANCE_MODE_MESSAGE || null,
  // Instance-wide banner (markdown) shown at the top of the UI. Unlike
  // maintenanceMode it does not affect request handling.
  siteNotificationMessage:
    process.env.ARCHESTRA_SITE_NOTIFICATION_MESSAGE || null,
  auditLog: {
    otelEnabled: process.env.ARCHESTRA_AUDIT_LOG_OTEL_ENABLED === "true",
    otelExporter: getAuditLogOtelExporter(),
    // Adds the actor's email and display name to each exported record.
    otelIncludeActorIdentity:
      process.env.ARCHESTRA_AUDIT_LOG_OTEL_INCLUDE_ACTOR_IDENTITY === "true",
    // Retention is enterprise-licensed; the boot-time assertion in
    // data-retention/license-gate.ee.ts covers this window too.
    retentionDays: parseRetentionDays(
      "ARCHESTRA_AUDIT_LOG_RETENTION_DAYS",
      process.env.ARCHESTRA_AUDIT_LOG_RETENTION_DAYS,
    ),
  },
  // Data-retention windows for content-bearing tables. All default to 0
  // (disabled). Enterprise-licensed — the boot-time assertion in
  // data-retention/license-gate.ee.ts fails startup when any of these is set
  // without an active enterprise license.
  retention: {
    llmLogsDays: parseRetentionDays(
      "ARCHESTRA_LLM_LOGS_RETENTION_DAYS",
      process.env.ARCHESTRA_LLM_LOGS_RETENTION_DAYS,
    ),
    mcpLogsDays: parseRetentionDays(
      "ARCHESTRA_MCP_LOGS_RETENTION_DAYS",
      process.env.ARCHESTRA_MCP_LOGS_RETENTION_DAYS,
    ),
    chatConversationsDays: parseRetentionDays(
      "ARCHESTRA_CHAT_CONVERSATIONS_RETENTION_DAYS",
      process.env.ARCHESTRA_CHAT_CONVERSATIONS_RETENTION_DAYS,
    ),
  },
  // Log archive (enterprise; log-archive/archive.ee.ts): the content of LLM
  // and MCP logs older than this many days moves to the blob provider each
  // organization picks in Settings > LLM. 0 (the default) turns it off; with
  // no provider picked, an organization's logs stay where they are. Checked
  // at boot with the retention windows (data-retention/license-gate.ee.ts).
  logArchive: {
    afterDays: parseRetentionDays(
      "ARCHESTRA_LOG_ARCHIVE_AFTER_DAYS",
      process.env.ARCHESTRA_LOG_ARCHIVE_AFTER_DAYS,
    ),
  },
};

// "all" runs both the web server and worker; each can also run separately.
export const shouldRunWebServer =
  config.processType === "web" || config.processType === "all";
export const shouldRunWorker =
  config.processType === "worker" || config.processType === "all";

export default config;

// ===== Internal helpers =====

function isReleaseImageDigests(value: unknown): value is ReleaseImageDigests {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const { version, images, ...rest } = value as Record<string, unknown>;
  if (Object.keys(rest).length > 0 || typeof version !== "string" || !version) {
    return false;
  }
  if (typeof images !== "object" || images === null || Array.isArray(images)) {
    return false;
  }
  return Object.entries(images).every(
    ([name, digest]) =>
      /^[a-z0-9]+(-[a-z0-9]+)*$/.test(name) &&
      typeof digest === "string" &&
      /^sha256:[0-9a-f]{64}$/.test(digest),
  );
}

/**
 * Get the environment variable API key for a provider.
 * Centralizes the config.chat[provider].apiKey lookup to avoid duplication.
 */
export function getProviderEnvApiKey(
  provider: SupportedProvider,
): string | undefined {
  const entry = config.chat[provider as keyof typeof config.chat];
  if (typeof entry === "object" && entry !== null && "apiKey" in entry) {
    return entry.apiKey || undefined;
  }
  return undefined;
}

/**
 * Get the configured base URL for a provider, normalized to undefined when empty.
 * Centralizes the config.llm[provider].baseUrl lookup; mirrors getProviderEnvApiKey.
 */
export function getProviderConfiguredBaseUrl(
  provider: SupportedProvider,
): string | undefined {
  const entry = config.llm[provider as keyof typeof config.llm];
  if (typeof entry === "object" && entry !== null && "baseUrl" in entry) {
    const baseUrl = entry.baseUrl?.trim();
    return baseUrl || undefined;
  }
  return undefined;
}
