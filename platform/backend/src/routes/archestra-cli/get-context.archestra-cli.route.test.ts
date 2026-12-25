import { ConnectContextFileSchema } from "@archestra/shared/connect";
import { authPlugin } from "@/auth/fastify-plugin";
import { createFastifyInstance } from "@/fastify-instance";
import OrganizationModel from "@/models/organization";
import { describe, expect, test } from "@/test";
import { setupTestCacheManager } from "@/test/cache-manager";
import { useRouteTestApp } from "@/test/route-test-app";
import archestraCliRoutes from "./archestra-cli.routes";

// The route is rate limited per IP.
setupTestCacheManager();

describe("GET /api/archestra-cli/context", () => {
  const ctx = useRouteTestApp(archestraCliRoutes);

  test("names the address the request reached, with the deployment's name and id", async () => {
    await OrganizationModel.patch(ctx.organizationId, {
      appName: "Example Platform",
    });
    const organization = await OrganizationModel.getFirst();

    const response = await ctx.app.inject({
      url: "/api/archestra-cli/context",
      headers: { host: "connect-test.example.net:3611" },
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toEqual({
      format: 1,
      kind: "archestra-context",
      baseUrl: "http://connect-test.example.net:3611",
      appName: "Example Platform",
      deploymentId: organization?.analyticsInstanceId ?? null,
    });
    expect(ConnectContextFileSchema.parse(response.json())).toBeTruthy();
  });

  test("a forwarded host the deployment does not publish is not the address", async () => {
    const response = await ctx.app.inject({
      url: "/api/archestra-cli/context",
      headers: {
        host: "connect-test.example.net",
        "x-forwarded-host": "elsewhere.example.org",
        "x-forwarded-proto": "https",
      },
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().baseUrl).toBe("http://connect-test.example.net");
  });

  test("is saved under a name with the deployment's host, never cached, and read as JSON only", async () => {
    const response = await ctx.app.inject({
      url: "/api/archestra-cli/context",
      headers: { host: "connect-test.example.net:3611" },
    });

    expect(response.statusCode, response.body).toBe(200);
    // The port is joined with `-`: Windows allows no `:` in a file name.
    expect(response.headers["content-disposition"]).toBe(
      'attachment; filename="archestra-context-connect-test.example.net-3611.json"',
    );
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.headers["x-content-type-options"]).toBe("nosniff");
    expect(response.headers["content-type"]).toBe(
      "application/json; charset=utf-8",
    );
  });
});

describe("GET /api/archestra-cli/context without a session", () => {
  test("is answered to a browser that is not signed in", async ({
    makeOrganization,
  }) => {
    await makeOrganization();
    const app = createFastifyInstance();
    await app.register(authPlugin);
    await app.register(archestraCliRoutes);
    try {
      const response = await app.inject({
        url: "/api/archestra-cli/context",
        headers: { host: "127.0.0.1:3611" },
      });

      expect(response.statusCode, response.body).toBe(200);
      expect(response.json()).toMatchObject({
        kind: "archestra-context",
        baseUrl: "http://127.0.0.1:3611",
      });
    } finally {
      await app.close();
    }
  });
});
