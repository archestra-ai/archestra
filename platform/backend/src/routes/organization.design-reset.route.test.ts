import type { FastifyInstanceWithZod } from "@/fastify-instance";
import { createFastifyInstance } from "@/fastify-instance";
import { registerAuditLogHook } from "@/middleware/audit-log-hook";
import AuditLogModel from "@/models/audit-log";
import OrganizationModel from "@/models/organization";
import { afterEach, beforeEach, describe, expect, test } from "@/test";

describe("moving everyone to one design", () => {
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

  const patch = (designForEveryone: string) =>
    app.inject({
      method: "PATCH",
      url: "/api/organization/appearance-settings",
      payload: { designForEveryone },
    });

  test("records the design and when, anew each time, with an audit record", async () => {
    const before = await OrganizationModel.getById(organizationId);
    expect(before?.designReset).toBeNull();

    const response = await patch("old");
    expect(response.statusCode).toBe(200);
    const reset = response.json().designReset;
    expect(reset).toEqual({ design: "old", at: expect.any(String) });

    const { data } = await AuditLogModel.findPaginated({
      organizationId,
      resourceType: "organization",
      limit: 10,
      offset: 0,
    });
    expect(data[0]).toMatchObject({
      before: { designReset: null },
      after: { designReset: reset },
    });

    await new Promise((resolve) => setTimeout(resolve, 2));
    const again = (await patch("old")).json().designReset;
    expect(again.at).not.toBe(reset.at);
  });

  test("refuses an unknown design", async () => {
    expect((await patch("sometimes")).statusCode).toBe(400);
  });
});
