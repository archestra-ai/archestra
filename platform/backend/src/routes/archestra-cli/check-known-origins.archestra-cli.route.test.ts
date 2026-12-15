import { getConnectionBaseUrlSources } from "@/config";
import OrganizationModel from "@/models/organization";
import { describe, expect, test } from "@/test";
import { setupTestCacheManager } from "@/test/cache-manager";
import { useRouteTestApp } from "@/test/route-test-app";
import archestraCliRoutes from "./archestra-cli.routes";

// The route is rate limited per IP.
setupTestCacheManager();

describe("POST /api/archestra-cli/known-origins", () => {
  const ctx = useRouteTestApp(archestraCliRoutes);

  test("answers which of the given URLs this deployment serves, and nothing more", async () => {
    await OrganizationModel.patch(ctx.organizationId, {
      connectionBaseUrls: [
        {
          url: "https://gateway.example.com/v1",
          description: "",
          isDefault: true,
          visible: true,
        },
      ],
    });
    const frontend = new URL(getConnectionBaseUrlSources()[0]).origin;
    const origins = [
      "https://gateway.example.com/v1/mcp/default",
      `${frontend}/v1`,
      "https://elsewhere.example.org/v1",
      "https://gateway.example.com.elsewhere.example.org/v1",
    ];

    const response = await ctx.app.inject({
      method: "POST",
      url: "/api/archestra-cli/known-origins",
      payload: { origins },
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toEqual({
      known: ["https://gateway.example.com/v1/mcp/default", `${frontend}/v1`],
    });
  });

  test("the origin the request reached is known", async () => {
    const response = await ctx.app.inject({
      method: "POST",
      url: "/api/archestra-cli/known-origins",
      headers: { host: "connect-test.example.net" },
      payload: { origins: ["http://connect-test.example.net/v1"] },
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toEqual({
      known: ["http://connect-test.example.net/v1"],
    });
  });

  test("refuses an empty list, too many URLs, and URLs that are not http(s)", async () => {
    for (const origins of [
      [],
      Array.from({ length: 17 }, (_, i) => `https://host-${i}.example.com`),
      ["ftp://gateway.example.com"],
    ]) {
      const response = await ctx.app.inject({
        method: "POST",
        url: "/api/archestra-cli/known-origins",
        payload: { origins },
      });
      expect(response.statusCode).toBe(400);
    }
  });
});
