// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
/**
 * An agent on another platform signs in to an MCP gateway with a Workload
 * Authorization Grant: a JWT its platform signed, exchanged at the token
 * endpoint with no client secret and no user. The spec plays the platform:
 * it holds the signing key and the gateway trusts its public half.
 */
import {
  createSign,
  generateKeyPairSync,
  type KeyObject,
  randomUUID,
} from "node:crypto";
import type { APIRequestContext } from "@playwright/test";
import {
  getE2eRequestUrl,
  MCP_GATEWAY_URL_SUFFIX,
  ORGANIZATION_USE_GRANT,
  UI_BASE_URL,
} from "../consts";
import {
  assignWhoamiToolToProfile,
  callMcpTool,
  listMcpTools,
  makeApiRequest,
  makeMcpGatewayRequestHeaders,
} from "../utils/mcp-gateway";
import { expect, test } from "./api-fixtures";

const GRANT_TYPE = "urn:ietf:params:oauth:grant-type:jwt-bearer";

test.describe("MCP Gateway - Workload Authorization Grant", () => {
  test("an agent exchanges its platform's grant for a token bound to one gateway, until the credential that admits it is removed", async ({
    request,
    deleteAgent,
  }) => {
    const suffix = randomUUID().slice(0, 8);
    const issuer = `https://wag-e2e-${suffix}.agents.example.com`;
    const { privateKey, publicKey } = generateKeyPairSync("ec", {
      namedCurve: "P-256",
    });
    const gatewayId = await createGateway(request, `WAG gateway ${suffix}`);
    const otherGatewayId = await createGateway(request, `WAG other ${suffix}`);
    let oauthClientId: string | undefined;
    let providerId: string | undefined;

    try {
      await assignWhoamiToolToProfile(request, gatewayId);
      const client = (await (
        await makeApiRequest({
          request,
          method: "post",
          urlSuffix: "/api/oauth-clients",
          data: {
            name: `WAG agents ${suffix}`,
            scopes: ["mcp"],
            allowedGatewayIds: [gatewayId, otherGatewayId],
          },
        })
      ).json()) as { id: string };
      oauthClientId = client.id;
      const provider = (await (
        await makeApiRequest({
          request,
          method: "post",
          urlSuffix: "/api/workload-identity-providers",
          data: {
            name: "Acme agent platform",
            issuer,
            keySource: "inline_jwks",
            jwks: {
              keys: [
                {
                  ...publicKey.export({ format: "jwk" }),
                  kid: "k1",
                  alg: "ES256",
                },
              ],
            },
          },
        })
      ).json()) as { id: string };
      providerId = provider.id;
      const credential = (await (
        await makeApiRequest({
          request,
          method: "post",
          urlSuffix: `/api/oauth-clients/${client.id}/federated-credentials`,
          data: {
            name: "Acme agents",
            providerId: provider.id,
            admits: "any_agent",
          },
        })
      ).json()) as { id: string };

      // What an agent's platform discovers before it signs anything: the
      // gateway names its authorization server, which says it takes grants.
      // An agent reaches the gateway at the deployment's public URL, the only
      // origin a grant's resource may name, so discovery goes there.
      const resource = (await (
        await publicGet(
          request,
          `/.well-known/oauth-protected-resource${MCP_GATEWAY_URL_SUFFIX}/${gatewayId}`,
        )
      ).json()) as { resource: string; authorization_servers: string[] };
      const metadata = (await (
        await publicGet(request, "/.well-known/oauth-authorization-server")
      ).json()) as {
        issuer: string;
        authorization_grant_profiles_supported?: string[];
      };
      expect(resource.authorization_servers).toContain(metadata.issuer);
      expect(metadata.authorization_grant_profiles_supported).toContain(
        "urn:ietf:params:oauth:grant-profile:wag",
      );

      const grant = signGrant({
        privateKey,
        issuer,
        audience: metadata.issuer,
        subject: "agent/7f3d9as3",
        nickname: "Ticket triage",
      });
      const exchanged = await exchange(request, grant, resource.resource);
      expect(exchanged.status(), await exchanged.text()).toBe(200);
      const token = (await exchanged.json()) as {
        access_token: string;
        token_type: string;
        scope: string;
        expires_in: number;
        refresh_token?: string;
      };
      expect(token).toMatchObject({ token_type: "Bearer", scope: "mcp" });
      expect(token.refresh_token).toBeUndefined();
      expect(token.expires_in).toBeLessThanOrEqual(600);

      // The token works at the gateway the grant was exchanged for.
      const tools = await listMcpTools(request, {
        profileId: gatewayId,
        token: token.access_token,
      });
      expect(tools.length).toBeGreaterThan(0);
      const whoami = await callMcpTool(request, {
        profileId: gatewayId,
        token: token.access_token,
        toolName: "archestra__whoami",
      });
      expect(whoami.content.length).toBeGreaterThan(0);

      // ...and at no other gateway, though the client is allowed on it.
      expect(
        await gatewayStatus(request, otherGatewayId, token.access_token),
      ).toBe(403);

      // A grant is good once.
      const replayed = await exchange(request, grant, resource.resource);
      expect(replayed.status()).toBe(400);
      expect(await replayed.json()).toMatchObject({ error: "invalid_grant" });

      // A grant no trusted platform signed is refused the same way.
      const forged = await exchange(
        request,
        signGrant({
          privateKey: generateKeyPairSync("ec", { namedCurve: "P-256" })
            .privateKey,
          issuer,
          audience: metadata.issuer,
          subject: "agent/7f3d9as3",
        }),
        resource.resource,
      );
      expect(forged.status()).toBe(400);
      expect(await forged.json()).toMatchObject({ error: "invalid_grant" });

      // The admin sees the agent, by the name its platform gave it.
      const agents = (await (
        await makeApiRequest({
          request,
          method: "get",
          urlSuffix: `/api/oauth-clients/${client.id}/federated-credentials/${credential.id}/agents`,
        })
      ).json()) as { subject: string; nickname: string | null }[];
      expect(agents).toMatchObject([
        { subject: "agent/7f3d9as3", nickname: "Ticket triage" },
      ]);

      // Removing the credential cuts its agents off at once.
      await makeApiRequest({
        request,
        method: "delete",
        urlSuffix: `/api/oauth-clients/${client.id}/federated-credentials/${credential.id}`,
      });
      expect(await gatewayStatus(request, gatewayId, token.access_token)).toBe(
        401,
      );
      const afterRemoval = await exchange(
        request,
        signGrant({
          privateKey,
          issuer,
          audience: metadata.issuer,
          subject: "agent/7f3d9as3",
        }),
        resource.resource,
      );
      expect(afterRemoval.status()).toBe(400);
    } finally {
      if (oauthClientId)
        await makeApiRequest({
          request,
          method: "delete",
          urlSuffix: `/api/oauth-clients/${oauthClientId}`,
          ignoreStatusCheck: true,
        });
      // Trusted by nothing once the client and its credentials are gone.
      if (providerId)
        await makeApiRequest({
          request,
          method: "delete",
          urlSuffix: `/api/workload-identity-providers/${providerId}`,
          ignoreStatusCheck: true,
        });
      await deleteAgent(request, gatewayId);
      await deleteAgent(request, otherGatewayId);
    }
  });
});

async function createGateway(
  request: APIRequestContext,
  name: string,
): Promise<string> {
  const response = await makeApiRequest({
    request,
    method: "post",
    urlSuffix: "/api/agents",
    data: {
      name,
      agentType: "mcp_gateway",
      initialGrants: [ORGANIZATION_USE_GRANT],
    },
  });
  return ((await response.json()) as { id: string }).id;
}

/** A discovery request to the deployment's public URL, as an agent sends it. */
async function publicGet(request: APIRequestContext, urlSuffix: string) {
  const response = await request.get(`${UI_BASE_URL}${urlSuffix}`);
  expect(response.status(), await response.text()).toBe(200);
  return response;
}

/** Presents a grant as an agent would: no client, no cookies. */
function exchange(
  request: APIRequestContext,
  assertion: string,
  resource: string,
) {
  return request.post(getE2eRequestUrl("/api/auth/oauth2/token"), {
    headers: { Cookie: "" },
    form: { grant_type: GRANT_TYPE, assertion, resource },
  });
}

async function gatewayStatus(
  request: APIRequestContext,
  gatewayId: string,
  token: string,
): Promise<number> {
  const response = await makeApiRequest({
    request,
    method: "post",
    urlSuffix: `${MCP_GATEWAY_URL_SUFFIX}/${gatewayId}`,
    headers: makeMcpGatewayRequestHeaders(token),
    data: { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
    ignoreStatusCheck: true,
  });
  return response.status();
}

/** A Workload Authorization Grant, signed with ES256 as a platform would. */
function signGrant(params: {
  privateKey: KeyObject;
  issuer: string;
  audience: string;
  subject: string;
  nickname?: string;
}): string {
  const now = Math.floor(Date.now() / 1000);
  const encode = (value: object) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  const signingInput = `${encode({ alg: "ES256", typ: "oauth-wag+jwt", kid: "k1" })}.${encode(
    {
      iss: params.issuer,
      sub: params.subject,
      aud: params.audience,
      iat: now,
      exp: now + 300,
      jti: randomUUID(),
      scope: "mcp",
      ...(params.nickname && { nickname: params.nickname }),
    },
  )}`;
  const signature = createSign("SHA256")
    .update(signingInput)
    .sign({ key: params.privateKey, dsaEncoding: "ieee-p1363" });
  return `${signingInput}.${signature.toString("base64url")}`;
}
