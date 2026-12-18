// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
import { OAUTH_GRANT_TYPE, OAUTH_TOKEN_TYPE } from "@archestra/shared";
import { decodeJwt, UnsecuredJWT } from "jose";
import { HttpResponse, http } from "msw";
import config from "@/config";
import { enterpriseTier } from "@/enterprise-tier";
import { platformSpiffeId } from "@/services/identity-providers/enterprise-managed/spiffe-issuer";
import { beforeEach, describe, expect, test } from "@/test";
import { useMswServer } from "@/test/msw";
import { workloadGrantMcpAuth } from "./workload-grant-mcp-auth";

const SERVER_URL = "https://mcp.partner.example/mcp";
const AS = "https://as.partner.example/tenants/acme";
const AS_METADATA_URL =
  "https://as.partner.example/.well-known/oauth-authorization-server/tenants/acme";

/** What the authorization server publishes about itself in this test. */
let metadata: Record<string, unknown>;
/** Audiences of the grants that reached the token endpoint. */
let audiences: unknown[];
/** The token requests the authorization server received. */
let tokenRequests: URLSearchParams[];
/** The token exchange requests the external provider received. */
let providerRequests: URLSearchParams[];
/** What the external provider answers. */
let providerResponse: () => Response;
let mcpStatus: number;

const WIP_TOKEN_ENDPOINT = "https://wip.example.com/oauth/token";
const WIP_GRANT = new UnsecuredJWT({ aud: AS, sub: "from-the-provider" })
  .setIssuer("https://wip.example.com")
  .encode();

const server = useMswServer(
  http.get(
    "https://mcp.partner.example/.well-known/oauth-protected-resource/mcp",
    () =>
      HttpResponse.json({ resource: SERVER_URL, authorization_servers: [AS] }),
  ),
  http.get(AS_METADATA_URL, () => HttpResponse.json(metadata)),
  http.post(`${AS}/token`, async ({ request }) => {
    const form = new URLSearchParams(await request.text());
    tokenRequests.push(form);
    audiences.push(decodeJwt(form.get("assertion") ?? "").aud);
    return HttpResponse.json({
      access_token: `token-${audiences.length}`,
      token_type: "Bearer",
      expires_in: 300,
    });
  }),
  http.post(WIP_TOKEN_ENDPOINT, async ({ request }) => {
    providerRequests.push(new URLSearchParams(await request.text()));
    return providerResponse();
  }),
  http.post(SERVER_URL, ({ request }) =>
    HttpResponse.json(
      { authorization: request.headers.get("authorization") },
      { status: mcpStatus },
    ),
  ),
);

describe("workloadGrantMcpAuth", () => {
  let organizationId: string;
  let catalog: Parameters<typeof workloadGrantMcpAuth.signIn>[0]["catalog"];

  beforeEach(async ({ makeOrganization }) => {
    metadata = { issuer: AS, token_endpoint: `${AS}/token` };
    audiences = [];
    tokenRequests = [];
    providerRequests = [];
    providerResponse = () =>
      HttpResponse.json({
        access_token: WIP_GRANT,
        issued_token_type: "urn:ietf:params:oauth:token-type:wag",
        token_type: "N_A",
        expires_in: 60,
      });
    mcpStatus = 200;
    workloadGrantMcpAuth.clearCache();
    organizationId = (await makeOrganization()).id;
    catalog = {
      id: crypto.randomUUID(),
      organizationId,
      environmentId: null,
      serverType: "remote",
      serverUrl: SERVER_URL,
    };
  });

  test("addresses the grant to the issuer the server's metadata names, found at the RFC 8414 path", async () => {
    await workloadGrantMcpAuth.signIn({ config: {}, catalog, agentId: null });

    expect(audiences).toEqual([AS]);
  });

  test("refuses metadata that names another issuer: the grant's audience comes from it", async () => {
    metadata = { ...metadata, issuer: "https://as.partner.example" };

    await expect(
      workloadGrantMcpAuth.signIn({ config: {}, catalog, agentId: null }),
    ).rejects.toThrow("names a different issuer");
    expect(audiences).toEqual([]);
  });

  test("refuses an authorization server that lists grant profiles without this one", async () => {
    metadata = {
      ...metadata,
      authorization_grant_profiles_supported: [
        "urn:ietf:params:oauth:grant-profile:id-jag",
      ],
    };

    await expect(
      workloadGrantMcpAuth.signIn({ config: {}, catalog, agentId: null }),
    ).rejects.toThrow("does not accept Workload Authorization Grants");
    expect(audiences).toEqual([]);
  });

  test("uses the authorization server set on the catalog item instead of asking the server", async () => {
    const override = "https://override.example";
    server.use(
      http.get(`${override}/.well-known/oauth-authorization-server`, () =>
        HttpResponse.json({ issuer: override, token_endpoint: `${AS}/token` }),
      ),
    );

    await workloadGrantMcpAuth.signIn({
      config: { authorizationServer: override },
      catalog,
      agentId: null,
    });

    expect(audiences).toEqual([override]);
  });

  test("sends no scope with the token request unless access token scopes are set", async () => {
    await workloadGrantMcpAuth.signIn({
      config: { scopes: ["tickets:read", "tickets:write"] },
      catalog,
      agentId: null,
    });
    await workloadGrantMcpAuth.signIn({
      config: {
        scopes: ["tickets:read", "tickets:write"],
        accessTokenScopes: ["tickets:read"],
      },
      catalog,
      agentId: null,
    });

    expect(tokenRequests.map((form) => form.get("scope"))).toEqual([
      null,
      "tickets:read",
    ]);
    expect(
      tokenRequests.map((form) => decodeJwt(form.get("assertion") ?? "").scope),
    ).toEqual(["tickets:read tickets:write", "tickets:read tickets:write"]);
  });

  test("addresses the grant to the audience set on the catalog item", async () => {
    await workloadGrantMcpAuth.signIn({
      config: { audience: `${AS}/token` },
      catalog,
      agentId: null,
    });

    expect(audiences).toEqual([`${AS}/token`]);
  });

  test("gets the grant from an external workload identity provider with the caller's JWT-SVID", async () => {
    await workloadGrantMcpAuth.signIn({
      config: {
        scopes: ["tickets:read"],
        workloadIdentityProvider: { tokenEndpoint: WIP_TOKEN_ENDPOINT },
      },
      catalog,
      agentId: null,
    });

    expect(providerRequests).toHaveLength(1);
    const exchange = providerRequests[0];
    expect(exchange.get("grant_type")).toBe(OAUTH_GRANT_TYPE.TokenExchange);
    expect(exchange.get("subject_token_type")).toBe(OAUTH_TOKEN_TYPE.Jwt);
    expect(exchange.get("requested_token_type")).toBe(
      "urn:ietf:params:oauth:token-type:wag",
    );
    expect(exchange.get("audience")).toBe(AS);
    expect(exchange.get("scope")).toBe("tickets:read");
    const svid = decodeJwt(exchange.get("subject_token") ?? "");
    expect(svid.sub).toBe(platformSpiffeId());
    expect(svid.aud).toBe("https://wip.example.com");
    // The provider's grant is what the authorization server gets.
    expect(tokenRequests.map((form) => form.get("assertion"))).toEqual([
      WIP_GRANT,
    ]);
  });

  test("addresses the JWT-SVID to the audience set for the provider", async () => {
    await workloadGrantMcpAuth.signIn({
      config: {
        workloadIdentityProvider: {
          tokenEndpoint: WIP_TOKEN_ENDPOINT,
          subjectTokenAudience: "wip-audience",
        },
      },
      catalog,
      agentId: null,
    });

    expect(decodeJwt(providerRequests[0].get("subject_token") ?? "").aud).toBe(
      "wip-audience",
    );
  });

  test("refuses a provider answer that is not a grant", async () => {
    providerResponse = () =>
      HttpResponse.json({
        access_token: WIP_GRANT,
        issued_token_type: OAUTH_TOKEN_TYPE.AccessToken,
        token_type: "Bearer",
      });

    await expect(
      workloadGrantMcpAuth.signIn({
        config: {
          workloadIdentityProvider: { tokenEndpoint: WIP_TOKEN_ENDPOINT },
        },
        catalog,
        agentId: null,
      }),
    ).rejects.toThrow("answered without a Workload Authorization Grant");
    expect(tokenRequests).toEqual([]);
  });

  test("names the SPIFFE issuer to trust when the provider refuses", async () => {
    providerResponse = () =>
      HttpResponse.json(
        { error: "invalid_grant", error_description: "unknown workload" },
        { status: 400 },
      );

    await expect(
      workloadGrantMcpAuth.signIn({
        config: {
          workloadIdentityProvider: { tokenEndpoint: WIP_TOKEN_ENDPOINT },
        },
        catalog,
        agentId: null,
      }),
    ).rejects.toThrow(
      /refused to issue a Workload Authorization Grant for the platform: invalid_grant: unknown workload\. Its administrator must trust Archestra's SPIFFE issuer/,
    );
    expect(tokenRequests).toEqual([]);
  });

  test("keeps a token for later requests, and exchanges a new grant after the server answers 401", async () => {
    const authorized = workloadGrantMcpAuth.authorizingFetch({
      config: {},
      catalog,
      agentId: null,
    });
    const sent = async () =>
      (
        (await (await authorized(SERVER_URL, { method: "POST" })).json()) as {
          authorization: string;
        }
      ).authorization;

    expect(await sent()).toBe("Bearer token-1");
    expect(await sent()).toBe("Bearer token-1");
    mcpStatus = 401;
    await sent();
    mcpStatus = 200;
    expect(await sent()).toBe("Bearer token-2");
  });

  test("refuses to sign anything without the enterprise tier", async () => {
    const licensed = config.enterpriseFeatures.core;
    config.enterpriseFeatures.core = false;
    enterpriseTier.setUserCountForTesting(9999);
    try {
      await expect(
        workloadGrantMcpAuth.signIn({ config: {}, catalog, agentId: null }),
      ).rejects.toThrow("enterprise feature");
    } finally {
      config.enterpriseFeatures.core = licensed;
      enterpriseTier.setUserCountForTesting(0);
    }
  });

  test("has no issuer to sign with for the platform on a catalog item of no organization", async () => {
    await expect(
      workloadGrantMcpAuth.signIn({
        config: {},
        catalog: { ...catalog, organizationId: null },
        agentId: null,
      }),
    ).rejects.toThrow("belongs to no organization");
  });
});
