import { SupportedProviders } from "@archestra/shared/model-constants";

/**
 * Route path constants shared across route definitions, auth middleware, sentry config,
 * and request logging filters. Centralizing these prevents drift between components
 * that need to reference the same paths.
 */

export const HEALTH_PATH = "/health";
export const READY_PATH = "/ready";
export const METRICS_PATH = "/metrics";
export const WELL_KNOWN_OAUTH_PREFIX = "/.well-known/oauth-";
/** Public OAuth redirect target; callback state is the authentication proof. */
export const OAUTH_CALLBACK_PATH = "/api/oauth/callback";
/** Frontend page a remote MCP server's authorization server redirects back to. */
export const MCP_OAUTH_REDIRECT_PAGE_PATH = "/oauth-callback";
/**
 * Public Client ID Metadata Document of this instance as an OAuth client of
 * remote MCP servers. Its full URL is the `client_id` it presents to them.
 */
export const MCP_OAUTH_CLIENT_METADATA_PATH =
  "/api/mcp/oauth/client-metadata.json";
/**
 * Where a Teams user starts and finishes signing in to the bot so it can read
 * the files they share in channels and group chats. Public: the pending sign-in key and OAuth state are
 * the proof, and the ChatOps webhook prefix is already allowlisted.
 */
export const MS_TEAMS_SIGN_IN_PATH = "/api/webhooks/chatops/ms-teams/sign-in";
export const MS_TEAMS_SIGN_IN_CALLBACK_PATH = `${MS_TEAMS_SIGN_IN_PATH}/callback`;
/** Images a model drew, shown in Teams messages through a signed link. */
export const MS_TEAMS_GENERATED_IMAGE_PATH =
  "/api/webhooks/chatops/ms-teams/images";
/**
 * Public token exchange for GitHub Actions pull-request jobs. The OIDC token
 * in the body is the proof; the handler checks it against the gateway's
 * GitHub Actions setting.
 */
export const GITHUB_ACTIONS_TOKEN_PATH = "/api/github-actions/token";
/**
 * Public RFC 8693 token exchange: an OIDC token from a workload's own issuer
 * for a short-lived service account token. The handler checks the token
 * against the account's federated credentials.
 */
export const WORKLOAD_IDENTITY_TOKEN_PATH = "/api/workload-identity/token";
/**
 * Archestra's issuer of agents' SPIFFE JWT-SVIDs, and its public discovery
 * document, key set and SPIFFE trust bundle below it.
 */
export const SPIFFE_ISSUER_PATH = "/api/agent-identity/spiffe";
export const SPIFFE_DISCOVERY_PATH = `${SPIFFE_ISSUER_PATH}/.well-known/openid-configuration`;
export const SPIFFE_JWKS_PATH = `${SPIFFE_ISSUER_PATH}/keys`;
export const SPIFFE_BUNDLE_PATH = `${SPIFFE_ISSUER_PATH}/bundle`;
/**
 * Archestra's issuers of agents' Workload Authorization Grants, one per
 * organization below this path, each with its own public metadata and keys.
 */
export const WORKLOAD_GRANT_ISSUER_PATH = "/api/agent-identity/wag";
/**
 * RFC 8414 puts an issuer's metadata between the host and the issuer's path,
 * so this is where a client that knows only the issuer looks first.
 */
export const WORKLOAD_GRANT_ISSUER_METADATA_PATH = `/.well-known/oauth-authorization-server${WORKLOAD_GRANT_ISSUER_PATH}`;
export const WELL_KNOWN_ACME_PREFIX = "/.well-known/acme-challenge/";
export const MCP_GATEWAY_PREFIX = "/v1/mcp";
export const PROXY_API_PREFIX = "/v1";
/**
 * Endpoints the tunnel client of a desktop device calls. They follow the
 * OpenAI tunnel-client wire protocol and authenticate with the device key.
 */
export const DESKTOP_TUNNEL_PREFIX = "/v1/tunnels";
/** Download of the `archestra` program, one file per system and CPU. */
export const ARCHESTRA_CLI_DOWNLOAD_PREFIX = "/api/archestra-cli";
export const DESKTOP_DEVICES_PATH = "/api/desktop-devices";
/** The `archestra` program registers its device with its CLI grant. */
export const DESKTOP_DEVICE_GRANT_PATH = `${DESKTOP_DEVICES_PATH}/grant`;
/** The MCP bridge's own sign-in of programs before the one login: retired. */
export const RETIRED_DESKTOP_DEVICE_SIGN_IN_PATH = `${DESKTOP_DEVICES_PATH}/sign-in`;
export const DESKTOP_DEVICE_SETUP_CODES_PATH = `${DESKTOP_DEVICES_PATH}/setup-codes`;
export const MODEL_ROUTER_PREFIX = `${PROXY_API_PREFIX}/model-router`;
export const UNIFIED_MODEL_PREFIX = `${PROXY_API_PREFIX}/unified-model`;

/** An LLM proxy route: `/v1/<provider>/...` or the unified model API. */
export function isLlmProxyPath(url: string): boolean {
  return (
    url.startsWith(MODEL_ROUTER_PREFIX) ||
    url.startsWith(UNIFIED_MODEL_PREFIX) ||
    SupportedProviders.some((provider) =>
      url.startsWith(`${PROXY_API_PREFIX}/${provider}`),
    )
  );
}
/**
 * Public unauthenticated git smart-HTTP endpoint backing the skill marketplace.
 * Routes under this prefix authenticate via the URL token (no session); they
 * are allowlisted in the auth middleware in the same shape as MCP_GATEWAY_PREFIX.
 */
export const SKILL_MARKETPLACE_PREFIX = "/skills/m";

/**
 * The deployment's single, static marketplace git endpoint. Unlike
 * SKILL_MARKETPLACE_PREFIX it carries no token: the same URL is handed to
 * every user and pre-configured in their clients, and each caller
 * authenticates with their own personal credential over HTTP Basic (or clones
 * anonymously where the organization allows it). Allowlisted in the auth
 * middleware because the credential is checked in-route.
 */
export const SKILL_MARKETPLACE_STATIC_PATH = "/skills/marketplace.git";

/**
 * The static marketplace with the caller's marketplace credential in the
 * path: `${SKILL_MARKETPLACE_CREDENTIAL_PREFIX}/<credential>/marketplace.git`.
 * A connection setup hands this URL out. git takes a credential in the user
 * part of a URL to the user's credential helpers (the Keychain on macOS) after
 * each clone and fetch; a token in the path is no credential to git, so no
 * helper ever stores it. Under SKILL_MARKETPLACE_PREFIX, so it is allowlisted
 * and kept out of the request log and traces as a share link's URL is.
 */
export const SKILL_MARKETPLACE_CREDENTIAL_PREFIX = `${SKILL_MARKETPLACE_PREFIX}/c`;

/**
 * Public unauthenticated endpoint serving rendered connection-setup scripts.
 * The one-time setup token is embedded in the URL path; routes under this
 * prefix are allowlisted in the auth middleware and excluded from request
 * logging, in the same shape as SKILL_MARKETPLACE_PREFIX.
 */
export const CONNECTION_SETUP_SCRIPT_PREFIX = "/api/connection-setups/script";
/** Executable managed artifacts; authenticates a purpose-scoped installation bearer. */
export const CONNECTION_RUNTIME_PATH = "/api/connection-setups/runtime";
/** Public, credential-free startup-check renderer; never replays connection setup. */
export const CONNECTION_STARTUP_GUARD_PATH =
  "/api/connection-setups/startup-guard";

/**
 * VAF Add On install bootstrap — the parameterless script the connector
 * form's `irm ... | iex` command fetches. Public: identical for every
 * caller, no credentials or per-user state, run in the admin's own shell.
 */
export const MFILES_VAF_ADD_ON_SCRIPT_PATH = "/api/mfiles-vaf-add-on/script";

/**
 * VAF Add On package download — the pre-built `.mfappx` the backend proxies
 * from the branch CI build when the development source-ref override is
 * active. Public: the content is a public CI artifact of the open
 * repository, and the installer fetches it without a session.
 */
export const MFILES_VAF_ADD_ON_PACKAGE_PATH = "/api/mfiles-vaf-add-on/package";

export const ORGANIZATION_APPEARANCE_SETTINGS_PATH =
  "/api/organization/appearance-settings";
export const PUBLIC_CONFIG_PATH = "/api/config/public";
/**
 * Pre-authentication auth state (is a two-factor challenge pending?). Read by
 * the auth pages before any session exists.
 */
export const AUTH_STATE_PATH = "/api/auth-state";

/**
 * Public unauthenticated existence check used by the Claude Code startup
 * guard: reports whether a connected remote (MCP gateway / LLM proxy) still
 * exists, because the data-plane endpoints deliberately answer uniformly
 * (gateway: 401 whether or not the id exists; proxy: no unauthenticated GET
 * surface), so a client can't tell "deleted" from "needs auth". Discloses
 * only a boolean for a caller-supplied id/slug.
 */
/**
 * Public single-request health check for the Claude Code startup guard:
 * GET /v1/health?mcp=<id-or-slug>&llm=<id-or-slug>. Allowlisted in the auth
 * middleware; rate limited per requester and globally in the route.
 */
export const CONNECTION_HEALTH_PATH = "/v1/health";

export const INCOMING_EMAIL_WEBHOOK_PREFIX = "/api/webhooks/incoming-email";

/**
 * Where Google returns the browser after an individual Google Drive
 * authorization. Fixed, because Google matches the redirect URI exactly
 * against the one registered on the OAuth client — which is why the connector
 * being authorized travels in the signed `state` rather than in the path.
 *
 * NOT exempt from auth. The redirect is a top-level GET, which carries the
 * SameSite=Lax session cookie, so the route requires a session like any other
 * and takes `knowledgeSource: ["update"]`. The signed state is what binds the
 * response to the session that started the flow — on its own it would only
 * prove this deployment issued *some* flow, which would let one person's
 * authorization be redeemed onto another person's connector.
 */
export const GOOGLE_DRIVE_OAUTH_CALLBACK_PATH =
  "/api/connectors/gdrive/oauth/callback";

/**
 * Reverse proxy to the public Archestra MCP catalog. Lets the browser fetch
 * catalog data via `/api/archestra-catalog/*` on its own origin (avoids CORS).
 */
export const ARCHESTRA_CATALOG_PROXY_PREFIX = "/api/archestra-catalog";

/** Transfer bodies are carried by a plain HTTP client holding no session. A
 * ticket authorizes each request, and the route re-runs the owner-only
 * workspace gate before any byte moves. A download ticket stays usable for its
 * whole lifetime so an interrupted transfer can resume; only an upload ticket
 * is consumed on success. */
export const AGENT_WORKSPACE_TRANSFER_PREFIX = "/api/agent-workspace-transfers";

/** Stateless APPA annotator: returns no restrictions and reads no user data. */
export const GUARDRAILS_NOOP_ANNOTATOR_PATH =
  "/api/guardrails-policy/annotators/noop";
/**
 * Battery helper bridge the APPA runtime consults over loopback:
 * `POST <prefix>/:installId/:externalName`. Authenticated by the per-process
 * bridge bearer the composed policy carries, not by a platform session.
 */
export const OPENAPPA_HELPERS_PREFIX = "/api/openappa/helpers";
/**
 * The APPA runtime's `builtin = "archestra"` annotator posts its rendered
 * prompt here over loopback, and the organization's default model answers it.
 * Authenticated by the per-process bridge bearer, not by a platform session.
 */
export const OPENAPPA_ARCHESTRA_ANNOTATOR_PATH =
  "/api/openappa/annotators/archestra";

/** Authenticated read-only instruction refresh for installed connection wrappers. */
export const CONNECTION_INSTRUCTIONS_PATH = "/v1/connection-instructions";

/** Cursor hooks report each chat step to Guardrails with an installation credential. */
export const CONNECTION_HOOKS_CURSOR_PATH = "/v1/connection-hooks/cursor";
