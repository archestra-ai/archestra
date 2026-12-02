import { type Mock, vi } from "vitest";
import type { FastifyInstanceWithZod } from "@/fastify-instance";
import { createFastifyInstance } from "@/fastify-instance";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import type { User } from "@/types";

vi.mock("@/auth");

vi.mock("@/k8s/mcp-server-runtime/manager", () => ({
  default: {
    isEnabled: false,
    validateNamespace: vi.fn(),
    getOrLoadDeployment: vi.fn(),
    restartServer: vi.fn(),
    reinstallSharedDeployment: vi.fn(),
  },
}));

import { hasPermission } from "@/auth";

const mockHasPermission = hasPermission as Mock;

describe("Environment kubernetes namespace", () => {
  let app: FastifyInstanceWithZod;
  let user: User;
  let organizationId: string;

  beforeEach(async ({ makeOrganization, makeUser }) => {
    vi.clearAllMocks();
    mockHasPermission.mockResolvedValue({ success: true, error: null });

    user = await makeUser();
    const organization = await makeOrganization();
    organizationId = organization.id;

    app = createFastifyInstance();
    app.addHook("onRequest", async (request) => {
      (request as typeof request & { user: unknown }).user = user;
      (request as typeof request & { organizationId: string }).organizationId =
        organizationId;
    });

    const { default: environmentRoutes } = await import("./environment");
    await app.register(environmentRoutes);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await app.close();
  });

  test("PATCH sets namespace", async () => {
    const create = await app.inject({
      method: "POST",
      url: "/api/environments",
      payload: { name: "production" },
    });
    const { id } = create.json();

    const patch = await app.inject({
      method: "PATCH",
      url: `/api/environments/${id}`,
      payload: { namespace: "prod-ns" },
    });
    expect(patch.statusCode).toBe(200);
    expect(patch.json().namespace).toBe("prod-ns");
  });

  test("PATCH rejects invalid namespace names", async () => {
    const create = await app.inject({
      method: "POST",
      url: "/api/environments",
      payload: { name: "test" },
    });
    const { id } = create.json();

    for (const invalid of [
      "UPPERCASE",
      "-leading-hyphen",
      "trailing-hyphen-",
      "has spaces",
      "a".repeat(64),
    ]) {
      const res = await app.inject({
        method: "PATCH",
        url: `/api/environments/${id}`,
        payload: { namespace: invalid },
      });
      expect(res.statusCode, `Expected 400 for "${invalid}"`).toBe(400);
    }
  });
});
