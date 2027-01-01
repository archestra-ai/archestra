import type { FastifyInstanceWithZod } from "@/fastify-instance";
import { createFastifyInstance } from "@/fastify-instance";
import { registerAuditLogHook } from "@/middleware/audit-log-hook";
import AuditLogModel from "@/models/audit-log";
import OrganizationModel from "@/models/organization";
import { afterEach, beforeEach, describe, expect, test } from "@/test";

describe("the organization's design mode", () => {
  let app: FastifyInstanceWithZod;
  let organizationId: string;

  beforeEach(async ({ makeAdmin, makeMember, makeOrganization }) => {
    const user = await makeAdmin();
    organizationId = (await makeOrganization()).id;
    await makeMember(user.id, organizationId, { role: "admin" });
    app = createFastifyInstance();
    app.addHook("onRequest", async (request) => {
      Object.assign(request, { user, organizationId });
    });
    registerAuditLogHook(app);
    const { default: organizationRoutes } = await import("./organization");
    await app.register(organizationRoutes);
  });

  afterEach(async () => {
    await app.close();
  });

  const patch = (designMode: string) =>
    app.inject({
      method: "PATCH",
      url: "/api/organization/appearance-settings",
      payload: { designMode },
    });

  test("starts as each person's choice, and is set for everyone with an audit record", async () => {
    const before = await OrganizationModel.getById(organizationId);
    expect(before?.designMode).toBe("choice");

    const response = await patch("old");
    expect(response.statusCode).toBe(200);
    expect(response.json().designMode).toBe("old");

    const { data } = await AuditLogModel.findPaginated({
      organizationId,
      resourceType: "organization",
      limit: 10,
      offset: 0,
    });
    expect(data[0]).toMatchObject({
      before: { designMode: "choice" },
      after: { designMode: "old" },
    });
  });

  test("refuses an unknown mode", async () => {
    expect((await patch("sometimes")).statusCode).toBe(400);
  });
});
