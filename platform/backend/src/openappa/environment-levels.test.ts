/**
 * The policy and the named environments' own levels, through to a decision:
 * the root, which is the built-in environment's policy, and each named
 * environment's own policy are composed with the servers each environment
 * holds, and the production engine decides calls over that composition by
 * replay.
 */
import config from "@/config";
import EnvironmentModel from "@/models/environment";
import GuardrailsEnvironmentPolicyModel from "@/models/guardrails-environment-policy";
import InternalMcpCatalogModel from "@/models/internal-mcp-catalog";
import ToolModel from "@/models/tool";
import { guardrailsPolicyService } from "@/services/guardrails-policy";
import { afterEach, describe, expect, test } from "@/test";
import { openappaBatteriesService } from "./batteries";
import { boundIdentities, serverAliases } from "./environment-identities";

describe("an environment's own policy", () => {
  const openappa = { ...config.openappa };
  afterEach(() => {
    config.openappa = { ...openappa };
  });

  test("wins over the root for its own servers, tool by tool, and the root covers the rest; an environment with nothing of its own follows the root; renaming an environment changes nothing; a name its own line binds reaches the server it stands for there; a deleted server or environment leaves the composition", async ({
    makeOrganization,
    makeAdmin,
    makeMember,
  }) => {
    config.openappa.enabled = true;
    const organizationId = (await makeOrganization()).id;
    const admin = await makeAdmin();
    await makeMember(admin.id, organizationId, { role: "admin" });
    const explore = await EnvironmentModel.create({
      organizationId,
      name: "Explore",
    });
    const launch = await EnvironmentModel.create({
      organizationId,
      name: "Launch",
    });
    const server = async (name: string, environmentId: string | null) => {
      const catalog = await InternalMcpCatalogModel.create(
        {
          name,
          serverType: "remote",
          serverUrl: "https://server.example.com/mcp",
          scope: "org",
          environmentId,
        },
        { organizationId },
      );
      for (const tool of ["refund_payment", "get_invoice"])
        await ToolModel.createToolIfNotExists({
          name: `${name}__${tool}`,
          description: "tool",
          parameters: {},
          catalogId: catalog.id,
        });
      return catalog;
    };
    await server("payments_api", explore.id);
    const inLaunch = await server("payments_api", launch.id);

    // The root: every environment's payments_api may refund and read invoices.
    await guardrailsPolicyService.update({
      organizationId,
      userId: admin.id,
      expectedRevision: 0,
      content: `[policy]
version = 2

[[policy.tool]]
name = "payments_api__refund_payment"
delta = {}

[[policy.tool]]
name = "payments_api__get_invoice"
delta = {}
`,
    });
    // Launch's own: no refunds there. The server is named as everywhere.
    const saved = await guardrailsPolicyService.updateLevel({
      organizationId,
      userId: admin.id,
      environment: launch.id,
      expectedRevision: 0,
      content: `[[policy.tool]]
name = "payments_api__refund_payment"
requires = { attention = ["blocked"] }
`,
    });
    expect(saved).toMatchObject({ environmentRef: launch.id, revision: 1 });

    const decide = async (calls: Record<string, "allow" | "deny">) => {
      await openappaBatteriesService.recompileOrganizations([organizationId]);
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
      return {
        content,
        failed: response.files
          .filter((file) => file.status !== "passed")
          .map(
            (file) =>
              `${Object.keys(calls)[Number.parseInt(file.path, 10)]}: ${file.status} ${file.error ?? ""}`,
          ),
      };
    };
    // A call is ruled under its environment's server: <prefix>.<environment id>.
    const inExplore = `payments_api.${explore.id}`;
    const launched = `payments_api.${launch.id}`;
    const first = await decide({
      [`${launched}__refund_payment`]: "deny",
      // Launch has no rule of its own for invoices: the root covers it.
      [`${launched}__get_invoice`]: "allow",
      // Explore holds a server and nothing of its own: the root alone.
      [`${inExplore}__refund_payment`]: "allow",
      [`${inExplore}__get_invoice`]: "allow",
    });
    expect(first.failed).toEqual([]);
    expect(boundIdentities(first.content)).toEqual(
      new Set([inExplore, launched]),
    );

    // What each environment follows, read under the servers' plain names.
    const followed = async (environment: string) =>
      (
        await guardrailsPolicyService.effectiveFor({
          organizationId,
          environment,
        })
      ).content ?? "";
    const launchView = await followed(launch.id);
    expect(launchView).toContain('attention = [ "blocked" ]');
    expect(launchView).not.toContain(launch.id);
    expect(launchView).not.toContain(explore.id);
    const exploreView = await followed(explore.id);
    expect(exploreView).not.toContain("blocked");
    expect(exploreView).toContain("payments_api__refund_payment");

    // The environments as the Policy page lists them.
    const listed = await guardrailsPolicyService.listEnvironments({
      organizationId,
      userId: admin.id,
    });
    expect(
      listed.map(
        ({ id, name, isDefault, hasOverrides, servers, revision }) => ({
          id,
          name,
          isDefault,
          hasOverrides,
          servers,
          revision,
        }),
      ),
    ).toEqual([
      // The built-in environment first: its policy is the root, at the
      // root's revision, and it has nothing on top of it.
      {
        id: "default",
        name: "Default",
        isDefault: true,
        hasOverrides: false,
        servers: 0,
        revision: 1,
      },
      {
        id: explore.id,
        name: "Explore",
        isDefault: false,
        hasOverrides: false,
        servers: 1,
        revision: 0,
      },
      {
        id: launch.id,
        name: "Launch",
        isDefault: false,
        hasOverrides: true,
        servers: 1,
        revision: 1,
      },
    ]);

    // Renamed, the environment keeps its policy: nothing names it by name.
    await EnvironmentModel.update({
      id: launch.id,
      organizationId,
      name: "Production",
    });
    const renamed = await decide({
      [`${launched}__refund_payment`]: "deny",
      [`${inExplore}__refund_payment`]: "allow",
    });
    expect(renamed.failed).toEqual([]);
    expect(renamed.content).toBe(first.content);

    // Launch's server renamed: one line in Launch's own policy binds the name
    // the rules are written under to the server as it is called now, for
    // Launch's rules and the root's alike.
    await InternalMcpCatalogModel.renameCascade({
      id: inLaunch.id,
      newName: "payments_core",
      flagReinstallRequired: false,
      freezeDeploymentNames: false,
    });
    await guardrailsPolicyService.updateLevel({
      organizationId,
      userId: admin.id,
      environment: launch.id,
      expectedRevision: 1,
      content: `[aliases.mcp]
payments_api = ["payments_core"]

[[policy.tool]]
name = "payments_api__refund_payment"
requires = { attention = ["blocked"] }
`,
    });
    const core = `payments_core.${launch.id}`;
    const bound = await decide({
      [`${core}__refund_payment`]: "deny",
      [`${core}__get_invoice`]: "allow",
      [`${inExplore}__refund_payment`]: "allow",
    });
    expect(bound.failed).toEqual([]);
    // The environments' servers follow the plain name, in the order of their ids.
    expect(new Set(serverAliases(bound.content).get("payments_api"))).toEqual(
      new Set(["payments_api", inExplore, core]),
    );

    // A server gone from an environment is no longer bound there, and the
    // rules written for it there rule nothing.
    await InternalMcpCatalogModel.delete(inLaunch.id);
    const gone = await decide({ [`${inExplore}__refund_payment`]: "allow" });
    expect(gone.failed).toEqual([]);
    expect(boundIdentities(gone.content)).toEqual(new Set([inExplore]));
    expect(gone.content).not.toContain("blocked");

    // A deleted environment's policy stays stored as its record, and is no
    // part of the composition.
    await guardrailsPolicyService.updateLevel({
      organizationId,
      userId: admin.id,
      environment: launch.id,
      expectedRevision: 2,
      content: `[[policy.tool]]\nname = "helpdesk__read_ticket"\ndelta = {}\n`,
    });
    const kept = await decide({ [`${inExplore}__refund_payment`]: "allow" });
    expect(kept.content).toContain(`helpdesk.${launch.id}__read_ticket`);
    await EnvironmentModel.delete(launch.id, organizationId);
    const deleted = await decide({ [`${inExplore}__refund_payment`]: "allow" });
    expect(deleted.failed).toEqual([]);
    expect(deleted.content).not.toContain(launch.id);
    expect(
      (
        await guardrailsPolicyService.getLevel({
          organizationId,
          environment: launch.id,
        })
      ).revision,
    ).toBe(3);
    expect(
      (
        await guardrailsPolicyService.listEnvironments({
          organizationId,
          userId: admin.id,
        })
      ).map((environment) => environment.name),
    ).toEqual(["Default", "Explore"]);
  });

  test("the built-in environment's servers are ruled by the root under their plain names, beside a named environment's server of the same name; it has no policy of its own, and a text stored under its key is no part of the composition", async ({
    makeOrganization,
    makeAdmin,
    makeMember,
  }) => {
    config.openappa.enabled = true;
    const organizationId = (await makeOrganization()).id;
    const admin = await makeAdmin();
    await makeMember(admin.id, organizationId, { role: "admin" });
    const launch = await EnvironmentModel.create({
      organizationId,
      name: "Launch",
    });
    // One server name in both: the built-in environment's and Launch's.
    for (const environmentId of [null, launch.id]) {
      const catalog = await InternalMcpCatalogModel.create(
        {
          name: "payments_api",
          serverType: "remote",
          serverUrl: "https://server.example.com/mcp",
          scope: "org",
          environmentId,
        },
        { organizationId },
      );
      for (const tool of ["refund_payment", "get_invoice"])
        await ToolModel.createToolIfNotExists({
          name: `payments_api__${tool}`,
          description: "tool",
          parameters: {},
          catalogId: catalog.id,
        });
    }
    await guardrailsPolicyService.update({
      organizationId,
      userId: admin.id,
      expectedRevision: 0,
      content: `[policy]
version = 2

[[policy.tool]]
name = "payments_api__refund_payment"
delta = {}

[[policy.tool]]
name = "payments_api__get_invoice"
delta = {}
`,
    });
    const compose = async () => {
      await openappaBatteriesService.recompileOrganizations([organizationId]);
      const policy =
        await openappaBatteriesService.getEffectivePolicy(organizationId);
      expect(policy.lastError).toBeNull();
      return policy.content;
    };
    const replay = async (
      content: string,
      calls: Record<string, "allow" | "deny">,
    ) => {
      const native = await import("@archestra/openappa-rs");
      const response = JSON.parse(
        await native.replayOpenappaPolicy(
          JSON.stringify({
            content,
            files: Object.entries(calls).map(([tool, expected], index) => ({
              path: `${index}.appa`,
              content: `mcp/${tool.replace("__", "/")} {\n}\nexpect ${expected}\n`,
            })),
          }),
        ),
      ) as { files: Array<{ path: string; status: string; error?: string }> };
      return response.files
        .filter((file) => file.status !== "passed")
        .map((file) => `${file.path}: ${file.status} ${file.error ?? ""}`);
    };
    const launched = `payments_api.${launch.id}`;

    // Launch's server follows the root while Launch has nothing of its own,
    // and is told apart all the same. The built-in environment's is not.
    const following = await compose();
    expect(boundIdentities(following)).toEqual(new Set([launched]));
    expect(serverAliases(following).get("payments_api")).toEqual([
      "payments_api",
      launched,
    ]);
    expect(
      await replay(following, {
        payments_api__refund_payment: "allow",
        [`${launched}__refund_payment`]: "allow",
      }),
    ).toEqual([]);

    // Launch's own rule wins for Launch's server alone: the built-in
    // environment's server of that name is still ruled by the root, under
    // its plain name, and the root still covers what Launch has no rule for.
    await guardrailsPolicyService.updateLevel({
      organizationId,
      userId: admin.id,
      environment: launch.id,
      expectedRevision: 0,
      content: `[[policy.tool]]
name = "payments_api__refund_payment"
requires = { attention = ["blocked"] }
`,
    });
    const own = await compose();
    expect(boundIdentities(own)).toEqual(new Set([launched]));
    expect(
      await replay(own, {
        payments_api__refund_payment: "allow",
        payments_api__get_invoice: "allow",
        [`${launched}__refund_payment`]: "deny",
        [`${launched}__get_invoice`]: "allow",
      }),
    ).toEqual([]);
    // What the built-in environment follows is the root's rules, without
    // Launch's; what Launch follows has its own rule first.
    const followed = async (environment: string) =>
      (
        await guardrailsPolicyService.effectiveFor({
          organizationId,
          environment,
        })
      ).content ?? "";
    expect(await followed("default")).not.toContain("blocked");
    expect(await followed("default")).toContain("payments_api__refund_payment");
    expect(await followed(launch.id)).toContain("blocked");

    // The built-in environment has no policy of its own: a request that
    // names it for one is refused, and none is checked or saved.
    const refusal =
      "Default is the built-in environment: its policy is the policy itself, which every other environment follows. Read and change it without naming an environment.";
    await expect(
      guardrailsPolicyService.requireNamedEnvironment({
        organizationId,
        userId: admin.id,
        environment: "default",
      }),
    ).rejects.toMatchObject({ statusCode: 400, message: refusal });
    await expect(
      guardrailsPolicyService.validateLevel("", {
        organizationId,
        environment: "default",
      }),
    ).rejects.toMatchObject({ statusCode: 400, message: refusal });
    await expect(
      guardrailsPolicyService.updateLevel({
        organizationId,
        userId: admin.id,
        environment: "default",
        content: "",
        expectedRevision: 0,
      }),
    ).rejects.toMatchObject({ statusCode: 400, message: refusal });

    // A text stored under its key is no level: nothing reads it.
    await GuardrailsEnvironmentPolicyModel.save({
      organizationId,
      environmentRef: "default",
      content: `[[policy.tool]]
name = "payments_api__get_invoice"
requires = { attention = ["blocked"] }
`,
      contentHash: "stored-under-the-built-in-key",
      updatedBy: admin.id,
      expectedRevision: 0,
    });
    expect(await compose()).toBe(own);
    expect(
      await guardrailsPolicyService.getLevel({
        organizationId,
        environment: "default",
      }),
    ).toMatchObject({ environmentRef: "default", revision: 0, content: "" });
    expect(
      (
        await guardrailsPolicyService.listEnvironments({
          organizationId,
          userId: admin.id,
        })
      ).map(({ id, hasOverrides, revision, servers, canUpdate }) => ({
        id,
        hasOverrides,
        revision,
        servers,
        canUpdate,
      })),
    ).toEqual([
      {
        id: "default",
        hasOverrides: false,
        revision: 1,
        servers: 1,
        canUpdate: true,
      },
      {
        id: launch.id,
        hasOverrides: true,
        revision: 1,
        servers: 1,
        canUpdate: true,
      },
    ]);
  });
});
