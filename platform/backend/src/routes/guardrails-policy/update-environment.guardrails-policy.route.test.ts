import { vi } from "vitest";
import { auth as betterAuth } from "@/auth/better-auth";
import { authPlugin } from "@/auth/fastify-plugin/plugin";
import config from "@/config";
import {
  createFastifyInstance,
  type FastifyInstanceWithZod,
} from "@/fastify-instance";
import { registerAuditLogHook } from "@/middleware/audit-log-hook";
import AuditLogModel from "@/models/audit-log";
import EnvironmentModel from "@/models/environment";
import GuardrailsEnvironmentPolicyModel from "@/models/guardrails-environment-policy";
import InternalMcpCatalogModel from "@/models/internal-mcp-catalog";
import OpenAppaGithubSyncModel from "@/models/openappa-github-sync";
import ResourcePermissionPolicyModel from "@/models/resource-permission-policy";
import ToolModel from "@/models/tool";
import { openappaBatteriesService } from "@/openappa/batteries";
import batteryRoutes from "@/routes/openappa-batteries/openappa-batteries.routes";
import coverageRoutes from "@/routes/openappa-coverage/openappa-coverage.routes";
import { guardrailsPolicyService } from "@/services/guardrails-policy";
import {
  accessGrants,
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
} from "@/test";
import {
  createRestrictedEnvironment,
  grantEnvironmentDeployKinds,
} from "@/test/environments";
import { registerRoutePermissions } from "@/test/route-permissions";
import type { User } from "@/types";
import routes from "./guardrails-policy.routes";

const root =
  '[policy]\nversion = 2\n[[policy.tool]]\nname = "payments_api__get_invoice"\ndelta = {}\n';
const own =
  '[[policy.tool]]\nname = "payments_api__refund_payment"\nrequires = { attention = ["blocked"] }\n';

describe("an environment's own Guardrails policy", () => {
  let app: FastifyInstanceWithZod;
  let orgId: string;
  let admin: User;
  let signIn: (user: User) => Promise<void>;

  beforeEach(
    async ({ makeOrganization, makeUser, makeMember, makeSession }) => {
      config.openappa.enabled = true;
      orgId = (await makeOrganization()).id;
      admin = await makeUser();
      await makeMember(admin.id, orgId, { role: "admin" });
      signIn = async (user) => {
        const session = await makeSession(user.id, {
          activeOrganizationId: orgId,
        });
        vi.spyOn(betterAuth.api, "getSession").mockResolvedValue({
          response: { user, session },
          headers: new Headers(),
        } as never);
      };
      await signIn(admin);
      app = createFastifyInstance();
      await app.register(authPlugin);
      registerAuditLogHook(app);
      registerRoutePermissions(app);
      await app.register(routes);
    },
  );
  afterEach(async () => {
    await app.close();
    vi.restoreAllMocks();
  });

  const put = (
    environment: string,
    payload: { content: string; expectedRevision: number },
  ) =>
    app.inject({
      method: "PUT",
      url: `/api/guardrails-policy/environments/${environment}`,
      payload,
    });
  const get = (environment: string, suffix = "") =>
    app.inject({
      method: "GET",
      url: `/api/guardrails-policy/environments/${environment}${suffix}`,
    });

  test("is read, checked and saved by the environment's id, applies on top of the root, refuses a stale save, and each save is recorded in the audit trail", async () => {
    const launch = await EnvironmentModel.create({
      organizationId: orgId,
      name: "Launch",
    });
    expect(
      (
        await app.inject({
          method: "PUT",
          url: "/api/guardrails-policy",
          payload: { content: root, expectedRevision: 0 },
        })
      ).statusCode,
    ).toBe(200);

    // Never saved, it holds nothing and the environment follows the root.
    const empty = await get(launch.id);
    expect(empty.statusCode, empty.body).toBe(200);
    expect(empty.json()).toMatchObject({
      environmentRef: launch.id,
      revision: 0,
      content: "",
      updatedBy: null,
    });

    const checked = await app.inject({
      method: "POST",
      url: `/api/guardrails-policy/environments/${launch.id}/validate`,
      payload: { content: own },
    });
    expect(checked.statusCode, checked.body).toBe(200);
    expect(checked.json()).toMatchObject({ valid: true, errors: [] });
    // No server of that name is in Launch yet, which the check says.
    expect(checked.json().warnings.join("\n")).toContain("payments_api");

    const saved = await put(launch.id, { content: own, expectedRevision: 0 });
    expect(saved.statusCode, saved.body).toBe(200);
    expect(saved.json()).toMatchObject({
      environmentRef: launch.id,
      revision: 1,
      content: own,
      updatedBy: admin.id,
    });
    expect((await get(launch.id)).json()).toMatchObject({
      revision: 1,
      content: own,
    });

    const stale = await put(launch.id, {
      content: `${own}# stale\n`,
      expectedRevision: 0,
    });
    expect(stale.statusCode).toBe(409);
    expect(
      (
        await GuardrailsEnvironmentPolicyModel.findLatest({
          organizationId: orgId,
          environmentRef: launch.id,
        })
      )?.content,
    ).toBe(own);

    // What Launch follows: the root's rules with its own ahead of them.
    const effective = await get(launch.id, "/effective");
    expect(effective.statusCode, effective.body).toBe(200);
    const text: string = effective.json().content;
    expect(text.indexOf("payments_api__refund_payment")).toBeGreaterThan(-1);
    expect(text.indexOf("payments_api__refund_payment")).toBeLessThan(
      text.indexOf("payments_api__get_invoice"),
    );
    expect(text).not.toContain(launch.id);

    const listed = await app.inject({
      method: "GET",
      url: "/api/guardrails-policy/environments",
    });
    expect(listed.statusCode, listed.body).toBe(200);
    expect(
      listed
        .json()
        .map((environment: Record<string, unknown>) => [
          environment.id,
          environment.name,
          environment.isDefault,
          environment.hasOverrides,
          environment.revision,
          environment.canUpdate,
        ]),
    ).toEqual([
      // The built-in environment first: its policy is the policy itself, at
      // that policy's revision, with nothing on top of it.
      ["default", "Default", true, false, 1, true],
      [launch.id, "Launch", false, true, 1, true],
    ]);

    await vi.waitFor(async () => {
      const rows = await AuditLogModel.findPaginated({
        organizationId: orgId,
        limit: 20,
        offset: 0,
      });
      // The stale save was refused and is recorded as that.
      const record = rows.data.find(
        (row) =>
          row.action === "guardrailsPolicy.updated" &&
          row.resourceId === launch.id &&
          row.httpStatus === 200,
      );
      expect(record?.before).toBeNull();
      expect(record?.after).toMatchObject({
        id: launch.id,
        name: `environments/${launch.id}/appa.toml`,
        revision: 1,
      });
    });
  });

  test("the built-in environment has no policy of its own: reading, checking and saving one is refused with where its policy is, and what it follows is the policy itself", async () => {
    const launch = await EnvironmentModel.create({
      organizationId: orgId,
      name: "Launch",
    });
    await app.inject({
      method: "PUT",
      url: "/api/guardrails-policy",
      payload: { content: root, expectedRevision: 0 },
    });
    expect(
      (await put(launch.id, { content: own, expectedRevision: 0 })).statusCode,
    ).toBe(200);

    const refusal =
      "Default is the built-in environment: its policy is the policy itself, which every other environment follows. Read and change it without naming an environment.";
    const read = await get("default");
    const files = await get("default", "/files");
    const checked = await app.inject({
      method: "POST",
      url: "/api/guardrails-policy/environments/default/validate",
      payload: { content: own },
    });
    const saved = await put("default", { content: own, expectedRevision: 0 });
    for (const refused of [read, files, checked, saved]) {
      expect(refused.statusCode, refused.body).toBe(400);
      expect(refused.json().error.message).toBe(refusal);
    }
    expect(
      await GuardrailsEnvironmentPolicyModel.findLatest({
        organizationId: orgId,
        environmentRef: "default",
      }),
    ).toBeNull();

    // What it follows: the policy's own rules, without another environment's.
    const effective = await get("default", "/effective");
    expect(effective.statusCode, effective.body).toBe(200);
    const text: string = effective.json().content;
    expect(text).toContain("payments_api__get_invoice");
    expect(text).not.toContain("payments_api__refund_payment");
    expect(text).not.toContain(launch.id);
  });

  test("holds rules for its MCP servers' tools and nothing the policy sets for everyone; an unknown environment and a malformed id are refused", async () => {
    const launch = await EnvironmentModel.create({
      organizationId: orgId,
      name: "Launch",
    });
    const refused = await put(launch.id, {
      content: `${own}\n[[policy.tool]]\nname = "*"\nannotator = "llm"\n\n[[policy.authority]]\nname = "review"\n`,
      expectedRevision: 0,
    });
    expect(refused.statusCode).toBe(400);
    const message: string = refused.json().error.message;
    expect(message).toContain(
      "A rule for any other tool belongs in Default's policy.",
    );
    expect(message).toContain(
      "[[policy.authority]] is set in Default's policy, which every other environment follows.",
    );
    expect(
      await GuardrailsEnvironmentPolicyModel.findLatest({
        organizationId: orgId,
        environmentRef: launch.id,
      }),
    ).toBeNull();

    const unknown = "3b0f6d1c-52b4-4d55-9d0c-6c1d2a3b4c5d";
    expect((await get(unknown)).statusCode).toBe(404);
    expect(
      (await put(unknown, { content: own, expectedRevision: 0 })).statusCode,
    ).toBe(404);
    expect((await get("Launch")).statusCode).toBe(400);
  });

  test("the effective policy holds another environment's own rules only for a caller who may read that environment's policy, and for no one once that environment is deleted", async ({
    makeUser,
    makeMember,
    makeCustomRole,
    makeInternalMcpCatalog,
  }) => {
    await app.register(batteryRoutes);
    const launch = await createRestrictedEnvironment({
      organizationId: orgId,
      data: { name: "Launch" },
    });
    await makeInternalMcpCatalog({
      organizationId: orgId,
      name: "payments_api",
      environmentId: launch.id,
    });
    await guardrailsPolicyService.update({
      organizationId: orgId,
      userId: admin.id,
      content: root,
      expectedRevision: 0,
    });
    expect(
      (await put(launch.id, { content: own, expectedRevision: 0 })).statusCode,
    ).toBe(200);
    await openappaBatteriesService.recompileOrganizations([orgId]);
    const effective = async () => {
      const response = await app.inject({
        method: "GET",
        url: "/api/openappa/effective-policy",
      });
      expect(response.statusCode, response.body).toBe(200);
      return response.json().content as string;
    };

    expect(await effective()).toContain(
      `payments_api.${launch.id}__refund_payment`,
    );
    const reader = await makeUser();
    const role = await makeCustomRole(orgId, {
      permission: { guardrailsPolicy: ["read"] },
    });
    await makeMember(reader.id, orgId, { role: role.role });
    await signIn(reader);
    const scoped = await effective();
    expect(scoped).not.toContain(launch.id);
    expect(scoped).not.toContain("blocked");
    expect(scoped).toContain('name = "payments_api__get_invoice"');

    // Deleted since the composition was made, Launch is no one's to read,
    // though its rules are still in what is in force.
    await EnvironmentModel.delete(launch.id, orgId);
    expect(
      (await openappaBatteriesService.getEffectivePolicy(orgId)).content,
    ).toContain(launch.id);
    expect(await effective()).not.toContain(launch.id);
    await signIn(admin);
    expect(await effective()).not.toContain(launch.id);
  });

  test("the coverage of a server in another environment says what that environment's own rule does only to a caller who may read its policy: anyone else who reaches the server sees that the tool is ruled, without the rule's text", async ({
    makeUser,
    makeMember,
    makeCustomRole,
  }) => {
    await app.register(coverageRoutes);
    const launch = await createRestrictedEnvironment({
      organizationId: orgId,
      data: { name: "Launch" },
    });
    // Pat reads the Guardrails policy and reaches the server, but may not
    // read Launch's policy.
    const pat = await makeUser();
    const role = await makeCustomRole(orgId, {
      permission: { guardrailsPolicy: ["read"] },
    });
    await makeMember(pat.id, orgId, { role: role.role });
    const catalog = await InternalMcpCatalogModel.create(
      {
        name: "payments_api",
        serverType: "remote",
        serverUrl: "https://server.example.com/mcp",
        scope: "org",
        environmentId: launch.id,
      },
      {
        organizationId: orgId,
        ...accessGrants({ users: [pat.id], preset: "use" }),
      },
    );
    for (const tool of ["refund_payment", "get_invoice"])
      await ToolModel.createToolIfNotExists({
        name: `payments_api__${tool}`,
        description: "tool",
        parameters: {},
        catalogId: catalog.id,
      });
    await guardrailsPolicyService.update({
      organizationId: orgId,
      userId: admin.id,
      content: root,
      expectedRevision: 0,
    });
    const private_ = `${own}
[[policy.tool]]
name = "payments_api__refund_payment(reason:*chargeback*)"
requires = { trust = "trusted" }
annotator = "launch-refunds"

[[policy.annotator]]
name = "launch-refunds"
builtin = "archestra"
`;
    expect(
      (await put(launch.id, { content: private_, expectedRevision: 0 }))
        .statusCode,
    ).toBe(200);
    await openappaBatteriesService.recompileOrganizations([orgId]);
    const refund = async () => {
      const response = await app.inject({
        method: "GET",
        url: `/api/openappa/coverage/tools?catalogId=${catalog.id}`,
      });
      expect(response.statusCode, response.body).toBe(200);
      return (
        response.json().data as Array<{
          fullName: string;
          kind: string;
          policySource: string;
          rule: Record<string, unknown> | null;
        }>
      ).filter((row) => row.fullName === "payments_api__refund_payment");
    };

    // The admin reads Launch's policy: its rule, and the selector's row.
    const whole = await refund();
    expect(whole.map((row) => row.rule?.selector)).toEqual(
      expect.arrayContaining([null, "reason:*chargeback*"]),
    );
    expect(
      whole.find((row) => row.rule?.selector === null)?.rule,
    ).toMatchObject({
      environment: launch.id,
      requires: { attention: ["blocked"] },
    });

    await signIn(pat);
    expect((await get(launch.id)).statusCode).toBe(404);
    const scoped = await refund();
    expect(scoped).toHaveLength(1);
    expect(scoped[0]).toMatchObject({
      policySource: "root",
      kind: "approval",
      rule: {
        environment: launch.id,
        name: "payments_api__refund_payment",
        selector: null,
        line: null,
        delta: {},
        forwards: {},
        requires: {},
        annotator: null,
      },
    });
    expect(JSON.stringify(scoped)).not.toContain("chargeback");
    expect(JSON.stringify(scoped)).not.toContain("launch-refunds");
    expect(JSON.stringify(scoped)).not.toContain("blocked");
  });

  test("takes the caller's access to the environment besides the Guardrails permission: no access reads as no such environment, read access reads, and access that deploys MCP servers there changes it; the built-in environment's policy takes the permission alone", async ({
    makeUser,
    makeMember,
    makeCustomRole,
  }) => {
    const launch = await createRestrictedEnvironment({
      organizationId: orgId,
      data: { name: "Launch" },
    });
    const review = await createRestrictedEnvironment({
      organizationId: orgId,
      data: { name: "Review" },
    });
    // A new environment is open to the organization, as environments are.
    await EnvironmentModel.create({ organizationId: orgId, name: "Explore" });
    const author = await makeUser();
    const role = await makeCustomRole(orgId, {
      permission: { guardrailsPolicy: ["read", "update"] },
    });
    await makeMember(author.id, orgId, { role: role.role });
    const policy = await ResourcePermissionPolicyModel.find({
      organizationId: orgId,
      resource: "environment",
      scope: review.id,
    });
    await ResourcePermissionPolicyModel.replace({
      organizationId: orgId,
      resource: "environment",
      scope: review.id,
      revision: policy?.revision ?? 0,
      grants: [
        ...(policy?.grants ?? []),
        { subject: { type: "user", id: author.id }, actions: ["read"] },
      ],
    });
    await signIn(author);
    const names = async () =>
      (
        await app.inject({
          method: "GET",
          url: "/api/guardrails-policy/environments",
        })
      )
        .json()
        .map((environment: { name: string; canUpdate: boolean }) => [
          environment.name,
          environment.canUpdate,
        ]);

    // Launch is open to nobody without a grant of their own.
    expect((await get(launch.id)).statusCode).toBe(404);
    expect((await get(launch.id, "/effective")).statusCode).toBe(404);
    expect((await get(launch.id, "/files")).statusCode).toBe(404);
    expect(
      (await put(launch.id, { content: own, expectedRevision: 0 })).statusCode,
    ).toBe(404);
    // Listed as environments are everywhere, the built-in one first.
    expect(await names()).toEqual([
      ["Default", true],
      ["Review", false],
      ["Explore", true],
    ]);
    // Review is read with read access, and not changed with it.
    expect((await get(review.id)).statusCode).toBe(200);
    // Without Git sync no file is included from a folder.
    const reviewFiles = await get(review.id, "/files");
    expect(reviewFiles.statusCode, reviewFiles.body).toBe(200);
    expect(reviewFiles.json()).toEqual({ files: [] });
    const readOnly = await put(review.id, {
      content: own,
      expectedRevision: 0,
    });
    expect(readOnly.statusCode).toBe(403);
    expect(readOnly.json().error.message).toBe(
      "You can read the Guardrails policy of Review, and not change it. Changing it takes access that lets you deploy MCP servers there.",
    );

    await grantEnvironmentDeployKinds({
      organizationId: orgId,
      environmentId: launch.id,
      userId: author.id,
      kinds: ["mcpRegistry"],
    });
    expect(
      (await put(launch.id, { content: own, expectedRevision: 0 })).statusCode,
    ).toBe(200);
    expect(await names()).toEqual([
      ["Default", true],
      ["Launch", true],
      ["Review", false],
      ["Explore", true],
    ]);
    // The built-in environment has no grants of its own: its policy is the
    // policy itself, which the Guardrails permission alone lets a caller save.
    const saveRoot = () =>
      app.inject({
        method: "PUT",
        url: "/api/guardrails-policy",
        payload: { content: root, expectedRevision: 0 },
      });
    expect((await saveRoot()).statusCode).toBe(200);

    // The Guardrails permission is still what lets anyone in.
    const reader = await makeUser();
    const readRole = await makeCustomRole(orgId, {
      permission: { guardrailsPolicy: ["read"] },
    });
    await makeMember(reader.id, orgId, { role: readRole.role });
    await signIn(reader);
    expect((await get("default", "/effective")).statusCode).toBe(200);
    expect((await saveRoot()).statusCode).toBe(403);
    // A caller who may not save the policy may not change the built-in
    // environment's, which the list says.
    expect((await names())[0]).toEqual(["Default", false]);
  });

  test("is changed in the policy repository while Git sync is on", async () => {
    await OpenAppaGithubSyncModel.save(orgId, {
      repo: "example/policies",
      ref: null,
      path: "appa.toml",
      interval: "1h",
      githubPatId: null,
      githubAppConfigId: null,
    });
    const launch = await EnvironmentModel.create({
      organizationId: orgId,
      name: "Launch",
    });
    const refused = await put(launch.id, { content: own, expectedRevision: 0 });
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error.message).toBe(
      "Stop Git sync before editing this policy.",
    );
  });
});
