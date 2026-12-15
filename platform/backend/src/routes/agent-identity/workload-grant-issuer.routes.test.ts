// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
import {
  createLocalJWKSet,
  decodeProtectedHeader,
  type JSONWebKeySet,
  jwtVerify,
} from "jose";
import config from "@/config";
import { spiffeIssuer } from "@/services/identity-providers/enterprise-managed/spiffe-issuer";
import { workloadGrantIssuer } from "@/services/workload-grant/workload-grant-issuer";
import { beforeEach, describe, expect, test } from "@/test";
import { useRouteTestApp } from "@/test/route-test-app";
import workloadGrantIssuerRoutes from "./workload-grant-issuer.routes";

const AUDIENCE = "https://as.saas.example";

describe("Workload Authorization Grant issuer routes", () => {
  const ctx = useRouteTestApp(workloadGrantIssuerRoutes);

  beforeEach(() => {
    spiffeIssuer.clearCache();
  });

  test("publishes each organization's issuer where OIDC and RFC 8414 clients look, with keys that verify its grants", async () => {
    const issuer = `${config.frontendBaseUrl}/api/agent-identity/wag/org-1`;
    const metadata = { issuer, jwks_uri: `${issuer}/keys` };

    const oidc = await ctx.app.inject({
      method: "GET",
      url: "/api/agent-identity/wag/org-1/.well-known/openid-configuration",
    });
    const rfc8414 = await ctx.app.inject({
      method: "GET",
      url: "/.well-known/oauth-authorization-server/api/agent-identity/wag/org-1",
    });
    expect(oidc.json()).toEqual(metadata);
    expect(rfc8414.json()).toEqual(metadata);

    const grant = await workloadGrantIssuer.mint({
      organizationId: "org-1",
      agent: { id: "agent-uuid", name: "N".repeat(80) },
      audience: AUDIENCE,
      scopes: ["tickets:read", "comments:write"],
    });
    const keys = await ctx.app.inject({
      method: "GET",
      url: new URL(metadata.jwks_uri).pathname,
    });
    const { payload } = await jwtVerify(
      grant,
      createLocalJWKSet(keys.json() as JSONWebKeySet),
      { issuer, audience: AUDIENCE, typ: "oauth-wag+jwt" },
    );

    expect(decodeProtectedHeader(grant)).toMatchObject({
      alg: "ES256",
      typ: "oauth-wag+jwt",
    });
    expect(payload).toMatchObject({
      sub: "agent-uuid",
      // A label for people, cut to what the draft allows.
      nickname: "N".repeat(64),
      scope: "tickets:read comments:write",
    });
    expect(typeof payload.jti).toBe("string");
    // Short-lived: five minutes.
    expect((payload.exp ?? 0) - (payload.iat ?? 0)).toBe(300);
  });

  test("names the platform, with no nickname or scope, when no agent is calling", async () => {
    const grant = await workloadGrantIssuer.mint({
      organizationId: "org-1",
      agent: null,
      audience: AUDIENCE,
      scopes: [],
    });

    const { payload } = await jwtVerify(
      grant,
      createLocalJWKSet((await workloadGrantIssuer.jwks()) as JSONWebKeySet),
    );

    expect(payload.sub).toBe("platform");
    expect(payload).not.toHaveProperty("nickname");
    expect(payload).not.toHaveProperty("scope");
  });

  test("gives two organizations different issuers, so trusting one is not trusting the other", async () => {
    const [first, second] = await Promise.all(
      ["org-1", "org-2"].map(async (organizationId) => {
        const grant = await workloadGrantIssuer.mint({
          organizationId,
          agent: { id: "same-agent-id", name: "Triage" },
          audience: AUDIENCE,
          scopes: [],
        });
        return { grant, issuer: workloadGrantIssuer.issuerFor(organizationId) };
      }),
    );
    const keys = createLocalJWKSet(
      (await workloadGrantIssuer.jwks()) as JSONWebKeySet,
    );

    expect(first.issuer).not.toBe(second.issuer);
    await expect(
      jwtVerify(first.grant, keys, { issuer: second.issuer }),
    ).rejects.toThrow();
    await expect(
      jwtVerify(first.grant, keys, { issuer: first.issuer }),
    ).resolves.toBeDefined();
  });

  test("refuses an organization id that could not be part of an issuer path", async () => {
    const result = await ctx.app.inject({
      method: "GET",
      url: "/api/agent-identity/wag/org%2F..%2Fother/keys",
    });

    expect(result.statusCode).toBe(400);
  });
});
