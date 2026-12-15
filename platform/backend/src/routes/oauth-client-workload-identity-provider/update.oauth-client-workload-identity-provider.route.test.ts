// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
import { ADMIN_ROLE_NAME } from "@archestra/shared";
import type { FastifyInstanceWithZod } from "@/fastify-instance";
import { createFastifyInstance } from "@/fastify-instance";
import ManagedOauthClientModel from "@/models/managed-oauth-client";
import OauthClientWorkloadIdentityProviderModel from "@/models/oauth-client-workload-identity-provider";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import type { User } from "@/types";
import oauthClientWorkloadIdentityProviderRoutes from "./oauth-client-workload-identity-provider.routes";

const JWKS = {
  keys: [
    {
      kty: "EC",
      crv: "P-256",
      kid: "key-2026-10",
      x: "f83OJ3D2xF1Bg8vub9tLe1gHMzV76e8Tus9uPHvRVEU",
      y: "x_FEzRu9m36HLN_tue659LNpXW6pCyStikYjKIWI5a0",
    },
  ],
};

describe("PATCH /api/oauth-clients/:id/workload-identity-providers/:providerId", () => {
  let app: FastifyInstanceWithZod;
  let organizationId: string;
  let caller: User;
  let oauthClientId: string;

  beforeEach(async ({ makeOrganization, makeUser, makeMember }) => {
    organizationId = (await makeOrganization()).id;
    caller = await makeUser();
    await makeMember(caller.id, organizationId, { role: ADMIN_ROLE_NAME });
    // Authored by the caller, so its grants name them.
    oauthClientId = (
      await ManagedOauthClientModel.create({
        organizationId,
        name: "partner agents",
        scopes: ["mcp"],
        authorId: caller.id,
      })
    ).oauthClient.id;

    app = createFastifyInstance();
    app.addHook("onRequest", async (request) => {
      request.user = caller;
      request.organizationId = organizationId;
      request.authMethod = "session";
    });
    await app.register(oauthClientWorkloadIdentityProviderRoutes);
  });

  afterEach(async () => {
    await app.close();
  });

  test("changes only the fields it names", async () => {
    const providerId = await trust({ keySource: "inline_jwks", jwks: JWKS });

    const result = await update(providerId, { name: "renamed", maxAgents: 5 });

    expect(result.statusCode, result.body).toBe(200);
    expect(result.json()).toMatchObject({
      name: "renamed",
      maxAgents: 5,
      keySource: "inline_jwks",
      jwks: JWKS,
    });
  });

  test("judges an update by the provider it leaves behind", async () => {
    const providerId = await trust({ keySource: "inline_jwks", jwks: JWKS });

    // Switching the source alone would leave pasted keys on a fetching one.
    const half = await update(providerId, { keySource: "issuer_metadata" });
    const whole = await update(providerId, {
      keySource: "issuer_metadata",
      jwks: null,
    });

    expect(half.statusCode).toBe(400);
    expect(whole.statusCode, whole.body).toBe(200);
    expect(whole.json()).toMatchObject({
      keySource: "issuer_metadata",
      jwks: null,
    });
  });

  test("forgets the agents when the issuer changes, and keeps them when only the limit does", async () => {
    const providerId = await trust({ keySource: "inline_jwks", jwks: JWKS });
    const provider = await OauthClientWorkloadIdentityProviderModel.findById({
      id: providerId,
      oauthClientId,
      organizationId,
    });
    if (!provider) throw new Error("provider not found");
    const record = () =>
      OauthClientWorkloadIdentityProviderModel.recordAgent({
        provider,
        subject: "agent/1",
        nickname: null,
      });
    await record();

    const limit = await update(providerId, { maxAgents: 10 });
    const issuer = await update(providerId, {
      issuer: "https://other.platform.example",
    });

    expect(limit.json().agentCount).toBe(1);
    expect(issuer.json().agentCount).toBe(0);
    // A sign-in whose grant was verified before the change records nothing.
    expect(await record()).toBe("trust_changed");
  });

  test("refuses a claim that would make two providers match one grant", async () => {
    await trust({ name: "a", claimName: "tenant", claimValue: "a" });
    const b = await trust({ name: "b", claimName: "tenant", claimValue: "b" });

    const result = await update(b, { claimValue: "a" });

    expect(result.statusCode).toBe(409);
  });

  test("answers 404 for a provider of another client", async () => {
    const providerId = await trust({});
    const otherClientId = (
      await ManagedOauthClientModel.create({
        organizationId,
        name: "other",
        scopes: ["mcp"],
        authorId: caller.id,
      })
    ).oauthClient.id;

    const result = await app.inject({
      method: "PATCH",
      url: `/api/oauth-clients/${otherClientId}/workload-identity-providers/${providerId}`,
      payload: { name: "taken over" },
    });

    expect(result.statusCode).toBe(404);
  });

  async function trust(fields: Record<string, unknown>): Promise<string> {
    const created = await app.inject({
      method: "POST",
      url: `/api/oauth-clients/${oauthClientId}/workload-identity-providers`,
      payload: {
        name: "Acme agents",
        issuer: "https://acme.agents.platform.example",
        keySource: "issuer_metadata",
        ...fields,
      },
    });
    expect(created.statusCode, created.body).toBe(200);
    return created.json().id;
  }

  async function update(providerId: string, payload: Record<string, unknown>) {
    return app.inject({
      method: "PATCH",
      url: `/api/oauth-clients/${oauthClientId}/workload-identity-providers/${providerId}`,
      payload,
    });
  }
});
