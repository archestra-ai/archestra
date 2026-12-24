// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import { OAUTH_TOKEN_TYPE } from "@archestra/shared";
import { eq } from "drizzle-orm";
import { HttpResponse, http } from "msw";
import config from "@/config";
import db, { schema } from "@/database";
import AccountModel from "@/models/account";
import { resolveSessionExternalIdpToken } from "@/services/identity-providers/session-token";
import { beforeEach, describe, expect, test } from "@/test";
import { useMswServer } from "@/test/msw";
import { auth } from "./better-auth";

const ORIGIN = "http://localhost:3000";
const IDP = "https://keycloak.example.test";
const PROVIDER = "keycloak";
const SUBJECT = "employee-subject";
const EMAIL = "employee@example.com";
const HOUR_MS = 3_600_000;

// Better Auth reads a refresh token's lifetime from `refresh_token_expires_in`.
// Keycloak sends `refresh_expires_in`, so a login stores no expiry.
describe("SSO sign-in over an account whose previous refresh token expired", () => {
  const server = useMswServer();
  let userId: string;
  let identityProviderId: string;
  let loginTokens: Record<string, unknown>;
  let refreshTokensSent: (string | null)[];

  beforeEach(
    async ({
      makeUser,
      makeOrganization,
      makeMember,
      makeIdentityProvider,
      makeAccount,
    }) => {
      config.enterpriseFeatures.core = true;
      userId = (await makeUser({ email: EMAIL, emailVerified: true })).id;
      const organizationId = (await makeOrganization()).id;
      await makeMember(userId, organizationId, { role: "member" });
      identityProviderId = (
        await makeIdentityProvider(organizationId, {
          providerId: PROVIDER,
          issuer: IDP,
          domain: "example.com",
          oidcConfig: {
            issuer: IDP,
            discoveryEndpoint: `${IDP}/.well-known/openid-configuration`,
            clientId: "test-client-id",
            clientSecret: "test-client-secret",
            authorizationEndpoint: `${IDP}/authorize`,
            tokenEndpoint: `${IDP}/token`,
            userInfoEndpoint: `${IDP}/userinfo`,
            jwksEndpoint: `${IDP}/jwks`,
            scopes: ["openid", "email"],
            pkce: false,
            mapping: { id: "sub", email: "email", name: "name" },
            enterpriseManagedCredentials: {
              subjectTokenType: OAUTH_TOKEN_TYPE.AccessToken,
            },
          },
        })
      ).id;
      const account = await makeAccount(userId, {
        providerId: PROVIDER,
        accountId: SUBJECT,
      });
      await db
        .update(schema.accountsTable)
        .set({
          refreshToken: "previous-refresh-token",
          refreshTokenExpiresAt: new Date(Date.now() - 48 * HOUR_MS),
        })
        .where(eq(schema.accountsTable.id, account.id));

      loginTokens = {
        access_token: "login-access-token",
        expires_in: 300,
        refresh_token: "login-refresh-token",
        refresh_expires_in: 1800,
        token_type: "Bearer",
      };
      refreshTokensSent = [];
      server.use(
        http.get(`${IDP}/.well-known/openid-configuration`, () =>
          HttpResponse.json({
            issuer: IDP,
            authorization_endpoint: `${IDP}/authorize`,
            token_endpoint: `${IDP}/token`,
            userinfo_endpoint: `${IDP}/userinfo`,
            jwks_uri: `${IDP}/jwks`,
          }),
        ),
        http.post(`${IDP}/token`, async ({ request }) => {
          const form = new URLSearchParams(await request.text());
          if (form.get("grant_type") !== "refresh_token")
            return HttpResponse.json(loginTokens);
          refreshTokensSent.push(form.get("refresh_token"));
          return HttpResponse.json({
            access_token: "refreshed-access-token",
            expires_in: 300,
          });
        }),
        http.get(`${IDP}/userinfo`, () =>
          HttpResponse.json({
            sub: SUBJECT,
            email: EMAIL,
            email_verified: true,
            name: "Employee",
          }),
        ),
      );
    },
  );

  test("refreshes the access token with the refresh token of the new login", async () => {
    await signIn();
    await expireAccessToken();

    const token = await resolveSessionExternalIdpToken({
      userId,
      identityProviderId,
    });

    expect(refreshTokensSent).toEqual(["login-refresh-token"]);
    expect(token?.rawToken).toBe("refreshed-access-token");
  });

  test("stores the expiry a provider sends for the new refresh token", async () => {
    loginTokens.refresh_token_expires_in = 7200;

    await signIn();

    const expiresAt = (await storedAccount()).refreshTokenExpiresAt;
    expect(expiresAt?.getTime()).toBeGreaterThan(Date.now() + HOUR_MS);
  });

  test("keeps the expiry of the stored refresh token when the login returns none", async () => {
    delete loginTokens.refresh_token;
    const before = await storedAccount();

    await signIn();

    expect(await storedAccount()).toMatchObject({
      accessToken: "login-access-token",
      refreshToken: "previous-refresh-token",
      refreshTokenExpiresAt: before.refreshTokenExpiresAt,
    });
  });

  async function storedAccount() {
    return AccountModel.getLatestSsoAccountByUserIdAndProviderId(
      userId,
      PROVIDER,
    );
  }

  async function expireAccessToken() {
    await db
      .update(schema.accountsTable)
      .set({ accessTokenExpiresAt: new Date(Date.now() - 1000) })
      .where(eq(schema.accountsTable.userId, userId));
  }
});

async function signIn() {
  const start = await auth.handler(
    new Request(`${ORIGIN}/api/auth/sign-in/sso`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN },
      body: JSON.stringify({
        providerId: PROVIDER,
        callbackURL: `${ORIGIN}/chat`,
      }),
    }),
  );
  expect(start.status).toBe(200);
  const { url } = await start.json();
  const state = new URL(url).searchParams.get("state");
  const cookies = start.headers
    .getSetCookie()
    .map((cookie) => cookie.split(";")[0])
    .join("; ");
  const callback = await auth.handler(
    new Request(
      `${ORIGIN}/api/auth/sso/callback/${PROVIDER}?code=test-code&state=${state}`,
      { headers: { cookie: cookies } },
    ),
  );
  expect(callback.headers.get("location")).toBe(`${ORIGIN}/chat`);
}
