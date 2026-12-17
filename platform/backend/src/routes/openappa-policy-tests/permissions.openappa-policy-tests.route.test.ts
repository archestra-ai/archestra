import config from "@/config";
import ResourcePermissionPolicyModel from "@/models/resource-permission-policy";
import { beforeEach, describe, expect, test } from "@/test";
import { createRestrictedEnvironment } from "@/test/environments";
import { registerRoutePermissions } from "@/test/route-permissions";
import { useRouteTestApp } from "@/test/route-test-app";
import routes from "./openappa-policy-tests.routes";

describe("policy test authorization", () => {
  const ctx = useRouteTestApp(async (app) => {
    registerRoutePermissions(app);
    await app.register(routes);
  });
  beforeEach(() => {
    config.openappa.enabled = true;
  });
  test("policy readers can read but cannot save or execute checks", async ({
    makeMember,
    makeCustomRole,
  }) => {
    const reader = await makeCustomRole(ctx.organizationId, {
      permission: { guardrailsPolicy: ["read"] },
    });
    await makeMember(ctx.user.id, ctx.organizationId, { role: reader.role });
    const read = await ctx.app.inject({
      method: "GET",
      url: "/api/openappa/policy-tests",
    });
    expect(read.statusCode, read.body).toBe(200);
    for (const [method, url, payload] of [
      [
        "PUT",
        "/api/openappa/policy-tests",
        { files: [], expectedVersion: "empty" },
      ],
      [
        "POST",
        "/api/openappa/policy-tests/run",
        {
          files: [
            { path: "read.appa", content: "mcp/files/read {}\nexpect allow" },
          ],
          sourceVersion: "empty",
        },
      ],
      [
        "POST",
        "/api/openappa/policy-tests/preview",
        {
          files: [
            { path: "read.appa", content: "mcp/files/read {}\nexpect allow" },
          ],
          sourceVersion: "empty",
        },
      ],
    ] as const) {
      const denied = await ctx.app.inject({ method, url, payload });
      expect(denied.statusCode, denied.body).toBe(403);
    }
  });
  test("a reader who may not change the policy sees an environment's validations only where they may read that environment's policy; whoever may change it sees them all", async ({
    makeUser,
    makeMember,
    makeCustomRole,
  }) => {
    const admin = ctx.user;
    await makeMember(admin.id, ctx.organizationId, { role: "admin" });
    const launch = await createRestrictedEnvironment({
      organizationId: ctx.organizationId,
      data: { name: "Launch" },
    });
    const own = `environments/${launch.id}/traces/refund.appa`;
    const save = await ctx.app.inject({
      method: "PUT",
      url: "/api/openappa/policy-tests",
      payload: {
        files: [
          { path: "read.appa", content: "mcp/files/read {}\nexpect allow" },
          { path: own, content: "mcp/payments_api/refund {}\nexpect deny" },
        ],
        expectedVersion: "empty",
      },
    });
    expect(save.statusCode, save.body).toBe(200);
    const read = async () => {
      const response = await ctx.app.inject({
        method: "GET",
        url: "/api/openappa/policy-tests",
      });
      expect(response.statusCode, response.body).toBe(200);
      const body = response.json() as {
        version: string;
        files: { path: string }[];
        environments: { name: string }[];
        runsIn: { path: string }[];
      };
      return {
        version: body.version,
        files: body.files.map((file) => file.path).sort(),
        environments: body.environments.map(({ name }) => name),
        runsIn: body.runsIn.map((placed) => placed.path).sort(),
      };
    };
    // Both are run, so the run history holds a result for each.
    const ran = await ctx.app.inject({
      method: "POST",
      url: "/api/openappa/policy-tests/run",
      payload: {
        files: [
          { path: "read.appa", content: "mcp/files/read {}\nexpect allow" },
          { path: own, content: "mcp/payments_api/refund {}\nexpect deny" },
        ],
        sourceVersion: save.json().version,
      },
    });
    expect(ran.statusCode, ran.body).toBe(200);
    const history = async () => {
      const response = await ctx.app.inject({
        method: "GET",
        url: "/api/openappa/policy-tests/runs",
      });
      expect(response.statusCode, response.body).toBe(200);
      return {
        paths: (response.json() as Array<{ files: { path: string }[] }>).map(
          (run) => run.files.map((file) => file.path).sort(),
        ),
        text: response.body,
      };
    };
    expect((await history()).paths).toEqual([[own, "read.appa"]]);
    const all = await read();
    expect(all).toMatchObject({
      files: [own, "read.appa"],
      environments: ["Default", "Launch"],
      runsIn: [own, "read.appa"],
    });

    // Reads the policy, changes nothing, and has no access to Launch.
    const reader = await makeUser();
    const role = await makeCustomRole(ctx.organizationId, {
      permission: { guardrailsPolicy: ["read"] },
    });
    await makeMember(reader.id, ctx.organizationId, { role: role.role });
    ctx.user = reader;
    expect(await read()).toEqual({
      version: all.version,
      files: ["read.appa"],
      environments: ["Default"],
      runsIn: ["read.appa"],
    });
    // The run history holds no result of Launch's validation for them.
    const scoped = await history();
    expect(scoped.paths).toEqual([["read.appa"]]);
    expect(scoped.text).not.toContain(launch.id);
    expect(scoped.text).not.toContain("payments_api");

    // With read access to Launch, its validations are theirs to read.
    const policy = await ResourcePermissionPolicyModel.find({
      organizationId: ctx.organizationId,
      resource: "environment",
      scope: launch.id,
    });
    await ResourcePermissionPolicyModel.replace({
      organizationId: ctx.organizationId,
      resource: "environment",
      scope: launch.id,
      revision: policy?.revision ?? 0,
      grants: [
        ...(policy?.grants ?? []),
        { subject: { type: "user", id: reader.id }, actions: ["read"] },
      ],
    });
    expect(await read()).toEqual(all);
    expect((await history()).paths).toEqual([[own, "read.appa"]]);

    // Saving replaces the whole collection, so whoever may save reads all.
    const editor = await makeUser();
    const editing = await makeCustomRole(ctx.organizationId, {
      permission: { guardrailsPolicy: ["read", "update"] },
    });
    await makeMember(editor.id, ctx.organizationId, { role: editing.role });
    ctx.user = editor;
    expect(await read()).toEqual(all);
  });
  test("admins can persist local tests", async ({ makeMember }) => {
    await makeMember(ctx.user.id, ctx.organizationId, { role: "admin" });
    const save = await ctx.app.inject({
      method: "PUT",
      url: "/api/openappa/policy-tests",
      payload: {
        files: [
          { path: "read.appa", content: "mcp/files/read {}\nexpect allow" },
        ],
        expectedVersion: "empty",
      },
    });
    expect(save.statusCode, save.body).toBe(200);
  });
});
