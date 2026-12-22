import { vi } from "vitest";
import { auth as betterAuth } from "@/auth/better-auth";
import { authPlugin } from "@/auth/fastify-plugin";
import { enterpriseTier } from "@/enterprise-tier";
import type { FastifyInstanceWithZod } from "@/fastify-instance";
import { createFastifyInstance } from "@/fastify-instance";
import { OrganizationModel } from "@/models";
import { OrganizationRoleLabelModel } from "@/models/entity-labels";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import customRoleRoutes from "./custom-role.ee";

vi.mock("@/observability");

const LOCK = { key: "managed-by", value: "terraform" };

/** The IaC lock on custom roles (see iac-managed-lock-kinds.route.test.ts). */
describe("IaC-managed label lock on custom roles", () => {
  let app: FastifyInstanceWithZod;
  let organizationId: string;

  const expectLocked = (response: { statusCode: number; body: string }) => {
    expect(response.statusCode, response.body).toBe(409);
    expect(JSON.parse(response.body).error).toMatchObject({
      internal_code: "iac_managed_locked",
    });
  };

  beforeEach(
    async ({ makeAdmin, makeMember, makeOrganization, makeSession }) => {
      // Small team => enterprise core active.
      enterpriseTier.setUserCountForTesting(0);
      organizationId = (await makeOrganization()).id;
      await OrganizationModel.patch(organizationId, { iacManagedLabel: LOCK });
      const admin = await makeAdmin();
      await makeMember(admin.id, organizationId, { role: "admin" });
      const session = await makeSession(admin.id, {
        activeOrganizationId: organizationId,
      });
      vi.spyOn(betterAuth.api, "getSession").mockResolvedValue({
        response: { user: admin, session },
        headers: new Headers(),
      } as never);
      app = createFastifyInstance();
      await app.register(authPlugin);
      await app.register(customRoleRoutes);
    },
  );

  afterEach(async () => {
    vi.restoreAllMocks();
    await app.close();
  });

  test("its edit and delete are locked, one at a time and in bulk", async ({
    makeCustomRole,
  }) => {
    const role = await makeCustomRole(organizationId);
    await OrganizationRoleLabelModel.syncLabels(role.id, [LOCK]);
    const bulk = await app.inject({
      method: "DELETE",
      url: "/api/roles/bulk",
      payload: { ids: [role.id] },
    });
    expect(bulk.statusCode, bulk.body).toBe(200);
    expect(bulk.json().failed).toEqual([
      expect.objectContaining({
        id: role.id,
        error: expect.stringContaining("managed as code"),
      }),
    ]);

    const requests = [
      () =>
        app.inject({
          method: "PUT",
          url: `/api/roles/${role.id}`,
          payload: { description: "Edited" },
        }),
      () => app.inject({ method: "DELETE", url: `/api/roles/${role.id}` }),
    ];
    for (const request of requests) {
      await OrganizationRoleLabelModel.syncLabels(role.id, [LOCK]);
      expectLocked(await request());
      await OrganizationRoleLabelModel.syncLabels(role.id, []);
      const allowed = await request();
      expect(allowed.statusCode, allowed.body).toBeLessThan(300);
    }
  });

  test("a person cannot put the label on a role", async () => {
    expectLocked(
      await app.inject({
        method: "POST",
        url: "/api/roles",
        payload: { name: "Sneaky", permission: {}, labels: [LOCK] },
      }),
    );
  });
});
