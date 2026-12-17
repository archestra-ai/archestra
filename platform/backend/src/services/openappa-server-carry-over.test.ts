/**
 * An MCP server's Guardrails follow it between the policy and the named
 * environments' own policies, with no Git sync: through the registry's routes, as whoever clones, renames,
 * moves or deletes the server, and through to what the production engine
 * decides over the composition that is in force afterwards.
 */
import config from "@/config";
import { createFastifyInstance } from "@/fastify-instance";
import EnvironmentModel from "@/models/environment";
import InternalMcpCatalogModel from "@/models/internal-mcp-catalog";
import ToolModel from "@/models/tool";
import { openappaBatteriesService } from "@/openappa/batteries";
import internalMcpCatalogRoutes from "@/routes/internal-mcp-catalog";
import {
  deleteEnvironmentAndReassign,
  getEnvironment,
} from "@/services/environments/environment-api";
import { guardrailsPolicyService } from "@/services/guardrails-policy";
import { afterEach, describe, expect, test, vi } from "@/test";
import {
  getServerRulesCarryOver,
  previewServerGuardrailsMove,
} from "./openappa-server-carry-over";

/** The root every test starts from: any payments_api may read an invoice. */
const ROOT = `[policy]
version = 2

# Reading an invoice changes nothing.
[[policy.tool]]
name = "payments_api__get_invoice"
delta = {}
`;

/** What Explore's own policy holds for its payments_api. */
const EXPLORE = `[[policy.annotator]]
name = "payments_api.refund-check"
builtin = "archestra"

# In Explore, refunds are checked first.
[[policy.tool]]
name = "payments_api__refund_payment"
annotator = "payments_api.refund-check"

# Exports are fine in Explore.
[[policy.tool]]
name = "payments_api__export_ledger"
delta = {}

[policy.deployment]
confined_results = ["payments_api__export_ledger"]
`;

/** When every request in these tests is made, as its audit record says. */
const AT = new Date("2026-11-23T21:40:21.734Z");

describe("without Git sync, an MCP server's Guardrails follow it in the policy of its environment", () => {
  const openappa = { ...config.openappa };
  afterEach(() => {
    config.openappa = { ...openappa };
    vi.restoreAllMocks();
  });

  test("a clone in the built-in environment gets the policy's rules for its source under its own name, and a rename writes them under the new name, both in the policy itself and for a member with no Guardrails permission; the old name is free again; a server of the old name in another environment keeps the rules; a name the policy holds or another server carries is refused before anything changes; a server with no rules carries nothing", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeCustomRole,
    makeTeam,
    makeTeamMember,
  }) => {
    config.openappa.enabled = true;
    const org = await makeOrganization();
    const admin = await makeUser({ email: "admin@example.com" });
    await makeMember(admin.id, org.id, { role: "admin" });
    // Adds and edits MCP servers; may not touch the Guardrails policy.
    const owner = await makeCustomRole(org.id, {
      permission: { mcpRegistry: ["read", "create", "update"] },
    });
    const pat = await makeUser({ name: "Pat", email: "pat@example.com" });
    await makeMember(pat.id, org.id, { role: owner.role });
    const payments = await makeTeam(org.id, admin.id, { name: "Payments" });
    await makeTeamMember(payments.id, pat.id);
    const team = { organizationId: org.id, teamId: payments.id };
    const source = await makeTeamServer({
      ...team,
      name: "payments_api",
      environmentId: null,
    });
    const helpdesk = await makeTeamServer({
      ...team,
      name: "helpdesk",
      environmentId: null,
      tool: "read_ticket",
    });
    // The policy also has a rule for a name no server carries yet.
    const written = `${ROOT}
[[policy.tool]]
name = "payments_legacy__get_invoice"
delta = {}
`;
    await guardrailsPolicyService.update({
      organizationId: org.id,
      userId: admin.id,
      content: written,
      expectedRevision: 0,
    });
    await openappaBatteriesService.recompileOrganizations([org.id]);
    const policy = () => guardrailsPolicyService.get(org.id);
    const level = (environment: string) =>
      guardrailsPolicyService.getLevel({
        organizationId: org.id,
        environment,
      });
    const decided = decisions(org.id);

    // The clone form says so before the clone is made.
    expect(
      await getServerRulesCarryOver({
        organizationId: org.id,
        userId: pat.id,
        catalogId: source.id,
      }),
    ).toEqual({ carried: true, delivery: "policy" });
    expect(
      await getServerRulesCarryOver({
        organizationId: org.id,
        userId: pat.id,
        catalogId: helpdesk.id,
      }),
    ).toEqual({ carried: false, delivery: "policy" });

    const app = await registryAs(pat, org.id);
    try {
      const cloned = await app.inject({
        method: "POST",
        url: "/api/internal_mcp_catalog",
        payload: {
          name: "payments_launch",
          serverType: "remote",
          serverUrl: "https://server.example.com/mcp",
          clonedFrom: source.id,
        },
      });
      expect(cloned.statusCode).toBe(200);
      expect(cloned.json().guardrailsRules).toEqual({ state: "applied" });
      // The built-in environment's policy is the policy itself: the copy is
      // written in it, after what it held, in a revision in the cloner's
      // name, and the built-in environment has no text of its own.
      const copy = (name: string) => `
# Reading an invoice changes nothing.
[[policy.tool]]
name = "${name}__get_invoice"
delta = {}
`;
      const withClone = `${written}${copy("payments_launch")}`;
      expect(await policy()).toMatchObject({
        content: withClone,
        updatedBy: pat.id,
      });
      expect((await level("default")).content).toBe("");
      // In force at once, under the servers' plain names.
      expect(
        await decided({
          payments_launch__get_invoice: "allow",
          payments_api__get_invoice: "allow",
        }),
      ).toEqual([]);

      const renamed = await app.inject({
        method: "PUT",
        url: `/api/internal_mcp_catalog/${cloned.json().id}`,
        payload: { name: "payments_ops" },
      });
      expect(renamed.statusCode).toBe(200);
      expect(renamed.json()).toMatchObject({
        name: "payments_ops",
        guardrailsRules: { state: "applied" },
      });
      // Its rules are written under its new name: an alias line in the
      // policy every environment follows would rename it for each of them.
      const withRename = `${written}${copy("payments_ops")}`;
      expect(await policy()).toMatchObject({
        content: withRename,
        updatedBy: pat.id,
      });
      expect(await decided({ payments_ops__get_invoice: "allow" })).toEqual([]);

      // The rules went with the server, so its old name is free again.
      const oldName = await app.inject({
        method: "POST",
        url: "/api/internal_mcp_catalog",
        payload: {
          name: "payments_launch",
          serverType: "remote",
          serverUrl: "https://server.example.com/mcp",
        },
      });
      expect(oldName.statusCode).toBe(200);
      expect((await policy()).content).toBe(withRename);

      // A server of the same name in another environment follows the rules
      // under the old name: they stay, and the renamed one gets the same.
      const launch = await EnvironmentModel.create({
        organizationId: org.id,
        name: "Launch",
      });
      await makeTeamServer({
        ...team,
        name: "payments_api",
        environmentId: launch.id,
      });
      const shared = await app.inject({
        method: "PUT",
        url: `/api/internal_mcp_catalog/${source.id}`,
        payload: { name: "payments_core" },
      });
      expect(shared.json().guardrailsRules).toEqual({ state: "applied" });
      const withBoth = withRename.replace(
        ROOT,
        `${ROOT}
[[policy.tool]]
name = "payments_core__get_invoice"
delta = {}
`,
      );
      expect((await policy()).content).toBe(withBoth);
      expect((await level(launch.id)).content).toBe("");
      expect(
        await decided({
          payments_core__get_invoice: "allow",
          [`payments_api.${launch.id}__get_invoice`]: "allow",
        }),
      ).toEqual([]);

      // A name the policy has rules for, or another server carries in any
      // environment, is refused before anything changes, on the Name field.
      const catalogs = async () =>
        (
          await InternalMcpCatalogModel.findIdsVisibleToOrganization(org.id)
        ).sort();
      const before = await catalogs();
      const heldName = await app.inject({
        method: "PUT",
        url: `/api/internal_mcp_catalog/${cloned.json().id}`,
        payload: { name: "payments_legacy" },
      });
      expect(heldName.statusCode).toBe(409);
      expect(heldName.json().error).toMatchObject({
        message:
          "Guardrails policy rules exist for server name payments_legacy and would collide. Choose another name.",
        internal_code: "catalog_name_conflict",
      });
      const heldClone = await app.inject({
        method: "POST",
        url: "/api/internal_mcp_catalog",
        payload: {
          name: "payments_legacy",
          serverType: "remote",
          serverUrl: "https://server.example.com/mcp",
          clonedFrom: cloned.json().id,
          environmentId: null,
        },
      });
      expect(heldClone.statusCode).toBe(409);
      expect(heldClone.json().error).toMatchObject({
        message:
          "Guardrails policy rules exist for server name payments_legacy and would collide. Choose another name.",
        internal_code: "catalog_name_conflict",
      });
      // Written in the policy, the rules would rule Launch's server too.
      const carried = await app.inject({
        method: "PUT",
        url: `/api/internal_mcp_catalog/${cloned.json().id}`,
        payload: { name: "payments_api" },
      });
      expect(carried.statusCode).toBe(409);
      expect(carried.json().error).toMatchObject({
        message:
          "Another MCP server's tools already start with payments_api__, so payments_ops's Guardrails rules would apply to them too under the name payments_api. Choose another name.",
        internal_code: "catalog_name_conflict",
      });
      expect(
        await InternalMcpCatalogModel.findById(cloned.json().id, {
          expandSecrets: false,
        }),
      ).toMatchObject({ name: "payments_ops" });
      expect(await catalogs()).toEqual(before);
      expect((await policy()).content).toBe(withBoth);

      // A server with no Guardrails of its own carries nothing.
      const plain = await app.inject({
        method: "POST",
        url: "/api/internal_mcp_catalog",
        payload: {
          name: "helpdesk_copy",
          serverType: "remote",
          serverUrl: "https://server.example.com/mcp",
          clonedFrom: helpdesk.id,
          environmentId: null,
        },
      });
      expect(plain.statusCode).toBe(200);
      expect(plain.json().guardrailsRules).toBeUndefined();
      expect((await policy()).content).toBe(withBoth);
    } finally {
      await app.close();
    }
  });

  test("a rename is checked under the tool prefix it gives the server, which is cut where the new name's slug leaves a tool no room: rules the policy holds for the cut prefix refuse it before anything changes", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeTeam,
    makeTeamMember,
  }) => {
    config.openappa.enabled = true;
    const org = await makeOrganization();
    const admin = await makeUser({ email: "admin@example.com" });
    await makeMember(admin.id, org.id, { role: "admin" });
    const team = await makeTeam(org.id, admin.id, { name: "Docs" });
    await makeTeamMember(team.id, admin.id);
    const docs = await makeTeamServer({
      organizationId: org.id,
      teamId: team.id,
      name: "docs",
      environmentId: null,
      tool: "validate-description-review",
    });
    // 45 characters: with this tool, its slug is cut to
    // acme_planning_board_description, which the policy already rules.
    const longName = "Acme Planning Board Description Review Server";
    const written = `${ROOT}
[[policy.tool]]
name = "docs__validate-description-review"
delta = {}

[[policy.tool]]
name = "acme_planning_board_description__validate-description-review"
delta = {}
`;
    await guardrailsPolicyService.update({
      organizationId: org.id,
      userId: admin.id,
      content: written,
      expectedRevision: 0,
    });

    const app = await registryAs(admin, org.id);
    try {
      const renamed = await app.inject({
        method: "PUT",
        url: `/api/internal_mcp_catalog/${docs.id}`,
        payload: { name: longName },
      });
      expect(renamed.statusCode).toBe(409);
      expect(renamed.json().error).toMatchObject({
        message: `Guardrails policy rules exist for server name ${longName} and would collide. Choose another name.`,
        internal_code: "catalog_name_conflict",
      });
      expect(
        await InternalMcpCatalogModel.findById(docs.id, {
          expandSecrets: false,
        }),
      ).toMatchObject({ name: "docs", toolPrefix: null });
      expect((await guardrailsPolicyService.get(org.id)).content).toBe(written);
    } finally {
      await app.close();
    }
  });

  test("before a rename is made, its preview shows the policy text the rename writes, and the rename then writes exactly that; a new name with the same tool prefix, or a server with no rules, writes nothing; a name the policy holds is refused on the Name field; a rename whose rules follow it is not moved in the same save", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeTeam,
  }) => {
    config.openappa.enabled = true;
    const org = await makeOrganization();
    const admin = await makeUser({ email: "ada@example.com" });
    await makeMember(admin.id, org.id, { role: "admin" });
    const payments = await makeTeam(org.id, admin.id, { name: "Payments" });
    const team = { organizationId: org.id, teamId: payments.id };
    const launch = await EnvironmentModel.create({
      organizationId: org.id,
      name: "Launch",
    });
    const server = await makeTeamServer({
      ...team,
      name: "payments_api",
      environmentId: null,
    });
    const plain = await makeTeamServer({
      ...team,
      name: "crm",
      environmentId: null,
      tool: "find_contact",
    });
    const written = `${ROOT}
[[policy.tool]]
name = "payments_legacy__get_invoice"
delta = {}
`;
    await guardrailsPolicyService.update({
      organizationId: org.id,
      userId: admin.id,
      content: written,
      expectedRevision: 0,
    });
    const preview = (
      catalogId: string,
      name: string,
      environmentId: string | null = null,
    ) =>
      previewServerGuardrailsMove({
        organizationId: org.id,
        userId: admin.id,
        catalogId,
        environmentId,
        name,
      });

    const shown = await preview(server.id, "payments_ops");
    expect(shown).toMatchObject({
      from: "Default",
      to: "Default",
      delivery: "policy",
      outcome: "moves",
    });
    expect(
      shown.documents?.map(({ before, after, diff, ...rest }) => rest),
    ).toEqual([
      {
        path: "Policy of Default",
        change: "changed",
        kind: "policy",
        environment: "Default",
      },
    ]);
    const [document] = shown.documents ?? [];
    expect(document.before).toBe(written);
    expect(document.diff).toContain('+name = "payments_ops__get_invoice"');

    // Nothing to write: no preview stands between the form and the save.
    expect(await preview(server.id, "Payments API")).toMatchObject({
      outcome: "none",
    });
    expect(await preview(plain.id, "crm_ops")).toMatchObject({
      outcome: "none",
    });
    // The name the save would refuse, on the Name field.
    expect(await preview(server.id, "payments_legacy")).toEqual({
      from: "Default",
      to: "Default",
      delivery: "policy",
      outcome: "refused",
      reason:
        "Guardrails policy rules exist for server name payments_legacy and would collide. Choose another name.",
      nameConflict: true,
    });
    // Renamed and moved at once, the move would plan under the old name.
    expect(await preview(server.id, "payments_ops", launch.id)).toEqual({
      from: "Default",
      to: "Launch",
      delivery: "policy",
      outcome: "refused",
      reason:
        "Its Guardrails rules follow one change at a time. Save the new name first, then move payments_ops to Launch.",
    });
    // A server with no rules is moved and renamed as one.
    expect(await preview(plain.id, "crm_ops", launch.id)).toMatchObject({
      outcome: "none",
    });
    expect((await guardrailsPolicyService.get(org.id)).content).toBe(written);

    const app = await registryAs(admin, org.id);
    try {
      // The save refuses what the preview refuses, before anything changes:
      // the name, the environment and the policy stay as they were.
      const both = await app.inject({
        method: "PUT",
        url: `/api/internal_mcp_catalog/${server.id}`,
        payload: { name: "payments_ops", environmentId: launch.id },
      });
      expect(both.statusCode, both.body).toBe(409);
      expect(both.json().error.message).toBe(
        "Its Guardrails rules follow one change at a time. Save the new name first, then move payments_ops to Launch.",
      );
      expect(
        await InternalMcpCatalogModel.findById(server.id, {
          expandSecrets: false,
        }),
      ).toMatchObject({ name: "payments_api", environmentId: null });
      expect((await guardrailsPolicyService.get(org.id)).content).toBe(written);

      const renamed = await app.inject({
        method: "PUT",
        url: `/api/internal_mcp_catalog/${server.id}`,
        payload: { name: "payments_ops" },
      });
      expect(renamed.statusCode).toBe(200);
      expect((await guardrailsPolicyService.get(org.id)).content).toBe(
        document.after,
      );
    } finally {
      await app.close();
    }
  });

  test("before a clone is made, its preview shows the policy text the clone writes, and the clone then writes exactly that; a server with no rules writes nothing; a name the policy holds is refused on the Name field", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeTeam,
  }) => {
    config.openappa.enabled = true;
    const org = await makeOrganization();
    const admin = await makeUser({ email: "ada@example.com" });
    await makeMember(admin.id, org.id, { role: "admin" });
    const payments = await makeTeam(org.id, admin.id, { name: "Payments" });
    const team = { organizationId: org.id, teamId: payments.id };
    const server = await makeTeamServer({
      ...team,
      name: "payments_api",
      environmentId: null,
    });
    const plain = await makeTeamServer({
      ...team,
      name: "crm",
      environmentId: null,
      tool: "find_contact",
    });
    const written = `${ROOT}
[[policy.tool]]
name = "payments_legacy__get_invoice"
delta = {}
`;
    await guardrailsPolicyService.update({
      organizationId: org.id,
      userId: admin.id,
      content: written,
      expectedRevision: 0,
    });
    const preview = (catalogId: string, name: string) =>
      previewServerGuardrailsMove({
        organizationId: org.id,
        userId: admin.id,
        catalogId,
        environmentId: null,
        name,
        clone: true,
      });

    const shown = await preview(server.id, "payments_ops");
    expect(shown).toMatchObject({
      from: "Default",
      to: "Default",
      delivery: "policy",
      outcome: "moves",
    });
    expect(
      shown.documents?.map(({ before, after, diff, ...rest }) => rest),
    ).toEqual([
      {
        path: "Policy of Default",
        change: "changed",
        kind: "policy",
        environment: "Default",
      },
    ]);
    const [document] = shown.documents ?? [];
    expect(document.before).toBe(written);
    expect(document.diff).toContain('+name = "payments_ops__get_invoice"');
    // Nothing to write: no preview stands between the form and the clone.
    expect(await preview(plain.id, "crm_ops")).toMatchObject({
      outcome: "none",
    });
    // The name the clone would be refused, on the Name field.
    expect(await preview(server.id, "payments_legacy")).toEqual({
      from: "Default",
      to: "Default",
      delivery: "policy",
      outcome: "refused",
      reason:
        "Guardrails policy rules exist for server name payments_legacy and would collide. Choose another name.",
      nameConflict: true,
    });
    expect((await guardrailsPolicyService.get(org.id)).content).toBe(written);

    const app = await registryAs(admin, org.id);
    try {
      const cloned = await app.inject({
        method: "POST",
        url: "/api/internal_mcp_catalog",
        payload: {
          name: "payments_ops",
          serverType: "remote",
          serverUrl: "https://server.example.com/mcp",
          environmentId: null,
          clonedFrom: server.id,
        },
      });
      expect(cloned.statusCode).toBe(200);
      expect((await guardrailsPolicyService.get(org.id)).content).toBe(
        document.after,
      );
    } finally {
      await app.close();
    }
  });

  test("a clone into another environment takes what its source's environment's policy holds for it, its annotator and confined results with the rules, and shares the root's rules by its name; under another name it gets a copy of the root's too; an environment whose policy already has rules for the name refuses the clone", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeTeam,
  }) => {
    config.openappa.enabled = true;
    const org = await makeOrganization();
    const admin = await makeUser({
      name: "Ada Admin",
      email: "ada@example.com",
    });
    await makeMember(admin.id, org.id, { role: "admin" });
    const payments = await makeTeam(org.id, admin.id, { name: "Payments" });
    const team = { organizationId: org.id, teamId: payments.id };
    const [explore, launch, stage] = await Promise.all(
      ["Explore", "Launch", "Stage"].map((name) =>
        EnvironmentModel.create({ organizationId: org.id, name }),
      ),
    );
    const source = await makeTeamServer({
      ...team,
      name: "payments_api",
      environmentId: explore.id,
    });
    await guardrailsPolicyService.update({
      organizationId: org.id,
      userId: admin.id,
      content: ROOT,
      expectedRevision: 0,
    });
    const save = (environment: string, content: string) =>
      guardrailsPolicyService.updateLevel({
        organizationId: org.id,
        userId: admin.id,
        environment,
        content,
        expectedRevision: 0,
      });
    await save(explore.id, EXPLORE);
    // Stage's policy was written ahead of its server.
    const staged = `[[policy.tool]]
name = "payments_api__export_ledger"
requires = { attention = ["blocked"] }
`;
    await save(stage.id, staged);
    await openappaBatteriesService.recompileOrganizations([org.id]);
    const level = async (environment: string) =>
      (
        await guardrailsPolicyService.getLevel({
          organizationId: org.id,
          environment,
        })
      ).content;
    const decided = decisions(org.id);

    const app = await registryAs(admin, org.id);
    try {
      const cloned = await app.inject({
        method: "POST",
        url: "/api/internal_mcp_catalog",
        payload: {
          name: "payments_api",
          serverType: "remote",
          serverUrl: "https://server.example.com/mcp",
          clonedFrom: source.id,
          environmentId: launch.id,
        },
      });
      expect(cloned.statusCode).toBe(200);
      expect(cloned.json().guardrailsRules).toEqual({ state: "applied" });
      // Launch's policy holds for it what Explore's holds for its source.
      expect(await level(launch.id)).toBe(EXPLORE);
      expect(await level(explore.id)).toBe(EXPLORE);
      expect((await guardrailsPolicyService.get(org.id)).content).toBe(ROOT);
      expect(
        await decided({
          [`payments_api.${launch.id}__export_ledger`]: "allow",
          // The root's rule reaches the clone by its name.
          [`payments_api.${launch.id}__get_invoice`]: "allow",
          [`payments_api.${explore.id}__export_ledger`]: "allow",
        }),
      ).toEqual([]);

      // Under another name, the root's rule would not reach the clone: it
      // gets a copy of its own, after the rules its environment's policy holds.
      const other = await app.inject({
        method: "POST",
        url: "/api/internal_mcp_catalog",
        payload: {
          name: "payments_eu",
          serverType: "remote",
          serverUrl: "https://server.example.com/mcp",
          clonedFrom: source.id,
          environmentId: launch.id,
        },
      });
      expect(other.json().guardrailsRules).toEqual({ state: "applied" });
      expect(await level(launch.id)).toBe(`[[policy.annotator]]
name = "payments_api.refund-check"
builtin = "archestra"

# In Explore, refunds are checked first.
[[policy.tool]]
name = "payments_api__refund_payment"
annotator = "payments_api.refund-check"

# Exports are fine in Explore.
[[policy.tool]]
name = "payments_api__export_ledger"
delta = {}

[policy.deployment]
confined_results = ["payments_api__export_ledger", "payments_eu__export_ledger"]

[[policy.annotator]]
name = "payments_eu.refund-check"
builtin = "archestra"

# In Explore, refunds are checked first.
[[policy.tool]]
name = "payments_eu__refund_payment"
annotator = "payments_eu.refund-check"

# Exports are fine in Explore.
[[policy.tool]]
name = "payments_eu__export_ledger"
delta = {}

# Reading an invoice changes nothing.
[[policy.tool]]
name = "payments_eu__get_invoice"
delta = {}
`);
      expect(
        await decided({
          [`payments_eu.${launch.id}__export_ledger`]: "allow",
          [`payments_eu.${launch.id}__get_invoice`]: "allow",
        }),
      ).toEqual([]);

      // Stage's policy has rules for the name already: the clone's would mix
      // with them, so it is refused, and nothing changes.
      const held = await app.inject({
        method: "POST",
        url: "/api/internal_mcp_catalog",
        payload: {
          name: "payments_api",
          serverType: "remote",
          serverUrl: "https://server.example.com/mcp",
          clonedFrom: source.id,
          environmentId: stage.id,
        },
      });
      expect(held.statusCode).toBe(409);
      expect(held.json().error).toMatchObject({
        message:
          "Guardrails policy rules exist for server name payments_api and would collide. Choose another name.",
        internal_code: "catalog_name_conflict",
      });
      expect(await level(stage.id)).toBe(staged);
    } finally {
      await app.close();
    }
  });

  test("a server moved to another environment takes its rules to that environment's policy and out of the one it left; a destination whose policy already has rules for its name asks which rules stand before it moves, and says so for an environment being emptied; a deleted environment's servers take theirs to the built-in one, into the policy itself, unless the policy has rules for the name or another server of the name would follow them", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeTeam,
  }) => {
    config.openappa.enabled = true;
    const org = await makeOrganization();
    const admin = await makeUser({
      name: "Ada Admin",
      email: "ada@example.com",
    });
    await makeMember(admin.id, org.id, { role: "admin" });
    const payments = await makeTeam(org.id, admin.id, { name: "Payments" });
    const team = { organizationId: org.id, teamId: payments.id };
    const [explore, launch, stage] = await Promise.all(
      ["Explore", "Launch", "Stage"].map((name) =>
        EnvironmentModel.create({ organizationId: org.id, name }),
      ),
    );
    const server = await makeTeamServer({
      ...team,
      name: "payments_api",
      environmentId: explore.id,
    });
    await makeTeamServer({
      ...team,
      name: "helpdesk",
      environmentId: explore.id,
      tool: "read_ticket",
    });
    await guardrailsPolicyService.update({
      organizationId: org.id,
      userId: admin.id,
      content: ROOT,
      expectedRevision: 0,
    });
    const save = async (environment: string, content: string) => {
      const latest = await guardrailsPolicyService.getLevel({
        organizationId: org.id,
        environment,
      });
      await guardrailsPolicyService.updateLevel({
        organizationId: org.id,
        userId: admin.id,
        environment,
        content,
        expectedRevision: latest.revision,
      });
    };
    const helpdeskRule = `# Tickets are read as they are.
[[policy.tool]]
name = "helpdesk__read_ticket"
delta = {}
`;
    await save(explore.id, `${EXPLORE}\n${helpdeskRule}`);
    const staged = `[[policy.tool]]
name = "payments_api__export_ledger"
requires = { attention = ["blocked"] }
`;
    await save(stage.id, staged);
    await openappaBatteriesService.recompileOrganizations([org.id]);
    const level = async (environment: string) =>
      (
        await guardrailsPolicyService.getLevel({
          organizationId: org.id,
          environment,
        })
      ).content;
    const decided = decisions(org.id);

    const app = await registryAs(admin, org.id);
    try {
      // Stage's policy has rules for the name: nothing moves.
      const refused = await app.inject({
        method: "PUT",
        url: `/api/internal_mcp_catalog/${server.id}`,
        payload: { environmentId: stage.id },
      });
      expect(refused.statusCode).toBe(409);
      expect(refused.json().error).toMatchObject({
        message:
          "Stage environment policy already defines guardrails for payments_api",
        internal_code: "guardrails_move_choice",
      });
      expect(
        await InternalMcpCatalogModel.findById(server.id, {
          expandSecrets: false,
        }),
      ).toMatchObject({ environmentId: explore.id });
      expect(await level(explore.id)).toBe(`${EXPLORE}\n${helpdeskRule}`);
      // The dialog that empties an environment says the same of each server.
      const emptied = await getEnvironment({
        id: explore.id,
        organizationId: org.id,
        userId: admin.id,
        targetEnvironmentId: stage.id,
      });
      expect(
        emptied.dependents.map(({ name, blockedCode, blockedReason }) => ({
          name,
          blockedCode,
          blockedReason,
        })),
      ).toEqual(
        expect.arrayContaining([
          {
            name: "payments_api",
            blockedCode: "guardrails",
            blockedReason:
              "Stage environment policy already defines guardrails for payments_api. Move payments_api there on its own first, to choose which rules it follows.",
          },
          { name: "helpdesk", blockedCode: null, blockedReason: null },
        ]),
      );

      const moved = await app.inject({
        method: "PUT",
        url: `/api/internal_mcp_catalog/${server.id}`,
        payload: { environmentId: launch.id },
      });
      expect(moved.statusCode).toBe(200);
      expect(moved.json()).toMatchObject({
        environmentId: launch.id,
        guardrailsRules: { state: "applied" },
      });
      // Its rules, its annotator and its confined results are Launch's now;
      // Explore keeps what it holds for the helpdesk.
      expect(await level(launch.id)).toBe(EXPLORE);
      expect(await level(explore.id)).toBe(helpdeskRule);
      expect(
        await decided({
          [`payments_api.${launch.id}__export_ledger`]: "allow",
          [`payments_api.${launch.id}__get_invoice`]: "allow",
          [`helpdesk.${explore.id}__read_ticket`]: "allow",
        }),
      ).toEqual([]);

      // The built-in environment's policy is the policy itself, which has
      // rules for the name already: the server keeps its own where it is.
      const held = await app.inject({
        method: "PUT",
        url: `/api/internal_mcp_catalog/${server.id}`,
        payload: { environmentId: null },
      });
      expect(held.statusCode).toBe(409);
      expect(held.json().error).toMatchObject({
        message:
          "Default environment policy already defines guardrails for payments_api",
        internal_code: "guardrails_move_choice",
      });
      expect(await level(launch.id)).toBe(EXPLORE);

      // Written in the policy, the helpdesk's rules would rule a server of
      // its name in any environment: with one in Stage, they stay.
      const helpdesk = await InternalMcpCatalogModel.findByName("helpdesk");
      const twin = await makeTeamServer({
        ...team,
        name: "helpdesk",
        environmentId: stage.id,
        tool: "read_ticket",
      });
      const followed = await app.inject({
        method: "PUT",
        url: `/api/internal_mcp_catalog/${helpdesk?.id}`,
        payload: { environmentId: null },
      });
      expect(followed.statusCode).toBe(409);
      expect(followed.json().error.message).toBe(
        "helpdesk can't be moved to Default. Its Guardrails rules would go to the policy of Default, which every other environment follows, and another MCP server named helpdesk would follow them too. Move them in the policy first.",
      );
      expect(await level(explore.id)).toBe(helpdeskRule);
      await InternalMcpCatalogModel.delete(twin.id);

      // Explore is deleted and its server goes to the built-in environment:
      // its rules are written in the policy, after what it held.
      await deleteEnvironmentAndReassign({
        id: explore.id,
        organizationId: org.id,
        userId: admin.id,
        targetEnvironmentId: null,
        reportStatus: () => {},
      });
      expect(
        await InternalMcpCatalogModel.findById(helpdesk?.id ?? "", {
          expandSecrets: false,
        }),
      ).toMatchObject({ environmentId: null });
      expect((await guardrailsPolicyService.get(org.id)).content).toBe(
        `${ROOT}\n${helpdeskRule}`,
      );
      expect(await level("default")).toBe("");
      expect(
        await decided({
          helpdesk__read_ticket: "allow",
          [`payments_api.${launch.id}__export_ledger`]: "allow",
        }),
      ).toEqual([]);
    } finally {
      await app.close();
    }
  });

  test("a move stops before it takes the server's rules out of the policy it left when someone else changed the policy it had just copied them into: the rules stay where they were, from another environment's policy or from the policy itself", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeTeam,
  }) => {
    config.openappa.enabled = true;
    const org = await makeOrganization();
    const admin = await makeUser();
    await makeMember(admin.id, org.id, { role: "admin" });
    const payments = await makeTeam(org.id, admin.id, { name: "Payments" });
    const team = { organizationId: org.id, teamId: payments.id };
    const [explore, launch] = await Promise.all(
      ["Explore", "Launch"].map((name) =>
        EnvironmentModel.create({ organizationId: org.id, name }),
      ),
    );
    const named = await makeTeamServer({
      ...team,
      name: "payments_api",
      environmentId: explore.id,
    });
    const builtIn = await makeTeamServer({
      ...team,
      name: "ledger",
      environmentId: null,
      tool: "read_entry",
    });
    const ledgerRule = `# Reading an entry changes nothing.
[[policy.tool]]
name = "ledger__read_entry"
delta = {}
`;
    await guardrailsPolicyService.update({
      organizationId: org.id,
      userId: admin.id,
      content: `${ROOT}\n${ledgerRule}`,
      expectedRevision: 0,
    });
    await guardrailsPolicyService.updateLevel({
      organizationId: org.id,
      userId: admin.id,
      environment: explore.id,
      content: EXPLORE,
      expectedRevision: 0,
    });
    await openappaBatteriesService.recompileOrganizations([org.id]);
    const level = (environment: string) =>
      guardrailsPolicyService.getLevel({
        organizationId: org.id,
        environment,
      });
    /** Someone else empties Launch's policy, which holds the copy by then. */
    const emptied = async (copied: string) => {
      const held = await level(launch.id);
      expect(held.content).toContain(copied);
      await saveLevel({
        organizationId: org.id,
        userId: admin.id,
        environment: launch.id,
        content: "",
        expectedRevision: held.revision,
      });
    };
    const saveLevel = guardrailsPolicyService.saveLevel.bind(
      guardrailsPolicyService,
    );
    const update = guardrailsPolicyService.update.bind(guardrailsPolicyService);
    const stopped = (name: string) => ({
      state: "failed",
      reason: `The Guardrails policy changed while ${name}'s Guardrails rules were moved along. Move them in the policy.`,
    });

    const app = await registryAs(admin, org.id);
    try {
      // From Explore to Launch: the copy is saved, then Explore's is cleaned.
      const cleaned = vi
        .spyOn(guardrailsPolicyService, "saveLevel")
        .mockImplementation(async (params) => {
          if (params.environment === explore.id) {
            cleaned.mockRestore();
            await emptied('name = "payments_api__refund_payment"');
          }
          return saveLevel(params);
        });
      const moved = await app.inject({
        method: "PUT",
        url: `/api/internal_mcp_catalog/${named.id}`,
        payload: { environmentId: launch.id },
      });
      cleaned.mockRestore();
      expect(moved.statusCode).toBe(200);
      expect(moved.json()).toMatchObject({
        environmentId: launch.id,
        guardrailsRules: stopped("payments_api"),
      });
      expect((await level(explore.id)).content).toBe(EXPLORE);
      expect((await level(launch.id)).content).toBe("");

      // Out of the built-in environment: the copy is saved, then the policy
      // itself lets the rule go.
      const letGo = vi
        .spyOn(guardrailsPolicyService, "update")
        .mockImplementationOnce(async (params) => {
          await emptied('name = "ledger__read_entry"');
          return update(params);
        });
      const left = await app.inject({
        method: "PUT",
        url: `/api/internal_mcp_catalog/${builtIn.id}`,
        payload: { environmentId: launch.id },
      });
      letGo.mockRestore();
      expect(left.statusCode).toBe(200);
      expect(left.json()).toMatchObject({
        environmentId: launch.id,
        guardrailsRules: stopped("ledger"),
      });
      expect((await guardrailsPolicyService.get(org.id)).content).toBe(
        `${ROOT}\n${ledgerRule}`,
      );
      expect((await level(launch.id)).content).toBe("");
    } finally {
      await app.close();
    }
  });

  test("an environment is not deleted when a server's rules could not follow it to the environment its objects move to: the server goes back to its rules, the delete says why, and tried again it moves the server and its rules", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeTeam,
  }) => {
    config.openappa.enabled = true;
    const org = await makeOrganization();
    const admin = await makeUser({ email: "ada@example.com" });
    await makeMember(admin.id, org.id, { role: "admin" });
    const payments = await makeTeam(org.id, admin.id, { name: "Payments" });
    const [explore, launch] = await Promise.all(
      ["Explore", "Launch"].map((name) =>
        EnvironmentModel.create({ organizationId: org.id, name }),
      ),
    );
    const server = await makeTeamServer({
      organizationId: org.id,
      teamId: payments.id,
      name: "payments_api",
      environmentId: explore.id,
    });
    await guardrailsPolicyService.update({
      organizationId: org.id,
      userId: admin.id,
      content: ROOT,
      expectedRevision: 0,
    });
    const level = async (environment: string) =>
      guardrailsPolicyService.getLevel({
        organizationId: org.id,
        environment,
      });
    await guardrailsPolicyService.updateLevel({
      organizationId: org.id,
      userId: admin.id,
      environment: explore.id,
      content: EXPLORE,
      expectedRevision: (await level(explore.id)).revision,
    });
    await openappaBatteriesService.recompileOrganizations([org.id]);

    // The move was checked; writing Launch's policy then fails.
    vi.spyOn(guardrailsPolicyService, "saveLevel").mockRejectedValueOnce(
      new Error("database unavailable"),
    );
    await expect(
      deleteEnvironmentAndReassign({
        id: explore.id,
        organizationId: org.id,
        userId: admin.id,
        targetEnvironmentId: launch.id,
        reportStatus: () => {},
      }),
    ).rejects.toMatchObject({
      statusCode: 409,
      message:
        "payments_api's Guardrails rules stay in the policy of the environment it left: they could not be moved along. payments_api was moved back, and the environment was not deleted.",
    });
    expect(
      await EnvironmentModel.findByIdForOrganization(explore.id, org.id),
    ).toMatchObject({ name: "Explore" });
    expect(
      await InternalMcpCatalogModel.findById(server.id, {
        expandSecrets: false,
      }),
    ).toMatchObject({ environmentId: explore.id });
    expect((await level(explore.id)).content).toBe(EXPLORE);
    expect((await level(launch.id)).content).toBe("");

    // Tried again, the server and its rules move, then the environment goes.
    await deleteEnvironmentAndReassign({
      id: explore.id,
      organizationId: org.id,
      userId: admin.id,
      targetEnvironmentId: launch.id,
      reportStatus: () => {},
    });
    expect(
      await EnvironmentModel.findByIdForOrganization(explore.id, org.id),
    ).toBeNull();
    expect(
      await InternalMcpCatalogModel.findById(server.id, {
        expandSecrets: false,
      }),
    ).toMatchObject({ environmentId: launch.id });
    expect((await level(launch.id)).content).toContain(
      "payments_api__refund_payment",
    );
  });

  test("a move to an environment whose policy already has rules for the server's name goes ahead once its caller says which rules stand: the server's own over those for the same tools, in another environment's policy or in the policy itself, or the ones already there; a server that leaves the built-in environment takes the policy's rules for it along, which stay in the policy as well while a server of its name elsewhere follows them", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeTeam,
  }) => {
    config.openappa.enabled = true;
    const org = await makeOrganization();
    const admin = await makeUser({ email: "ada@example.com" });
    await makeMember(admin.id, org.id, { role: "admin" });
    const payments = await makeTeam(org.id, admin.id, { name: "Payments" });
    const team = { organizationId: org.id, teamId: payments.id };
    const [explore, launch, stage] = await Promise.all(
      ["Explore", "Launch", "Stage"].map((name) =>
        EnvironmentModel.create({ organizationId: org.id, name }),
      ),
    );
    const server = await makeTeamServer({
      ...team,
      name: "payments_api",
      environmentId: explore.id,
    });
    await guardrailsPolicyService.update({
      organizationId: org.id,
      userId: admin.id,
      content: ROOT,
      expectedRevision: 0,
    });
    const save = async (environment: string, content: string) => {
      const latest = await guardrailsPolicyService.getLevel({
        organizationId: org.id,
        environment,
      });
      await guardrailsPolicyService.updateLevel({
        organizationId: org.id,
        userId: admin.id,
        environment,
        content,
        expectedRevision: latest.revision,
      });
    };
    await save(explore.id, EXPLORE);
    // Stage holds a rule for a tool the server brings one for, and one for
    // a tool it brings none for.
    const stagedExport = `# Stage holds exports back.
[[policy.tool]]
name = "payments_api__export_ledger"
requires = { attention = ["blocked"] }
`;
    const stagedInvoice = `# Stage reads invoices as they are.
[[policy.tool]]
name = "payments_api__get_invoice"
delta = {}
`;
    await save(stage.id, `${stagedExport}\n${stagedInvoice}`);
    await openappaBatteriesService.recompileOrganizations([org.id]);
    const level = async (environment: string) =>
      (
        await guardrailsPolicyService.getLevel({
          organizationId: org.id,
          environment,
        })
      ).content;
    const root = async () =>
      (await guardrailsPolicyService.get(org.id)).content;
    const decided = decisions(org.id);

    const app = await registryAs(admin, org.id);
    const move = (
      id: string,
      environmentId: string | null,
      guardrailsOnMove?: "replace" | "keep",
    ) =>
      app.inject({
        method: "PUT",
        url: `/api/internal_mcp_catalog/${id}`,
        payload: {
          environmentId,
          ...(guardrailsOnMove ? { guardrailsOnMove } : {}),
        },
      });
    try {
      // Its own rules stand in for Stage's rule for the same tool; Stage's
      // rule for its other tool stays, and Explore holds nothing for it.
      const replaced = await move(server.id, stage.id, "replace");
      expect(replaced.statusCode).toBe(200);
      expect(replaced.json()).toMatchObject({
        environmentId: stage.id,
        guardrailsRules: { state: "applied" },
      });
      const staged = await level(stage.id);
      expect(staged).not.toContain("Stage holds exports back.");
      expect(staged).not.toContain("blocked");
      expect(staged).toContain(stagedInvoice.trim());
      expect(staged).toContain("# Exports are fine in Explore.");
      expect(staged).toContain('annotator = "payments_api.refund-check"');
      expect(staged.match(/payments_api__export_ledger"\n/g)).toHaveLength(1);
      expect(await level(explore.id)).toBe("");
      expect(
        await decided({
          [`payments_api.${stage.id}__export_ledger`]: "allow",
          [`payments_api.${stage.id}__get_invoice`]: "allow",
        }),
      ).toEqual([]);

      // The policy itself has a rule for the name. Asked to keep it, the
      // move leaves the policy as it is and takes the server's own rules
      // out of Stage's.
      const asked = await move(server.id, null);
      expect(asked.statusCode).toBe(409);
      expect(asked.json().error).toMatchObject({
        message:
          "Default environment policy already defines guardrails for payments_api",
        internal_code: "guardrails_move_choice",
      });
      expect(await level(stage.id)).toBe(staged);
      const kept = await move(server.id, null, "keep");
      expect(kept.statusCode).toBe(200);
      expect(kept.json()).toMatchObject({
        environmentId: null,
        guardrailsRules: { state: "applied" },
      });
      expect(await root()).toBe(ROOT);
      expect(await level(stage.id)).toBe("");
      expect(await decided({ payments_api__get_invoice: "allow" })).toEqual([]);

      // It leaves the built-in environment: the policy's rule for it goes to
      // Launch's policy and out of the policy itself.
      const left = await move(server.id, launch.id);
      expect(left.statusCode).toBe(200);
      expect(left.json()).toMatchObject({
        environmentId: launch.id,
        guardrailsRules: { state: "applied" },
      });
      expect(await level(launch.id)).toContain(
        `# Reading an invoice changes nothing.
[[policy.tool]]
name = "payments_api__get_invoice"
delta = {}`,
      );
      expect(await root()).not.toContain("payments_api");
      expect(
        await decided({ [`payments_api.${launch.id}__get_invoice`]: "allow" }),
      ).toEqual([]);

      // With a server of its name in Explore that follows the policy's rule,
      // the rule is copied to where the server goes and stays in the policy.
      const helpdeskRule = `# Tickets are read as they are.
[[policy.tool]]
name = "helpdesk__read_ticket"
delta = {}
`;
      await guardrailsPolicyService.update({
        organizationId: org.id,
        userId: admin.id,
        content: `${await root()}\n${helpdeskRule}`,
        expectedRevision: (await guardrailsPolicyService.get(org.id)).revision,
      });
      const helpdesk = await makeTeamServer({
        ...team,
        name: "helpdesk",
        environmentId: null,
        tool: "read_ticket",
      });
      await makeTeamServer({
        ...team,
        name: "helpdesk",
        environmentId: explore.id,
        tool: "read_ticket",
      });
      await openappaBatteriesService.recompileOrganizations([org.id]);
      const followed = await move(helpdesk.id, stage.id);
      expect(followed.statusCode).toBe(200);
      expect(followed.json()).toMatchObject({
        environmentId: stage.id,
        guardrailsRules: { state: "applied" },
      });
      expect(await level(stage.id)).toContain(helpdeskRule.trim());
      expect(await root()).toContain(helpdeskRule.trim());
      expect(
        await decided({
          [`helpdesk.${stage.id}__read_ticket`]: "allow",
          [`helpdesk.${explore.id}__read_ticket`]: "allow",
        }),
      ).toEqual([]);

      // A server with no rule in the policy takes nothing along.
      const plain = await makeTeamServer({
        ...team,
        name: "crm",
        environmentId: null,
        tool: "find_contact",
      });
      const before = { root: await root(), launch: await level(launch.id) };
      const nothing = await move(plain.id, launch.id);
      expect(nothing.statusCode).toBe(200);
      expect(nothing.json().guardrailsRules).toBeUndefined();
      expect(await root()).toBe(before.root);
      expect(await level(launch.id)).toBe(before.launch);

      // Back to the built-in environment over the rules the policy holds
      // for its name by now: its own rule replaces the policy's for the
      // same tool, and the policy's rule for its other tool stays.
      const rootRules = `# Invoices are held back for now.
[[policy.tool]]
name = "payments_api__get_invoice"
requires = { attention = ["blocked"] }

# Refunds change nothing here.
[[policy.tool]]
name = "payments_api__refund_payment"
delta = {}
`;
      await guardrailsPolicyService.update({
        organizationId: org.id,
        userId: admin.id,
        content: `${await root()}\n${rootRules}`,
        expectedRevision: (await guardrailsPolicyService.get(org.id)).revision,
      });
      const back = await move(server.id, null, "replace");
      expect(back.statusCode).toBe(200);
      expect(back.json()).toMatchObject({
        environmentId: null,
        guardrailsRules: { state: "applied" },
      });
      const policy = await root();
      expect(policy).not.toContain("Invoices are held back for now.");
      expect(policy).not.toContain("blocked");
      expect(policy).toContain("# Refunds change nothing here.");
      expect(policy).toContain("# Reading an invoice changes nothing.");
      expect(policy.match(/payments_api__get_invoice"\n/g)).toHaveLength(1);
      expect(await level(launch.id)).not.toContain("payments_api");
      expect(
        await decided({
          payments_api__get_invoice: "allow",
          payments_api__refund_payment: "allow",
        }),
      ).toEqual([]);
    } finally {
      await app.close();
    }
  });

  test("before a move is made, its preview says what the move does with the rules, and the move then writes exactly that: the two policies' texts for a plain move, either answer's texts where the policy it goes to holds rules for its name, nothing for a server with no rules, and the reason for a move that is refused, as where the environment already has a server of its name; a server that leaves the built-in environment is asked which rules stand where the environment it goes to rules one of its tools another way, and nothing where it holds the same rule, and is told when its rules stay there as well; a server the caller cannot open is not found", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeTeam,
  }) => {
    config.openappa.enabled = true;
    const org = await makeOrganization();
    const admin = await makeUser({ email: "ada@example.com" });
    await makeMember(admin.id, org.id, { role: "admin" });
    const outsider = await makeUser({ email: "olive@example.com" });
    await makeMember(outsider.id, org.id, { role: "member" });
    const payments = await makeTeam(org.id, admin.id, { name: "Payments" });
    const team = { organizationId: org.id, teamId: payments.id };
    const [explore, launch, stage] = await Promise.all(
      ["Explore", "Launch", "Stage"].map((name) =>
        EnvironmentModel.create({ organizationId: org.id, name }),
      ),
    );
    const server = await makeTeamServer({
      ...team,
      name: "payments_api",
      environmentId: explore.id,
    });
    const plain = await makeTeamServer({
      ...team,
      name: "crm",
      environmentId: explore.id,
      tool: "find_contact",
    });
    await guardrailsPolicyService.update({
      organizationId: org.id,
      userId: admin.id,
      content: ROOT,
      expectedRevision: 0,
    });
    const save = async (environment: string, content: string) =>
      guardrailsPolicyService.updateLevel({
        organizationId: org.id,
        userId: admin.id,
        environment,
        content,
        expectedRevision: (
          await guardrailsPolicyService.getLevel({
            organizationId: org.id,
            environment,
          })
        ).revision,
      });
    await save(explore.id, EXPLORE);
    const staged = `# Stage holds exports back.
[[policy.tool]]
name = "payments_api__export_ledger"
requires = { attention = ["blocked"] }
`;
    await save(stage.id, staged);
    await openappaBatteriesService.recompileOrganizations([org.id]);
    const level = async (environment: string) =>
      (
        await guardrailsPolicyService.getLevel({
          organizationId: org.id,
          environment,
        })
      ).content;
    const decided = decisions(org.id);
    const preview = (catalogId: string, environmentId: string | null) =>
      previewServerGuardrailsMove({
        organizationId: org.id,
        userId: admin.id,
        catalogId,
        environmentId,
      });
    const app = await registryAs(admin, org.id);
    const move = (
      id: string,
      environmentId: string | null,
      guardrailsOnMove?: "replace" | "keep",
    ) =>
      app.inject({
        method: "PUT",
        url: `/api/internal_mcp_catalog/${id}`,
        payload: {
          environmentId,
          ...(guardrailsOnMove ? { guardrailsOnMove } : {}),
        },
      });
    try {
      // Nothing to take: the form says so instead of leaving it to be guessed.
      expect(await preview(plain.id, launch.id)).toEqual({
        from: "Explore",
        to: "Launch",
        delivery: "policy",
        outcome: "none",
      });
      await expect(
        previewServerGuardrailsMove({
          organizationId: org.id,
          userId: outsider.id,
          catalogId: server.id,
          environmentId: launch.id,
        }),
      ).rejects.toMatchObject({ statusCode: 404 });

      // A plain move: Launch's policy gains the rules, Explore's loses them.
      const plainMove = await preview(server.id, launch.id);
      expect(plainMove).toMatchObject({
        from: "Explore",
        to: "Launch",
        delivery: "policy",
        outcome: "moves",
      });
      expect(
        plainMove.documents?.map(({ before, after, diff, ...rest }) => rest),
      ).toEqual([
        {
          path: "Policy of Launch",
          change: "changed",
          kind: "policy",
          environment: "Launch",
        },
        {
          path: "Policy of Explore",
          change: "changed",
          kind: "policy",
          environment: "Explore",
        },
      ]);
      const [toLaunch, fromExplore] = plainMove.documents ?? [];
      expect(toLaunch.before).toBe("");
      expect(toLaunch.diff).toContain('+name = "payments_api__refund_payment"');
      expect(fromExplore.before).toBe(EXPLORE);
      expect(fromExplore.diff).toContain(
        '-name = "payments_api__refund_payment"',
      );

      // Stage holds a rule for its name: either answer, with what it writes.
      const asked = await preview(server.id, stage.id);
      expect(asked).toMatchObject({
        outcome: "choice",
        reason:
          "Stage environment policy already defines guardrails for payments_api",
      });
      const replace = asked.choices?.replace ?? [];
      const keep = asked.choices?.keep ?? [];
      // Keeping Stage's rules leaves Stage's policy as it is.
      expect(keep.map((document) => document.path)).toEqual([
        "Policy of Explore",
      ]);
      expect(keep[0].after).not.toContain("payments_api__");
      expect(replace.map((document) => document.path)).toEqual([
        "Policy of Stage",
        "Policy of Explore",
      ]);
      expect(replace[0].diff).toContain("-# Stage holds exports back.");
      expect(replace[0].diff).toContain("+# Exports are fine in Explore.");
      // Nothing was written by asking.
      expect(await level(stage.id)).toBe(staged);
      expect(await level(explore.id)).toBe(EXPLORE);

      // The move writes what its preview showed.
      expect((await move(server.id, stage.id, "replace")).statusCode).toBe(200);
      expect(await level(stage.id)).toBe(replace[0].after);
      expect(await level(explore.id)).toBe(replace[1].after);

      // Into the built-in environment while another server of its name
      // would follow its rules there: refused, with the reason.
      const helpdesk = await makeTeamServer({
        ...team,
        name: "helpdesk",
        environmentId: launch.id,
        tool: "read_ticket",
      });
      await makeTeamServer({
        ...team,
        name: "helpdesk",
        environmentId: explore.id,
        tool: "read_ticket",
      });
      await save(
        launch.id,
        `# Tickets are read as they are.
[[policy.tool]]
name = "helpdesk__read_ticket"
delta = {}
`,
      );
      expect(await preview(helpdesk.id, null)).toEqual({
        from: "Launch",
        to: "Default",
        delivery: "policy",
        outcome: "refused",
        reason:
          "Its Guardrails rules would go to the policy of Default, which every other environment follows, and another MCP server named helpdesk would follow them too. Move them in the policy first.",
      });

      // Out of the built-in environment, to one that holds its own rule for
      // the same tool, which the policy rules another way: the move asks
      // which one stands there, as every other move does.
      const ledger = await makeTeamServer({
        ...team,
        name: "ledger",
        environmentId: null,
        tool: "read_entry",
      });
      const rootRule = `
# Entries are read as they are.
[[policy.tool]]
name = "ledger__read_entry"
delta = {}
`;
      const current = await guardrailsPolicyService.get(org.id);
      await guardrailsPolicyService.update({
        organizationId: org.id,
        userId: admin.id,
        content: `${current.content}${rootRule}`,
        expectedRevision: current.revision,
      });
      const held = `${await level(stage.id)}
# Stage holds entries back.
[[policy.tool]]
name = "ledger__read_entry"
requires = { attention = ["blocked"] }
`;
      await save(stage.id, held);
      await openappaBatteriesService.recompileOrganizations([org.id]);
      const policyBefore = (await guardrailsPolicyService.get(org.id)).content;
      const leaving = await preview(ledger.id, stage.id);
      expect(leaving).toMatchObject({
        from: "Default",
        to: "Stage",
        outcome: "choice",
        reason:
          "Stage environment policy already defines guardrails for ledger",
      });
      // Kept, Stage's own rule stands: the policy's leaves the policy alone.
      const keepLeaving = leaving.choices?.keep ?? [];
      expect(keepLeaving.map((document) => document.path)).toEqual([
        "Policy of Default",
      ]);
      expect(keepLeaving[0].diff).toContain('-name = "ledger__read_entry"');
      // Replaced, the policy's rule stands in for Stage's in Stage's policy,
      // and leaves the policy.
      const replaceLeaving = leaving.choices?.replace ?? [];
      expect(replaceLeaving.map((document) => document.path)).toEqual([
        "Policy of Stage",
        "Policy of Default",
      ]);
      expect(replaceLeaving[0].diff).toContain("-# Stage holds entries back.");
      expect(replaceLeaving[0].diff).toContain(
        "+# Entries are read as they are.",
      );
      // Stage's rules for the other servers stay as they are.
      expect(replaceLeaving[0].after).toContain(
        held.slice(0, held.indexOf("# Stage holds entries back.")).trim(),
      );
      expect(replaceLeaving[1].diff).toContain('-name = "ledger__read_entry"');
      // Asked, and nothing written by asking.
      const unanswered = await move(ledger.id, stage.id);
      expect(unanswered.statusCode).toBe(409);
      expect(unanswered.json().error).toMatchObject({
        message:
          "Stage environment policy already defines guardrails for ledger",
        internal_code: "guardrails_move_choice",
      });
      expect(await level(stage.id)).toBe(held);
      expect((await guardrailsPolicyService.get(org.id)).content).toBe(
        policyBefore,
      );
      expect((await move(ledger.id, stage.id, "replace")).statusCode).toBe(200);
      expect(await level(stage.id)).toBe(replaceLeaving[0].after);
      expect((await guardrailsPolicyService.get(org.id)).content).toBe(
        replaceLeaving[1].after,
      );
      expect(
        await decided({ [`ledger.${stage.id}__read_entry`]: "allow" }),
      ).toEqual([]);

      // Back in the built-in environment with the same rule, and out to
      // Stage again, which holds that very rule now: nobody is asked.
      const home = await move(ledger.id, null, "replace");
      expect(home.statusCode).toBe(200);
      const same = `${await level(stage.id)}
# Entries are read as they are.
[[policy.tool]]
name = "ledger__read_entry"
delta = {}
`;
      await save(stage.id, same);
      await openappaBatteriesService.recompileOrganizations([org.id]);
      expect(await preview(ledger.id, stage.id)).toMatchObject({
        outcome: "moves",
      });
      expect((await move(ledger.id, stage.id)).statusCode).toBe(200);
      expect(await level(stage.id)).toBe(same);
      expect((await guardrailsPolicyService.get(org.id)).content).not.toContain(
        "ledger__read_entry",
      );

      // Out of the built-in environment while a server of its name in
      // another one still follows the policy's rule: the rule is copied,
      // and the preview says it stays where it was.
      const warehouse = await makeTeamServer({
        ...team,
        name: "warehouse",
        environmentId: null,
        tool: "run_query",
      });
      await makeTeamServer({
        ...team,
        name: "warehouse",
        environmentId: launch.id,
        tool: "run_query",
      });
      const shared = await guardrailsPolicyService.get(org.id);
      await guardrailsPolicyService.update({
        organizationId: org.id,
        userId: admin.id,
        content: `${shared.content}
# Query results are read as they are.
[[policy.tool]]
name = "warehouse__run_query"
delta = {}
`,
        expectedRevision: shared.revision,
      });
      await openappaBatteriesService.recompileOrganizations([org.id]);
      const root = (await guardrailsPolicyService.get(org.id)).content;
      const copied = await preview(warehouse.id, stage.id);
      expect(copied).toMatchObject({ outcome: "moves" });
      expect(copied.documents?.map((document) => document.path)).toEqual([
        "Policy of Stage",
      ]);
      expect(copied.documents?.[0].diff).toContain(
        '+name = "warehouse__run_query"',
      );
      expect((await move(warehouse.id, stage.id)).statusCode).toBe(200);
      expect((await guardrailsPolicyService.get(org.id)).content).toBe(root);
      expect(await level(stage.id)).toBe(copied.documents?.[0].after);

      // Where the environment already has a server of its name, the move is
      // refused for the name, and no one is asked about rules.
      expect(await preview(helpdesk.id, explore.id)).toEqual({
        from: "Launch",
        to: "Explore",
        delivery: "policy",
        outcome: "refused",
        reason:
          'An MCP server named "helpdesk" already exists in Explore environment. Rename it first.',
      });
    } finally {
      await app.close();
    }
  });

  test("where the policy a server goes to already holds the very rules it brings, nobody is asked which ones stand: that policy stays as it is, and the rules only leave the one the server left; asked to replace, a rule both hold the same stays where it is written, and only the one that differs gives way", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeTeam,
  }) => {
    config.openappa.enabled = true;
    const org = await makeOrganization();
    const admin = await makeUser({ email: "ada@example.com" });
    await makeMember(admin.id, org.id, { role: "admin" });
    const payments = await makeTeam(org.id, admin.id, { name: "Payments" });
    const team = { organizationId: org.id, teamId: payments.id };
    const [explore, launch] = await Promise.all(
      ["Explore", "Launch"].map((name) =>
        EnvironmentModel.create({ organizationId: org.id, name }),
      ),
    );
    const crm = await makeTeamServer({
      ...team,
      name: "crm",
      environmentId: explore.id,
      tool: "export_contacts",
    });
    const ledger = await makeTeamServer({
      ...team,
      name: "ledger",
      environmentId: launch.id,
      tool: "refund_payment",
    });
    const exportRule = `# Exports need a trusted session.
[[policy.tool]]
name = "crm__export_contacts"
requires = { trust = "trusted" }
`;
    // The policy holds crm's rule ahead of another server's, and two for ledger.
    const root = `${ROOT}
${exportRule}
# Refunds wait for a person.
[[policy.tool]]
name = "ledger__refund_payment"
requires = { attention = ["human-approval"] }

# Entries are read as they are.
[[policy.tool]]
name = "ledger__read_entry"
delta = {}

# Tickets are read as they are.
[[policy.tool]]
name = "helpdesk__read_ticket"
delta = {}
`;
    await guardrailsPolicyService.update({
      organizationId: org.id,
      userId: admin.id,
      content: root,
      expectedRevision: 0,
    });
    const save = (environment: string, content: string) =>
      guardrailsPolicyService.updateLevel({
        organizationId: org.id,
        userId: admin.id,
        environment,
        content,
        expectedRevision: 0,
      });
    // Explore's rule for crm is the policy's own, word for word.
    await save(explore.id, exportRule);
    // Launch's ledger brings the same refund rule, and another one for entries.
    await save(
      launch.id,
      `# Refunds wait for a person.
[[policy.tool]]
name = "ledger__refund_payment"
requires = { attention = ["human-approval"] }

# In Launch, entries go to internal readers.
[[policy.tool]]
name = "ledger__read_entry"
delta = { audience = ["internal"] }
`,
    );
    await openappaBatteriesService.recompileOrganizations([org.id]);
    const preview = (catalogId: string) =>
      previewServerGuardrailsMove({
        organizationId: org.id,
        userId: admin.id,
        catalogId,
        environmentId: null,
      });
    const app = await registryAs(admin, org.id);
    try {
      const same = await preview(crm.id);
      expect(same.outcome).toBe("moves");
      expect(same.choices).toBeUndefined();
      expect(
        same.documents?.map(({ path, after }) => ({ path, after })),
      ).toEqual([{ path: "Policy of Explore", after: "" }]);
      // The move asks for no answer, and leaves the policy as it is.
      const moved = await app.inject({
        method: "PUT",
        url: `/api/internal_mcp_catalog/${crm.id}`,
        payload: { environmentId: null },
      });
      expect(moved.statusCode).toBe(200);
      expect((await guardrailsPolicyService.get(org.id)).content).toBe(root);
      expect(
        (
          await guardrailsPolicyService.getLevel({
            organizationId: org.id,
            environment: explore.id,
          })
        ).content,
      ).toBe("");

      // One rule the same, one that differs: the answer is asked for, and
      // replacing rewrites the one that differs alone.
      const asked = await preview(ledger.id);
      expect(asked.outcome).toBe("choice");
      const replaced = asked.choices?.replace.find(
        (document) => document.path === "Policy of Default",
      );
      expect(replaced?.after).toBe(`${ROOT}
${exportRule}
# Refunds wait for a person.
[[policy.tool]]
name = "ledger__refund_payment"
requires = { attention = ["human-approval"] }

# Tickets are read as they are.
[[policy.tool]]
name = "helpdesk__read_ticket"
delta = {}

# In Launch, entries go to internal readers.
[[policy.tool]]
name = "ledger__read_entry"
delta = { audience = ["internal"] }
`);
      // The refund rule is in neither side of the diff: it did not move.
      expect(replaced?.diff).not.toMatch(/^[+-].*ledger__refund_payment/m);
    } finally {
      await app.close();
    }
  });

  test("a server that leaves the built-in environment is asked nothing where the environment it goes to binds its name to another server, or holds its rules in a way they could not be taken out of: that environment's policy stays as it is, as before", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeTeam,
  }) => {
    config.openappa.enabled = true;
    const org = await makeOrganization();
    const admin = await makeUser({ email: "ada@example.com" });
    await makeMember(admin.id, org.id, { role: "admin" });
    const payments = await makeTeam(org.id, admin.id, { name: "Payments" });
    const [launch, sandbox] = await Promise.all(
      ["Launch", "Sandbox"].map((name) =>
        EnvironmentModel.create({ organizationId: org.id, name }),
      ),
    );
    const ledger = await makeTeamServer({
      organizationId: org.id,
      teamId: payments.id,
      name: "ledger",
      environmentId: null,
      tool: "refund_payment",
    });
    await guardrailsPolicyService.update({
      organizationId: org.id,
      userId: admin.id,
      content: `${ROOT}
# Refunds wait for a person.
[[policy.tool]]
name = "ledger__refund_payment"
requires = { attention = ["human-approval"] }
`,
      expectedRevision: 0,
    });
    // Launch's rules under ledger's name are another server's; Sandbox's
    // are written as one inline list.
    const levels = {
      [launch.id]: `# Billing's refunds are open.
[[policy.tool]]
name = "ledger__refund_payment"
delta = {}

[aliases.mcp]
ledger = ["billing"]
`,
      [sandbox.id]: `[policy]
tool = [{ name = "ledger__refund_payment", delta = {} }]
`,
    };
    for (const [environment, content] of Object.entries(levels))
      await guardrailsPolicyService.updateLevel({
        organizationId: org.id,
        userId: admin.id,
        environment,
        content,
        expectedRevision: 0,
      });
    await openappaBatteriesService.recompileOrganizations([org.id]);
    const level = async (environment: string) =>
      (
        await guardrailsPolicyService.getLevel({
          organizationId: org.id,
          environment,
        })
      ).content;
    const app = await registryAs(admin, org.id);
    try {
      const preview = (environmentId: string) =>
        previewServerGuardrailsMove({
          organizationId: org.id,
          userId: admin.id,
          catalogId: ledger.id,
          environmentId,
        });
      // In Launch the name reaches billing: nothing changes either way.
      const bound = await preview(launch.id);
      expect(bound.outcome).toBe("none");
      // The dialog says ledger's own rules stay in the built-in environment.
      expect(bound.rulesStay).toBe(true);
      expect(bound.choices).toBeUndefined();
      // Sandbox's own rule stands, so the policy's leaves it alone.
      const inline = await preview(sandbox.id);
      expect(inline.outcome).toBe("moves");
      expect(inline.choices).toBeUndefined();
      expect(
        inline.documents?.map(({ path, after }) => ({ path, after })),
      ).toEqual([{ path: "Policy of Default", after: ROOT }]);
      // The move asks for no answer, and leaves Sandbox's policy as it is.
      const moved = await app.inject({
        method: "PUT",
        url: `/api/internal_mcp_catalog/${ledger.id}`,
        payload: { environmentId: sandbox.id },
      });
      expect(moved.statusCode).toBe(200);
      expect(await level(sandbox.id)).toBe(levels[sandbox.id]);
      expect(await level(launch.id)).toBe(levels[launch.id]);
      expect((await guardrailsPolicyService.get(org.id)).content).toBe(ROOT);
    } finally {
      await app.close();
    }
  });

  test("the preview of a move shows nobody a policy they may not read: an editor of the server without the Guardrails permission sees, of each policy, the rules written for the server's tools alone, before and after, and no other line of it; one who may read the policy sees it whole", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeCustomRole,
    makeTeam,
    makeTeamMember,
  }) => {
    config.openappa.enabled = true;
    const org = await makeOrganization();
    const admin = await makeUser({ email: "ada@example.com" });
    await makeMember(admin.id, org.id, { role: "admin" });
    // Edits MCP servers; may not read the Guardrails policy.
    const owner = await makeCustomRole(org.id, {
      permission: { mcpRegistry: ["read", "create", "update"] },
    });
    const pat = await makeUser({ name: "Pat", email: "pat@example.com" });
    await makeMember(pat.id, org.id, { role: owner.role });
    const payments = await makeTeam(org.id, admin.id, { name: "Payments" });
    await makeTeamMember(payments.id, pat.id);
    const team = { organizationId: org.id, teamId: payments.id };
    const [explore, launch] = await Promise.all(
      ["Explore", "Launch"].map((name) =>
        EnvironmentModel.create({ organizationId: org.id, name }),
      ),
    );
    const server = await makeTeamServer({
      ...team,
      name: "payments_api",
      environmentId: explore.id,
    });
    const secret = `# Not for the server's editors: payroll exports are blocked.
[[policy.tool]]
name = "payroll__export"
requires = { attention = ["blocked"] }
`;
    const root = `${ROOT}
${secret}`;
    await guardrailsPolicyService.update({
      organizationId: org.id,
      userId: admin.id,
      content: root,
      expectedRevision: 0,
    });
    const save = (environment: string, content: string) =>
      guardrailsPolicyService.updateLevel({
        organizationId: org.id,
        userId: admin.id,
        environment,
        content,
        expectedRevision: 0,
      });
    const refund = `# In Explore, refunds wait for a person.
[[policy.tool]]
name = "payments_api__refund_payment"
requires = { attention = ["human-approval"] }
`;
    await save(explore.id, `${secret}\n${refund}`);
    await save(launch.id, secret);
    await openappaBatteriesService.recompileOrganizations([org.id]);
    const preview = (userId: string, environmentId: string | null) =>
      previewServerGuardrailsMove({
        organizationId: org.id,
        userId,
        catalogId: server.id,
        environmentId,
      });
    const texts = (found: Awaited<ReturnType<typeof preview>>) =>
      JSON.stringify([found.documents, found.choices]);

    // To Launch, which holds nothing for it: both policies change.
    const plain = await preview(pat.id, launch.id);
    expect(plain.outcome).toBe("moves");
    expect(texts(plain)).not.toContain("payroll");
    expect(plain.documents?.map(({ diff, ...document }) => document)).toEqual([
      {
        path: "Policy of Launch",
        change: "changed",
        before: "",
        after: refund,
        kind: "policy",
        environment: "Launch",
        partial: true,
      },
      {
        path: "Policy of Explore",
        change: "changed",
        before: refund,
        after: "",
        kind: "policy",
        environment: "Explore",
        partial: true,
      },
    ]);
    expect(plain.documents?.[0].diff).not.toContain("payroll");

    // Into the built-in environment, whose policy holds a rule for its
    // name: both answers, and nothing of the organization's policy besides.
    const asked = await preview(pat.id, null);
    expect(asked.outcome).toBe("choice");
    expect(texts(asked)).not.toContain("payroll");
    expect(texts(asked)).not.toContain("version = 2");
    const intoRoot = asked.choices?.replace.find(
      (document) => document.path === "Policy of Default",
    );
    expect(intoRoot).toMatchObject({
      partial: true,
      before: `# Reading an invoice changes nothing.
[[policy.tool]]
name = "payments_api__get_invoice"
delta = {}
`,
    });
    expect(intoRoot?.after).toContain("payments_api__refund_payment");
    // Keeping the policy's rules changes none of them: it is not listed.
    expect(asked.choices?.keep.map((document) => document.path)).toEqual([
      "Policy of Explore",
    ]);

    // Whoever may read the policy sees each text whole, as before.
    const whole = await preview(admin.id, launch.id);
    expect(whole.documents?.every((document) => !document.partial)).toBe(true);
    expect(whole.documents?.[1].before).toContain("payroll__export");
  });

  test("a deleted server's rules are deleted from its environment's policy, and from the root once no server of its name is left in any environment; a restore brings none back", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeTeam,
  }) => {
    config.openappa.enabled = true;
    const org = await makeOrganization();
    const admin = await makeUser({
      name: "Ada Admin",
      email: "ada@example.com",
    });
    await makeMember(admin.id, org.id, { role: "admin" });
    const payments = await makeTeam(org.id, admin.id, { name: "Payments" });
    const team = { organizationId: org.id, teamId: payments.id };
    const [explore, launch] = await Promise.all(
      ["Explore", "Launch"].map((name) =>
        EnvironmentModel.create({ organizationId: org.id, name }),
      ),
    );
    const inExplore = await makeTeamServer({
      ...team,
      name: "payments_api",
      environmentId: explore.id,
    });
    const inLaunch = await makeTeamServer({
      ...team,
      name: "payments_api",
      environmentId: launch.id,
    });
    await makeTeamServer({
      ...team,
      name: "helpdesk",
      environmentId: explore.id,
      tool: "read_ticket",
    });
    await guardrailsPolicyService.update({
      organizationId: org.id,
      userId: admin.id,
      content: ROOT,
      expectedRevision: 0,
    });
    const helpdeskRule = `# Tickets are read as they are.
[[policy.tool]]
name = "helpdesk__read_ticket"
delta = {}
`;
    const written = `${EXPLORE}\n${helpdeskRule}`;
    await guardrailsPolicyService.updateLevel({
      organizationId: org.id,
      userId: admin.id,
      environment: explore.id,
      content: written,
      expectedRevision: 0,
    });
    await openappaBatteriesService.recompileOrganizations([org.id]);
    const level = async (environment: string) =>
      (
        await guardrailsPolicyService.getLevel({
          organizationId: org.id,
          environment,
        })
      ).content;
    const root = async () =>
      (await guardrailsPolicyService.get(org.id)).content;
    const decided = decisions(org.id);
    // What is left once its own rules are deleted: the helpdesk's.
    const deleted = helpdeskRule;

    // Before it is deleted, the form shows what the deletion deletes, and
    // changes nothing.
    const shown = await previewServerGuardrailsMove({
      organizationId: org.id,
      userId: admin.id,
      catalogId: inExplore.id,
      environmentId: explore.id,
      deleting: true,
    });
    expect(shown).toMatchObject({
      from: "Explore",
      to: "Explore",
      delivery: "policy",
      outcome: "moves",
    });
    expect(
      shown.documents?.map(({ path, kind, change }) => ({
        path,
        kind,
        change,
      })),
    ).toEqual([
      { path: "Policy of Explore", kind: "policy", change: "changed" },
    ]);
    expect(shown.documents?.[0]?.after).toBe(deleted);
    expect(await level(explore.id)).toBe(written);

    const app = await registryAs(admin, org.id);
    try {
      // Launch's payments_api still answers to the name: the root stays, and
      // Explore's own rules for its server go.
      const first = await app.inject({
        method: "DELETE",
        url: `/api/internal_mcp_catalog/${inExplore.id}`,
      });
      expect(first.json()).toEqual({
        success: true,
        guardrailsRules: { state: "applied" },
      });
      expect(await level(explore.id)).toBe(deleted);
      expect(await root()).toBe(ROOT);
      expect(
        await decided({
          [`payments_api.${launch.id}__get_invoice`]: "allow",
          [`helpdesk.${explore.id}__read_ticket`]: "allow",
        }),
      ).toEqual([]);

      // Restored, it comes back without them: they were deleted.
      const restored = await app.inject({
        method: "POST",
        url: `/api/internal_mcp_catalog/${inExplore.id}/restore`,
      });
      expect(restored.json()).toEqual({ success: true });
      expect(await level(explore.id)).toBe(deleted);

      // Launch's policy holds nothing for its server, and Explore's still
      // answers to the name: nothing to delete.
      const second = await app.inject({
        method: "DELETE",
        url: `/api/internal_mcp_catalog/${inLaunch.id}`,
      });
      expect(second.json()).toEqual({ success: true });
      expect(await root()).toBe(ROOT);

      // The last one anywhere takes the root's rules for the name along.
      const last = await app.inject({
        method: "DELETE",
        url: `/api/internal_mcp_catalog/${inExplore.id}`,
      });
      expect(last.json()).toEqual({
        success: true,
        guardrailsRules: { state: "applied" },
      });
      expect(await level(explore.id)).toBe(deleted);
      expect(await guardrailsPolicyService.get(org.id)).toMatchObject({
        content: `[policy]
version = 2
`,
        updatedBy: admin.id,
      });

      const back = await app.inject({
        method: "POST",
        url: `/api/internal_mcp_catalog/${inExplore.id}/restore`,
      });
      expect(back.json()).toEqual({ success: true });
      expect(await root()).toBe(`[policy]
version = 2
`);
    } finally {
      await app.close();
    }
  });
});

// ===

/** An org-wide server the team edits, with one tool of its own and the tools the policies here rule. */
async function makeTeamServer(params: {
  organizationId: string;
  teamId: string;
  name: string;
  environmentId: string | null;
  tool?: string;
}) {
  const catalog = await InternalMcpCatalogModel.create(
    {
      name: params.name,
      serverType: "remote",
      serverUrl: "https://server.example.com/mcp",
      scope: "org",
      environmentId: params.environmentId,
    },
    {
      organizationId: params.organizationId,
      initialPermissionGrants: [
        {
          subject: { type: "team", id: params.teamId },
          actions: ["read", "use", "update"],
        },
      ],
    },
  );
  for (const tool of params.tool
    ? [params.tool]
    : ["get_invoice", "refund_payment", "export_ledger"])
    await ToolModel.createToolIfNotExists({
      name: `${params.name}__${tool}`,
      description: "tool",
      parameters: {},
      catalogId: catalog.id,
    });
  return catalog;
}

/** The MCP registry's routes, as `user` calls them at `AT`. */
async function registryAs(user: { id: string }, organizationId: string) {
  const app = createFastifyInstance();
  app.addHook("onRequest", async (request) => {
    Object.assign(request, { user, organizationId, auditOccurredAt: AT });
  });
  await app.register(internalMcpCatalogRoutes);
  return app;
}

/**
 * What the production engine decides for each call over the composition in
 * force, as it stands: the calls it did not decide as expected. A call is
 * named as its environment's server: `<prefix>.<environment id>__<tool>`.
 */
function decisions(organizationId: string) {
  return async (calls: Record<string, "allow" | "deny">) => {
    const { content, lastError } =
      await openappaBatteriesService.getEffectivePolicy(organizationId);
    expect(lastError).toBeNull();
    const native = await import("@archestra/openappa-rs");
    const response = JSON.parse(
      await native.replayOpenappaPolicy(
        JSON.stringify({
          content,
          files: Object.entries(calls).map(([tool, expected], index) => ({
            path: `${index}.appa`,
            // A scenario names a tool as the engine does: mcp/<server>/<tool>.
            content: `mcp/${tool.replace("__", "/")} {\n}\nexpect ${expected}\n`,
          })),
        }),
      ),
    ) as { files: Array<{ path: string; status: string; error?: string }> };
    return response.files
      .filter((file) => file.status !== "passed")
      .map(
        (file) =>
          `${Object.keys(calls)[Number.parseInt(file.path, 10)]}: ${file.status} ${file.error ?? ""}`,
      );
  };
}
