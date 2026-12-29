import { type Mock, vi } from "vitest";
import config from "@/config";
import { secretManager } from "@/secrets-manager";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import { setupTestCacheManager } from "@/test/cache-manager";
import { useRouteTestApp } from "@/test/route-test-app";
import oauthRoutes, { refreshOAuthToken } from "./oauth";
import {
  MCP_OAUTH_CLIENT_METADATA_PATH,
  OAUTH_CALLBACK_PATH,
} from "./route-paths";

setupTestCacheManager();

const AUTH_SERVER = "https://youtrack.example.com/hub";
const TOKEN_ENDPOINT = `${AUTH_SERVER}/api/rest/oauth2/token`;
const REGISTRATION_ENDPOINT = `${AUTH_SERVER}/register`;
const DOCUMENT_URL = `${config.frontendBaseUrl}${MCP_OAUTH_CLIENT_METADATA_PATH}`;
const REDIRECT_URI = `${config.frontendBaseUrl}/oauth-callback`;

describe("MCP OAuth Client ID Metadata Document", () => {
  const ctx = useRouteTestApp(oauthRoutes);
  const originalFetch = globalThis.fetch;

  beforeEach(async ({ makeMember }) => {
    await makeMember(ctx.user.id, ctx.organizationId);
    ctx.app.addHook("onRequest", async (request) => {
      request.authMethod = "session";
      request.sessionInfo = { id: "test-cimd-session", createdAt: new Date() };
    });
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  test("serves a document whose client_id is its own URL", async () => {
    const response = await ctx.app.inject({
      method: "GET",
      url: MCP_OAUTH_CLIENT_METADATA_PATH,
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(response.headers["cache-control"]).toBe("public, max-age=3600");
    expect(response.json()).toEqual({
      client_id: DOCUMENT_URL,
      client_name: "Archestra Platform",
      client_uri: config.frontendBaseUrl,
      redirect_uris: [REDIRECT_URI],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      application_type: "native",
    });
  });

  describe("with a public document URL set", () => {
    const PUBLIC_DOCUMENT_URL =
      "https://cimd.example.com/archestra/client-metadata.json";
    const originalMcpOAuth = { ...config.mcpOAuth };

    beforeEach(() => {
      config.mcpOAuth.clientMetadataUrl = PUBLIC_DOCUMENT_URL;
    });

    afterEach(() => {
      Object.assign(config.mcpOAuth, originalMcpOAuth);
    });

    test("serves the public URL as client_id and leaves out client_uri", async () => {
      config.mcpOAuth.clientName = "Acme Internal Archestra";

      const response = await ctx.app.inject({
        method: "GET",
        url: MCP_OAUTH_CLIENT_METADATA_PATH,
      });

      expect(response.statusCode, response.body).toBe(200);
      expect(response.json()).toEqual({
        client_id: PUBLIC_DOCUMENT_URL,
        client_name: "Acme Internal Archestra",
        redirect_uris: [REDIRECT_URI],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        application_type: "native",
      });
    });

    test("signs in with the public URL as client_id from a private frontend URL", async ({
      makeInternalMcpCatalog,
    }) => {
      const original = config.frontendBaseUrl;
      config.frontendBaseUrl = "http://archestra.internal.example.com";
      try {
        const privateRedirectUri =
          "http://archestra.internal.example.com/oauth-callback";
        const catalog = await makeCatalog(
          makeInternalMcpCatalog,
          privateRedirectUri,
        );
        mockAuthServer({ cimdSupported: true, clientId: PUBLIC_DOCUMENT_URL });

        const initiateResponse = await initiate(catalog.id);

        expect(initiateResponse.statusCode, initiateResponse.body).toBe(200);
        const authorizationUrl = new URL(
          initiateResponse.json().authorizationUrl,
        );
        expect(authorizationUrl.searchParams.get("client_id")).toBe(
          PUBLIC_DOCUMENT_URL,
        );
        expect(authorizationUrl.searchParams.get("redirect_uri")).toBe(
          privateRedirectUri,
        );

        const callbackResponse = await ctx.app.inject({
          method: "POST",
          url: OAUTH_CALLBACK_PATH,
          payload: {
            code: "authorization-code",
            state: initiateResponse.json().state,
          },
        });
        expect(callbackResponse.statusCode, callbackResponse.body).toBe(200);
        expect(
          (await secretManager().getSecret(callbackResponse.json().secretId))
            ?.secret,
        ).toMatchObject({
          access_token: "initial-access-token",
          client_id: PUBLIC_DOCUMENT_URL,
          token_endpoint_auth_method: "none",
        });
      } finally {
        config.frontendBaseUrl = original;
      }
    });
  });

  const makeCatalog = (
    makeInternalMcpCatalog: (
      overrides?: Record<string, unknown>,
    ) => Promise<{ id: string }>,
    redirectUri = REDIRECT_URI,
  ) =>
    makeInternalMcpCatalog({
      organizationId: ctx.organizationId,
      name: "YouTrack",
      serverType: "remote",
      serverUrl: "https://youtrack.example.com/mcp",
      oauthConfig: {
        name: "YouTrack",
        server_url: "https://youtrack.example.com/mcp",
        grant_type: "authorization_code",
        client_id: "",
        redirect_uris: [redirectUri],
        scopes: ["YouTrack"],
        default_scopes: [],
        supports_resource_metadata: true,
      },
    });

  /**
   * An authorization server like YouTrack 2026.2+: it advertises CIMD support,
   * and a registration endpoint only when `registration` is given. Its token
   * endpoint accepts only the document URL as a public client.
   */
  const mockAuthServer = (params: {
    cimdSupported: boolean;
    registration?: "succeeds" | "fails";
    /** The client_id its token endpoint accepts. */
    clientId?: string;
  }): Mock => {
    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("/.well-known/oauth-protected-resource")) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              resource: "https://youtrack.example.com/mcp",
              authorization_servers: [AUTH_SERVER],
            }),
          };
        }
        if (url === REGISTRATION_ENDPOINT) {
          return params.registration === "succeeds"
            ? {
                ok: true,
                status: 201,
                json: async () => ({ client_id: "registered-client" }),
              }
            : {
                ok: false,
                status: 400,
                text: async () => "registration disabled",
              };
        }
        if (url === TOKEN_ENDPOINT) {
          const body = init?.body as URLSearchParams;
          if (
            body.get("client_id") !== (params.clientId ?? DOCUMENT_URL) ||
            body.has("client_secret") ||
            new Headers(init?.headers).has("authorization")
          ) {
            return {
              ok: false,
              status: 401,
              text: async () => JSON.stringify({ error: "invalid_client" }),
            };
          }
          const tokens = {
            access_token:
              body.get("grant_type") === "refresh_token"
                ? "refreshed-access-token"
                : "initial-access-token",
            refresh_token: "refresh-token",
            expires_in: 3600,
          };
          return {
            ok: true,
            status: 200,
            json: async () => tokens,
            text: async () => JSON.stringify(tokens),
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            issuer: AUTH_SERVER,
            authorization_endpoint: `${AUTH_SERVER}/api/rest/oauth2/auth`,
            token_endpoint: TOKEN_ENDPOINT,
            ...(params.registration && {
              registration_endpoint: REGISTRATION_ENDPOINT,
            }),
            token_endpoint_auth_methods_supported: ["none"],
            client_id_metadata_document_supported: params.cimdSupported,
          }),
        };
      },
    ) as Mock;
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  };

  const initiate = (catalogId: string) =>
    ctx.app.inject({
      method: "POST",
      url: "/api/oauth/initiate",
      payload: { catalogId },
    });

  test("signs in with the document URL as client_id when the server has no registration endpoint", async ({
    makeInternalMcpCatalog,
  }) => {
    const catalog = await makeCatalog(makeInternalMcpCatalog);
    mockAuthServer({ cimdSupported: true });

    const initiateResponse = await initiate(catalog.id);
    expect(initiateResponse.statusCode, initiateResponse.body).toBe(200);
    const authorizationUrl = new URL(initiateResponse.json().authorizationUrl);
    expect(authorizationUrl.searchParams.get("client_id")).toBe(DOCUMENT_URL);
    expect(authorizationUrl.searchParams.get("redirect_uri")).toBe(
      REDIRECT_URI,
    );
    expect(authorizationUrl.searchParams.get("code_challenge_method")).toBe(
      "S256",
    );

    const callbackResponse = await ctx.app.inject({
      method: "POST",
      url: OAUTH_CALLBACK_PATH,
      payload: {
        code: "authorization-code",
        state: initiateResponse.json().state,
      },
    });
    expect(callbackResponse.statusCode, callbackResponse.body).toBe(200);
    const { secretId } = callbackResponse.json();
    expect((await secretManager().getSecret(secretId))?.secret).toMatchObject({
      access_token: "initial-access-token",
      client_id: DOCUMENT_URL,
      token_endpoint_auth_method: "none",
    });
    expect(
      (await secretManager().getSecret(secretId))?.secret,
    ).not.toHaveProperty("client_secret");

    await expect(
      refreshOAuthToken({ secretId, catalogId: catalog.id }),
    ).resolves.toEqual({ ok: true });
    expect((await secretManager().getSecret(secretId))?.secret).toMatchObject({
      access_token: "refreshed-access-token",
      client_id: DOCUMENT_URL,
    });
  });

  test("falls back to the document when dynamic registration fails", async ({
    makeInternalMcpCatalog,
  }) => {
    const catalog = await makeCatalog(makeInternalMcpCatalog);
    const fetchMock = mockAuthServer({
      cimdSupported: true,
      registration: "fails",
    });

    const response = await initiate(catalog.id);

    expect(response.statusCode, response.body).toBe(200);
    expect(
      fetchMock.mock.calls.some(([input]) => input === REGISTRATION_ENDPOINT),
    ).toBe(true);
    expect(
      new URL(response.json().authorizationUrl).searchParams.get("client_id"),
    ).toBe(DOCUMENT_URL);
  });

  test("keeps using dynamic registration when it succeeds", async ({
    makeInternalMcpCatalog,
  }) => {
    const catalog = await makeCatalog(makeInternalMcpCatalog);
    mockAuthServer({ cimdSupported: true, registration: "succeeds" });

    const response = await initiate(catalog.id);

    expect(response.statusCode, response.body).toBe(200);
    expect(
      new URL(response.json().authorizationUrl).searchParams.get("client_id"),
    ).toBe("registered-client");
  });

  test("explains the redirect URI mismatch instead of sending a client_id the server will reject", async ({
    makeInternalMcpCatalog,
  }) => {
    const catalog = await makeCatalog(
      makeInternalMcpCatalog,
      "https://other.example.com/oauth-callback",
    );
    mockAuthServer({ cimdSupported: true });

    const response = await initiate(catalog.id);

    expect(response.statusCode).toBe(400);
    expect(response.json().error.message).toBe(
      `No client ID available: this server accepts a Client ID Metadata Document, but this instance's cannot be used: it allows only the redirect URI ${REDIRECT_URI}, and this server's redirect URI is https://other.example.com/oauth-callback. Set the redirect URI to ${REDIRECT_URI}. Configure a client_id in the catalog item.`,
    );
  });

  test("refuses a non-HTTPS public frontend URL", async ({
    makeInternalMcpCatalog,
  }) => {
    const original = config.frontendBaseUrl;
    config.frontendBaseUrl = "http://archestra.internal.example.com";
    try {
      const catalog = await makeCatalog(
        makeInternalMcpCatalog,
        "http://archestra.internal.example.com/oauth-callback",
      );
      mockAuthServer({ cimdSupported: true });

      const response = await initiate(catalog.id);

      expect(response.statusCode).toBe(400);
      expect(response.json().error.message).toContain(
        "its URL http://archestra.internal.example.com/api/mcp/oauth/client-metadata.json is not HTTPS",
      );
    } finally {
      config.frontendBaseUrl = original;
    }
  });

  test("names both registration methods when the server supports neither", async ({
    makeInternalMcpCatalog,
  }) => {
    const catalog = await makeCatalog(makeInternalMcpCatalog);
    mockAuthServer({ cimdSupported: false });

    const response = await initiate(catalog.id);

    expect(response.statusCode).toBe(400);
    expect(response.json().error.message).toBe(
      "No client ID available. Configure a client_id in the catalog item or ensure the OAuth server supports dynamic client registration or Client ID Metadata Documents.",
    );
  });
});
