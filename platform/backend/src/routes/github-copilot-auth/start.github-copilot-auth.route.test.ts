import { vi } from "vitest";
import type { FastifyInstanceWithZod } from "@/fastify-instance";
import { createFastifyInstance } from "@/fastify-instance";
import OrganizationModel from "@/models/organization";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import { setupTestCacheManager } from "@/test/cache-manager";
import type { User } from "@/types";

// The real cache, stored in this file's test database.
setupTestCacheManager();

describe("POST /api/github-copilot-auth/device/start", () => {
  let app: FastifyInstanceWithZod;
  let user: User;
  let organizationId: string;

  beforeEach(async ({ makeOrganization, makeUser }) => {
    const organization = await makeOrganization();
    organizationId = organization.id;
    user = await makeUser();

    app = createFastifyInstance();
    app.addHook("onRequest", async (request) => {
      (
        request as typeof request & { organizationId: string; user: User }
      ).organizationId = organization.id;
      (request as typeof request & { user: User }).user = user;
    });

    const { default: githubCopilotAuthRoutes } =
      await import("./github-copilot-auth.routes");
    await app.register(githubCopilotAuthRoutes);
  });

  afterEach(async () => {
    await app.close();
    vi.unstubAllGlobals();
  });

  test.each([
    { "github-copilot": { hidden: true } },
    { "github-copilot": { plans: { personal: { hidden: true } } } },
  ])(
    "refuses to start a sign-in when %j turns personal Copilot off",
    async (modelProviderOverrides) => {
      await OrganizationModel.patch(organizationId, { modelProviderOverrides });
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);

      const response = await app.inject({
        method: "POST",
        url: "/api/github-copilot-auth/device/start",
      });

      expect(response.statusCode).toBe(400);
      expect(response.json().error.message).toContain("turned off");
      // Nothing reaches GitHub for a sign-in that cannot lead to a key.
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  test("requests a device code from GitHub with the configured client id", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      Response.json({
        device_code: "device-123",
        user_code: "ABCD-1234",
        verification_uri: "https://github.com/login/device",
        interval: 5,
        expires_in: 899,
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const response = await app.inject({
      method: "POST",
      url: "/api/github-copilot-auth/device/start",
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      deviceCode: "device-123",
      userCode: "ABCD-1234",
      verificationUri: "https://github.com/login/device",
      interval: 5,
      expiresIn: 899,
    });

    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe("https://github.com/login/device/code");
    expect(JSON.parse(init.body)).toEqual({
      client_id: expect.any(String),
      scope: "read:user",
    });
  });

  test("maps a GitHub failure to a 502", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response("nope", { status: 503 })),
    );

    const response = await app.inject({
      method: "POST",
      url: "/api/github-copilot-auth/device/start",
    });

    expect(response.statusCode).toBe(502);
  });
});
