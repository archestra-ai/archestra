import {
  createFastifyInstance,
  type FastifyInstanceWithZod,
} from "@/fastify-instance";
import { MemberModel, OrganizationModel } from "@/models";
import VirtualApiKeyModel from "@/models/virtual-api-key";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import type { User } from "@/types";

describe("bootstrap route", () => {
  let app: FastifyInstanceWithZod;
  let user: User;
  let organizationId: string;

  beforeEach(async ({ makeOrganization, makeUser, makeMember }) => {
    user = await makeUser();
    const organization = await makeOrganization();
    organizationId = organization.id;
    await makeMember(user.id, organization.id, { role: "member" });

    app = createFastifyInstance();
    app.addHook("onRequest", async (request) => {
      const req = request as typeof request & {
        user: User;
        organizationId: string;
      };
      req.user = user;
      req.organizationId = organization.id;
    });

    const [
      bootstrap,
      config,
      user_,
      organization_,
      resourcePermissions,
      agent,
    ] = await Promise.all([
      import("./bootstrap"),
      import("./config"),
      import("./user"),
      import("./organization"),
      import("./resource-permission/resource-permission.routes"),
      import("./agent"),
    ]);
    await app.register(bootstrap.default);
    await app.register(config.default);
    await app.register(user_.default);
    await app.register(organization_.default);
    await app.register(resourcePermissions.default);
    await app.register(agent.default);
  });

  afterEach(async () => {
    await app.close();
  });

  test("the organization comes without its images; the appearance has them", async () => {
    const favicon = `data:image/png;base64,${"A".repeat(400)}`;
    await OrganizationModel.patch(organizationId, { favicon });

    const bootstrap = await get("/api/bootstrap");
    const full = await get("/api/organization");

    expect(full.favicon).toBe(favicon);
    expect(bootstrap.appearance.favicon).toBe(favicon);
    expect(bootstrap.organization).toEqual({ ...full, favicon: null });
    expect(await get("/api/organization?images=omit")).toEqual(
      bootstrap.organization,
    );
  });

  // The frontend seeds each part into the query its own endpoint feeds, so the
  // parts must be exactly what those endpoints return.
  test("returns the same data as the individual endpoints", async ({
    makeAgent,
  }) => {
    // A non-empty member default, so its part is compared on real values.
    const agent = await makeAgent({
      organizationId,
      authorId: user.id,
      agentType: "agent",
    });
    await MemberModel.setDefaultAgent(user.id, organizationId, agent.id);

    const bootstrap = await get("/api/bootstrap");

    expect(bootstrap).toEqual({
      permissions: await get("/api/user/permissions"),
      scopedCapabilities: await get("/api/resource-permissions"),
      organization: await get("/api/organization?images=omit"),
      config: await get("/api/config"),
      publicConfig: await get("/api/config/public"),
      appearance: await get("/api/organization/appearance-settings"),
      memberDefaultAgent: await get("/api/members/default-agent"),
    });
    expect(Object.keys(bootstrap.permissions).length).toBeGreaterThan(0);
    expect(bootstrap.memberDefaultAgent.defaultAgentId).toBe(agent.id);
  });

  test("bootstrap and capability discovery both expose only current team key management", async ({
    makeTeam,
    makeTeamMember,
    makeUser,
    makeMember,
  }) => {
    const parent = await makeTeam(organizationId, user.id);
    const child = await makeTeam(organizationId, user.id, {
      parentId: parent.id,
    });
    const owner = await makeUser();
    await makeMember(owner.id, organizationId);
    await makeTeamMember(parent.id, user.id, { role: "admin" });
    await makeTeamMember(child.id, owner.id);
    const { virtualKey } = await VirtualApiKeyModel.create({
      organizationId,
      name: "Managed key",
      authorId: owner.id,
      billingTeamId: child.id,
      keyType: "passthrough",
      initialPermissionGrants: [],
    });
    const bootstrap = await get("/api/bootstrap");
    expect(bootstrap.scopedCapabilities).toEqual(
      await get("/api/resource-permissions"),
    );
    expect(
      bootstrap.scopedCapabilities
        .filter((grant: { scope: string }) => grant.scope === virtualKey.id)
        .map((grant: { action: string }) => grant.action)
        .sort(),
    ).toEqual(["delete", "read", "update"]);
  });

  async function get(url: string) {
    const response = await app.inject({ method: "GET", url });
    expect(response.statusCode).toBe(200);
    return response.json();
  }
});
