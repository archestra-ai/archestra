import formbody from "@fastify/formbody";
import { afterEach, beforeEach, describe } from "vitest";
import config from "@/config";
import {
  createFastifyInstance,
  type FastifyInstanceWithZod,
} from "@/fastify-instance";
import ManagedOauthClientModel from "@/models/managed-oauth-client";
import authRoutes from "@/routes/auth";
import { expect, test } from "@/test";
import { setupTestCacheManager } from "@/test/cache-manager";

setupTestCacheManager();

describe("POST /api/auth/oauth2/token with client credentials", () => {
  let app: FastifyInstanceWithZod;
  beforeEach(async () => {
    config.authRateLimitDisabled = true;
    app = createFastifyInstance();
    await app.register(formbody);
    await app.register(authRoutes);
  });
  afterEach(async () => {
    await app.close();
  });

  // An authorization code client signs users in; it cannot take a token for
  // itself, so its own id and secret are invalid client credentials here.
  test("answers invalid_client for a client that signs users in", async ({
    makeOrganization,
    makeUser,
  }) => {
    const organization = await makeOrganization();
    const user = await makeUser();
    const { oauthClient, clientSecret } = await ManagedOauthClientModel.create({
      organizationId: organization.id,
      authorId: user.id,
      name: "Chat Server",
      grantType: "authorization_code",
      redirectUris: ["https://chat.example.com/oauth/callback"],
    });

    const response = await app.inject({
      method: "POST",
      url: "/api/auth/oauth2/token",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      payload: new URLSearchParams({
        grant_type: "client_credentials",
        client_id: oauthClient.clientId,
        client_secret: clientSecret,
      }).toString(),
    });

    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ error: "invalid_client" });
  });
});
