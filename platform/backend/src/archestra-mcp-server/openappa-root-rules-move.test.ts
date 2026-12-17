/**
 * Moving the policy's rules for MCP servers into the environments' own
 * policies through the policy tools' `move`: one server's, one environment's,
 * or every server's, previewed, then moved at the previewed revisions, with
 * every call ruled as before. The policy is the built-in environment's own:
 * the rules for that environment's servers stay in it.
 */
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { vi } from "vitest";
import config from "@/config";
import AuditLogModel from "@/models/audit-log";
import EnvironmentModel from "@/models/environment";
import InternalMcpCatalogModel from "@/models/internal-mcp-catalog";
import OpenAppaGithubSyncModel from "@/models/openappa-github-sync";
import OpenAppaPolicyTestsModel from "@/models/openappa-policy-tests";
import ResourcePermissionPolicyModel from "@/models/resource-permission-policy";
import ToolModel from "@/models/tool";
import ToolObservationModel from "@/models/tool-observation";
import { openappaBatteriesService } from "@/openappa/batteries";
import { guardrailsPolicyService } from "@/services/guardrails-policy";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import { createRestrictedEnvironment } from "@/test/environments";
import { callRuling } from "@/test/openappa-rulings";
import { type ArchestraContext, executeArchestraTool } from ".";

/** The policy: rules for payments_api, in Launch and Explore, and for the ledger, in the built-in environment. */
const ROOT = `[policy]
version = 2

# Invoices are read by anyone.
[[policy.tool]]
name = "payments_api__get_invoice"
delta = {}

[[policy.tool]]
name = "payments_api__refund_payment"
requires = { attention = ["blocked"] }

[[policy.tool]]
name = "ledger__export"
delta = {}

[policy.deployment]
confined_results = ["payments_api__get_invoice"]
`;

const TOOLS: Record<string, string[]> = {
  payments_api: ["get_invoice", "refund_payment"],
  ledger: ["export"],
};

describe("moving the policy's server rules into the environments", () => {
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
  /** A preview of the move, and the move itself, as the policy tools take them. */
  const moves = (userId: string) => {
    const call = as(userId);
    return {
      preview: (move: Record<string, unknown> = {}) => call(PREVIEW, { move }),
      move: (move: Record<string, unknown>) => call(UPDATE, { move }),
    };
  };

  /** Launch and Explore, each with a payments_api, and the ledger in the built-in environment. */
  const setUp = async () => {
    const launch = await EnvironmentModel.create({
      organizationId,
      name: "Launch",
    });
    const explore = await EnvironmentModel.create({
      organizationId,
      name: "Explore",
    });
    const payments = await makeServer({
      organizationId,
      name: "payments_api",
      environmentId: launch.id,
    });
    await makeServer({
      organizationId,
      name: "payments_api",
      environmentId: explore.id,
    });
    const ledger = await makeServer({
      organizationId,
      name: "ledger",
      environmentId: null,
    });
    await guardrailsPolicyService.update({
      organizationId,
      userId: adminId,
      content: ROOT,
      expectedRevision: 0,
    });
    await openappaBatteriesService.recompileOrganizations([organizationId]);
    return { launch, explore, payments, ledger };
  };

  /** How each environment's servers' calls are ruled now. */
  const rulings = async (environments: Record<string, string[]>) => {
    const out: Record<string, unknown> = {};
    for (const [environment, servers] of Object.entries(environments)) {
      const { content } = await guardrailsPolicyService.effectiveFor({
        organizationId,
        environment,
      });
      for (const server of servers)
        for (const tool of TOOLS[server] ?? [])
          out[`${environment}: ${server}__${tool}`] = callRuling({
            view: content ?? "",
            server,
            tool,
          });
    }
    return out;
  };

  test("one server's rules, then one environment's are previewed and moved, every call ruled as before, and the move is recorded; the rules for the built-in environment's server stay in the policy, which is that environment's, and a move that names it is refused", async () => {
    const { launch, explore, payments, ledger } = await setUp();
    const { preview, move } = moves(adminId);
    const servers = {
      default: ["ledger"],
      [launch.id]: ["payments_api"],
      [explore.id]: ["payments_api"],
    };
    const before = await rulings(servers);
    // The check reads the rules: the root's reach every server now.
    expect(before[`${launch.id}: payments_api__refund_payment`]).toEqual([
      {
        name: "payments_api__refund_payment",
        requires: { attention: ["blocked"] },
      },
    ]);

    // Launch's payments_api: its rules are copied, and stay for Explore's.
    const one = modelText(await preview({ mcpServerId: payments.id }));
    expect(one).toMatchObject({
      stage: "preview",
      valid: true,
      documents: [
        {
          environment: { id: launch.id, name: "Launch" },
          path: "environments/launch/appa.toml",
          revision: 0,
          valid: true,
          errors: [],
          changed: { added: 11, removed: 0 },
        },
      ],
      moved: [],
      kept: [
        {
          rule: "payments_api__get_invoice",
          copiedTo: ["Launch"],
          reasons: [
            "MCP servers in Explore still follow it from Default's policy.",
          ],
        },
        {
          rule: "payments_api__refund_payment",
          copiedTo: ["Launch"],
        },
      ],
    });
    expect(one.documents[0]?.diff).toContain(
      '+# Invoices are read by anyone.\n+[[policy.tool]]\n+name = "payments_api__get_invoice"',
    );
    expect(one.instruction).toContain("ask_user");
    expect(one.instruction).toContain(
      "call update_guardrails_policy with the same `move`",
    );
    // The model reads diffs; the structured result keeps both texts.
    expect(one.documents[0]).not.toHaveProperty("after");
    expect(
      (
        structured(await preview({ mcpServerId: payments.id }))
          .documents as Array<{ before: string; after: string }>
      )[0],
    ).toMatchObject({ before: "", after: expect.stringContaining("refund") });
    // Nothing is saved by a preview.
    expect(
      (
        await guardrailsPolicyService.getLevel({
          organizationId,
          environment: launch.id,
        })
      ).revision,
    ).toBe(0);

    expect(
      modelText(
        await move({
          mcpServerId: payments.id,
          revisions: [{ environment: launch.id, revision: 0 }],
        }),
      ),
    ).toMatchObject({
      stage: "moved",
      documents: [
        { environment: { name: "Launch" }, revision: 1, previousRevision: 0 },
      ],
      effective: { error: null },
      enforcement: { turnedOn: false },
    });
    expect(await rulings(servers)).toEqual(before);
    expect((await guardrailsPolicyService.get(organizationId)).content).toBe(
      ROOT,
    );

    // Explore's: once both hold them, the rules leave the root.
    const second = modelText(await preview({ environment: explore.id }));
    expect(second).toMatchObject({
      documents: [
        { environment: { name: "Explore" }, revision: 0 },
        { environment: null, path: "organization.appa.toml", revision: 1 },
      ],
      moved: [
        { rule: "payments_api__get_invoice", to: ["Explore"] },
        { rule: "payments_api__refund_payment", to: ["Explore"] },
      ],
      kept: [],
    });
    modelText(
      await move({
        environment: explore.id,
        revisions: [
          { environment: explore.id, revision: 0 },
          { environment: null, revision: 1 },
        ],
      }),
    );
    expect(await rulings(servers)).toEqual(before);
    expect((await guardrailsPolicyService.get(organizationId)).content)
      .toBe(`[policy]
version = 2

[[policy.tool]]
name = "ledger__export"
delta = {}
`);

    // Every server's: the ledger is in the built-in environment, whose
    // policy holds its rule already. Nothing is left to move.
    const done = modelText(await preview());
    expect(done).toMatchObject({ documents: [], moved: [], kept: [] });
    expect(done.instruction).toContain("nothing to approve");
    // A move that names the built-in environment, or a server in it, has
    // nothing to do, and says where those rules are.
    for (const refused of [
      await preview({ mcpServerId: ledger.id }),
      await move({ mcpServerId: ledger.id, revisions: [] }),
    ])
      expect(errorText(refused)).toBe(
        "Error: ledger is in the Default environment, and its rules are in Default's policy, which is where they belong: there is nothing to move.",
      );
    for (const refused of [
      await preview({ environment: "default" }),
      await move({ environment: "default", revisions: [] }),
    ])
      expect(errorText(refused)).toBe(
        "Error: The rules for the MCP servers in the Default environment are in Default's policy, which is where they belong: there is nothing to move. Name another environment, or none to move the rules of every other environment's servers.",
      );
    expect(await rulings(servers)).toEqual(before);
    await vi.waitFor(async () => {
      const rows = await AuditLogModel.findPaginated({
        organizationId,
        limit: 20,
        offset: 0,
      });
      const records = rows.data.filter(
        (row) => row.httpPath === `mcp-tool:archestra__${UPDATE}`,
      );
      expect(records.filter((row) => row.outcome === "success")).toHaveLength(
        2,
      );
      expect(records).toContainEqual(
        expect.objectContaining({
          action: "guardrailsPolicy.updated",
          outcome: "success",
          actorId: adminId,
          resourceId: organizationId,
          resourceName:
            "environments/explore/appa.toml, organization.appa.toml",
          before: {
            name: "environments/explore/appa.toml, organization.appa.toml",
            documents: [
              {
                id: explore.id,
                name: "environments/explore/appa.toml",
                revision: 0,
              },
              {
                id: "organization",
                name: "organization.appa.toml",
                revision: 1,
              },
            ],
          },
          after: {
            name: "environments/explore/appa.toml, organization.appa.toml",
            documents: [
              {
                id: explore.id,
                name: "environments/explore/appa.toml",
                revision: 1,
              },
              {
                id: "organization",
                name: "organization.appa.toml",
                revision: 2,
              },
            ],
          },
        }),
      );
    });
  });

  test("one server's name in every environment that has it: its rules move into each in one move and leave the policy, every call ruled as before; named by the built-in environment's server, they are copied and stay for it", async () => {
    const { launch, explore, payments, ledger } = await setUp();
    const { preview, move } = moves(adminId);
    const servers = {
      default: ["ledger"],
      [launch.id]: ["payments_api"],
      [explore.id]: ["payments_api"],
    };
    const before = await rulings(servers);
    const scope = { mcpServerId: payments.id, everyEnvironment: true };

    // Launch's payments_api names them: Explore's server of that name
    // gets them in the same move, so nothing is left following the policy.
    const all = modelText(await preview(scope));
    expect(all).toMatchObject({ stage: "preview", valid: true, kept: [] });
    expect(
      (all.moved as Array<{ rule: string; to: string[] }>).map(
        ({ rule, to }) => [rule, [...to].sort()],
      ),
    ).toEqual([
      ["payments_api__get_invoice", ["Explore", "Launch"]],
      ["payments_api__refund_payment", ["Explore", "Launch"]],
    ]);
    expect(
      all.documents.map(({ environment, revision }) => [
        environment?.name ?? null,
        revision,
      ]),
    ).toEqual([
      ["Launch", 0],
      ["Explore", 0],
      [null, 1],
    ]);
    modelText(
      await move({
        ...scope,
        revisions: [
          { environment: launch.id, revision: 0 },
          { environment: explore.id, revision: 0 },
          { environment: null, revision: 1 },
        ],
      }),
    );
    expect(await rulings(servers)).toEqual(before);
    expect((await guardrailsPolicyService.get(organizationId)).content)
      .toBe(`[policy]
version = 2

[[policy.tool]]
name = "ledger__export"
delta = {}
`);
    for (const environment of [launch.id, explore.id])
      expect(
        (
          await guardrailsPolicyService.getLevel({
            organizationId,
            environment,
          })
        ).content,
      ).toContain('name = "payments_api__refund_payment"');

    // The ledger is in the built-in environment, and now in Launch too:
    // named by either, its rule is copied into Launch and stays in the
    // policy, which rules the built-in environment's ledger.
    const inLaunch = await makeServer({
      organizationId,
      name: "ledger",
      environmentId: launch.id,
    });
    await openappaBatteriesService.recompileOrganizations([organizationId]);
    for (const mcpServerId of [ledger.id, inLaunch.id])
      expect(
        modelText(await preview({ mcpServerId, everyEnvironment: true })),
      ).toMatchObject({
        documents: [{ environment: { name: "Launch" }, revision: 1 }],
        moved: [],
        kept: [
          {
            rule: "ledger__export",
            copiedTo: ["Launch"],
            reasons: [
              "It rules ledger in the Default environment, whose own policy this is.",
            ],
          },
        ],
      });

    // It names a server's rules: alone, or with an environment, it is refused.
    for (const refused of [
      await preview({ everyEnvironment: true }),
      await preview({ environment: launch.id, everyEnvironment: true }),
      await move({ everyEnvironment: true, revisions: [] }),
    ])
      expect(errorText(refused)).toBe(
        "Error: Pass everyEnvironment with mcpServerId: it names the MCP server whose rules move into every environment that has a server of its name.",
      );
  });

  test("one server's name in every environment that has it, by someone who cannot see one of them: the rules move into the environments they see and stay in the policy for the other, which is not named", async ({
    makeUser,
    makeMember,
    makeCustomRole,
  }) => {
    const author = await makeUser();
    const role = await makeCustomRole(organizationId, {
      permission: { guardrailsPolicy: ["read", "update"] },
    });
    await makeMember(author.id, organizationId, { role: role.role });
    const launch = await EnvironmentModel.create({
      organizationId,
      name: "Launch",
    });
    const hidden = await createRestrictedEnvironment({
      organizationId,
      data: { name: "Explore" },
    });
    const inLaunch = await makeServer({
      organizationId,
      name: "payments_api",
      environmentId: launch.id,
    });
    await makeServer({
      organizationId,
      name: "payments_api",
      environmentId: hidden.id,
    });
    await guardrailsPolicyService.update({
      organizationId,
      userId: adminId,
      content: ROOT,
      expectedRevision: 0,
    });
    await openappaBatteriesService.recompileOrganizations([organizationId]);
    // The author may read Launch's server in the MCP registry.
    const registry = await ResourcePermissionPolicyModel.find({
      organizationId,
      resource: "mcpRegistry",
      scope: inLaunch.id,
    });
    await ResourcePermissionPolicyModel.replace({
      organizationId,
      resource: "mcpRegistry",
      scope: inLaunch.id,
      revision: registry?.revision ?? 0,
      grants: [
        ...(registry?.grants ?? []),
        { subject: { type: "user", id: author.id }, actions: ["read"] },
      ],
    });

    const result = modelText(
      await moves(author.id).preview({
        mcpServerId: inLaunch.id,
        everyEnvironment: true,
      }),
    );
    expect(
      result.documents.map(({ environment }) => environment?.name),
    ).toEqual(["Launch"]);
    expect(result).toMatchObject({
      moved: [],
      kept: [
        {
          rule: "payments_api__get_invoice",
          copiedTo: ["Launch"],
          reasons: [
            "MCP servers in an environment you cannot see still follow it from Default's policy.",
          ],
        },
        { rule: "payments_api__refund_payment", copiedTo: ["Launch"] },
      ],
    });
    expect(JSON.stringify(result)).not.toContain("Explore");
  });

  test("a server the built-in environment and another environment have: its rules are copied into the other environment's policy and stay in the policy, for the built-in environment's server", async () => {
    const launch = await EnvironmentModel.create({
      organizationId,
      name: "Launch",
    });
    const inLaunch = await makeServer({
      organizationId,
      name: "payments_api",
      environmentId: launch.id,
    });
    await makeServer({
      organizationId,
      name: "payments_api",
      environmentId: null,
    });
    await makeServer({ organizationId, name: "ledger", environmentId: null });
    await guardrailsPolicyService.update({
      organizationId,
      userId: adminId,
      content: ROOT,
      expectedRevision: 0,
    });
    await openappaBatteriesService.recompileOrganizations([organizationId]);
    const servers = {
      default: ["payments_api"],
      [launch.id]: ["payments_api"],
    };
    const before = await rulings(servers);
    const { preview, move } = moves(adminId);
    const stays =
      "It rules payments_api in the Default environment, whose own policy this is.";

    const all = modelText(await preview());
    expect(all).toMatchObject({
      documents: [
        { environment: { id: launch.id, name: "Launch" }, revision: 0 },
      ],
      moved: [],
      kept: [
        {
          rule: "payments_api__get_invoice",
          copiedTo: ["Launch"],
          reasons: [stays],
        },
        {
          rule: "payments_api__refund_payment",
          copiedTo: ["Launch"],
          reasons: [stays],
        },
      ],
    });
    // One server's says the same.
    expect(modelText(await preview({ mcpServerId: inLaunch.id })).kept).toEqual(
      all.kept,
    );
    modelText(
      await move({ revisions: [{ environment: launch.id, revision: 0 }] }),
    );
    expect((await guardrailsPolicyService.get(organizationId)).content).toBe(
      ROOT,
    );
    expect(
      (
        await guardrailsPolicyService.getLevel({
          organizationId,
          environment: launch.id,
        })
      ).content,
    ).toContain('name = "payments_api__refund_payment"');
    expect(await rulings(servers)).toEqual(before);

    // Launch holds its copies now: the next move has nothing to write.
    expect(modelText(await preview()).documents).toEqual([]);
  });

  test("the built-in environment's validations that call a moved server go along, and leave once every environment holds them and the policy keeps no rule for their calls", async () => {
    const { launch, explore, payments } = await setUp();
    const { preview, move } = moves(adminId);
    const refund = [
      "# Refunds are stopped",
      "mcp/payments_api/refund_payment {}",
      "expect deny",
      "",
    ].join("\n");
    const mixed = [
      "mcp/payments_api/get_invoice {}",
      "expect allow",
      "mcp/ledger/export {}",
      "expect allow",
      "",
    ].join("\n");
    const ledger = "mcp/ledger/export {}\nexpect allow\n";
    const seeded = await OpenAppaPolicyTestsModel.saveLocal({
      organizationId,
      files: [
        { path: "traces/ledger.appa", content: ledger },
        { path: "traces/mixed.appa", content: mixed },
        { path: "traces/refund.appa", content: refund },
      ],
      expectedVersion: "empty",
    });
    const saved = async () =>
      (await OpenAppaPolicyTestsModel.find(organizationId))?.files.map(
        (file) => file.path,
      );

    // Launch's payments_api: its rules are copied, and so are the
    // validations that call it. They stay the built-in environment's too:
    // Explore has the server and no copy, and the policy still holds the
    // rules.
    const one = modelText(await preview({ mcpServerId: payments.id }));
    expect(one.validations).toEqual({
      version: seeded?.version,
      copied: [
        { file: "traces/mixed.appa", to: "Launch" },
        { file: "traces/refund.appa", to: "Launch" },
      ],
      removed: [],
      kept: [
        {
          file: "traces/mixed.appa",
          reasons: [
            "it calls `mcp/ledger/export`, which Default's policy rules",
            "Explore has a server it calls and holds no validation of its name",
            "Default's policy keeps a rule, `payments_api__get_invoice`, for payments_api's get_invoice",
          ],
        },
        {
          file: "traces/refund.appa",
          reasons: [
            "Explore has a server it calls and holds no validation of its name",
            "Default's policy keeps a rule, `payments_api__refund_payment`, for payments_api's refund_payment",
          ],
        },
      ],
    });
    expect(one.instruction).toContain("`move.validationsVersion`");
    // The move takes the validations the preview showed, and no others.
    expect(
      errorText(
        await move({
          mcpServerId: payments.id,
          revisions: [{ environment: launch.id, revision: 0 }],
        }),
      ),
    ).toContain("Preview the move again");
    expect(await saved()).toHaveLength(3);
    modelText(
      await move({
        mcpServerId: payments.id,
        revisions: [{ environment: launch.id, revision: 0 }],
        validationsVersion: seeded?.version,
      }),
    );
    expect(await saved()).toEqual([
      `environments/${launch.id}/traces/mixed.appa`,
      `environments/${launch.id}/traces/refund.appa`,
      "traces/ledger.appa",
      "traces/mixed.appa",
      "traces/refund.appa",
    ]);

    // Explore's: the rules leave the policy, and the validation that calls
    // payments_api alone leaves the built-in environment's with them. The
    // one that also calls the ledger stays: the ledger is in the built-in
    // environment, whose policy rules it.
    const second = modelText(await preview({ environment: explore.id }));
    const version = (await OpenAppaPolicyTestsModel.find(organizationId))
      ?.version;
    expect(second.validations).toEqual({
      version,
      copied: [
        { file: "traces/mixed.appa", to: "Explore" },
        { file: "traces/refund.appa", to: "Explore" },
      ],
      removed: ["traces/refund.appa"],
      kept: [
        {
          file: "traces/mixed.appa",
          reasons: [
            "it calls `mcp/ledger/export`, which Default's policy rules",
          ],
        },
      ],
    });
    modelText(
      await move({
        environment: explore.id,
        revisions: [
          { environment: explore.id, revision: 0 },
          { environment: null, revision: 1 },
        ],
        validationsVersion: version,
      }),
    );
    const after = await OpenAppaPolicyTestsModel.find(organizationId);
    expect(after?.files.map((file) => file.path)).toEqual(
      [
        `environments/${explore.id}/traces/mixed.appa`,
        `environments/${explore.id}/traces/refund.appa`,
        `environments/${launch.id}/traces/mixed.appa`,
        `environments/${launch.id}/traces/refund.appa`,
        "traces/ledger.appa",
        "traces/mixed.appa",
      ].sort(),
    );
    expect(
      after?.files.find(
        (file) => file.path === `environments/${explore.id}/traces/refund.appa`,
      )?.content,
    ).toBe(refund);
  });

  test("a move stops before the rules leave the policy when an environment's copy changed after the move saved it: the policy keeps its rules, so the environment is never left without them", async () => {
    const { launch, explore } = await setUp();
    const { preview, move } = moves(adminId);
    const first = modelText(await preview());
    const levelOf = (environment: string) =>
      guardrailsPolicyService.getLevel({ organizationId, environment });

    // Someone else empties Explore's policy once the move has saved its
    // copy there, before the move saves the policy itself.
    const update = guardrailsPolicyService.update.bind(guardrailsPolicyService);
    const raced = vi
      .spyOn(guardrailsPolicyService, "update")
      .mockImplementationOnce(async (params) => {
        const copied = await levelOf(explore.id);
        expect(copied.content).toContain(
          'name = "payments_api__refund_payment"',
        );
        await guardrailsPolicyService.saveLevel({
          organizationId,
          userId: adminId,
          environment: explore.id,
          content: "",
          expectedRevision: copied.revision,
        });
        return update(params);
      });
    const stopped = await move({
      revisions: first.documents.map(({ environment, revision }) => ({
        environment: environment?.id ?? null,
        revision,
      })),
    });
    raced.mockRestore();
    expect(errorText(stopped)).toBe(
      "Error: The Guardrails policy changed while the rules were being moved, so the move stopped. The environments' policies saved so far hold copies of the rules, which rule calls as before. Preview the move again to finish it.",
    );
    // The policy still holds the rules Explore follows now.
    expect(await guardrailsPolicyService.get(organizationId)).toMatchObject({
      revision: 1,
      content: ROOT,
    });
    expect((await levelOf(explore.id)).content).toBe("");
    expect((await levelOf(launch.id)).content).toContain(
      'name = "payments_api__refund_payment"',
    );
  });

  test("a move that stops after the environments' policies were saved is finished by the next preview and move, which take the validations along then: copied into the environments, and out of the built-in environment's", async () => {
    const { launch, explore } = await setUp();
    const { preview, move } = moves(adminId);
    const servers = {
      default: ["ledger"],
      [launch.id]: ["payments_api"],
      [explore.id]: ["payments_api"],
    };
    const before = await rulings(servers);
    const refund = "mcp/payments_api/refund_payment {}\nexpect deny\n";
    const seeded = await OpenAppaPolicyTestsModel.saveLocal({
      organizationId,
      files: [{ path: "traces/refund.appa", content: refund }],
      expectedVersion: "empty",
    });
    const along = {
      copied: [{ file: "traces/refund.appa", to: "Explore and Launch" }],
      removed: ["traces/refund.appa"],
      kept: [],
    };
    const revisionsOf = (plan: { documents: MovedDocument[] }) =>
      plan.documents.map(({ environment, revision }) => ({
        environment: environment?.id ?? null,
        revision,
      }));
    const levelOf = (environment: string) =>
      guardrailsPolicyService.getLevel({ organizationId, environment });

    const first = modelText(await preview());
    expect(first.validations).toEqual({ version: seeded?.version, ...along });

    // Someone else saves the policy while the move is saving the
    // environments': the policy's own save then finds it changed.
    const update = guardrailsPolicyService.update.bind(guardrailsPolicyService);
    const raced = vi
      .spyOn(guardrailsPolicyService, "update")
      .mockImplementationOnce(async (params) => {
        await update({
          organizationId,
          userId: adminId,
          content: `${ROOT}\n# Reviewed.\n`,
          expectedRevision: 1,
        });
        return update(params);
      });
    const stopped = await move({
      revisions: revisionsOf(first),
      validationsVersion: seeded?.version,
    });
    raced.mockRestore();
    expect(errorText(stopped)).toBe(
      "Error: The Guardrails policy changed while the rules were being moved, so the move stopped. The environments' policies saved so far hold copies of the rules, which rule calls as before. Preview the move again to finish it.",
    );
    // The environments hold their copies, the policy its rules, and the
    // validations are the built-in environment's as before.
    expect((await levelOf(launch.id)).content).toContain(
      'name = "payments_api__refund_payment"',
    );
    expect((await levelOf(explore.id)).content).toContain(
      'name = "payments_api__refund_payment"',
    );
    expect(await guardrailsPolicyService.get(organizationId)).toMatchObject({
      revision: 2,
      content: `${ROOT}\n# Reviewed.\n`,
    });
    expect(await OpenAppaPolicyTestsModel.find(organizationId)).toMatchObject({
      version: seeded?.version,
      files: [{ path: "traces/refund.appa" }],
    });
    expect(await rulings(servers)).toEqual(before);

    // The next move writes no environment's policy: each holds the rules
    // already. The validations still go along with the rules that leave.
    const second = modelText(await preview());
    expect(second.documents.map(({ path }) => path)).toEqual([
      "organization.appa.toml",
    ]);
    expect(second.kept).toEqual([]);
    expect(second.validations).toEqual({ version: seeded?.version, ...along });
    const finished = modelText(
      await move({
        revisions: revisionsOf(second),
        validationsVersion: seeded?.version,
      }),
    );
    expect(finished.validations).toEqual(along);
    const after = await OpenAppaPolicyTestsModel.find(organizationId);
    expect(after?.files).toEqual(
      [
        {
          path: `environments/${explore.id}/traces/refund.appa`,
          content: refund,
        },
        {
          path: `environments/${launch.id}/traces/refund.appa`,
          content: refund,
        },
      ].sort((a, b) => a.path.localeCompare(b.path)),
    );
    expect(
      (await guardrailsPolicyService.get(organizationId)).content,
    ).not.toContain('name = "payments_api__');
    expect(await rulings(servers)).toEqual(before);
  });

  test("a move is refused, with what to pass, when the validations' version is left out or is not the saved one, and saves nothing; the move's result tells of the validations without a version", async () => {
    const { launch, payments } = await setUp();
    const { preview, move } = moves(adminId);
    const refund = {
      path: "traces/refund.appa",
      content: "mcp/payments_api/refund_payment {}\nexpect deny\n",
    };
    const seeded = await OpenAppaPolicyTestsModel.saveLocal({
      organizationId,
      files: [refund],
      expectedVersion: "empty",
    });
    const previewed = modelText(await preview({ mcpServerId: payments.id }));
    expect(previewed.validations).toMatchObject({ version: seeded?.version });
    const args = {
      mcpServerId: payments.id,
      revisions: [{ environment: launch.id, revision: 0 }],
    };
    const refused =
      "Error: The saved validations are not the ones the move was previewed with: they changed since, or the preview's `validations.version` was not passed as `move.validationsVersion`. Preview the move again and pass it.";

    // Left out, empty as a model fills an unused field, null, and another's.
    for (const version of [
      {},
      { validationsVersion: "" },
      { validationsVersion: null },
      { validationsVersion: "00000000-0000-4000-8000-000000000000" },
    ])
      expect(errorText(await move({ ...args, ...version }))).toBe(refused);
    // Saved again since the preview: its version names what no longer is.
    const changed = await OpenAppaPolicyTestsModel.saveLocal({
      organizationId,
      files: [
        {
          path: "traces/ledger.appa",
          content: "mcp/ledger/export {}\nexpect allow\n",
        },
        refund,
      ],
      expectedVersion: seeded?.version ?? "",
    });
    expect(
      errorText(await move({ ...args, validationsVersion: seeded?.version })),
    ).toBe(refused);
    expect(
      (
        await guardrailsPolicyService.getLevel({
          organizationId,
          environment: launch.id,
        })
      ).revision,
    ).toBe(0);
    expect(await OpenAppaPolicyTestsModel.find(organizationId)).toMatchObject({
      version: changed?.version,
      files: [{ path: "traces/ledger.appa" }, { path: "traces/refund.appa" }],
    });

    // Previewed again, it goes with the version that preview names; its
    // result names none, since that version is the one it replaced.
    const again = modelText(await preview({ mcpServerId: payments.id }));
    expect(again.validations).toMatchObject({ version: changed?.version });
    const result = await move({
      ...args,
      validationsVersion: changed?.version,
    });
    const along = {
      copied: [{ file: "traces/refund.appa", to: "Launch" }],
      removed: [],
      kept: [
        {
          file: "traces/refund.appa",
          reasons: [
            "Explore has a server it calls and holds no validation of its name",
            "Default's policy keeps a rule, `payments_api__refund_payment`, for payments_api's refund_payment",
          ],
        },
      ],
    };
    expect(modelText(result).validations).toEqual(along);
    expect(structured(result).validations).toStrictEqual(along);
    const saved = await OpenAppaPolicyTestsModel.find(organizationId);
    expect(saved?.version).not.toBe(changed?.version);
    expect(saved?.files.map((file) => file.path)).toEqual([
      `environments/${launch.id}/traces/refund.appa`,
      "traces/ledger.appa",
      "traces/refund.appa",
    ]);
  });

  test("refuses an environment the caller cannot read, or can read and not change; every server's leaves the rules in the policy for an environment the caller cannot see", async ({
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
    });
    await makeServer({ organizationId, name: "ledger", environmentId: null });
    await guardrailsPolicyService.update({
      organizationId,
      userId: adminId,
      content: ROOT,
      expectedRevision: 0,
    });
    const author = await makeUser();
    const role = await makeCustomRole(organizationId, {
      permission: { guardrailsPolicy: ["read", "update"] },
    });
    await makeMember(author.id, organizationId, { role: role.role });
    const { preview, move } = moves(author.id);
    const scope = { environment: launch.id };

    for (const refused of [
      await preview(scope),
      await move({ ...scope, revisions: [] }),
    ])
      expect(errorText(refused)).toBe("Error: Environment not found");
    // Launch's rules stay for Launch, which the author cannot see.
    const all = modelText(await preview());
    expect(all.documents).toEqual([]);
    expect(all.kept).toEqual([
      {
        rule: "payments_api__get_invoice",
        copiedTo: [],
        reasons: [
          "MCP servers in an environment you cannot see still follow it from Default's policy.",
        ],
      },
      expect.objectContaining({ rule: "payments_api__refund_payment" }),
    ]);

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
    expect(errorText(await preview(scope))).toBe(
      "Error: You can read the Guardrails policy of Launch, and not change it. Changing it takes access that lets you deploy MCP servers there.",
    );
    expect(
      errorText(await preview({ ...scope, mcpServerId: launch.id })),
    ).toContain("Pass mcpServerId or environment, not both");
  });

  test("a move by someone who may change Launch and only read Explore, whose policy holds the rule already, copies the built-in environment's validation into Launch alone: Explore gets no copy, and the validation stays the built-in environment's, with why", async ({
    makeUser,
    makeMember,
    makeCustomRole,
  }) => {
    const author = await makeUser();
    const role = await makeCustomRole(organizationId, {
      permission: { guardrailsPolicy: ["read", "update"] },
    });
    await makeMember(author.id, organizationId, { role: role.role });
    // Launch is open to the organization; Explore only lets the author read.
    const launch = await EnvironmentModel.create({
      organizationId,
      name: "Launch",
    });
    const explore = await EnvironmentModel.create({
      organizationId,
      name: "Explore",
      initialPermissionGrants: [
        { subject: { type: "user", id: author.id }, actions: ["read"] },
      ],
    });
    await makeServer({
      organizationId,
      name: "payments_api",
      environmentId: launch.id,
    });
    const inExplore = await makeServer({
      organizationId,
      name: "payments_api",
      environmentId: explore.id,
    });
    const root = `[policy]
version = 2

[[policy.tool]]
name = "payments_api__refund_payment"
requires = { attention = ["blocked"] }
`;
    await guardrailsPolicyService.update({
      organizationId,
      userId: adminId,
      content: root,
      expectedRevision: 0,
    });
    await openappaBatteriesService.recompileOrganizations([organizationId]);
    // An admin moved Explore's server before: Explore's policy holds the
    // rule, which stayed in the policy for Launch.
    const admin = moves(adminId);
    expect(
      modelText(await admin.preview({ mcpServerId: inExplore.id })),
    ).toMatchObject({
      documents: [{ environment: { name: "Explore" }, revision: 0 }],
      kept: [{ rule: "payments_api__refund_payment", copiedTo: ["Explore"] }],
    });
    modelText(
      await admin.move({
        mcpServerId: inExplore.id,
        revisions: [{ environment: explore.id, revision: 0 }],
      }),
    );
    const refund = "mcp/payments_api/refund_payment {}\nexpect deny\n";
    const seeded = await OpenAppaPolicyTestsModel.saveLocal({
      organizationId,
      files: [{ path: "traces/refund.appa", content: refund }],
      expectedVersion: "empty",
    });

    const { preview, move } = moves(author.id);
    expect(
      Object.fromEntries(
        (
          await guardrailsPolicyService.listEnvironments({
            organizationId,
            userId: author.id,
          })
        ).map(({ name, canUpdate }) => [name, canUpdate]),
      ),
    ).toEqual({ Default: true, Launch: true, Explore: false });
    // Every server's: Launch gets the rule, Explore holds it, so it leaves
    // the policy and nothing is written into Explore.
    const all = modelText(await preview());
    expect(all).toMatchObject({
      documents: [
        { environment: { id: launch.id, name: "Launch" }, revision: 0 },
        { environment: null, path: "organization.appa.toml", revision: 1 },
      ],
      moved: [{ rule: "payments_api__refund_payment", to: ["Launch"] }],
      kept: [],
    });
    const along = {
      copied: [{ file: "traces/refund.appa", to: "Launch" }],
      removed: [],
      kept: [
        {
          file: "traces/refund.appa",
          reasons: [
            "Explore has a server it calls and holds no validation of its name",
          ],
        },
      ],
    };
    expect(all.validations).toEqual({ version: seeded?.version, ...along });

    const moved = modelText(
      await move({
        revisions: all.documents.map(({ environment, revision }) => ({
          environment: environment?.id ?? null,
          revision,
        })),
        validationsVersion: seeded?.version,
      }),
    );
    expect(moved.validations).toEqual(along);
    expect(
      (await guardrailsPolicyService.get(organizationId)).content,
    ).not.toContain("payments_api__refund_payment");
    // Explore's own validations are untouched, and the organization's is
    // still checked there.
    expect(
      (await OpenAppaPolicyTestsModel.find(organizationId))?.files,
    ).toEqual([
      {
        path: `environments/${launch.id}/traces/refund.appa`,
        content: refund,
      },
      { path: "traces/refund.appa", content: refund },
    ]);
  });

  test("a move at a revision that changed since the preview saves nothing, and with Git sync there is none before a first accepted commit", async () => {
    const { launch } = await setUp();
    const { preview, move } = moves(adminId);
    const previewed = modelText(await preview());
    const revisions = previewed.documents.map(({ environment, revision }) => ({
      environment: environment?.id ?? null,
      revision,
    }));
    expect(revisions).toContainEqual({ environment: null, revision: 1 });
    await guardrailsPolicyService.update({
      organizationId,
      userId: adminId,
      content: `${ROOT}\n# Reviewed.\n`,
      expectedRevision: 1,
    });

    expect(errorText(await move({ revisions }))).toBe(
      "Error: The Guardrails policy changed since the move was previewed. Preview the move again.",
    );
    expect(
      (
        await guardrailsPolicyService.getLevel({
          organizationId,
          environment: launch.id,
        })
      ).revision,
    ).toBe(0);

    await OpenAppaGithubSyncModel.save(organizationId, {
      repo: "acme/policies",
      ref: null,
      path: "organization.appa.toml",
      interval: "1h",
      githubPatId: null,
      githubAppConfigId: null,
    });
    // With Git sync the move is planned on the commit it accepted: before
    // the first one, there is nothing to plan on.
    for (const refused of [await preview(), await move({ revisions })])
      expect(errorText(refused)).toBe(
        "Error: GitHub has changed since the last policy sync. Sync the policy, then review the new revision.",
      );
  });

  test("a rule for a client's own tool LLM proxy traffic has shown stays in the policy through the move, named only to whoever may know the tool", async ({
    makeUser,
    makeMember,
    makeCustomRole,
  }) => {
    const { launch, explore } = await setUp();
    // payments_api in the registry has no archive tool; a client's own has.
    const content = `${ROOT}
[[policy.tool]]
name = "payments_api__archive"
requires = { trust = "trusted" }
`;
    await guardrailsPolicyService.update({
      organizationId,
      userId: adminId,
      content,
      expectedRevision: 1,
    });
    await ToolModel.bulkCreateProxyToolsIfNotExists(
      [{ name: "payments_api__archive", description: "Archive a payment." }],
      agent.id,
    );
    await ToolObservationModel.recordObservations({
      toolNames: ["payments_api__archive"],
      userId: adminId,
    });
    expect(await ToolModel.findClientToolNames(organizationId)).toEqual([
      "payments_api__archive",
    ]);
    const servers = {
      default: ["ledger"],
      [launch.id]: ["payments_api"],
      [explore.id]: ["payments_api"],
    };
    const before = await rulings(servers);
    const { preview, move } = moves(adminId);

    const previewed = modelText(await preview());
    expect(previewed.kept).toEqual([
      {
        rule: "payments_api__archive",
        // In the order the environments' ids sort.
        copiedTo: expect.arrayContaining(["Explore", "Launch"]),
        reasons: [
          "LLM proxy traffic has shown payments_api__archive, a client's own tool that only Default's policy can rule.",
        ],
      },
    ]);
    // Someone who has not seen the tool is told why, not its name.
    const author = await makeUser();
    const role = await makeCustomRole(organizationId, {
      permission: { guardrailsPolicy: ["read", "update"] },
    });
    await makeMember(author.id, organizationId, { role: role.role });
    expect(
      (
        modelText(await moves(author.id).preview()).kept as Array<{
          reasons: string[];
        }>
      )[0]?.reasons,
    ).toEqual([
      "LLM proxy traffic has shown a client's own tool it rules, which only Default's policy can rule.",
    ]);

    modelText(
      await move({
        revisions: previewed.documents.map(({ environment, revision }) => ({
          environment: environment?.id ?? null,
          revision,
        })),
      }),
    );
    expect(await rulings(servers)).toEqual(before);
    // The ledger's rule stays too: the ledger is in the built-in environment.
    expect((await guardrailsPolicyService.get(organizationId)).content)
      .toBe(`[policy]
version = 2

[[policy.tool]]
name = "ledger__export"
delta = {}

[[policy.tool]]
name = "payments_api__archive"
requires = { trust = "trusted" }
`);
  });

  test("a move goes alone, and a call without it changes one policy's text as before", async () => {
    const { launch } = await setUp();
    const call = as(adminId);
    const edit = {
      edits: [{ oldText: "# Invoices are read by anyone.\n", newText: "" }],
    };

    // What a change to one policy's text takes is refused beside `move`.
    for (const [tool, args] of [
      [PREVIEW, { move: {}, ...edit }],
      [PREVIEW, { move: {}, content: ROOT }],
      [PREVIEW, { move: {}, expectedRevision: 1 }],
      [PREVIEW, { move: { environment: launch.id }, environment: launch.id }],
      [UPDATE, { move: { revisions: [] }, ...edit, expectedRevision: 1 }],
      [UPDATE, { move: { revisions: [] }, environment: "default" }],
    ] as const)
      expect(errorText(await call(tool, args))).toBe(
        "Error: Pass `move` alone: a move writes each policy's text itself, so it takes no edits, content, expectedRevision or environment, and names its environment inside `move`. To change one policy's text, leave `move` out.",
      );
    expect((await guardrailsPolicyService.get(organizationId)).revision).toBe(
      1,
    );
    // The empty values a model fills unused fields with read as omitted.
    expect(
      modelText(
        await call(PREVIEW, {
          move: {},
          content: "",
          edits: [],
          environment: "",
        }),
      ).documents,
    ).toHaveLength(3);

    // Without `move`, or with null, a call changes one policy's text.
    expect(
      structured(
        await call(PREVIEW, { ...edit, expectedRevision: 1, move: null }),
      ),
    ).toMatchObject({
      stage: "preview",
      delivery: "revision",
      path: "organization.appa.toml",
      valid: true,
      changed: { added: 0, removed: 1 },
    });
    expect(
      structured(await call(UPDATE, { ...edit, expectedRevision: 1 })),
    ).toMatchObject({ delivery: "revision", revision: 2 });
    // It still needs its revision, and is refused without it as before.
    const missing = await call(PREVIEW, edit);
    expect(errorText(missing)).toContain(
      `Validation error in archestra__${PREVIEW}: expectedRevision: Invalid input: expected number, received undefined`,
    );
    expect(missing._meta).toMatchObject({
      archestraValidation: {
        issues: [{ code: "invalid_type", path: "expectedRevision" }],
      },
    });
    expect(
      errorText(await call(UPDATE, { edits: [{ oldText: 1 }] })),
    ).toContain(
      "expectedRevision: Invalid input: expected number, received undefined",
    );
  });
});

// ===

const PREVIEW = "preview_guardrails_policy_change";
const UPDATE = "update_guardrails_policy";

/** An MCP server every member may read, in one environment, with its tools from `TOOLS`. */
async function makeServer(params: {
  organizationId: string;
  name: string;
  environmentId: string | null;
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
  for (const tool of TOOLS[params.name] ?? [])
    await ToolModel.createToolIfNotExists({
      name: `${params.name}__${tool}`,
      description: "tool",
      parameters: {},
      catalogId: catalog.id,
    });
  return catalog;
}

type MovedDocument = {
  environment: { id: string; name: string } | null;
  path: string;
  revision: number;
  diff: string;
};

function structured(result: CallToolResult): Record<string, unknown> {
  expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
  return result.structuredContent as Record<string, unknown>;
}

/** What the chat model reads: the text block, not structuredContent. */
function modelText(result: CallToolResult): Record<string, unknown> & {
  documents: MovedDocument[];
  instruction: string;
  kept: unknown[];
} {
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
