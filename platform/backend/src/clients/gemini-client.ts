import { requiresGlobalVertexEndpoint } from "@archestra/shared";
import { GoogleGenAI } from "@google/genai";
import {
  type AuthClient,
  ExternalAccountClient,
  GoogleAuth,
  type GoogleAuthOptions,
  OAuth2Client,
} from "google-auth-library";
import config from "@/config";
import logger from "@/logging";
import type { VertexAiSettings } from "@/types";

/** Vertex AI's worldwide endpoint, addressed as a location like any region. */
export const VERTEX_GLOBAL_LOCATION = "global";

/**
 * Vertex AI's multi-region locations. Each has its own host rather than the
 * `<location>-aiplatform` one the SDK derives, and serves the generations that
 * single regions leave to `global`.
 */
const VERTEX_MULTI_REGION_LOCATIONS = new Set(["eu", "us"]);

/**
 * Creates a GoogleGenAI client based on configuration.
 * Supports two modes:
 * 1. Vertex AI mode: Uses ADC (Application Default Credentials) or service account key file
 * 2. API key mode: Uses the provided API key (default, for Google AI Studio)
 *
 * For Vertex AI authentication, the SDK uses google-auth-library which supports:
 * - Service account key file (via ARCHESTRA_GEMINI_VERTEX_AI_CREDENTIALS_FILE)
 * - Workload Identity on GKE (automatic)
 * - Attached service account on GCE/Cloud Run (automatic)
 * - User credentials from `gcloud auth application-default login` (for local dev)
 *
 * @param apiKey - API key (optional when Vertex AI is enabled)
 * @param logPrefix - Prefix for log messages (e.g., "[GeminiProxy]")
 * @param baseUrlOverride - Base URL override (API key mode only)
 * @param modelId - Model the client will be used for, so Vertex AI mode can
 *   pick the location that actually serves it (see {@link resolveVertexLocation}).
 *   Omitting it keeps the configured location, which is right for
 *   catalog-listing calls that are not about one model.
 * @param googleUserProject - Optional quota project for a caller-supplied OAuth token.
 * @param defaultHeaders - Provider headers configured for this request.
 * @param vertexAiSettings - The connection's own Vertex AI project, location
 *   and identity (Vertex AI mode only); each one left out is the deployment's.
 * @returns GoogleGenAI client instance
 * @throws Error if Vertex AI is enabled but project is not set
 * @throws Error if API key is not provided when Vertex AI is disabled
 */
export function createGoogleGenAIClient(
  apiKey: string | undefined,
  logPrefix = "[Gemini]",
  baseUrlOverride?: string | null,
  modelId?: string | null,
  googleUserProject?: string,
  defaultHeaders?: Record<string, string>,
  vertexAiSettings?: VertexAiSettings | null,
): GoogleGenAI {
  const { vertexAi } = config.llm.gemini;

  if (vertexAi.enabled) {
    return createVertexClientForLocation(
      resolveVertexLocation(modelId, vertexAiSettings),
      logPrefix,
      modelId,
      defaultHeaders,
      vertexAiSettings,
    );
  }

  const oauthAccessToken = getOAuthAccessToken(apiKey);
  if (oauthAccessToken) {
    const oauthClient = new OAuth2Client();
    oauthClient.setCredentials({ access_token: oauthAccessToken });
    oauthClient.quotaProjectId = googleUserProject;

    logger.debug(
      { baseUrl: baseUrlOverride || config.llm.gemini.baseUrl },
      `${logPrefix} Initializing GoogleGenAI with OAuth mode`,
    );

    return new GoogleGenAI({
      googleAuthOptions: {
        authClient: oauthClient,
      },
      httpOptions: {
        baseUrl: baseUrlOverride || config.llm.gemini.baseUrl,
        apiVersion: "v1beta",
        headers: {
          ...defaultHeaders,
          ...(googleUserProject && {
            "x-goog-user-project": googleUserProject,
          }),
        },
      },
    });
  }

  // API key mode (default) - requires API key
  if (!apiKey) {
    throw new Error(
      "API key required for Gemini when Vertex AI mode is disabled",
    );
  }

  logger.debug(
    { baseUrl: baseUrlOverride || config.llm.gemini.baseUrl },
    `${logPrefix} Initializing GoogleGenAI with API key mode`,
  );

  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      baseUrl: baseUrlOverride || config.llm.gemini.baseUrl,
      apiVersion: "v1beta",
      ...(defaultHeaders && { headers: defaultHeaders }),
    },
  });
}

/**
 * Build a Vertex AI client pinned to an explicit location, for callers that
 * address a location directly rather than deriving one from a model — the model
 * fetcher, which lists each location's catalog and probes candidates at the
 * location they would actually be served from.
 *
 * @throws Error if no project is configured for the connection or deployment
 */
export function createVertexClientForLocation(
  location: string,
  logPrefix = "[Gemini]",
  modelId?: string | null,
  defaultHeaders?: Record<string, string>,
  vertexAiSettings?: VertexAiSettings | null,
): GoogleGenAI {
  const project = resolveVertexProject(vertexAiSettings);

  logger.debug(
    {
      project,
      location,
      configuredLocation: resolveVertexConfiguredLocation(vertexAiSettings),
      modelId,
      hasCredentialsFile: config.llm.gemini.vertexAi.credentialsFile !== "",
      workloadIdentityProvider:
        vertexAiSettings?.workloadIdentityProvider ?? null,
    },
    `${logPrefix} Initializing GoogleGenAI with Vertex AI mode`,
  );

  const baseUrl = VERTEX_MULTI_REGION_LOCATIONS.has(location)
    ? `https://aiplatform.${location}.rep.googleapis.com/`
    : undefined;
  const httpOptions = {
    ...(baseUrl && { baseUrl }),
    ...(defaultHeaders && { headers: defaultHeaders }),
  };

  return new GoogleGenAI({
    vertexai: true,
    project,
    location,
    ...(Object.keys(httpOptions).length > 0 && { httpOptions }),
    googleAuthOptions: getVertexGoogleAuthOptions(vertexAiSettings),
  });
}

/**
 * The Google Cloud project a connection's Vertex AI requests run in: its own,
 * else the deployment's.
 *
 * @throws Error if neither names one
 */
function resolveVertexProject(
  vertexAiSettings?: VertexAiSettings | null,
): string {
  const project = getVertexProject(vertexAiSettings);
  if (!project) {
    throw new Error(
      "Vertex AI is enabled but no Google Cloud project is set: set ARCHESTRA_GEMINI_VERTEX_AI_PROJECT or the connection's project",
    );
  }
  return project;
}

/**
 * The Google Cloud project a connection runs in: its own, else the
 * deployment's. Undefined when neither is set.
 */
export function getVertexProject(
  vertexAiSettings?: VertexAiSettings | null,
): string | undefined {
  return (
    vertexAiSettings?.project || config.llm.gemini.vertexAi.project || undefined
  );
}

/** The Vertex AI location a connection uses: its own, else the deployment's. */
export function resolveVertexConfiguredLocation(
  vertexAiSettings?: VertexAiSettings | null,
): string {
  return vertexAiSettings?.location || config.llm.gemini.vertexAi.location;
}

/**
 * The credentials a connection's Vertex AI requests sign in with, as
 * google-auth-library options. Always names the project, so Application
 * Default Credentials cannot bill a different one.
 *
 * - A connection naming a workload identity provider exchanges the
 *   deployment's workload identity token for that provider's federated
 *   credentials, impersonating its service account when it names one.
 * - Otherwise: the deployment's service account key file when set, else
 *   Application Default Credentials.
 */
export function getVertexGoogleAuthOptions(
  vertexAiSettings?: VertexAiSettings | null,
): GoogleAuthOptions {
  const projectId = getVertexProject(vertexAiSettings);
  if (vertexAiSettings?.workloadIdentityProvider) {
    return {
      projectId,
      authClient: getWorkloadIdentityFederationClient({
        workloadIdentityProvider: vertexAiSettings.workloadIdentityProvider,
        serviceAccount: vertexAiSettings.serviceAccount,
      }),
    };
  }
  const { credentialsFile } = config.llm.gemini.vertexAi;
  return {
    projectId,
    ...(credentialsFile && { keyFilename: credentialsFile }),
  };
}

/** The Vertex AI REST host for a location: global, multi-region or regional. */
export function getVertexRestHost(location: string): string {
  if (location === VERTEX_GLOBAL_LOCATION) {
    return "https://aiplatform.googleapis.com";
  }
  if (VERTEX_MULTI_REGION_LOCATIONS.has(location)) {
    return `https://aiplatform.${location}.rep.googleapis.com`;
  }
  return `https://${location}-aiplatform.googleapis.com`;
}

/** One GoogleAuth per connection's settings, so its token is reused until it expires. */
const vertexAuths = new Map<string, GoogleAuth>();

/**
 * An access token for a connection's Vertex AI identity, for calls the SDK
 * does not make (raw REST methods, Live API WebSockets).
 */
export async function getVertexAccessToken(
  vertexAiSettings?: VertexAiSettings | null,
): Promise<string> {
  const key = JSON.stringify(vertexAiSettings ?? null);
  let auth = vertexAuths.get(key);
  if (!auth) {
    auth = new GoogleAuth({
      scopes: [VERTEX_AI_SCOPE],
      ...getVertexGoogleAuthOptions(vertexAiSettings),
    });
    vertexAuths.set(key, auth);
  }
  const client = await auth.getClient();
  const { token } = await client.getAccessToken();
  if (!token) throw new Error("Vertex AI returned no access token");
  return token;
}

/** Full resource name of a workload identity pool provider, prefix included. */
function normalizeWorkloadIdentityProvider(provider: string): string {
  return provider.startsWith(WORKLOAD_IDENTITY_PROVIDER_PREFIX)
    ? provider
    : `${WORKLOAD_IDENTITY_PROVIDER_PREFIX}${provider}`;
}

/** The OAuth scope every Vertex AI call needs. */
const VERTEX_AI_SCOPE = "https://www.googleapis.com/auth/cloud-platform";
const WORKLOAD_IDENTITY_PROVIDER_PREFIX = "//iam.googleapis.com/";

/**
 * One client per provider and service account, so the token it exchanged is
 * reused until it expires instead of costing a Security Token Service (and
 * impersonation) round trip on every request. The client rereads the token
 * file at each exchange, so a rotated projected token is picked up.
 */
const workloadIdentityClients = new Map<string, AuthClient>();

function getWorkloadIdentityFederationClient(params: {
  workloadIdentityProvider: string;
  serviceAccount?: string;
}): AuthClient {
  const tokenFile = config.llm.gemini.vertexAi.workloadIdentityTokenFile;
  if (!tokenFile) {
    throw new Error(
      "This connection signs in to Vertex AI through Workload Identity Federation, but the deployment has no workload identity token: set ARCHESTRA_GEMINI_VERTEX_AI_WORKLOAD_IDENTITY_TOKEN_FILE to the path of an OIDC token file, such as a Kubernetes projected service account token",
    );
  }
  const audience = normalizeWorkloadIdentityProvider(
    params.workloadIdentityProvider,
  );
  const cacheKey = JSON.stringify([
    audience,
    params.serviceAccount ?? null,
    tokenFile,
  ]);
  const cached = workloadIdentityClients.get(cacheKey);
  if (cached) {
    return cached;
  }

  // Built from fixed parts only: the token always goes to Google's Security
  // Token Service, from the file the deployment named.
  const client = ExternalAccountClient.fromJSON({
    type: "external_account",
    audience,
    subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
    token_url: "https://sts.googleapis.com/v1/token",
    credential_source: { file: tokenFile },
    scopes: [VERTEX_AI_SCOPE],
    ...(params.serviceAccount && {
      // The schema allows only service account email characters here.
      service_account_impersonation_url: `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${params.serviceAccount}:generateAccessToken`,
    }),
  });
  if (!client) {
    throw new Error("Could not build the Workload Identity Federation client");
  }
  workloadIdentityClients.set(cacheKey, client);
  return client;
}

/**
 * The Vertex AI location a model should be addressed at: the configured one,
 * except for models a single region cannot serve — those go to `global` when
 * the deployment allows it. A multi-region location serves them itself.
 *
 * A single configured location cannot serve the whole catalog: from Gemini 3 on
 * the generations are global-only, while Gemma MaaS and `gemini-embedding-001`
 * are regional-only and absent from the global catalog. Resolving per model is
 * what lets one deployment reach both sets.
 */
export function resolveVertexLocation(
  modelId?: string | null,
  vertexAiSettings?: VertexAiSettings | null,
): string {
  const location = resolveVertexConfiguredLocation(vertexAiSettings);
  const { allowGlobalEndpoint } = config.llm.gemini.vertexAi;

  if (
    location === VERTEX_GLOBAL_LOCATION ||
    VERTEX_MULTI_REGION_LOCATIONS.has(location)
  ) {
    return location;
  }
  if (!modelId || !allowGlobalEndpoint) {
    return location;
  }
  return requiresGlobalVertexEndpoint(modelId)
    ? VERTEX_GLOBAL_LOCATION
    : location;
}

/**
 * Whether a model is reachable at all under the current Vertex configuration.
 * False only for a global-only model on a connection pinned to a single region
 * whose deployment has not opted into the global endpoint — the case where the
 * catalog should leave the model out rather than advertise one every request
 * would 404 on.
 */
export function isVertexModelReachable(
  modelId: string,
  vertexAiSettings?: VertexAiSettings | null,
): boolean {
  const location = resolveVertexConfiguredLocation(vertexAiSettings);
  const { allowGlobalEndpoint } = config.llm.gemini.vertexAi;

  if (
    location === VERTEX_GLOBAL_LOCATION ||
    VERTEX_MULTI_REGION_LOCATIONS.has(location) ||
    allowGlobalEndpoint
  ) {
    return true;
  }
  return !requiresGlobalVertexEndpoint(modelId);
}

function getOAuthAccessToken(apiKey: string | undefined): string | undefined {
  if (!apiKey?.startsWith("Bearer:")) {
    return undefined;
  }
  return apiKey.slice("Bearer:".length) || undefined;
}
