/**
 * With Git sync, moving Default's policy's rules for MCP servers into
 * the environments' own policies is one pull request on the policy
 * repository. Default's validations that call a moved server go
 * along in it: each is copied into the folder of every environment the rules
 * move into, and leaves Default's once nothing at the root needs it.
 */
import config from "@/config";
import EnvironmentModel from "@/models/environment";
import InternalMcpCatalogModel from "@/models/internal-mcp-catalog";
import OpenAppaGithubSyncModel from "@/models/openappa-github-sync";
import ToolModel from "@/models/tool";
import {
  environmentLevelScaffold,
  environmentManifestText,
} from "@/openappa/environment-folders";
import { guardrailsPolicyService } from "@/services/guardrails-policy";
import {
  checkAppaPullRequestsSoon,
  syncAppaGithubPolicy,
} from "@/services/openappa-github-sync";
import {
  moveRootRules,
  previewRootRulesMove,
  type RootRulesMovePlan,
} from "@/services/openappa-root-rules-move";
import { expect, type TestFixtures, test } from "@/test";
import { setupTestCacheManager } from "@/test/cache-manager";
import { useMswServer } from "@/test/msw";
import {
  connectPolicyApp,
  type PolicyRepository,
  type ServedPull,
  servePolicyPullRequests,
  servePolicyRepository,
} from "@/test/openappa-policy-repository";

const server = useMswServer();
setupTestCacheManager();

const FIRST = "1".repeat(40);
const rule = (name: string, requires = "delta = {}") =>
  `[[policy.tool]]\nname = "${name}"\n${requires}\n`;
/** Default's policy: a rule for payments_api of its own, and the servers' files. */
const ROOT = `include = ["mcp/*.toml"]\n\n[policy]\nversion = 2\n\n${rule("payments_api__get_invoice")}`;
const SERVER_FILE = `[policy]\nversion = 2\n\n${rule("payments_api__refund_payment", 'requires = { attention = ["blocked"] }')}`;
/** Calls payments_api alone. Bytes a rewrite would change: trailing spaces, a dash, no last newline. */
const REFUND =
  '# Refunds wait for a person — never an agent  \nmcp/payments_api/refund_payment {\n  payment_id: "pay_123"\n}\nexpect deny';
/** Calls payments_api, and the built-in server, whose rules stay Default's. */
const MIXED =
  "mcp/payments_api/get_invoice {}\nexpect allow\nmcp/archestra/whoami {}\nexpect allow\n";
/** Calls no MCP server. */
const SHELL = "host/shell/run {}\nexpect deny\n";

const MIXED_STAYS =
  "it calls `mcp/archestra/whoami`, which Default's policy rules";

test("a move of every server's rules shows the validations it takes along, and opens one pull request that copies them into both environments' folders byte for byte, removes the one nothing at the root needs, and says which stay", async ({
  makeOrganization,
  makeAdmin,
  makeMember,
}) => {
  const { organizationId, admin, repo, pulls } = await connected({
    makeOrganization,
    makeAdmin,
    makeMember,
  });
  // The pull proposed the upgrade's own move; the Keeper's is another.
  expect(pulls.pulls).toHaveLength(1);

  const preview = await previewRootRulesMove({
    organizationId,
    userId: admin.id,
    scope: {},
  });
  expect(preview.commit).toBe(FIRST);
  expect(preview.validations).toEqual({
    copied: [
      { file: "traces/mixed.appa", to: "Explore and Launch" },
      { file: "traces/refund.appa", to: "Explore and Launch" },
    ],
    removed: ["traces/refund.appa"],
    kept: [{ file: "traces/mixed.appa", reasons: [MIXED_STAYS] }],
  });
  // A preview opens nothing.
  expect(pulls.pulls).toHaveLength(1);

  const moved = await moveRootRules({
    organizationId,
    userId: admin.id,
    scope: {},
    revisions: previewed(preview),
    commit: preview.commit,
  });
  expect(pulls.pulls).toHaveLength(2);
  const pull = pulls.pulls[1] as ServedPull;
  expect(moved).toMatchObject({
    delivery: "pull_request",
    number: pull.number,
    commit: FIRST,
    validations: preview.validations,
  });
  expect(pull.ref).toMatch(/^archestra\/openappa-[0-9a-f-]{36}$/);
  // traces/shell.appa calls no moved server: it is not among the changes.
  expect(pulls.changedPaths(pull)).toEqual([
    "appa.toml",
    "environments/explore/appa.toml",
    "environments/explore/mcp/payments_api.toml",
    "environments/explore/traces/mixed.appa",
    "environments/explore/traces/refund.appa",
    "environments/launch/appa.toml",
    "environments/launch/mcp/payments_api.toml",
    "environments/launch/traces/mixed.appa",
    "environments/launch/traces/refund.appa",
    "mcp/payments_api.toml",
    "traces/refund.appa",
  ]);
  const files = pulls.filesOf(pull);
  for (const folder of ["environments/launch", "environments/explore"]) {
    expect(files[`${folder}/traces/refund.appa`]).toBe(REFUND);
    expect(files[`${folder}/traces/mixed.appa`]).toBe(MIXED);
    expect(files[`${folder}/mcp/payments_api.toml`]).toBe(SERVER_FILE);
  }
  expect(files["traces/refund.appa"]).toBeUndefined();
  expect(files["traces/mixed.appa"]).toBe(MIXED);
  expect(files["traces/shell.appa"]).toBe(SHELL);
  expect(files["environments/default/traces/mixed.appa"]).toBeUndefined();
  expect(pull.body).toContain(
    [
      "Validations that call these servers go along, each copied into the environment's own `traces/`, where it is checked as that environment's servers:",
      "",
      "- `traces/mixed.appa` into Explore and Launch",
      "- `traces/refund.appa` into Explore and Launch",
      "",
      "Removed from Default's validations, since every environment with a server they call now holds them:",
      "",
      "- `traces/refund.appa`",
      "",
      "Kept as Default's validations, checked there as before:",
      "",
      `- \`traces/mixed.appa\`: ${MIXED_STAYS}`,
    ].join("\n"),
  );
  // The repository itself stays as it was until someone merges.
  expect(repo.head).toBe(FIRST);
});

test("with a payments_api in the built-in environment too, a move of every server's rules copies the rules, the server file and the validations into both environments' folders and removes nothing: they stay beside the policy for the built-in environment's server", async ({
  makeOrganization,
  makeAdmin,
  makeMember,
}) => {
  const { organizationId, admin, pulls } = await connected(
    { makeOrganization, makeAdmin, makeMember },
    { inDefault: true },
  );
  const upgrade = pulls.pulls.length;

  const preview = await previewRootRulesMove({
    organizationId,
    userId: admin.id,
    scope: {},
  });
  const stays =
    "It rules payments_api in the Default environment, whose own policy this is.";
  expect(preview.moved).toEqual([]);
  // The environments are named in the order their ids sort.
  expect(
    preview.kept.map((kept) => ({
      ...kept,
      copiedTo: [...kept.copiedTo].sort(),
    })),
  ).toEqual([
    {
      rule: "payments_api__get_invoice",
      copiedTo: ["Explore", "Launch"],
      reasons: [stays],
    },
    {
      rule: "mcp/payments_api.toml",
      copiedTo: ["Explore", "Launch"],
      reasons: [
        "It rules payments_api in the Default environment, whose files are the ones beside the policy.",
      ],
    },
  ]);
  expect(preview.validations).toMatchObject({
    copied: [
      { file: "traces/mixed.appa", to: "Explore and Launch" },
      { file: "traces/refund.appa", to: "Explore and Launch" },
    ],
    removed: [],
  });

  await moveRootRules({
    organizationId,
    userId: admin.id,
    scope: {},
    revisions: previewed(preview),
    commit: preview.commit,
  });
  const pull = pulls.pulls[upgrade] as ServedPull;
  // Copies only: appa.toml, its server file and its validations are not
  // among the changes.
  expect(pulls.changedPaths(pull)).toEqual([
    "environments/explore/appa.toml",
    "environments/explore/mcp/payments_api.toml",
    "environments/explore/traces/mixed.appa",
    "environments/explore/traces/refund.appa",
    "environments/launch/appa.toml",
    "environments/launch/mcp/payments_api.toml",
    "environments/launch/traces/mixed.appa",
    "environments/launch/traces/refund.appa",
  ]);
  expect(pull.body).toContain(
    "Rules for the servers in Default stay where they are.",
  );
  expect(pull.body).not.toContain("Removed from Default's validations");
});

test("a move of one environment's rules copies the validations there and removes none; once it is merged, the other environment's move copies them there too and Default's validation leaves", async ({
  makeOrganization,
  makeAdmin,
  makeMember,
}) => {
  const { organizationId, admin, launch, explore, repo, pulls } =
    await connected({ makeOrganization, makeAdmin, makeMember });

  const first = await previewRootRulesMove({
    organizationId,
    userId: admin.id,
    scope: { environment: launch.id },
  });
  // Explore's server still follows Default's rules, and its checks.
  expect(first.validations).toEqual({
    copied: [
      { file: "traces/mixed.appa", to: "Launch" },
      { file: "traces/refund.appa", to: "Launch" },
    ],
    removed: [],
    kept: [
      {
        file: "traces/mixed.appa",
        reasons: [
          MIXED_STAYS,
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
  await moveRootRules({
    organizationId,
    userId: admin.id,
    scope: { environment: launch.id },
    revisions: previewed(first),
    commit: first.commit,
  });
  const one = pulls.pulls.at(-1) as ServedPull;
  expect(pulls.changedPaths(one)).toEqual([
    "environments/launch/appa.toml",
    "environments/launch/mcp/payments_api.toml",
    "environments/launch/traces/mixed.appa",
    "environments/launch/traces/refund.appa",
  ]);
  expect(pulls.filesOf(one)).toMatchObject({
    "environments/launch/traces/refund.appa": REFUND,
    "environments/launch/traces/mixed.appa": MIXED,
    "traces/refund.appa": REFUND,
    "traces/mixed.appa": MIXED,
    "mcp/payments_api.toml": SERVER_FILE,
  });
  expect(one.body).toContain("- `traces/refund.appa` into Launch\n");
  expect(one.body).not.toContain("Removed from Default's validations");
  expect(one.body).toContain(
    "- `traces/refund.appa`: Explore has a server it calls and holds no validation of its name; Default's policy keeps a rule, `payments_api__refund_payment`, for payments_api's refund_payment",
  );

  // Someone merges it, and Git sync accepts the commit with Launch's copies.
  mergeByHand(repo, one);
  await syncAppaGithubPolicy(organizationId);
  expect(await OpenAppaGithubSyncModel.find(organizationId)).toMatchObject({
    sourceCommit: one.head,
    lastSyncError: null,
  });

  // Explore's: Launch holds its copies already, so only Explore gets them,
  // and the validation that calls payments_api alone leaves the root.
  const second = await previewRootRulesMove({
    organizationId,
    userId: admin.id,
    scope: { environment: explore.id },
  });
  expect(second.commit).toBe(one.head);
  expect(second.validations).toEqual({
    copied: [
      { file: "traces/mixed.appa", to: "Explore" },
      { file: "traces/refund.appa", to: "Explore" },
    ],
    removed: ["traces/refund.appa"],
    kept: [{ file: "traces/mixed.appa", reasons: [MIXED_STAYS] }],
  });
  await moveRootRules({
    organizationId,
    userId: admin.id,
    scope: { environment: explore.id },
    revisions: previewed(second),
    commit: second.commit,
  });
  const other = pulls.pulls.at(-1) as ServedPull;
  expect(other.number).not.toBe(one.number);
  expect(pulls.changedPaths(other)).toEqual([
    "appa.toml",
    "environments/explore/appa.toml",
    "environments/explore/mcp/payments_api.toml",
    "environments/explore/traces/mixed.appa",
    "environments/explore/traces/refund.appa",
    "mcp/payments_api.toml",
    "traces/refund.appa",
  ]);
  const files = pulls.filesOf(other);
  expect(files["environments/explore/traces/refund.appa"]).toBe(REFUND);
  expect(files["environments/launch/traces/refund.appa"]).toBe(REFUND);
  expect(files["traces/refund.appa"]).toBeUndefined();
  expect(files["traces/mixed.appa"]).toBe(MIXED);
  expect(other.body).toContain(
    "Removed from Default's validations, since every environment with a server they call now holds them:\n\n- `traces/refund.appa`\n",
  );
});

test("a move of one server's rules for every environment that has a server of its name is one pull request: its rules and its file go into both environments' folders and leave Default's, where a move for Launch's server alone leaves them for Explore's", async ({
  makeOrganization,
  makeAdmin,
  makeMember,
}) => {
  const { organizationId, admin, launch, repo, pulls } = await connected({
    makeOrganization,
    makeAdmin,
    makeMember,
  });
  const upgrade = pulls.pulls.length;
  const inLaunch = (
    await InternalMcpCatalogModel.findWithEnvironment(organizationId)
  ).find((catalog) => catalog.environmentId === launch.id);
  if (!inLaunch) throw new Error("Launch has no server");

  // Launch's server alone: Explore's still follows Default's rules.
  const alone = await previewRootRulesMove({
    organizationId,
    userId: admin.id,
    scope: { mcpServerId: inLaunch.id },
  });
  expect(alone.moved).toEqual([]);
  expect(alone.kept.map(({ rule, copiedTo }) => [rule, copiedTo])).toEqual([
    ["payments_api__get_invoice", ["Launch"]],
    ["mcp/payments_api.toml", ["Launch"]],
  ]);

  const scope = { mcpServerId: inLaunch.id, everyEnvironment: true };
  const preview = await previewRootRulesMove({
    organizationId,
    userId: admin.id,
    scope,
  });
  expect(preview.kept).toEqual([]);
  expect(preview.moved.map(({ rule, to }) => [rule, [...to].sort()])).toEqual([
    ["payments_api__get_invoice", ["Explore", "Launch"]],
    ["mcp/payments_api.toml", ["Explore", "Launch"]],
  ]);
  // A preview opens nothing.
  expect(pulls.pulls).toHaveLength(upgrade);

  const moved = await moveRootRules({
    organizationId,
    userId: admin.id,
    scope,
    revisions: previewed(preview),
    commit: preview.commit,
  });
  expect(pulls.pulls).toHaveLength(upgrade + 1);
  const pull = pulls.pulls[upgrade] as ServedPull;
  expect(moved).toMatchObject({
    delivery: "pull_request",
    number: pull.number,
    commit: FIRST,
  });
  expect(pulls.changedPaths(pull)).toEqual([
    "appa.toml",
    "environments/explore/appa.toml",
    "environments/explore/mcp/payments_api.toml",
    "environments/explore/traces/mixed.appa",
    "environments/explore/traces/refund.appa",
    "environments/launch/appa.toml",
    "environments/launch/mcp/payments_api.toml",
    "environments/launch/traces/mixed.appa",
    "environments/launch/traces/refund.appa",
    "mcp/payments_api.toml",
    "traces/refund.appa",
  ]);
  const files = pulls.filesOf(pull);
  for (const folder of ["environments/launch", "environments/explore"]) {
    expect(files[`${folder}/mcp/payments_api.toml`]).toBe(SERVER_FILE);
    expect(files[`${folder}/appa.toml`]).toContain(
      'name = "payments_api__get_invoice"',
    );
  }
  expect(files["mcp/payments_api.toml"]).toBeUndefined();
  expect(files["appa.toml"]).not.toContain("payments_api__get_invoice");
  expect(repo.head).toBe(FIRST);
});

test("someone who may change Launch and only read Explore moves every server's rules while Explore's folder holds them already: the pull request copies the validations into Launch's folder alone, writes nothing under Explore's, leaves them Default's with why, and the policy check accepts it for that requester", async ({
  makeOrganization,
  makeAdmin,
  makeMember,
  makeUser,
  makeCustomRole,
}) => {
  // Pat keeps the policy and deploys into Launch, with no edit access to
  // its payments_api, and may read Explore and nothing more there. Whoever
  // may change an environment's policy may change its servers' files too.
  const pat = await makeUser({ email: "pat@example.com", name: "Pat" });
  // Explore's folder as an earlier move left it: its policy holds the rule
  // Default's holds inline, and its servers' folder the file.
  const { organizationId, repo, pulls } = await connected(
    { makeOrganization, makeAdmin, makeMember },
    {
      keeper: pat.id,
      files: {
        "environments/explore/appa.toml": await environmentLevelScaffold({
          level: `[policy]\nversion = 2\n\n${rule("payments_api__get_invoice")}`,
          servers: "mcp",
        }),
        "environments/explore/mcp/payments_api.toml": SERVER_FILE,
      },
    },
  );
  const role = await makeCustomRole(organizationId, {
    permission: {
      guardrailsPolicy: ["read", "update"],
      credential: ["read"],
    },
  });
  await makeMember(pat.id, organizationId, { role: role.role });
  expect(
    Object.fromEntries(
      (
        await guardrailsPolicyService.listEnvironments({
          organizationId,
          userId: pat.id,
        })
      ).map(({ name, canUpdate }) => [name, canUpdate]),
    ),
  ).toEqual({ Default: true, Launch: true, Explore: false });

  const preview = await previewRootRulesMove({
    organizationId,
    userId: pat.id,
    scope: {},
  });
  // Both rules leave Default's policy: Launch gets them, Explore
  // holds them. A validation is a file of an environment's own, so Explore,
  // which Pat may not change, gets none.
  expect(preview.moved).toEqual([
    { rule: "payments_api__get_invoice", to: ["Launch"] },
    { rule: "mcp/payments_api.toml", to: ["Launch"] },
  ]);
  expect(preview.kept).toEqual([]);
  const explore =
    "Explore has a server it calls and holds no validation of its name";
  expect(preview.validations).toEqual({
    copied: [
      { file: "traces/mixed.appa", to: "Launch" },
      { file: "traces/refund.appa", to: "Launch" },
    ],
    removed: [],
    kept: [
      { file: "traces/mixed.appa", reasons: [MIXED_STAYS, explore] },
      { file: "traces/refund.appa", reasons: [explore] },
    ],
  });

  const moved = await moveRootRules({
    organizationId,
    userId: pat.id,
    scope: {},
    revisions: previewed(preview),
    commit: preview.commit,
  });
  const pull = pulls.pulls.at(-1) as ServedPull;
  expect(moved).toMatchObject({
    delivery: "pull_request",
    number: pull.number,
    validations: preview.validations,
  });
  expect(pulls.changedPaths(pull)).toEqual([
    "appa.toml",
    "environments/launch/appa.toml",
    "environments/launch/mcp/payments_api.toml",
    "environments/launch/traces/mixed.appa",
    "environments/launch/traces/refund.appa",
    "mcp/payments_api.toml",
  ]);
  const files = pulls.filesOf(pull);
  expect(files).toMatchObject({
    "environments/launch/traces/refund.appa": REFUND,
    "environments/launch/traces/mixed.appa": MIXED,
    "traces/refund.appa": REFUND,
    "traces/mixed.appa": MIXED,
  });
  expect(
    Object.keys(files).filter((path) =>
      path.startsWith("environments/explore/traces/"),
    ),
  ).toEqual([]);
  expect(files["mcp/payments_api.toml"]).toBeUndefined();
  expect(pull.body).toContain(
    [
      "- `traces/mixed.appa` into Launch",
      "- `traces/refund.appa` into Launch",
      "",
      "Kept as Default's validations, checked there as before:",
      "",
      `- \`traces/mixed.appa\`: ${MIXED_STAYS}; ${explore}`,
      `- \`traces/refund.appa\`: ${explore}`,
    ].join("\n"),
  );
  expect(pull.body).not.toContain("Removed from Default's validations");
  expect(repo.head).toBe(FIRST);

  // Everything it changes is Pat's to change.
  await checkAppaPullRequestsSoon(organizationId);
  expect(
    pulls.runs.findLast((run) => run.head_sha === pull.head),
  ).toMatchObject({
    conclusion: "success",
    output: { title: "Git sync would accept this policy" },
  });
});

// ===

type Fixtures = Pick<
  TestFixtures,
  "makeOrganization" | "makeAdmin" | "makeMember"
>;

/**
 * An organization whose policy repository holds the root's rules for
 * payments_api, inline and as a server file, the three validations, and a
 * folder for Launch and Explore; Launch and Explore each have a
 * payments_api server. Git sync has accepted its first commit.
 */
async function connected(
  fixtures: Fixtures,
  options: {
    /** What the first commit holds otherwise, by path from the repository's root: a text, or null for a file it lacks. */
    files?: Record<string, string | null>;
    /**
     * A user who may only read Explore, which nobody else may use then;
     * without one, both environments are open to the organization.
     */
    keeper?: string;
    /** The built-in environment has a payments_api server too. */
    inDefault?: boolean;
  } = {},
) {
  config.openappa.enabled = true;
  const organizationId = (await fixtures.makeOrganization()).id;
  const admin = await fixtures.makeAdmin();
  await fixtures.makeMember(admin.id, organizationId, { role: "admin" });
  const launch = await EnvironmentModel.create({
    organizationId,
    name: "Launch",
  });
  const explore = await EnvironmentModel.create({
    organizationId,
    name: "Explore",
    ...(options.keeper
      ? {
          initialPermissionGrants: [
            {
              subject: { type: "user", id: options.keeper },
              actions: ["read"],
            },
          ],
        }
      : {}),
  });
  for (const environmentId of [
    launch.id,
    explore.id,
    ...(options.inDefault ? [null] : []),
  ]) {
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
  // Each folder as Archestra starts it: its manifest, and a level that
  // includes the folder's own servers' files.
  const level = await environmentLevelScaffold({ level: "", servers: "mcp" });
  const folder = (name: string, key: string, title: string) => ({
    [`environments/${name}/environment.toml`]: environmentManifestText({
      key,
      name: title,
      organizationId,
    }),
    [`environments/${name}/appa.toml`]: level,
  });
  const first: Record<string, string> = {
    "appa.toml": ROOT,
    "mcp/payments_api.toml": SERVER_FILE,
    "traces/refund.appa": REFUND,
    "traces/mixed.appa": MIXED,
    "traces/shell.appa": SHELL,
    ...folder("launch", launch.id, "Launch"),
    ...folder("explore", explore.id, "Explore"),
  };
  for (const [path, text] of Object.entries(options.files ?? {}))
    if (text === null) delete first[path];
    else first[path] = text;
  const repo: PolicyRepository = {
    head: FIRST,
    commits: { [FIRST]: first },
    parents: {},
  };
  servePolicyRepository(server, repo, { template: true });
  const pulls = servePolicyPullRequests(server, repo);
  await connectPolicyApp(server, {
    organizationId,
    validationDirectory: "traces",
  });
  await syncAppaGithubPolicy(organizationId);
  expect(await OpenAppaGithubSyncModel.find(organizationId)).toMatchObject({
    sourceCommit: FIRST,
    lastSyncError: null,
  });
  return { organizationId, admin, launch, explore, repo, pulls };
}

/** The revisions a preview returned, one for each policy its documents belong to. */
function previewed(plan: RootRulesMovePlan) {
  return [
    ...new Map(
      plan.documents.map((document) => [
        document.environment?.id ?? null,
        document.revision,
      ]),
    ),
  ].map(([environment, revision]) => ({ environment, revision }));
}

/** A person merges a pull request made on the branch's head: the branch moves to its commit. */
function mergeByHand(repo: PolicyRepository, pull: ServedPull) {
  repo.head = pull.head;
  Object.assign(pull, { state: "closed", merged: true, mergeSha: pull.head });
}
