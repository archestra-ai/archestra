/**
 * Git sync reads each environment's own policy from the policy repository: a
 * folder of its own under `environments/`, found by the manifest there and
 * never by the folder's name, whose `appa.toml` is the environment's level
 * and whose `mcp/*.toml` are its own servers' files. The production engine
 * decides calls over what a pull composes.
 */
import config from "@/config";
import EnvironmentModel from "@/models/environment";
import GuardrailsEnvironmentPolicyModel from "@/models/guardrails-environment-policy";
import GuardrailsPolicyModel from "@/models/guardrails-policy";
import InternalMcpCatalogModel from "@/models/internal-mcp-catalog";
import OpenAppaGithubSyncModel from "@/models/openappa-github-sync";
import ToolModel from "@/models/tool";
import { openappaBatteriesService } from "@/openappa/batteries";
import { asRecord, parsePolicyToml } from "@/openappa/policy-text";
import { guardrailsPolicyService } from "@/services/guardrails-policy";
import { syncAppaGithubPolicy } from "@/services/openappa-github-sync";
import { expect, test } from "@/test";
import { setupTestCacheManager } from "@/test/cache-manager";
import { useMswServer } from "@/test/msw";
import {
  connectPublicPolicy,
  manifest,
  servePolicyRepository,
} from "@/test/openappa-policy-repository";

const server = useMswServer();
setupTestCacheManager();

const FIRST = "1".repeat(40);
const SECOND = "2".repeat(40);
const THIRD = "3".repeat(40);
const FOURTH = "4".repeat(40);
const FIFTH = "5".repeat(40);

const BLOCKED = 'requires = { attention = ["blocked"] }';
const rule = (name: string, requires = "delta = {}") =>
  `[[policy.tool]]\nname = "${name}"\n${requires}\n`;

/** The organization's policy: every environment's payments_api follows its server file. */
const ROOT = `include = ["mcp/*.toml"]\n\n[policy]\nversion = 2\n`;
/** The root's server file: refunds and invoices run, no ledger export anywhere. */
const ROOT_SERVER_FILE = `[policy]\nversion = 2\n\n${rule("payments_api__refund_payment")}\n${rule("payments_api__get_invoice")}\n${rule("payments_api__export_ledger", BLOCKED)}`;

test("a pull saves each environment folder's level as written, and that environment's calls are ruled by it, its own server files governing its servers alone while the root's govern every environment's; a change to such a file alone recomposes", async ({
  makeOrganization,
}) => {
  config.openappa.enabled = true;
  const organizationId = (await makeOrganization()).id;
  const { launch, explore } = await environmentsWithServers(organizationId);
  // Launch's own: no invoices read there, and its server file stops refunds.
  const level = `include = ["mcp/*.toml"]\n\n# No invoices in Launch.\n${rule("payments_api__get_invoice", BLOCKED)}`;
  const state = {
    head: FIRST,
    commits: {
      [FIRST]: {
        "appa.toml": ROOT,
        "mcp/payments_api.toml": ROOT_SERVER_FILE,
        "environments/launch/environment.toml": manifest({
          id: launch.id,
          name: "Launch",
          organizationId,
        }),
        "environments/launch/appa.toml": level,
        "environments/launch/mcp/payments_api.toml": `[policy]\nversion = 2\n\n${rule("payments_api__refund_payment", BLOCKED)}`,
      },
    } as Record<string, Record<string, string>>,
  };
  servePolicyRepository(server, state);
  await connectPublicPolicy(organizationId);

  await syncAppaGithubPolicy(organizationId);
  expect(await OpenAppaGithubSyncModel.find(organizationId)).toMatchObject({
    sourceCommit: FIRST,
    lastSyncError: null,
  });
  // The level is stored as the repository holds it, by the environment's id.
  expect(
    await GuardrailsEnvironmentPolicyModel.findLatest({
      organizationId,
      environmentRef: launch.id,
    }),
  ).toMatchObject({ revision: 1, content: level, updatedBy: null });
  // Explore has no folder, and so no level.
  expect(
    await GuardrailsEnvironmentPolicyModel.findLatest({
      organizationId,
      environmentRef: explore.id,
    }),
  ).toBeNull();
  // The files Launch's level includes are listed with their text, each under
  // its path in Launch's folder; an environment that includes none has none.
  expect(
    await guardrailsPolicyService.levelFiles({
      organizationId,
      environment: launch.id,
    }),
  ).toEqual({
    files: [
      {
        path: "environments/launch/mcp/payments_api.toml",
        name: "mcp/payments_api.toml",
        mcpServerRules: true,
        content: `[policy]\nversion = 2\n\n${rule("payments_api__refund_payment", BLOCKED)}`,
      },
    ],
  });
  expect(
    await guardrailsPolicyService.levelFiles({
      organizationId,
      environment: explore.id,
    }),
  ).toEqual({ files: [] });

  const inLaunch = `payments_api.${launch.id}`;
  const inExplore = `payments_api.${explore.id}`;
  expect(
    await failedCalls(organizationId, {
      // Launch's server file wins over the root's for the tool it names.
      [`${inLaunch}__refund_payment`]: "deny",
      // Launch's own rule.
      [`${inLaunch}__get_invoice`]: "deny",
      // The root's server file covers what Launch does not rule.
      [`${inLaunch}__export_ledger`]: "deny",
      // Launch's server file is not Explore's: the root's file alone.
      [`${inExplore}__refund_payment`]: "allow",
      [`${inExplore}__get_invoice`]: "allow",
      [`${inExplore}__export_ledger`]: "deny",
    }),
  ).toEqual([]);

  // What each environment follows, under the servers' plain names: Launch's
  // view holds its own server file's rule, folded in.
  const launchView = await effectiveView(organizationId, launch.id);
  expect(launchView).not.toContain(launch.id);
  expect(firstRule(launchView, "payments_api__refund_payment")).toMatchObject({
    requires: { attention: ["blocked"] },
  });
  expect(firstRule(launchView, "payments_api__get_invoice")).toMatchObject({
    requires: { attention: ["blocked"] },
  });
  const exploreView = await effectiveView(organizationId, explore.id);
  expect(firstRule(exploreView, "payments_api__refund_payment")).toEqual({
    name: "payments_api__refund_payment",
    delta: {},
  });

  // A commit that changes Launch's server file alone: the level's text and
  // revision stay, and the composition reads the file at the new commit.
  state.commits[SECOND] = {
    ...state.commits[FIRST],
    "environments/launch/mcp/payments_api.toml": `[policy]\nversion = 2\n\n${rule("payments_api__refund_payment")}`,
  };
  state.head = SECOND;
  await syncAppaGithubPolicy(organizationId);
  expect(
    (await OpenAppaGithubSyncModel.find(organizationId))?.sourceCommit,
  ).toBe(SECOND);
  expect(
    (
      await GuardrailsEnvironmentPolicyModel.findLatest({
        organizationId,
        environmentRef: launch.id,
      })
    )?.revision,
  ).toBe(1);
  expect(
    await failedCalls(organizationId, {
      [`${inLaunch}__refund_payment`]: "allow",
      [`${inLaunch}__get_invoice`]: "deny",
      [`${inExplore}__refund_payment`]: "allow",
    }),
  ).toEqual([]);
  // The file is listed as the new commit holds it.
  expect(
    (
      await guardrailsPolicyService.levelFiles({
        organizationId,
        environment: launch.id,
      })
    ).files.map((file) => file.content),
  ).toEqual([
    `[policy]\nversion = 2\n\n${rule("payments_api__refund_payment")}`,
  ]);
});

test("a folder is found by its manifest's id, so an environment renamed in Archestra keeps reading its old folder; a folder marked deleted is left out, and an environment without a folder keeps the level it has", async ({
  makeOrganization,
  makeAdmin,
  makeMember,
}) => {
  config.openappa.enabled = true;
  const organizationId = (await makeOrganization()).id;
  const admin = await makeAdmin();
  await makeMember(admin.id, organizationId, { role: "admin" });
  const { launch, explore } = await environmentsWithServers(organizationId);
  // Saved before Git sync: Explore's own level.
  const exploreLevel = rule("payments_api__get_invoice", BLOCKED);
  await guardrailsPolicyService.updateLevel({
    organizationId,
    userId: admin.id,
    environment: explore.id,
    content: exploreLevel,
    expectedRevision: 0,
  });

  // Renamed in Archestra since its folder was written.
  await EnvironmentModel.update({
    id: launch.id,
    organizationId,
    name: "Production",
  });
  const launchLevel = rule("payments_api__refund_payment", BLOCKED);
  servePolicyRepository(server, {
    head: FIRST,
    commits: {
      [FIRST]: {
        "appa.toml": ROOT,
        "mcp/payments_api.toml": ROOT_SERVER_FILE,
        "environments/launch/environment.toml": manifest({
          id: launch.id.toUpperCase(),
          name: "Launch",
          organizationId,
        }),
        "environments/launch/appa.toml": launchLevel,
        // Explore was deleted in Archestra once, as its manifest says: its
        // folder is left out, whatever it holds.
        "environments/explore/environment.toml": manifest({
          id: explore.id,
          name: "Explore",
          organizationId,
          deleted: true,
        }),
        "environments/explore/appa.toml": rule(
          "payments_api__refund_payment",
          BLOCKED,
        ),
      },
    },
  });
  await connectPublicPolicy(organizationId);
  await syncAppaGithubPolicy(organizationId);
  expect(
    (await OpenAppaGithubSyncModel.find(organizationId))?.lastSyncError,
  ).toBeNull();

  const latest = (environmentRef: string) =>
    GuardrailsEnvironmentPolicyModel.findLatest({
      organizationId,
      environmentRef,
    });
  expect(await latest(launch.id)).toMatchObject({
    revision: 1,
    content: launchLevel,
  });
  expect(await latest(explore.id)).toMatchObject({
    revision: 1,
    content: exploreLevel,
  });
  expect(
    await failedCalls(organizationId, {
      [`payments_api.${launch.id}__refund_payment`]: "deny",
      [`payments_api.${launch.id}__get_invoice`]: "allow",
      // Explore's stored level, not the deleted folder's.
      [`payments_api.${explore.id}__refund_payment`]: "allow",
      [`payments_api.${explore.id}__get_invoice`]: "deny",
    }),
  ).toEqual([]);
});

test("a commit whose folders cannot be read as environments' is refused, and the accepted policy and levels stay: two folders for one environment, a level with no manifest, a manifest that cannot be read", async ({
  makeOrganization,
}) => {
  config.openappa.enabled = true;
  const organizationId = (await makeOrganization()).id;
  const { launch } = await environmentsWithServers(organizationId);
  const launchManifest = manifest({
    id: launch.id,
    name: "Launch",
    organizationId,
  });
  const level = rule("payments_api__refund_payment", BLOCKED);
  const accepted = {
    "appa.toml": ROOT,
    "mcp/payments_api.toml": ROOT_SERVER_FILE,
    "environments/launch/environment.toml": launchManifest,
    "environments/launch/appa.toml": level,
  };
  // Each later commit also changes the root, which stays as accepted.
  const changedRoot = `${ROOT}\n${rule("payments_api__get_invoice", BLOCKED)}`;
  const state = {
    head: FIRST,
    commits: {
      [FIRST]: accepted,
      [SECOND]: {
        ...accepted,
        "appa.toml": changedRoot,
        "environments/launch-copy/environment.toml": launchManifest,
        "environments/launch-copy/appa.toml": "",
      },
      [THIRD]: {
        ...accepted,
        "appa.toml": changedRoot,
        "environments/explore/appa.toml": level,
      },
      [FOURTH]: {
        ...accepted,
        "appa.toml": changedRoot,
        "environments/launch/environment.toml": `id = "${launch.id}"\n`,
      },
    } as Record<string, Record<string, string>>,
  };
  servePolicyRepository(server, state);
  await connectPublicPolicy(organizationId);
  await syncAppaGithubPolicy(organizationId);
  expect(
    (await OpenAppaGithubSyncModel.find(organizationId))?.lastSyncError,
  ).toBeNull();

  const refusals = [
    [
      SECOND,
      `environments/launch and environments/launch-copy are each for the environment "${launch.id}": keep one folder for it.`,
    ],
    [
      THIRD,
      "environments/explore holds files but no environment.toml, so they are no environment's. If the environment's folder was renamed, move these files into the environment's folder; a new environment's folder starts with an environment.toml that holds schema = 1 and the environment's id.",
    ],
    [
      FOURTH,
      "environments/launch/environment.toml: start the file with schema = 1.",
    ],
  ] as const;
  for (const [commit, reason] of refusals) {
    state.head = commit;
    await syncAppaGithubPolicy(organizationId);
    expect(await OpenAppaGithubSyncModel.find(organizationId)).toMatchObject({
      sourceCommit: FIRST,
      lastSyncError: reason,
    });
    await expectAccepted({ organizationId, launchId: launch.id, level });
  }
});

test("a commit whose environment level is not valid is refused, and the accepted policy and levels stay: what only the built-in environment's policy may set, a server file that rules another server, a level that does not compose", async ({
  makeOrganization,
}) => {
  config.openappa.enabled = true;
  const organizationId = (await makeOrganization()).id;
  const { launch } = await environmentsWithServers(organizationId);
  const level = rule("payments_api__refund_payment", BLOCKED);
  const accepted = {
    "appa.toml": ROOT,
    "mcp/payments_api.toml": ROOT_SERVER_FILE,
    "environments/launch/environment.toml": manifest({
      id: launch.id,
      name: "Launch",
      organizationId,
    }),
    "environments/launch/appa.toml": level,
  };
  const state = {
    head: FIRST,
    commits: {
      [FIRST]: accepted,
      [SECOND]: {
        ...accepted,
        "environments/launch/appa.toml": `${level}\n[externals]\ntimeout_ms = 1\n`,
      },
      [THIRD]: {
        ...accepted,
        "environments/launch/appa.toml": `include = ["mcp/*.toml"]\n${level}`,
        "environments/launch/mcp/payments_api.toml": `[policy]\nversion = 2\n\n${rule("github__list_issues", BLOCKED)}`,
      },
      [FOURTH]: {
        ...accepted,
        "environments/launch/appa.toml": `include = ["mcp/payments_api.toml"]\n${level}`,
      },
      [FIFTH]: {
        ...accepted,
        "environments/launch/appa.toml": `[[policy.tool]]\nname = "payments_api__refund_payment"\nannotator = "payments_api.nobody"\n`,
      },
    } as Record<string, Record<string, string>>,
  };
  servePolicyRepository(server, state);
  await connectPublicPolicy(organizationId);
  await syncAppaGithubPolicy(organizationId);
  expect(
    (await OpenAppaGithubSyncModel.find(organizationId))?.lastSyncError,
  ).toBeNull();

  const refusals = [
    [
      SECOND,
      /^environments\/launch\/appa\.toml: \[externals\] is set in Default's policy, which every other environment follows\./,
    ],
    [
      THIRD,
      /^environments\/launch\/mcp\/payments_api\.toml may hold only rules for the tools of the MCP server it is named for .*it sets github__list_issues$/,
    ],
    [
      FOURTH,
      /^include: "environments\/launch\/mcp\/payments_api\.toml" names no file in the policy repository at this commit$/,
    ],
    [
      FIFTH,
      /^The environments' policies under environments\/ do not compose with this policy:\n/,
    ],
  ] as const;
  for (const [commit, reason] of refusals) {
    state.head = commit;
    await syncAppaGithubPolicy(organizationId);
    const row = await OpenAppaGithubSyncModel.find(organizationId);
    expect(row?.sourceCommit).toBe(FIRST);
    expect(row?.lastSyncError).toMatch(reason);
    await expectAccepted({ organizationId, launchId: launch.id, level });
  }
});

// ===

/** Launch and Explore, each with a payments_api server of three tools. */
async function environmentsWithServers(organizationId: string) {
  const launch = await EnvironmentModel.create({
    organizationId,
    name: "Launch",
  });
  const explore = await EnvironmentModel.create({
    organizationId,
    name: "Explore",
  });
  for (const environment of [launch, explore]) {
    const catalog = await InternalMcpCatalogModel.create(
      {
        name: "payments_api",
        serverType: "remote",
        serverUrl: "https://server.example.com/mcp",
        scope: "org",
        environmentId: environment.id,
      },
      { organizationId },
    );
    for (const tool of ["refund_payment", "get_invoice", "export_ledger"])
      await ToolModel.createToolIfNotExists({
        name: `payments_api__${tool}`,
        description: "tool",
        parameters: {},
        catalogId: catalog.id,
      });
  }
  return { launch, explore };
}

/** The policy, Launch's level and the accepted commit, as the first pull left them. */
async function expectAccepted(params: {
  organizationId: string;
  launchId: string;
  level: string;
}) {
  const { organizationId } = params;
  expect(await GuardrailsPolicyModel.findLatest(organizationId)).toMatchObject({
    revision: 1,
    content: ROOT,
  });
  expect(
    await GuardrailsEnvironmentPolicyModel.findLatest({
      organizationId,
      environmentRef: params.launchId,
    }),
  ).toMatchObject({ revision: 1, content: params.level });
}

/**
 * The calls among `calls` the composed policy does not decide as expected,
 * replayed by the production engine. A call is named as it is ruled:
 * `<prefix>.<environment key>__<tool>` for a server told apart.
 */
async function failedCalls(
  organizationId: string,
  calls: Record<string, "allow" | "deny">,
): Promise<string[]> {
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
  return response.files
    .filter((file) => file.status !== "passed")
    .map(
      (file) =>
        `${Object.keys(calls)[Number.parseInt(file.path, 10)]}: ${file.status} ${file.error ?? ""}`,
    );
}

async function effectiveView(
  organizationId: string,
  environment: string,
): Promise<string> {
  return (
    (
      await guardrailsPolicyService.effectiveFor({
        organizationId,
        environment,
      })
    ).content ?? ""
  );
}

/** The first `[[policy.tool]]` entry of a view that names `name`. */
function firstRule(view: string, name: string) {
  const rules = asRecord(parsePolicyToml(view)?.policy)?.tool;
  return (Array.isArray(rules) ? rules : [])
    .map(asRecord)
    .find((entry) => entry?.name === name);
}
