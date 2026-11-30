import { vi } from "vitest";
import { auth as betterAuth } from "@/auth/better-auth";
import type { FastifyInstanceWithZod } from "@/fastify-instance";
import { createFastifyInstance } from "@/fastify-instance";
import OrganizationRoleModel from "@/models/organization-role";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import type { User } from "@/types";

describe("DELETE /api/roles/bulk", () => {
  let app: FastifyInstanceWithZod;
  let user: User;
  let organizationId: string;

  beforeEach(async ({ makeAdmin, makeMember, makeOrganization }) => {
    vi.clearAllMocks();

    user = await makeAdmin();
    organizationId = (await makeOrganization()).id;
    await makeMember(user.id, organizationId, { role: "admin" });

    app = createFastifyInstance();
    app.addHook("onRequest", async (request) => {
      Object.assign(request, { user, organizationId });
    });
    vi.spyOn(betterAuth.api, "getSession").mockImplementation(
      async () => ({ user: { id: user.id } }) as never,
    );

    const { default: customRoleRoutes } = await import("./custom-role.ee");
    await app.register(customRoleRoutes);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await app.close();
  });

  const bulkDelete = (ids: unknown) =>
    app.inject({ method: "DELETE", url: "/api/roles/bulk", payload: { ids } });

  test("deletes every named role", async ({ makeCustomRole }) => {
    const first = await makeCustomRole(organizationId, {
      role: "bulk_role_a",
      name: "Bulk role A",
    });
    const second = await makeCustomRole(organizationId, {
      role: "bulk_role_b",
      name: "Bulk role B",
    });

    const response = await bulkDelete([first.id, second.id]);

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      succeeded: [
        // Named as their author typed them, not by identifier.
        { id: first.id, name: "Bulk role A" },
        { id: second.id, name: "Bulk role B" },
      ],
      failed: [],
    });
    expect(
      await OrganizationRoleModel.getById(first.id, organizationId),
    ).toBeNull();
    expect(
      await OrganizationRoleModel.getById(second.id, organizationId),
    ).toBeNull();
  });

  /**
   * A role someone still holds cannot be deleted. In a batch that has to be
   * this role's problem — the others in the selection still go.
   */
  test("refuses a role that is still held, and deletes the rest", async ({
    makeCustomRole,
    makeUser,
    makeMember,
  }) => {
    const held = await makeCustomRole(organizationId, {
      role: "bulk_held",
      name: "Bulk held",
    });
    const free = await makeCustomRole(organizationId, {
      role: "bulk_free",
      name: "Bulk free",
    });
    const holder = await makeUser({ email: "holder@bulk.test" });
    await makeMember(holder.id, organizationId, { role: "bulk_held" });

    const response = await bulkDelete([held.id, free.id]);

    expect(response.statusCode).toBe(200);
    expect(response.json().succeeded).toEqual([
      { id: free.id, name: "Bulk free" },
    ]);
    expect(response.json().failed).toHaveLength(1);
    expect(response.json().failed[0]).toMatchObject({
      id: held.id,
      name: "Bulk held",
    });
    expect(
      await OrganizationRoleModel.getById(held.id, organizationId),
    ).not.toBeNull();
  });

  test("reports a role from another organization as not found", async ({
    makeCustomRole,
    makeOrganization,
  }) => {
    const otherOrgId = (await makeOrganization()).id;
    const foreign = await makeCustomRole(otherOrgId, { role: "theirs" });

    const response = await bulkDelete([foreign.id]);

    expect(response.statusCode).toBe(200);
    expect(response.json().failed).toEqual([
      { id: foreign.id, name: null, error: "Role not found" },
    ]);
    expect(
      await OrganizationRoleModel.getById(foreign.id, otherOrgId),
    ).not.toBeNull();
  });

  test("rejects an empty batch", async () => {
    expect((await bulkDelete([])).statusCode).toBe(400);
  });
});
