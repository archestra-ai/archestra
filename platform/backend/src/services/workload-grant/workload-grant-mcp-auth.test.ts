// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
import { decodeJwt } from "jose";
import { HttpResponse, http } from "msw";
import config from "@/config";
import { enterpriseTier } from "@/enterprise-tier";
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
let mcpStatus: number;

const server = useMswServer(
  http.get(
    "https://mcp.partner.example/.well-known/oauth-protected-resource/mcp",
    () =>
      HttpResponse.json({ resource: SERVER_URL, authorization_servers: [AS] }),
  ),
  http.get(AS_METADATA_URL, () => HttpResponse.json(metadata)),
  http.post(`${AS}/token`, async ({ request }) => {
    const form = new URLSearchParams(await request.text());
    audiences.push(decodeJwt(form.get("assertion") ?? "").aud);
    return HttpResponse.json({
      access_token: `token-${audiences.length}`,
      token_type: "Bearer",
      expires_in: 300,
    });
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
