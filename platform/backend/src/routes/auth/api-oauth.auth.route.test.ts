import { createHash, randomBytes } from "node:crypto";
import fastifyFormbody from "@fastify/formbody";
import { DESKTOP_OAUTH_CLIENT_ID, DESKTOP_OAUTH_SCOPES } from "@archestra/shared";
import { requiredEndpointPermissionsMap } from "@archestra/shared/access-control";
import { hashPassword } from "better-auth/crypto";
import { verifyApiAccessToken } from "@/auth/api-oauth-token";
import { authPlugin } from "@/auth/fastify-plugin/plugin";
import type { FastifyInstanceWithZod } from "@/fastify-instance";
import { createFastifyInstance } from "@/fastify-instance";
import AccountModel from "@/models/account";
import OAuthAccessTokenModel from "@/models/oauth-access-token";
import OAuthClientModel from "@/models/oauth-client";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import { setupTestCacheManager } from "@/test/cache-manager";
import type { User } from "@/types";
import userRoutes from "../user";

setupTestCacheManager();

// The sign-in of the desktop app against the real Better Auth OAuth provider
// and the real REST auth middleware: what the app does, and what the API then
// takes.
describe("OAuth access tokens for the REST API", () => {
  let app: FastifyInstanceWithZod;
  let user: User;
  let cookie: string;

  beforeEach(async ({ makeUser, makeOrganization, makeMember }) => {
    const permissions = requiredEndpointPermissionsMap as Record<
      string,
      unknown
    >;
    permissions[PROBE] = {};
    // Only an admin of the organization may call this one.
    permissions[ADMIN_PROBE] = { organization: ["update"] };
    app = createFastifyInstance();
    await app.register(fastifyFormbody);
    await app.register(authPlugin);
    const { default: authRoutes } = await import("../auth");
    await app.register(authRoutes);
    await app.register(userRoutes);
    // A route of the REST API as any other: it says who the request is.
    app.get(
      "/api/api-oauth-probe",
      { schema: { operationId: PROBE } },
      async (request) => ({
        userId: request.user.id,
        authMethod: request.authMethod,
      }),
    );

    app.get(
      "/api/api-oauth-admin-probe",
      { schema: { operationId: ADMIN_PROBE } },
      async () => ({ ok: true }),
    );

    user = await makeUser();
    await makeMember(user.id, (await makeOrganization()).id);
    const password = "test-only-password-strong-482!";
    await AccountModel.createCredentialAccount({
      userId: user.id,
      passwordHash: await hashPassword(password),
    });
    const signIn = await app.inject({
      method: "POST",
      url: "/api/auth/sign-in/email",
      headers: BROWSER_HEADERS,
      payload: { email: user.email, password },
    });
    expect(signIn.statusCode).toBe(200);
    cookie = [signIn.headers["set-cookie"]]
      .flat()
      .filter((value): value is string => typeof value === "string")
      .map((value) => value.split(";")[0])
      .join("; ");
  });

  afterEach(async () => {
    await app.close();
    const permissions = requiredEndpointPermissionsMap as Record<
      string,
      unknown
    >;
    delete permissions[PROBE];
    delete permissions[ADMIN_PROBE];
  });

  test("the desktop app signs in with one consent, and the API takes its token as the user", async () => {
    const issued = await logIn();

    expect(issued.statusCode).toBe(200);
    const tokens = issued.json();
    expect(tokens.refresh_token).toEqual(expect.any(String));
    expect(tokens.expires_in).toBeGreaterThan(0);
    expect(tokens.scope.split(" ").sort()).toEqual(
      [...DESKTOP_OAUTH_SCOPES].sort(),
    );

    const probed = await probe(`Bearer ${tokens.access_token}`);
    expect(probed.statusCode).toBe(200);
    expect(probed.json()).toEqual({ userId: user.id, authMethod: "oauth" });

    // The app asks who it is signed in as.
    const me = await app.inject({
      url: "/api/user/me",
      headers: { host: HOST, authorization: `Bearer ${tokens.access_token}` },
    });
    expect(me.json()).toEqual({
      id: user.id,
      name: user.name,
      email: user.email,
    });
  });

  test("the token has the permissions of its user, and no more", async () => {
    const tokens = (await logIn()).json();

    // The user is a member, not an admin.
    const refused = await app.inject({
      url: "/api/api-oauth-admin-probe",
      headers: { host: HOST, authorization: `Bearer ${tokens.access_token}` },
    });

    expect(refused.statusCode).toBe(403);
  });

  test("a refresh gives a new token and ends the one before it", async () => {
    const first = (await logIn()).json();

    const refreshed = await token({
      grant_type: "refresh_token",
      refresh_token: first.refresh_token,
      client_id: DESKTOP_OAUTH_CLIENT_ID,
    });

    expect(refreshed.statusCode).toBe(200);
    const second = refreshed.json();
    expect(second.refresh_token).not.toBe(first.refresh_token);
    expect((await probe(`Bearer ${second.access_token}`)).statusCode).toBe(
      200,
    );
    expect((await probe(`Bearer ${first.access_token}`)).statusCode).toBe(401);
  });

  test("the login outlives the browser session that approved it", async () => {
    const first = (await logIn()).json();

    await app.inject({
      method: "POST",
      url: "/api/auth/sign-out",
      headers: { ...BROWSER_HEADERS, cookie },
      payload: {},
    });

    // Signing out of the browser ends the access token of that session...
    expect((await probe(`Bearer ${first.access_token}`)).statusCode).toBe(401);
    // ...and the app gets a new one with its refresh token.
    const refreshed = await token({
      grant_type: "refresh_token",
      refresh_token: first.refresh_token,
      client_id: DESKTOP_OAUTH_CLIENT_ID,
    });
    expect(refreshed.statusCode).toBe(200);
    expect(
      (await probe(`Bearer ${refreshed.json().access_token}`)).statusCode,
    ).toBe(200);
  });

  test("a sign-out revokes the refresh token and its access token", async () => {
    const tokens = (await logIn()).json();
    expect(
      await OAuthClientModel.listWithUserTokens({
        userId: user.id,
        activeOnly: true,
      }),
    ).toMatchObject([{ clientId: DESKTOP_OAUTH_CLIENT_ID, name: "Desktop app" }]);

    const revoked = await app.inject({
      method: "POST",
      url: "/api/auth/oauth2/revoke",
      headers: FORM_HEADERS,
      payload: new URLSearchParams({
        token: tokens.refresh_token,
        token_type_hint: "refresh_token",
        client_id: DESKTOP_OAUTH_CLIENT_ID,
      }).toString(),
    });

    expect(revoked.statusCode).toBe(200);
    // The app is not one of the user's connected apps any more.
    expect(
      await OAuthClientModel.listWithUserTokens({
        userId: user.id,
        activeOnly: true,
      }),
    ).toEqual([]);
    expect((await probe(`Bearer ${tokens.access_token}`)).statusCode).toBe(401);
    const refreshed = await token({
      grant_type: "refresh_token",
      refresh_token: tokens.refresh_token,
      client_id: DESKTOP_OAUTH_CLIENT_ID,
    });
    expect(refreshed.statusCode).toBe(400);
  });

  test("a login needs PKCE", async () => {
    const authorize = await app.inject({
      method: "GET",
      url: `/api/auth/oauth2/authorize?${new URLSearchParams({
        response_type: "code",
        client_id: DESKTOP_OAUTH_CLIENT_ID,
        redirect_uri: REDIRECT_URI,
        scope: DESKTOP_SCOPE,
        state: "state",
      })}`,
      headers: { host: HOST, cookie },
    });

    // No consent page and no code: the provider refuses the request.
    expect(String(authorize.headers.location ?? "")).not.toContain("consent");
    expect(
      authorize.statusCode >= 400 ||
        String(authorize.headers.location).includes("error="),
    ).toBe(true);
  });

  test("another client cannot ask for the api scope", async () => {
    const registration = await app.inject({
      method: "POST",
      url: "/api/auth/oauth2/register",
      headers: BROWSER_HEADERS,
      payload: {
        client_name: "MCP client",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        redirect_uris: ["http://localhost:53682/callback"],
        scope: "mcp api offline_access",
      },
    });
    const clientId = registration.json().client_id;

    const authorize = await app.inject({
      method: "GET",
      url: `/api/auth/oauth2/authorize?${new URLSearchParams({
        response_type: "code",
        client_id: clientId ?? "unregistered",
        redirect_uri: "http://localhost:53682/callback",
        scope: "mcp api offline_access",
        state: "state",
        code_challenge: challenge(randomBytes(32).toString("base64url")),
        code_challenge_method: "S256",
      })}`,
      headers: { host: HOST, cookie },
    });

    expect(authorize.statusCode).toBe(400);
    expect(authorize.json().error).toBe("invalid_scope");
  });

  describe("what the API takes as a login token", () => {
    beforeEach(async () => {
      await OAuthClientModel.ensureDesktopClient();
    });

    async function tokenRow(
      overrides: Partial<Parameters<typeof OAuthAccessTokenModel.create>[0]>,
    ) {
      const raw = randomBytes(24).toString("base64url");
      await OAuthAccessTokenModel.create({
        tokenHash: OAuthAccessTokenModel.hashTokenForLookup(raw),
        clientId: DESKTOP_OAUTH_CLIENT_ID,
        userId: user.id,
        expiresAt: new Date(Date.now() + 60_000),
        scopes: [...DESKTOP_OAUTH_SCOPES],
        ...overrides,
      });
      return raw;
    }

    test("a token of the desktop client with the api scope", async () => {
      const raw = await tokenRow({});

      expect(await verifyApiAccessToken(`Bearer ${raw}`)).toMatchObject({
        userId: user.id,
      });
      expect((await probe(`Bearer ${raw}`)).statusCode).toBe(200);
      // Not without `Bearer`: that form is for API keys.
      expect(await verifyApiAccessToken(raw)).toBeNull();
      expect((await probe(raw)).statusCode).toBe(401);
    });

    test("not a token that expired", async () => {
      const raw = await tokenRow({ expiresAt: new Date(Date.now() - 1000) });

      expect((await probe(`Bearer ${raw}`)).statusCode).toBe(401);
    });

    test("not a token without the api scope", async () => {
      const raw = await tokenRow({ scopes: ["mcp", "offline_access"] });

      expect((await probe(`Bearer ${raw}`)).statusCode).toBe(401);
    });

    test("not a token another client holds, whatever its scopes", async () => {
      const registration = await app.inject({
        method: "POST",
        url: "/api/auth/oauth2/register",
        headers: BROWSER_HEADERS,
        payload: {
          client_name: "MCP client",
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
          redirect_uris: ["http://localhost:53682/callback"],
        },
      });
      const raw = await tokenRow({
        clientId: registration.json().client_id,
        scopes: ["mcp", "api"],
      });

      expect(await verifyApiAccessToken(`Bearer ${raw}`)).toBeNull();
      expect((await probe(`Bearer ${raw}`)).statusCode).toBe(401);
    });

    test("not a bearer value that is no token at all", async () => {
      expect((await probe("Bearer not-a-token")).statusCode).toBe(401);
      expect((await probe("Bearer ")).statusCode).toBe(401);
    });
  });

  /** What the desktop app does: authorize with PKCE, consent, token. */
  async function logIn() {
    const verifier = randomBytes(32).toString("base64url");
    const authorize = await app.inject({
      method: "GET",
      url: `/api/auth/oauth2/authorize?${new URLSearchParams({
        response_type: "code",
        client_id: DESKTOP_OAUTH_CLIENT_ID,
        redirect_uri: REDIRECT_URI,
        scope: DESKTOP_SCOPE,
        state: "state",
        code_challenge: challenge(verifier),
        code_challenge_method: "S256",
      })}`,
      headers: { host: HOST, cookie },
    });
    expect(authorize.statusCode).toBe(302);
    const consentLocation = String(authorize.headers.location);
    expect(consentLocation).toContain("/oauth/consent");

    const consent = await app.inject({
      method: "POST",
      url: "/api/auth/oauth2/consent",
      headers: { ...BROWSER_HEADERS, cookie },
      payload: {
        accept: true,
        scope: DESKTOP_SCOPE,
        oauth_query: consentLocation.slice(consentLocation.indexOf("?") + 1),
      },
    });
    const redirect = new URL(consent.json().redirectTo);
    // The code goes to the listener of the app, on the port it chose.
    expect(redirect.origin + redirect.pathname).toBe(REDIRECT_URI);
    expect(redirect.searchParams.get("state")).toBe("state");

    return token({
      grant_type: "authorization_code",
      code: redirect.searchParams.get("code") ?? "",
      code_verifier: verifier,
      client_id: DESKTOP_OAUTH_CLIENT_ID,
      redirect_uri: REDIRECT_URI,
    });
  }

  function token(params: Record<string, string>) {
    return app.inject({
      method: "POST",
      url: "/api/auth/oauth2/token",
      headers: FORM_HEADERS,
      payload: new URLSearchParams(params).toString(),
    });
  }

  function probe(authorization: string) {
    return app.inject({
      url: "/api/api-oauth-probe",
      headers: { host: HOST, authorization },
    });
  }
});

const PROBE = "__apiOAuthProbe__";
const ADMIN_PROBE = "__apiOAuthAdminProbe__";
const HOST = "localhost:3000";
const BROWSER_HEADERS = { host: HOST, origin: `http://${HOST}` };
const FORM_HEADERS = {
  host: HOST,
  "content-type": "application/x-www-form-urlencoded",
};
/** The registered loopback redirect, on a port only this login uses. */
const REDIRECT_URI = "http://127.0.0.1:49152/callback";
const DESKTOP_SCOPE = DESKTOP_OAUTH_SCOPES.join(" ");

function challenge(verifier: string) {
  return createHash("sha256").update(verifier).digest("base64url");
}
