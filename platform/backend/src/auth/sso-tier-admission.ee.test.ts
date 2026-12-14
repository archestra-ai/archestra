// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import { HttpResponse, http } from "msw";
import config from "@/config";
import db, { schema } from "@/database";
import { enterpriseTier } from "@/enterprise-tier";
import AccountModel from "@/models/account";
import UserModel from "@/models/user";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import { useMswServer } from "@/test/msw";
import { auth } from "./better-auth";

const ORIGIN = "http://localhost:3000";
const IDP = "https://tier-admission.example.test";
const PROVIDER = "tier-admission";
const SUBJECT = "directory-subject";
let profile: Record<string, unknown>;

describe("SSO admission when the enterprise tier is inactive", () => {
  const server = useMswServer();
  let organizationId: string;

  beforeEach(async ({ makeOrganization, makeIdentityProvider }) => {
    config.enterpriseFeatures.core = false;
    enterpriseTier.setUserCountForTesting(30);
    organizationId = (await makeOrganization()).id;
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
      },
    });
    profile = {};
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
      http.post(`${IDP}/token`, () =>
        HttpResponse.json({
          access_token: "test-access-token",
          token_type: "Bearer",
        }),
      ),
      http.get(`${IDP}/userinfo`, () => HttpResponse.json(profile)),
    );
  });

  afterEach(() => {
    config.enterpriseFeatures.core = true;
    enterpriseTier.setUserCountForTesting(0);
  });

  test("rejects a new allowed-domain user even when sign-up is explicitly requested", async () => {
    setProfile("new@example.com");

    const response = await signIn(true);

    expectSignupDisabled(response);
    expect(await UserModel.findByEmail("new@example.com")).toBeUndefined();
    expect(await db.select().from(schema.accountsTable)).toEqual([]);
    expect(await db.select().from(schema.membersTable)).toEqual([]);
    expect(await db.select().from(schema.sessionsTable)).toEqual([]);
  });

  test("allows an existing member to link their first SSO account", async ({
    makeUser,
    makeMember,
  }) => {
    const user = await makeUser({
      email: "existing-member@example.com",
      emailVerified: true,
    });
    await makeMember(user.id, organizationId, { role: "member" });
    setProfile(user.email);

    const response = await signIn();

    expect(response.headers.get("location")).toBe(`${ORIGIN}/chat`);
    expect(await sessionUserId(response)).toBe(user.id);
    expect(
      (await AccountModel.getAllByUserId(user.id)).map(
        (account) => account.accountId,
      ),
    ).toEqual([SUBJECT]);
    expect(await db.select().from(schema.membersTable)).toHaveLength(1);
  });

  test("allows a returning linked SSO member", async ({
    makeUser,
    makeMember,
    makeAccount,
  }) => {
    const user = await makeUser({
      email: "returning-member@example.com",
      emailVerified: true,
    });
    await makeMember(user.id, organizationId, { role: "member" });
    await makeAccount(user.id, { providerId: PROVIDER, accountId: SUBJECT });
    setProfile(user.email);

    const response = await signIn();

    expect(response.headers.get("location")).toBe(`${ORIGIN}/chat`);
    expect(await sessionUserId(response)).toBe(user.id);
    expect(await db.select().from(schema.membersTable)).toHaveLength(1);
    expect(await db.select().from(schema.sessionsTable)).toHaveLength(1);
  });

  test("rejects an existing user without membership without linking or creating a session", async ({
    makeUser,
  }) => {
    const user = await makeUser({
      email: "non-member@example.com",
      emailVerified: true,
    });
    setProfile(user.email);

    const response = await signIn();

    expectSignupDisabled(response);
    expect(await AccountModel.getAllByUserId(user.id)).toEqual([]);
    expect(await db.select().from(schema.membersTable)).toEqual([]);
    expect(await db.select().from(schema.sessionsTable)).toEqual([]);
  });

  test("enforces the allowed domain for an existing linked member", async ({
    makeUser,
    makeMember,
    makeAccount,
  }) => {
    const user = await makeUser({
      email: "outside@other.example",
      emailVerified: true,
    });
    await makeMember(user.id, organizationId, { role: "member" });
    await makeAccount(user.id, { providerId: PROVIDER, accountId: SUBJECT });
    setProfile(user.email);

    const response = await signIn();

    expect(response.status).toBe(302);
    expect(await AccountModel.getAllByUserId(user.id)).toEqual([]);
    expect(await db.select().from(schema.membersTable)).toEqual([]);
    expect(await db.select().from(schema.sessionsTable)).toEqual([]);
  });

  test("keeps implicit allowed-domain registration enabled while the tier is active", async () => {
    config.enterpriseFeatures.core = true;
    setProfile("active-new@example.com");

    const response = await signIn();

    expect(response.headers.get("location")).toBe(`${ORIGIN}/chat`);
    const user = await UserModel.findByEmail("active-new@example.com");
    expect(user).toBeDefined();
    expect(await sessionUserId(response)).toBe(user?.id);
    expect(await db.select().from(schema.accountsTable)).toHaveLength(1);
    expect(await db.select().from(schema.membersTable)).toHaveLength(1);
  });
});

function setProfile(email: string) {
  const mutableProfile = profile as Record<string, unknown>;
  Object.assign(mutableProfile, {
    sub: SUBJECT,
    email,
    email_verified: true,
    name: "Directory User",
  });
}

async function signIn(requestSignUp = false) {
  const start = await auth.handler(
    new Request(`${ORIGIN}/api/auth/sign-in/sso`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN },
      body: JSON.stringify({
        providerId: PROVIDER,
        callbackURL: `${ORIGIN}/chat`,
        ...(requestSignUp ? { requestSignUp: true } : {}),
      }),
    }),
  );
  expect(start.status).toBe(200);
  const { url } = await start.json();
  const state = new URL(url).searchParams.get("state");
  return auth.handler(
    new Request(
      `${ORIGIN}/api/auth/sso/callback/${PROVIDER}?code=test-code&state=${state}`,
      { headers: { cookie: cookies(start) } },
    ),
  );
}

function expectSignupDisabled(response: Response) {
  expect(response.status).toBe(302);
  const location = new URL(response.headers.get("location") ?? "");
  expect(location.searchParams.get("error")).toBe("SSO_SIGNUP_DISABLED");
}

async function sessionUserId(response: Response) {
  const session = await auth.api.getSession({
    headers: new Headers({ cookie: cookies(response) }),
  });
  return session?.user.id;
}

function cookies(response: Response) {
  return response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(";")[0])
    .join("; ");
}
