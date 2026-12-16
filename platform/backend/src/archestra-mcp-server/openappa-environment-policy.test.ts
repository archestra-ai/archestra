/**
 * The policy tools on one environment's own policy: the same read, validate,
 * preview and publish as the policy itself, for the level an `environment`
 * names, and only for an environment the caller has access to.
 */
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { vi } from "vitest";
import config from "@/config";
import AuditLogModel from "@/models/audit-log";
import EnvironmentModel from "@/models/environment";
import GuardrailsEnvironmentPolicyModel from "@/models/guardrails-environment-policy";
import InternalMcpCatalogModel from "@/models/internal-mcp-catalog";
import ResourcePermissionPolicyModel from "@/models/resource-permission-policy";
import ToolModel from "@/models/tool";
import { openappaBatteriesService } from "@/openappa/batteries";
import { guardrailsPolicyService } from "@/services/guardrails-policy";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import {
  createRestrictedEnvironment,
  grantEnvironmentDeployKinds,
} from "@/test/environments";
import { type ArchestraContext, executeArchestraTool } from ".";

/** The policy: any payments_api may read an invoice and refund. */
const ROOT = `[policy]
version = 2

[[policy.tool]]
name = "payments_api__get_invoice"
delta = {}

[[policy.tool]]
name = "payments_api__refund_payment"
delta = {}
`;

/** What Launch adds for its own payments_api. */
const OWN = `# In Launch, nobody refunds.
[[policy.tool]]
name = "payments_api__refund_payment"
requires = { attention = ["blocked"] }
`;

describe("the policy tools on an environment's own policy", () => {
  const openappa = { ...config.openappa };
  let organizationId: string;
  let adminId: string;
  let agent: { id: string; name: string };

  beforeEach(
    async ({
      makeOrganization,
      makeUser,
      makeMember,
      makeAgent,
      seedAndAssignArchestraTools,
    }) => {
      config.openappa.enabled = true;
      organizationId = (await makeOrganization()).id;
      adminId = (await makeUser()).id;
      await makeMember(adminId, organizationId, { role: "admin" });
      const made = await makeAgent({ organizationId });
      await seedAndAssignArchestraTools(made.id);
      agent = { id: made.id, name: made.name };
    },
  );
  afterEach(() => {
    config.openappa = { ...openappa };
  });

  const as = (userId: string) => {
    const context: ArchestraContext = { agent, organizationId, userId };
    return (tool: string, args: Record<string, unknown> = {}) =>
      executeArchestraTool(`archestra__${tool}`, args, context);
  };

  test("an environment's policy is read, checked, previewed and published by its id, under the names its own servers carry, and applies on top of the policy every environment follows", async () => {
    const launch = await EnvironmentModel.create({
      organizationId,
      name: "Launch",
    });
    await makeServer({
      organizationId,
      name: "payments_api",
      environmentId: launch.id,
      tools: ["get_invoice", "refund_payment"],
    });
    // The built-in environment's server, which Launch does not hold.
    await makeServer({
      organizationId,
      name: "ledger",
      environmentId: null,
      tools: ["export"],
    });
    await guardrailsPolicyService.update({
      organizationId,
      userId: adminId,
      content: ROOT,
      expectedRevision: 0,
    });
    await openappaBatteriesService.recompileOrganizations([organizationId]);
    const call = as(adminId);
    const environment = launch.id;

    // The policy lists the environments: the built-in one, whose policy it
    // is, then each other with its own.
    const root = structured(await call("get_guardrails_policy"));
    expect(root).toMatchObject({ revision: 1, content: ROOT });
    expect(root.environments).toEqual([
      {
        id: "default",
        name: "Default",
        isDefault: true,
        newServersDefault: true,
        hasOverrides: false,
        revision: 1,
        servers: 1,
        canUpdate: true,
      },
      {
        id: launch.id,
        name: "Launch",
        isDefault: false,
        newServersDefault: false,
        hasOverrides: false,
        revision: 0,
        servers: 1,
        canUpdate: true,
      },
    ]);

    // Never saved, Launch's holds nothing.
    expect(
      structured(await call("get_guardrails_policy", { environment })),
    ).toMatchObject({
      environmentRef: launch.id,
      revision: 0,
      content: "",
      environment: { id: launch.id, name: "Launch", canUpdate: true },
      path: "environments/launch/appa.toml",
      delivery: { mode: "revision" },
    });

    // It holds rules for its servers' tools, and nothing the root sets.
    const refused = structured(
      await call("validate_guardrails_policy", {
        environment,
        content: `${OWN}\n[[policy.authority]]\nname = "reviewer"\n`,
      }),
    );
    expect(refused.valid).toBe(false);
    expect(String(refused.errors)).toContain(
      "[[policy.authority]] is set in Default's policy, which every other environment follows.",
    );
    expect(
      structured(
        await call("validate_guardrails_policy", { environment, content: "" }),
      ),
    ).toMatchObject({ valid: true, errors: [] });

    // A rule for a tool no server in Launch has is asked about first: one
    // its own server lacks, and one of a server in another environment.
    const unknown = structured(
      await call("preview_guardrails_policy_change", {
        environment,
        content: `${OWN}\n[[policy.tool]]\nname = "payments_api__void_payment"\ndelta = {}\n\n[[policy.tool]]\nname = "ledger__export"\ndelta = {}\n`,
        expectedRevision: 0,
      }),
    );
    expect(unknown).toMatchObject({
      stage: "confirmation_required",
      environment: { id: launch.id, name: "Launch" },
    });
    expect(
      (unknown.unknownTools as { rule: string }[]).map(({ rule }) => rule),
    ).toEqual(["payments_api__void_payment", "ledger__export"]);
    expect(unknown.instruction).toContain("an MCP server in Launch has it");

    const previewed = await call("preview_guardrails_policy_change", {
      environment,
      content: OWN,
      expectedRevision: 0,
    });
    const seen = modelText(previewed);
    expect(seen).toMatchObject({
      stage: "preview",
      valid: true,
      errors: [],
      environment: { id: launch.id, name: "Launch" },
      delivery: "revision",
      turnsOnEnforcement: false,
      changed: { added: 4, removed: 0 },
    });
    expect(seen.diff).toContain("+++ b/environments/launch/appa.toml\n");
    expect(seen.instruction).toContain("ask_user");
    expect(seen.instruction).toContain("Pass the same `environment` too.");
    // What the change does is told under the names the policy writes.
    expect(seen.analysis).not.toHaveProperty("error");
    expect(JSON.stringify(seen.analysis)).not.toContain(launch.id);
    expect(seen.analysis).toMatchObject({
      changes: [
        {
          changed: {
            current: { tool: "mcp/payments_api/refund_payment" },
            proposed: { tool: "mcp/payments_api/refund_payment" },
            weakened: [],
            strengthened: [{ attention: "blocked" }],
          },
        },
      ],
    });
    // Nothing is saved by a preview.
    expect(
      await GuardrailsEnvironmentPolicyModel.findLatest({
        organizationId,
        environmentRef: launch.id,
      }),
    ).toBeNull();

    const published = modelText(
      await call("update_guardrails_policy", {
        environment,
        content: OWN,
        expectedRevision: 0,
      }),
    );
    expect(published).toMatchObject({
      delivery: "revision",
      revision: 1,
      environment: { id: launch.id, name: "Launch", hasOverrides: true },
      diff: seen.diff,
      effective: { error: null },
      enforcement: { turnedOn: false },
    });
    expect(
      await GuardrailsEnvironmentPolicyModel.findLatest({
        organizationId,
        environmentRef: launch.id,
      }),
    ).toMatchObject({ revision: 1, content: OWN, updatedBy: adminId });
    // The policy itself is as it was.
    expect(await guardrailsPolicyService.get(organizationId)).toMatchObject({
      revision: 1,
      content: ROOT,
    });
    // Recorded as the same save is over REST: the environment's own policy.
    await vi.waitFor(async () => {
      const rows = await AuditLogModel.findPaginated({
        organizationId,
        limit: 20,
        offset: 0,
      });
      const record = rows.data.find(
        (row) =>
          row.action === "guardrailsPolicy.updated" &&
          row.resourceId === launch.id,
      );
      expect(record).toMatchObject({
        outcome: "success",
        actorId: adminId,
        before: null,
        after: {
          id: launch.id,
          name: `environments/${launch.id}/appa.toml`,
          revision: 1,
        },
      });
    });

    // In force at once: Launch's server is ruled by Launch's rule first.
    const composed = (
      await openappaBatteriesService.getEffectivePolicy(organizationId)
    ).content;
    expect(composed).toContain(
      `name = "payments_api.${launch.id}__refund_payment"\n\n[policy.tool.requires]\nattention = [ "blocked" ]`,
    );
    // As Launch follows it, under the names its policy writes.
    const own = structured(
      await call("get_guardrails_policy", { environment, composed: true }),
    );
    expect(own).toMatchObject({ revision: 1, content: OWN });
    const effective = (own.effective as { content: string }).content;
    expect(effective).toContain(
      'name = "payments_api__refund_payment"\n\n[policy.tool.requires]\nattention = [ "blocked" ]',
    );
    expect(effective).not.toContain(launch.id);

    // A stale read, and a change that changes nothing, save nothing.
    for (const tool of [
      "preview_guardrails_policy_change",
      "update_guardrails_policy",
    ])
      expect(
        errorText(
          await call(tool, { environment, content: ROOT, expectedRevision: 0 }),
        ),
      ).toContain("The policy changed. Read it again");
    expect(
      errorText(
        await call("update_guardrails_policy", {
          environment,
          content: OWN,
          expectedRevision: 1,
        }),
      ),
    ).toBe("Error: The proposed policy has no changes");

    // Edits may leave it empty: Launch then follows the policy alone.
    expect(
      modelText(
        await call("update_guardrails_policy", {
          environment,
          edits: [{ oldText: OWN, newText: "" }],
          expectedRevision: 1,
        }),
      ),
    ).toMatchObject({
      revision: 2,
      environment: { name: "Launch", hasOverrides: false },
      changed: { added: 0, removed: 4 },
    });
    expect(
      (await openappaBatteriesService.getEffectivePolicy(organizationId))
        .content,
    ).not.toContain("blocked");
  });

  test("takes the caller's access to the environment besides the Guardrails permission: without it the environment is not listed or found, with read access it is read, and with access that deploys MCP servers there it is changed", async ({
    makeUser,
    makeMember,
    makeCustomRole,
  }) => {
    const launch = await createRestrictedEnvironment({
      organizationId,
      data: { name: "Launch" },
    });
    const author = await makeUser();
    const role = await makeCustomRole(organizationId, {
      permission: { guardrailsPolicy: ["read", "update"] },
    });
    await makeMember(author.id, organizationId, { role: role.role });
    const call = as(author.id);
    const environment = launch.id;
    const change = { environment, content: OWN, expectedRevision: 0 };
    const listed = async () =>
      (
        structured(await call("get_guardrails_policy")).environments as {
          name: string;
          canUpdate: boolean;
        }[]
      ).map(({ name, canUpdate }) => [name, canUpdate]);

    expect(await listed()).toEqual([["Default", true]]);
    for (const [tool, args] of [
      ["get_guardrails_policy", { environment }],
      ["validate_guardrails_policy", { environment, content: OWN }],
      ["preview_guardrails_policy_change", change],
      ["update_guardrails_policy", change],
    ] as const)
      expect(errorText(await call(tool, args))).toBe(
        "Error: Environment not found",
      );

    const policy = await ResourcePermissionPolicyModel.find({
      organizationId,
      resource: "environment",
      scope: launch.id,
    });
    await ResourcePermissionPolicyModel.replace({
      organizationId,
      resource: "environment",
      scope: launch.id,
      revision: policy?.revision ?? 0,
      grants: [
        ...(policy?.grants ?? []),
        { subject: { type: "user", id: author.id }, actions: ["read"] },
      ],
    });
    expect(await listed()).toEqual([
      ["Default", true],
      ["Launch", false],
    ]);
    expect(
      structured(await call("get_guardrails_policy", { environment })),
    ).toMatchObject({ content: "", environment: { canUpdate: false } });
    for (const tool of [
      "preview_guardrails_policy_change",
      "update_guardrails_policy",
    ])
      expect(errorText(await call(tool, change))).toBe(
        "Error: You can read the Guardrails policy of Launch, and not change it. Changing it takes access that lets you deploy MCP servers there.",
      );

    await grantEnvironmentDeployKinds({
      organizationId,
      environmentId: launch.id,
      userId: author.id,
      kinds: ["mcpRegistry"],
    });
    expect(
      modelText(await call("update_guardrails_policy", change)),
    ).toMatchObject({ revision: 1, environment: { name: "Launch" } });
  });

  test("the composed policy read without an environment holds another environment's own rules only for a caller who may read that environment's policy", async ({
    makeUser,
    makeMember,
    makeCustomRole,
  }) => {
    const launch = await createRestrictedEnvironment({
      organizationId,
      data: { name: "Launch" },
    });
    await makeServer({
      organizationId,
      name: "payments_api",
      environmentId: launch.id,
      tools: ["get_invoice", "refund_payment"],
    });
    await guardrailsPolicyService.update({
      organizationId,
      userId: adminId,
      content: ROOT,
      expectedRevision: 0,
    });
    await guardrailsPolicyService.updateLevel({
      organizationId,
      userId: adminId,
      environment: launch.id,
      content: OWN,
      expectedRevision: 0,
    });
    await openappaBatteriesService.recompileOrganizations([organizationId]);
    const reader = await makeUser();
    const role = await makeCustomRole(organizationId, {
      permission: { guardrailsPolicy: ["read"] },
    });
    await makeMember(reader.id, organizationId, { role: role.role });
    const composed = async (userId: string) =>
      (
        structured(
          await as(userId)("get_guardrails_policy", { composed: true }),
        ).effective as { content: string }
      ).content;

    // Launch's rules are composed under its servers' names there.
    expect(await composed(adminId)).toContain(
      `payments_api.${launch.id}__refund_payment`,
    );
    // Without access to Launch, the policy as the built-in environment
    // follows it.
    const scoped = await composed(reader.id);
    expect(scoped).not.toContain(launch.id);
    expect(scoped).not.toContain("blocked");
    expect(scoped).toContain('name = "payments_api__get_invoice"');

    const policy = await ResourcePermissionPolicyModel.find({
      organizationId,
      resource: "environment",
      scope: launch.id,
    });
    await ResourcePermissionPolicyModel.replace({
      organizationId,
      resource: "environment",
      scope: launch.id,
      revision: policy?.revision ?? 0,
      grants: [
        ...(policy?.grants ?? []),
        { subject: { type: "user", id: reader.id }, actions: ["read"] },
      ],
    });
    expect(await composed(reader.id)).toContain(
      `payments_api.${launch.id}__refund_payment`,
    );
  });

  test("the built-in environment has no policy of its own: naming it is refused with where its policy is, and nothing is saved", async () => {
    await guardrailsPolicyService.update({
      organizationId,
      userId: adminId,
      content: ROOT,
      expectedRevision: 0,
    });
    const call = as(adminId);
    const refusal =
      "Error: Default is the built-in environment: its policy is the policy itself, which every other environment follows. Read and change it without naming an environment.";
    const change = {
      environment: "default",
      content: OWN,
      expectedRevision: 0,
    };
    for (const [tool, args] of [
      ["get_guardrails_policy", { environment: "default" }],
      ["get_guardrails_policy", { environment: "default", composed: true }],
      ["validate_guardrails_policy", { environment: "default", content: OWN }],
      ["preview_guardrails_policy_change", change],
      ["update_guardrails_policy", change],
    ] as const)
      expect(errorText(await call(tool, args)), tool).toBe(refusal);
    expect(
      await GuardrailsEnvironmentPolicyModel.findLatest({
        organizationId,
        environmentRef: "default",
      }),
    ).toBeNull();
    // Without `environment`, the same tools read and change its policy.
    expect(structured(await call("get_guardrails_policy"))).toMatchObject({
      revision: 1,
      content: ROOT,
    });
    expect(
      modelText(
        await call("update_guardrails_policy", {
          content: `${ROOT}\n# reviewed\n`,
          expectedRevision: 1,
        }),
      ),
    ).toMatchObject({ revision: 2 });
  });
});

// ===

/** An MCP server every member may read, in one environment, with these tools. */
async function makeServer(params: {
  organizationId: string;
  name: string;
  environmentId: string | null;
  tools: string[];
}) {
  const catalog = await InternalMcpCatalogModel.create(
    {
      name: params.name,
      serverType: "remote",
      serverUrl: "https://server.example.com/mcp",
      scope: "org",
      environmentId: params.environmentId,
    },
    { organizationId: params.organizationId },
  );
  for (const tool of params.tools)
    await ToolModel.createToolIfNotExists({
      name: `${params.name}__${tool}`,
      description: "tool",
      parameters: {},
      catalogId: catalog.id,
    });
  return catalog;
}

function structured(result: CallToolResult): Record<string, unknown> {
  expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
  return result.structuredContent as Record<string, unknown>;
}

/** What the chat model reads: the text block, not structuredContent. */
function modelText(
  result: CallToolResult,
): Record<string, unknown> & { diff: string; instruction: string } {
  expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
  const [block] = result.content;
  if (block?.type !== "text") throw new Error("Expected a text block");
  return JSON.parse(block.text);
}

function errorText(result: CallToolResult): string {
  expect(result.isError).toBe(true);
  const [block] = result.content;
  return block?.type === "text" ? block.text : "";
}
