/**
 * Under Git sync an MCP server's rules file beside the policy
 * moves into the environments' folders, and Default's validations
 * that call the server go along: each is copied into the `traces/` of every
 * environment the rules move into, and leaves Default's once
 * nothing at the root needs it.
 *
 * Two pull requests carry such a move here. After a pull, Archestra proposes
 * the move of every root server file on a fixed branch, and the policy check
 * accepts that pull request only while it is exactly the move. A server's
 * editor moves one file into their environment with their first change to
 * it, and the check lets the validations that go along through without the
 * permission to update the Guardrails policy.
 */
import { HttpResponse, http } from "msw";
import config from "@/config";
import AgentModel from "@/models/agent";
import EnvironmentModel from "@/models/environment";
import InternalMcpCatalogModel from "@/models/internal-mcp-catalog";
import OpenAppaGithubSyncModel from "@/models/openappa-github-sync";
import ToolModel from "@/models/tool";
import { openappaBatteriesService } from "@/openappa/batteries";
import {
  ENVIRONMENTS_MOVE_BRANCH,
  environmentLevelScaffold,
  environmentManifestText,
} from "@/openappa/environment-folders";
import { deleteEnvironmentAndReassign } from "@/services/environments/environment-api";
import { listEnvironmentDependents } from "@/services/environments/environment-dependents";
import {
  getEnvironmentsMoveState,
  maintainEnvironmentsMove,
} from "@/services/openappa-environments-move";
import {
  checkAppaPullRequestsSoon,
  getAppaGithubSync,
  syncAppaGithubPolicy,
} from "@/services/openappa-github-sync";
import { getOpenAppaPolicyTests } from "@/services/openappa-policy-tests";
import {
  assertServerGuardrailsCanMove,
  carryServerGuardrails,
  deleteServerGuardrails,
  followServerGuardrailsMove,
  moveServerGuardrails,
  noteRulesLeaving,
  previewServerGuardrailsMove,
  serverRemovalBy,
} from "@/services/openappa-server-carry-over";
import { proposeServerRulesChange } from "@/services/openappa-server-rules";
import { accessGrants, expect, test } from "@/test";
import { setupTestCacheManager } from "@/test/cache-manager";
import { useMswServer } from "@/test/msw";
import {
  connectPolicyApp,
  connectPublicPolicy,
  POLICY_REPOSITORY_API,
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
const ROOT = `include = ["mcp/*.toml"]\n\n[policy]\nversion = 2\n`;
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
const NOT_THE_MOVE =
  "This pull request is not only the move of the servers' rules into the environments' folders";
const THE_MOVE =
  "the move of the servers' rules into the environments' folders";
const ACCEPTED = {
  conclusion: "success",
  output: { title: "Git sync would accept this policy" },
};

test("after a pull the move of the root's server file is proposed with the validations that go along; the check accepts exactly that pull request, and refuses one whose copy differs by a byte, one without the copies, and one that removes a validation the move keeps", async ({
  makeOrganization,
}) => {
  const organizationId = (await makeOrganization()).id;
  const { pulls } = await connected({ organizationId });

  expect(pulls.pulls).toHaveLength(1);
  const pull = pulls.pulls[0] as ServedPull;
  expect(pull).toMatchObject({
    ref: ENVIRONMENTS_MOVE_BRANCH,
    state: "open",
    title:
      "Move the MCP servers' Guardrails rules into the environments' folders",
  });
  // traces/shell.appa calls no moved server, and traces/mixed.appa stays.
  expect(pulls.changedPaths(pull)).toEqual([
    "environments/explore/mcp/payments_api.toml",
    "environments/explore/traces/mixed.appa",
    "environments/explore/traces/refund.appa",
    "environments/launch/mcp/payments_api.toml",
    "environments/launch/traces/mixed.appa",
    "environments/launch/traces/refund.appa",
    "mcp/payments_api.toml",
    "traces/refund.appa",
  ]);
  const files = pulls.filesOf(pull);
  for (const folder of ["environments/launch", "environments/explore"]) {
    expect(files[`${folder}/mcp/payments_api.toml`]).toBe(SERVER_FILE);
    expect(files[`${folder}/traces/refund.appa`]).toBe(REFUND);
    expect(files[`${folder}/traces/mixed.appa`]).toBe(MIXED);
  }
  expect(files["traces/refund.appa"]).toBeUndefined();
  expect(files["traces/mixed.appa"]).toBe(MIXED);
  expect(pull.body).toContain(
    [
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
  expect(await getEnvironmentsMoveState(organizationId)).toMatchObject({
    state: "pull_open",
    moved: [{ path: "mcp/payments_api.toml", removed: true }],
    kept: [],
    pull: { number: pull.number },
  });
  // A look that plans the same move leaves the pull request as it is.
  const head = pull.head;
  await maintainEnvironmentsMove(organizationId);
  expect(pull.head).toBe(head);
  expect(pulls.pulls).toHaveLength(1);

  const own = changesOf(pulls, pull);
  const open = (changes: Record<string, string | null>) =>
    pulls.open({ ref: ENVIRONMENTS_MOVE_BRANCH, files: changes });
  const same = open(own);
  const altered = open({
    ...own,
    "environments/launch/traces/refund.appa": `${REFUND}\n`,
  });
  const bare = open(
    Object.fromEntries(
      Object.entries(own).filter(([path]) => !path.endsWith(".appa")),
    ),
  );
  const greedy = open({ ...own, "traces/mixed.appa": null });
  await checkAppaPullRequestsSoon(organizationId);
  expect(runOf(pulls, pull)).toMatchObject(ACCEPTED);
  expect(runOf(pulls, same)).toMatchObject(ACCEPTED);
  expect(runOf(pulls, altered)).toMatchObject({
    conclusion: "failure",
    output: {
      title: NOT_THE_MOVE,
      summary: `environments/launch/traces/refund.appa is not what ${THE_MOVE} leaves there.`,
    },
  });
  expect(runOf(pulls, bare)).toMatchObject({
    conclusion: "failure",
    output: {
      title: NOT_THE_MOVE,
      summary: `It leaves out environments/explore/traces/mixed.appa, which ${THE_MOVE} changes.`,
    },
  });
  expect(runOf(pulls, greedy)).toMatchObject({
    conclusion: "failure",
    output: {
      title: NOT_THE_MOVE,
      summary: `It changes traces/mixed.appa, which ${THE_MOVE} does not change.`,
    },
  });
  // Auto-merge is off: people merge the move, and the App merges none of them.
  expect(pulls.merges).toEqual([]);
});

test("with auto-merge on, the App merges the move's pull request itself once its check passes, and its text says so; while GitHub refuses the merge, the settings learn that it did not merge by itself and why, and no longer once it has merged", async ({
  makeOrganization,
}) => {
  const organizationId = (await makeOrganization()).id;
  const before = config.openappa.selfServiceAutoMerge;
  config.openappa.selfServiceAutoMerge = "enabled";
  try {
    const { pulls } = await connected({ organizationId });
    const pull = pulls.pulls[0] as ServedPull;
    expect(pull).toMatchObject({
      ref: ENVIRONMENTS_MOVE_BRANCH,
      state: "open",
    });
    expect(pull.body).toContain(
      "merges this pull request once its checks pass, because auto-merge is on.",
    );
    const move = async () => {
      const status = await getAppaGithubSync(organizationId);
      return "environmentsMove" in status ? status.environmentsMove : undefined;
    };
    // Open, and nothing is in its way: no one is asked for anything.
    expect(await move()).toMatchObject({
      state: "pull_open",
      autoMerge: true,
      pull: { number: pull.number },
    });
    expect(await move()).not.toHaveProperty("mergeHeld");
    // Moments after it opened, the App waits for the repository's own
    // checks to register: that is on its way, and held by nothing.
    await checkAppaPullRequestsSoon(organizationId);
    expect(runOf(pulls, pull)).toMatchObject(ACCEPTED);
    expect(pulls.merges).toEqual([]);
    expect(await move()).not.toHaveProperty("mergeHeld");
    pull.openedAt -= 60_000;

    server.use(
      http.put(
        `${POLICY_REPOSITORY_API}/pulls/:number/merge`,
        () =>
          HttpResponse.json(
            { message: "Pull Request is not mergeable" },
            { status: 405 },
          ),
        { once: true },
      ),
    );
    await checkAppaPullRequestsSoon(organizationId);
    expect(runOf(pulls, pull)).toMatchObject(ACCEPTED);
    expect(pulls.merges).toEqual([]);
    expect(await move()).toMatchObject({
      autoMerge: true,
      mergeHeld: "GitHub answered 405: Pull Request is not mergeable",
    });
    // It is named once, on the move it carries.
    expect(await getAppaGithubSync(organizationId)).not.toHaveProperty(
      "heldMerges",
    );

    // The next look merges it, and nothing is left to report.
    await checkAppaPullRequestsSoon(organizationId);
    expect(pulls.merges).toEqual([{ number: pull.number, sha: pull.head }]);
    expect(await move()).not.toHaveProperty("mergeHeld");
  } finally {
    config.openappa.selfServiceAutoMerge = before;
  }
});

test("a server only the built-in environment has keeps its file beside the policy, which is that environment's: nothing is proposed", async ({
  makeOrganization,
}) => {
  const organizationId = (await makeOrganization()).id;
  const { pulls } = await connected({ organizationId, servers: ["default"] });

  expect(pulls.pulls).toHaveLength(0);
  expect(await getEnvironmentsMoveState(organizationId)).toMatchObject({
    state: "current",
    moved: [],
    kept: [],
  });
  // The file rules the built-in environment's server under its plain name.
  expect(
    await failedCalls(organizationId, {
      payments_api__refund_payment: "deny",
    }),
  ).toEqual([]);
});

test("a server the built-in environment and other environments have: its file beside the policy is the built-in environment's server's own, so nothing is proposed, and the others' servers follow it there", async ({
  makeOrganization,
}) => {
  const organizationId = (await makeOrganization()).id;
  const { pulls, launch, explore } = await connected({
    organizationId,
    servers: ["default", "launch", "explore"],
  });

  expect(pulls.pulls).toHaveLength(0);
  expect(await getEnvironmentsMoveState(organizationId)).toMatchObject({
    state: "current",
    moved: [],
    kept: [],
  });
  // Every server is ruled by the file beside the policy: the built-in
  // environment's, and the others', which follow that environment.
  expect(
    await failedCalls(organizationId, {
      payments_api__refund_payment: "deny",
      [`payments_api.${launch.id}__refund_payment`]: "deny",
      [`payments_api.${explore.id}__refund_payment`]: "deny",
    }),
  ).toEqual([]);
});

test("a server that leaves the built-in environment takes along the rules the policy holds for it and the policy's file for it, into the folder of the environment it is in now: one pull request the check accepts as exactly that and the App merges at once, and its calls are ruled as before", async ({
  makeOrganization,
  makeAdmin,
  makeMember,
}) => {
  const organizationId = (await makeOrganization()).id;
  const admin = await makeAdmin();
  await makeMember(admin.id, organizationId, { role: "admin" });
  const INVOICES = rule(
    "payments_api__get_invoice",
    'requires = { attention = ["blocked"] }',
  );
  const { repo, pulls, launch, catalogs } = await connected({
    organizationId,
    servers: ["default"],
    files: { "appa.toml": `${ROOT}\n${INVOICES}` },
  });
  expect(pulls.pulls).toHaveLength(0);
  const server = {
    prefix: "payments_api",
    name: "payments_api",
    catalogId: catalogs.default,
    environmentId: null,
  };
  const caller = { organizationId, userId: admin.id };

  // Asked before the move, nothing refuses it.
  await expect(
    assertServerGuardrailsCanMove({
      ...caller,
      server,
      environmentId: launch.id,
    }),
  ).resolves.toBeUndefined();
  await InternalMcpCatalogModel.update(catalogs.default, {
    environmentId: launch.id,
  });
  const moved = await moveServerGuardrails({
    ...caller,
    server,
    environmentId: launch.id,
  });

  expect(pulls.pulls).toHaveLength(1);
  const pull = pulls.pulls[0] as ServedPull;
  expect(pull.ref).toMatch(
    /^archestra\/openappa-carry-over-payments_api-[0-9a-f]{8}$/,
  );
  expect(pull.title).toBe(
    "Guardrails for payments_api, moved from Default to Launch",
  );
  expect(pull.body).toContain(
    "It moves the Guardrails the policy of Default holds for its tools into the policy of Launch, in `environments/launch/`.",
  );
  expect(moved).toEqual({
    state: "applied",
    pullRequest: {
      number: pull.number,
      url: `https://github.com/example/policies/pull/${pull.number}`,
    },
  });
  // The file goes whole into Launch's folder, the policy's own rule into
  // Launch's policy, and both leave the policy's folder.
  const changes = changesOf(pulls, pull);
  expect(Object.keys(changes).sort()).toEqual([
    "appa.toml",
    "environments/launch/appa.toml",
    "environments/launch/mcp/payments_api.toml",
    "mcp/payments_api.toml",
  ]);
  expect(changes["environments/launch/mcp/payments_api.toml"]).toBe(
    SERVER_FILE,
  );
  expect(changes["mcp/payments_api.toml"]).toBeNull();
  expect(changes["environments/launch/appa.toml"]).toContain(
    'name = "payments_api__get_invoice"',
  );
  expect(changes["appa.toml"]).not.toContain("payments_api__get_invoice");
  // Its check passed, the App merged it, and Git sync pulled the merge.
  expect(runOf(pulls, pull)).toMatchObject(ACCEPTED);
  expect(pulls.merges).toEqual([{ number: pull.number, sha: pull.head }]);
  expect(await OpenAppaGithubSyncModel.find(organizationId)).toMatchObject({
    sourceCommit: repo.head,
    lastSyncError: null,
  });
  expect(
    await failedCalls(organizationId, {
      [`payments_api.${launch.id}__refund_payment`]: "deny",
      [`payments_api.${launch.id}__get_invoice`]: "deny",
    }),
  ).toEqual([]);
  // Nothing is left for the move of every server's files to propose.
  expect(pulls.pulls).toHaveLength(1);
  expect(await getEnvironmentsMoveState(organizationId)).toMatchObject({
    state: "current",
  });
});

test("a server that leaves the built-in environment while another environment has one of its name: its file is copied into its new environment's folder and stays beside the policy, which the other still follows; one with no rules to take opens no pull request; and without the App the move is refused before anything changes", async ({
  makeOrganization,
  makeAdmin,
  makeMember,
}) => {
  const organizationId = (await makeOrganization()).id;
  const admin = await makeAdmin();
  await makeMember(admin.id, organizationId, { role: "admin" });
  // Explore's folder holds no file for it yet: it follows the one beside the policy.
  const { repo, pulls, launch, explore, catalogs } = await connected({
    organizationId,
    servers: ["default", "explore"],
  });
  const caller = { organizationId, userId: admin.id };
  const server = {
    prefix: "payments_api",
    name: "payments_api",
    catalogId: catalogs.default,
    environmentId: null,
  };
  // The move of every server's files waits for people, on its own branch.
  const carryOvers = () =>
    pulls.pulls.filter((pull) => pull.ref !== ENVIRONMENTS_MOVE_BRANCH);
  expect(carryOvers()).toHaveLength(0);

  // Asked before the move, the form is told the rules are copied and stay.
  const asked = await previewServerGuardrailsMove({
    ...caller,
    catalogId: catalogs.default,
    environmentId: launch.id,
  });
  expect(asked).toMatchObject({
    delivery: "pull_request",
    outcome: "moves",
  });
  await InternalMcpCatalogModel.update(catalogs.default, {
    environmentId: launch.id,
  });
  const moved = await moveServerGuardrails({
    ...caller,
    server,
    environmentId: launch.id,
  });
  expect(moved).toMatchObject({ state: "applied" });
  const [pull] = carryOvers();
  expect(changesOf(pulls, pull as ServedPull)).toEqual({
    "environments/launch/mcp/payments_api.toml": SERVER_FILE,
  });
  expect(
    Object.fromEntries(
      (asked.documents ?? []).map((document) => [
        document.path,
        document.after,
      ]),
    ),
  ).toEqual(changesOf(pulls, pull as ServedPull));
  expect(repo.commits[repo.head]?.["mcp/payments_api.toml"]).toBe(SERVER_FILE);
  expect(
    await failedCalls(organizationId, {
      [`payments_api.${launch.id}__refund_payment`]: "deny",
      [`payments_api.${explore.id}__refund_payment`]: "deny",
    }),
  ).toEqual([]);

  // A server the policy holds nothing for takes nothing along.
  const plain = await InternalMcpCatalogModel.create(
    {
      name: "notes",
      serverType: "remote",
      serverUrl: "https://notes.example.com/mcp",
      scope: "org",
      environmentId: null,
    },
    { organizationId },
  );
  const notes = {
    prefix: "notes",
    name: "notes",
    catalogId: plain.id,
    environmentId: null,
  };
  await expect(
    assertServerGuardrailsCanMove({
      ...caller,
      server: notes,
      environmentId: launch.id,
    }),
  ).resolves.toBeUndefined();
  await InternalMcpCatalogModel.update(plain.id, { environmentId: launch.id });
  expect(
    await moveServerGuardrails({
      ...caller,
      server: notes,
      environmentId: launch.id,
    }),
  ).toBeNull();
  expect(carryOvers()).toHaveLength(1);

  // Back in the built-in environment and read without the App, its move
  // out is refused: only the App opens the pull request.
  await InternalMcpCatalogModel.update(catalogs.default, {
    environmentId: null,
  });
  await connectPublicPolicy(organizationId);
  await syncAppaGithubPolicy(organizationId);
  await expect(
    assertServerGuardrailsCanMove({
      ...caller,
      server,
      environmentId: explore.id,
    }),
  ).rejects.toThrow(
    "payments_api can't be moved to Explore. Its Guardrails rules go along through the Archestra GitHub App, and Git sync reads the policy repository without it. Move them in the policy repository first, or ask an administrator to connect Git sync through the App.",
  );
  expect(carryOvers()).toHaveLength(1);
});

test("the check refuses a pull request on a carry-over branch that is not exactly what a server leaving the built-in environment takes along: one more byte, a file left out, or a file it does not write", async ({
  makeOrganization,
  makeAdmin,
  makeMember,
}) => {
  const organizationId = (await makeOrganization()).id;
  const admin = await makeAdmin();
  await makeMember(admin.id, organizationId, { role: "admin" });
  const { pulls, launch, catalogs } = await connected({
    organizationId,
    servers: ["default"],
  });
  // The server is in Launch now, and its file still beside the policy.
  await InternalMcpCatalogModel.update(catalogs.default, {
    environmentId: launch.id,
  });
  const message = `Guardrails for payments_api, moved from Default to Launch\n\nCarries-environment-guardrails: move payments_api payments_api default ${launch.id}`;
  const open = (files: Record<string, string | null>) =>
    pulls.open({
      ref: `archestra/openappa-carry-over-payments_api-${(pulls.pulls.length + 1).toString(16).padStart(8, "0")}`,
      message,
      files,
    });
  const own = {
    "environments/launch/mcp/payments_api.toml": SERVER_FILE,
    "mcp/payments_api.toml": null,
  };
  const altered = open({
    ...own,
    "environments/launch/mcp/payments_api.toml": `${SERVER_FILE}\n`,
  });
  const partial = open({ "mcp/payments_api.toml": null });
  const greedy = open({
    ...own,
    "environments/explore/appa.toml": `${rule("payments_api__refund_payment")}`,
  });
  await checkAppaPullRequestsSoon(organizationId);
  const NOT_THE_CARRY_OVER =
    "This pull request is not only a carry-over of a server's guardrails";
  const what =
    "the move of the guardrails of the payments_api__ tools out of the built-in environment's policy";
  expect(runOf(pulls, altered)).toMatchObject({
    conclusion: "failure",
    output: {
      title: NOT_THE_CARRY_OVER,
      summary: `environments/launch/mcp/payments_api.toml is not ${what} and nothing more.`,
    },
  });
  expect(runOf(pulls, partial)).toMatchObject({
    conclusion: "failure",
    output: {
      title: NOT_THE_CARRY_OVER,
      summary: `It leaves out environments/launch/mcp/payments_api.toml, which ${what} writes.`,
    },
  });
  expect(runOf(pulls, greedy)).toMatchObject({
    conclusion: "failure",
    output: {
      title: NOT_THE_CARRY_OVER,
      summary: `environments/explore/appa.toml is not ${what} and nothing more.`,
    },
  });
  expect(pulls.merges).toEqual([]);
});

/** The policy's own rule for payments_api: refunds are blocked. */
const ROOT_REFUNDS = rule(
  "payments_api__refund_payment",
  'requires = { attention = ["blocked"] }',
);
/** Explore's own file for payments_api: refunds are open there, invoices blocked. */
const EXPLORE_FILE = `[policy]\nversion = 2\n\n${rule("payments_api__refund_payment")}\n${rule("payments_api__get_invoice", 'requires = { attention = ["blocked"] }')}`;

test("a server that moves into the built-in environment takes its environment's rules for it into the policy, as without Git sync: its file goes beside the policy and out of the folder it left, in one pull request the check accepts and the App merges; with another server of its name anywhere, the move is refused before anything changes", async ({
  makeOrganization,
  makeAdmin,
  makeMember,
}) => {
  const organizationId = (await makeOrganization()).id;
  const admin = await makeAdmin();
  await makeMember(admin.id, organizationId, { role: "admin" });
  const { repo, pulls, launch, explore, catalogs } = await connected({
    organizationId,
    servers: ["explore"],
    files: {
      "mcp/payments_api.toml": null,
      "environments/explore/mcp/payments_api.toml": EXPLORE_FILE,
    },
  });
  const server = {
    prefix: "payments_api",
    name: "payments_api",
    catalogId: catalogs.explore,
    environmentId: explore.id,
  };
  const caller = { organizationId, userId: admin.id };

  // Written in the policy, its rules would rule a server of its name in any
  // environment: with one in Launch, they stay where they are.
  const twin = await InternalMcpCatalogModel.create(
    {
      name: "payments_api",
      serverType: "remote",
      serverUrl: "https://server.example.com/mcp",
      scope: "org",
      environmentId: launch.id,
    },
    { organizationId },
  );
  await expect(
    assertServerGuardrailsCanMove({ ...caller, server, environmentId: null }),
  ).rejects.toMatchObject({
    statusCode: 409,
    message:
      "payments_api can't be moved to Default. Its Guardrails rules would go to the policy of Default, which every other environment follows, and another MCP server named payments_api would follow them too. Move them in the policy repository first.",
  });
  expect(pulls.pulls).toHaveLength(0);
  await InternalMcpCatalogModel.delete(twin.id);

  await expect(
    assertServerGuardrailsCanMove({ ...caller, server, environmentId: null }),
  ).resolves.toBeUndefined();
  await InternalMcpCatalogModel.update(catalogs.explore, {
    environmentId: null,
  });
  const moved = await moveServerGuardrails({
    ...caller,
    server,
    environmentId: null,
  });

  expect(pulls.pulls).toHaveLength(1);
  const pull = pulls.pulls[0] as ServedPull;
  expect(pull.title).toBe(
    "Guardrails for payments_api, moved from Explore to Default",
  );
  expect(pull.body).toContain(
    "It moves the Guardrails the policy of Explore holds for its tools, in `environments/explore/`, to the policy of Default, which every other environment follows.",
  );
  expect(moved).toMatchObject({
    state: "applied",
    pullRequest: { number: pull.number },
  });
  expect(changesOf(pulls, pull)).toEqual({
    "environments/explore/mcp/payments_api.toml": null,
    "mcp/payments_api.toml": EXPLORE_FILE,
  });
  expect(runOf(pulls, pull)).toMatchObject(ACCEPTED);
  expect(pulls.merges).toEqual([{ number: pull.number, sha: pull.head }]);
  expect(await OpenAppaGithubSyncModel.find(organizationId)).toMatchObject({
    sourceCommit: repo.head,
    lastSyncError: null,
  });
  // Its calls are ruled in the built-in environment as they were in Explore.
  expect(
    await failedCalls(organizationId, {
      payments_api__refund_payment: "allow",
      payments_api__get_invoice: "deny",
    }),
  ).toEqual([]);
});

for (const held of ["replace", "keep"] as const)
  test(`a move into an environment whose policy already holds rules for the server's name asks which rules stand, as without Git sync, and "${held}" is carried out through the pull request`, async ({
    makeOrganization,
    makeAdmin,
    makeUser,
    makeMember,
  }) => {
    const organizationId = (await makeOrganization()).id;
    const admin = await makeAdmin();
    await makeMember(admin.id, organizationId, { role: "admin" });
    // The policy itself blocks refunds; Explore's file opens them and blocks invoices.
    // Edits Explore's server; may not read the Guardrails policy.
    const pat = await makeUser({ email: "pat@example.com", name: "Pat" });
    await makeMember(pat.id, organizationId);
    const { pulls, explore, catalogs } = await connected({
      organizationId,
      servers: ["explore"],
      editor: { id: pat.id, edits: ["explore"] },
      files: {
        "appa.toml": `${ROOT}\n${ROOT_REFUNDS}`,
        "mcp/payments_api.toml": null,
        "environments/explore/mcp/payments_api.toml": EXPLORE_FILE,
      },
    });
    const server = {
      prefix: "payments_api",
      name: "payments_api",
      catalogId: catalogs.explore,
      environmentId: explore.id,
    };
    const caller = { organizationId, userId: admin.id };

    await expect(
      assertServerGuardrailsCanMove({ ...caller, server, environmentId: null }),
    ).rejects.toMatchObject({
      statusCode: 409,
      message:
        "Default environment policy already defines guardrails for payments_api",
      internalCode: "guardrails_move_choice",
    });
    expect(pulls.pulls).toHaveLength(0);
    // The form asks first, and shows what either answer writes.
    const asked = await previewServerGuardrailsMove({
      ...caller,
      catalogId: catalogs.explore,
      environmentId: null,
    });
    expect(asked).toMatchObject({
      from: "Explore",
      to: "Default",
      delivery: "pull_request",
      outcome: "choice",
      reason:
        "Default environment policy already defines guardrails for payments_api",
    });
    const previewed = Object.fromEntries(
      (asked.choices?.[held] ?? []).map((document) => [
        document.path,
        document.change === "removed" ? null : document.after,
      ]),
    );
    // Each file is named for what it is: an environment's policy, or the
    // server's own rules file beside it.
    const named = (documents: typeof asked.choices) =>
      Object.fromEntries(
        (documents?.replace ?? []).map(({ path, kind, environment }) => [
          path,
          `${kind} of ${environment}`,
        ]),
      );
    expect(named(asked.choices)).toEqual({
      "appa.toml": "policy of Default",
      "mcp/payments_api.toml": "server_rules of Default",
      "environments/explore/mcp/payments_api.toml": "server_rules of Explore",
    });
    // The server's editor is shown the same files, and of the policy only
    // the rule written for the server: no other line of it.
    const shown = await previewServerGuardrailsMove({
      organizationId,
      userId: pat.id,
      catalogId: catalogs.explore,
      environmentId: null,
    });
    expect(named(shown.choices)).toEqual(named(asked.choices));
    expect(
      shown.choices?.replace.find((document) => document.path === "appa.toml"),
    ).toMatchObject({
      partial: true,
      change: "changed",
      before: ROOT_REFUNDS,
      after: "",
    });
    expect(JSON.stringify(shown.choices)).not.toContain("include =");
    expect(pulls.pulls).toHaveLength(0);
    expect(
      await followServerGuardrailsMove({
        ...caller,
        catalogId: catalogs.explore,
      }),
    ).toBeNull();
    await expect(
      assertServerGuardrailsCanMove({
        ...caller,
        server,
        environmentId: null,
        held,
      }),
    ).resolves.toBeUndefined();
    await InternalMcpCatalogModel.update(catalogs.explore, {
      environmentId: null,
    });
    const moved = await moveServerGuardrails({
      ...caller,
      server,
      environmentId: null,
      held,
    });

    expect(pulls.pulls).toHaveLength(1);
    const pull = pulls.pulls[0] as ServedPull;
    expect(moved).toMatchObject({
      state: "applied",
      pullRequest: { number: pull.number },
    });
    expect(pull.title).toBe(
      "Guardrails for payments_api, moved from Explore to Default",
    );
    if (held === "keep") {
      expect(pull.body).toContain(
        "The policy of Default already held rules for its tools, and whoever moved it chose to keep those.",
      );
      // The policy stays as it is; Explore's file leaves.
      expect(changesOf(pulls, pull)).toEqual({
        "environments/explore/mcp/payments_api.toml": null,
      });
    } else {
      expect(pull.body).toContain(
        "The policy of Default already held rules for its tools, and whoever moved it chose the server's own over those.",
      );
      // Explore's refund rule stands in for the policy's own, which gives
      // way; its file goes beside the policy with the invoice rule.
      expect(changesOf(pulls, pull)).toEqual({
        "appa.toml": ROOT,
        "environments/explore/mcp/payments_api.toml": null,
        "mcp/payments_api.toml": EXPLORE_FILE,
      });
    }
    // The pull request writes what the form showed for that answer, and the
    // form reads how far it has come.
    expect(changesOf(pulls, pull)).toEqual(previewed);
    expect(
      await followServerGuardrailsMove({
        ...caller,
        catalogId: catalogs.explore,
      }),
    ).toEqual({
      state: "applied",
      pullRequest: { number: pull.number, url: expect.any(String) },
      change: { kind: "move", from: "Explore", to: "Default" },
    });
    expect(runOf(pulls, pull)).toMatchObject(ACCEPTED);
    expect(pulls.merges).toEqual([{ number: pull.number, sha: pull.head }]);
    expect(
      await failedCalls(
        organizationId,
        held === "keep"
          ? // The policy's own rule still rules refunds.
            { payments_api__refund_payment: "deny" }
          : {
              payments_api__refund_payment: "allow",
              payments_api__get_invoice: "deny",
            },
      ),
    ).toEqual([]);
  });

test("under Git sync, a rename's preview shows the files its pull request writes, and the form that renamed the server follows that pull request until Git sync has applied it", async ({
  makeOrganization,
  makeAdmin,
  makeMember,
}) => {
  const organizationId = (await makeOrganization()).id;
  const admin = await makeAdmin();
  await makeMember(admin.id, organizationId, { role: "admin" });
  const { pulls, explore, catalogs } = await connected({
    organizationId,
    servers: ["explore"],
    files: {
      "mcp/payments_api.toml": null,
      "environments/explore/mcp/payments_api.toml": EXPLORE_FILE,
    },
  });
  const caller = { organizationId, userId: admin.id };
  expect(pulls.pulls).toHaveLength(0);

  const shown = await previewServerGuardrailsMove({
    ...caller,
    catalogId: catalogs.explore,
    environmentId: explore.id,
    name: "payments_ops",
  });
  expect(shown).toMatchObject({
    from: "Explore",
    to: "Explore",
    delivery: "pull_request",
    outcome: "moves",
  });
  const previewed = Object.fromEntries(
    (shown.documents ?? []).map((document) => [
      document.path,
      document.change === "removed" ? null : document.after,
    ]),
  );
  expect(Object.keys(previewed).length).toBeGreaterThan(0);
  expect(pulls.pulls).toHaveLength(0);
  expect(
    await followServerGuardrailsMove({
      ...caller,
      catalogId: catalogs.explore,
    }),
  ).toBeNull();

  await InternalMcpCatalogModel.renameCascade({
    id: catalogs.explore,
    newName: "payments_ops",
    flagReinstallRequired: false,
    freezeDeploymentNames: false,
  });
  const carried = await carryServerGuardrails({
    ...caller,
    kind: "rename",
    from: {
      prefix: "payments_api",
      name: "payments_api",
      environmentId: explore.id,
    },
    to: {
      prefix: "payments_ops",
      name: "payments_ops",
      catalogId: catalogs.explore,
      environmentId: explore.id,
    },
  });
  expect(pulls.pulls).toHaveLength(1);
  const pull = pulls.pulls[0] as ServedPull;
  expect(carried).toMatchObject({
    state: "applied",
    pullRequest: { number: pull.number },
  });
  // The pull request writes what the form showed, and the form reads how
  // far it has come.
  expect(changesOf(pulls, pull)).toEqual(previewed);
  expect(
    await followServerGuardrailsMove({
      ...caller,
      catalogId: catalogs.explore,
    }),
  ).toEqual({
    state: "applied",
    pullRequest: { number: pull.number, url: expect.any(String) },
    change: { kind: "rename", from: "payments_api", to: "payments_ops" },
  });
});

test("under Git sync, a clone's preview shows the files its pull request writes, and the form that made the clone follows that pull request by the clone's id", async ({
  makeOrganization,
  makeAdmin,
  makeMember,
}) => {
  const organizationId = (await makeOrganization()).id;
  const admin = await makeAdmin();
  await makeMember(admin.id, organizationId, { role: "admin" });
  const { pulls, explore, launch, catalogs } = await connected({
    organizationId,
    servers: ["explore"],
    files: {
      "mcp/payments_api.toml": null,
      "environments/explore/mcp/payments_api.toml": EXPLORE_FILE,
    },
  });
  const caller = { organizationId, userId: admin.id };
  const preview = (name: string) =>
    previewServerGuardrailsMove({
      ...caller,
      catalogId: catalogs.explore,
      environmentId: launch.id,
      name,
      clone: true,
    });

  const shown = await preview("payments_ops");
  expect(shown).toMatchObject({
    from: "Explore",
    to: "Launch",
    delivery: "pull_request",
    outcome: "moves",
  });
  const previewed = Object.fromEntries(
    (shown.documents ?? []).map((document) => [
      document.path,
      document.change === "removed" ? null : document.after,
    ]),
  );
  expect(Object.keys(previewed).length).toBeGreaterThan(0);
  // A preview opens nothing.
  expect(pulls.pulls).toHaveLength(0);

  const clone = await InternalMcpCatalogModel.create(
    {
      name: "payments_ops",
      serverType: "remote",
      serverUrl: "https://server.example.com/mcp",
      scope: "org",
      environmentId: launch.id,
      clonedFrom: catalogs.explore,
    },
    { organizationId },
  );
  expect(
    await followServerGuardrailsMove({ ...caller, catalogId: clone.id }),
  ).toBeNull();
  const carried = await carryServerGuardrails({
    ...caller,
    kind: "clone",
    from: {
      prefix: "payments_api",
      name: "payments_api",
      environmentId: explore.id,
    },
    to: {
      prefix: "payments_ops",
      name: "payments_ops",
      catalogId: clone.id,
      environmentId: launch.id,
    },
  });
  expect(pulls.pulls).toHaveLength(1);
  const pull = pulls.pulls[0] as ServedPull;
  expect(carried).toMatchObject({
    state: "applied",
    pullRequest: { number: pull.number },
  });
  // The pull request writes what the form showed, and the form reads how
  // far it has come by the clone's id.
  expect(changesOf(pulls, pull)).toEqual(previewed);
  expect(
    await followServerGuardrailsMove({ ...caller, catalogId: clone.id }),
  ).toEqual({
    state: "applied",
    pullRequest: { number: pull.number, url: expect.any(String) },
    change: { kind: "clone", from: "payments_api", to: "payments_ops" },
  });
  // The source opened none of its own.
  expect(
    await followServerGuardrailsMove({
      ...caller,
      catalogId: catalogs.explore,
    }),
  ).toBeNull();
});

test("the check refuses a carry-over of a move that does not say which rules stand where the policy it goes to holds some for the server's name", async ({
  makeOrganization,
  makeAdmin,
  makeMember,
}) => {
  const organizationId = (await makeOrganization()).id;
  const admin = await makeAdmin();
  await makeMember(admin.id, organizationId, { role: "admin" });
  const { pulls, explore, catalogs } = await connected({
    organizationId,
    servers: ["explore"],
    files: {
      "appa.toml": `${ROOT}\n${ROOT_REFUNDS}`,
      "mcp/payments_api.toml": null,
      "environments/explore/mcp/payments_api.toml": EXPLORE_FILE,
    },
  });
  await InternalMcpCatalogModel.update(catalogs.explore, {
    environmentId: null,
  });
  const NOT_THE_CARRY_OVER =
    "This pull request is not only a carry-over of a server's guardrails";
  const open = (trailer: string, files: Record<string, string | null>) =>
    pulls.open({
      ref: `archestra/openappa-carry-over-payments_api-${(pulls.pulls.length + 1).toString(16).padStart(8, "0")}`,
      message: `Guardrails for payments_api, moved from Explore to Default\n\nCarries-environment-guardrails: ${trailer}`,
      files,
    });
  const silent = open(`move payments_api payments_api ${explore.id} default`, {
    "environments/explore/mcp/payments_api.toml": null,
    "mcp/payments_api.toml": EXPLORE_FILE,
  });
  await checkAppaPullRequestsSoon(organizationId);
  expect(runOf(pulls, silent)).toMatchObject({
    conclusion: "failure",
    output: {
      title: NOT_THE_CARRY_OVER,
      summary:
        "The environment the payments_api__ tools go to holds rules under that name already, and its commit does not say which ones stand.",
    },
  });
  expect(pulls.merges).toEqual([]);
});

/** The policy's own rule for payments_api's invoices: they are blocked. */
const ROOT_INVOICES = rule(
  "payments_api__get_invoice",
  'requires = { attention = ["blocked"] }',
);
/** Launch's own rule for invoices, which the policy rules another way: they are open there. */
const LAUNCH_INVOICES = rule("payments_api__get_invoice");
/** Launch's own rule for a tool of payments_api the policy holds no rule for. */
const LAUNCH_LISTING = rule(
  "payments_api__list_payments",
  'requires = { attention = ["blocked"] }',
);
const LAUNCH_HOLDS =
  "Launch environment policy already defines guardrails for payments_api";

for (const held of ["replace", "keep"] as const)
  test(`a server that leaves the built-in environment for one whose policy rules one of its tools another way is asked which rules stand, as every other move is, before anything changes; "${held}" is carried out through one pull request whose commit names the answer, which the check accepts as exactly that and refuses with one byte changed or with the other answer's files`, async ({
    makeOrganization,
    makeAdmin,
    makeMember,
  }) => {
    const organizationId = (await makeOrganization()).id;
    const admin = await makeAdmin();
    await makeMember(admin.id, organizationId, { role: "admin" });
    const { repo, pulls, launch, catalogs, server, caller, scaffold } =
      await leavingForLaunch({ organizationId, adminId: admin.id });
    // In the built-in environment, the policy blocks its invoices, and the
    // policy's file for it its refunds.
    expect(
      await failedCalls(organizationId, {
        payments_api__get_invoice: "deny",
        payments_api__refund_payment: "deny",
      }),
    ).toEqual([]);

    // Unanswered, the move is refused before anything changes.
    await expect(
      assertServerGuardrailsCanMove({
        ...caller,
        server,
        environmentId: launch.id,
      }),
    ).rejects.toMatchObject({
      statusCode: 409,
      message: LAUNCH_HOLDS,
      internalCode: "guardrails_move_choice",
    });
    // The form asks first, and shows what either answer writes.
    const asked = await previewServerGuardrailsMove({
      ...caller,
      catalogId: catalogs.default,
      environmentId: launch.id,
    });
    expect(asked).toMatchObject({
      from: "Default",
      to: "Launch",
      delivery: "pull_request",
      outcome: "choice",
      reason: LAUNCH_HOLDS,
    });
    expect(asked.documents).toBeUndefined();
    const answers = {
      replace: writtenBy(asked.choices?.replace),
      keep: writtenBy(asked.choices?.keep),
    };
    // Either way the policy's rule for invoices and its file for the server
    // leave the policy's folder, which nothing else follows them in, and the
    // file goes whole into Launch's folder, which has none for it. Kept,
    // Launch's policy stays as it is; replaced, its rule for invoices gives
    // way to the policy's, and its rule for listing payments stays.
    const leaves = {
      "appa.toml": ROOT,
      "environments/launch/mcp/payments_api.toml": SERVER_FILE,
      "mcp/payments_api.toml": null,
    };
    expect(answers.keep).toEqual(leaves);
    expect(answers.replace).toEqual({
      ...leaves,
      "environments/launch/appa.toml": `${scaffold}\n${LAUNCH_LISTING}\n${ROOT_INVOICES}`,
    });
    // Asking opens no pull request.
    expect(pulls.pulls).toHaveLength(0);

    await expect(
      assertServerGuardrailsCanMove({
        ...caller,
        server,
        environmentId: launch.id,
        held,
      }),
    ).resolves.toBeUndefined();
    await InternalMcpCatalogModel.update(catalogs.default, {
      environmentId: launch.id,
    });

    // Under this answer's trailer, the check refuses a pull request with one
    // byte of a file changed, and one that writes what the other answer does.
    const other = held === "replace" ? "keep" : "replace";
    const message = `Guardrails for payments_api, moved from Default to Launch\n\nCarries-environment-guardrails: move payments_api payments_api default ${launch.id} ${held}`;
    const open = (files: Record<string, string | null>) =>
      pulls.open({
        ref: `archestra/openappa-carry-over-payments_api-${(pulls.pulls.length + 1).toString(16).padStart(8, "0")}`,
        message,
        files,
      });
    const altered = open({
      ...answers[held],
      "environments/launch/mcp/payments_api.toml": `${SERVER_FILE}\n`,
    });
    const crossed = open(answers[other]);
    await checkAppaPullRequestsSoon(organizationId);
    const NOT_THE_CARRY_OVER =
      "This pull request is not only a carry-over of a server's guardrails";
    const what =
      "the move of the guardrails of the payments_api__ tools out of the built-in environment's policy";
    expect(runOf(pulls, altered)).toMatchObject({
      conclusion: "failure",
      output: {
        title: NOT_THE_CARRY_OVER,
        summary: `environments/launch/mcp/payments_api.toml is not ${what} and nothing more.`,
      },
    });
    expect(runOf(pulls, crossed)).toMatchObject({
      conclusion: "failure",
      output: {
        title: NOT_THE_CARRY_OVER,
        summary:
          held === "replace"
            ? `It leaves out environments/launch/appa.toml, which ${what} writes.`
            : `environments/launch/appa.toml is not ${what} and nothing more.`,
      },
    });
    expect(pulls.merges).toEqual([]);
    for (const refused of [altered, crossed])
      Object.assign(refused, { state: "closed" });

    const moved = await moveServerGuardrails({
      ...caller,
      server,
      environmentId: launch.id,
      held,
    });
    // One pull request of the App's own, after the two refused above.
    expect(pulls.pulls).toHaveLength(3);
    const made = pulls.pulls[2] as ServedPull;
    expect(moved).toEqual({
      state: "applied",
      pullRequest: {
        number: made.number,
        url: `https://github.com/example/policies/pull/${made.number}`,
      },
    });
    expect(made.title).toBe(
      "Guardrails for payments_api, moved from Default to Launch",
    );
    expect(made.body).toContain(
      held === "replace"
        ? "The policy of Launch already held rules for some of its tools, and whoever moved it chose the rules of Default over those: each of those gives way to the rule of Default, and the rules for its other tools stay."
        : "The policy of Launch already held rules for some of its tools, and whoever moved it chose to keep those: they stay, and are read first there.",
    );
    // Its commit names the answer, which the check makes the move again by.
    expect(await messageOf(made)).toContain(
      `\nCarries-environment-guardrails: move payments_api payments_api default ${launch.id} ${held}`,
    );
    // It writes what the form showed for that answer.
    expect(changesOf(pulls, made)).toEqual(answers[held]);
    expect(runOf(pulls, made)).toMatchObject(ACCEPTED);
    expect(pulls.merges).toEqual([{ number: made.number, sha: made.head }]);
    expect(await OpenAppaGithubSyncModel.find(organizationId)).toMatchObject({
      sourceCommit: repo.head,
      lastSyncError: null,
    });
    // Replaced, its calls are ruled in Launch as they were in the built-in
    // environment; kept, Launch's own rule for invoices is read first.
    expect(
      await failedCalls(organizationId, {
        [`payments_api.${launch.id}__get_invoice`]:
          held === "replace" ? "deny" : "allow",
        [`payments_api.${launch.id}__refund_payment`]: "deny",
        [`payments_api.${launch.id}__list_payments`]: "deny",
      }),
    ).toEqual([]);
  });

test("a server that leaves the built-in environment for one whose policy holds the very rule the policy holds for one of its tools is asked nothing, as before: the pull request names no answer, keeps that environment's policy as it is, and the check accepts it", async ({
  makeOrganization,
  makeAdmin,
  makeMember,
}) => {
  const organizationId = (await makeOrganization()).id;
  const admin = await makeAdmin();
  await makeMember(admin.id, organizationId, { role: "admin" });
  const scaffold = await environmentLevelScaffold({
    level: "",
    servers: "mcp",
  });
  const { repo, pulls, launch, catalogs, server, caller } =
    await leavingForLaunch({
      organizationId,
      adminId: admin.id,
      level: `${scaffold}\n${ROOT_INVOICES}`,
    });

  await expect(
    assertServerGuardrailsCanMove({
      ...caller,
      server,
      environmentId: launch.id,
    }),
  ).resolves.toBeUndefined();
  const asked = await previewServerGuardrailsMove({
    ...caller,
    catalogId: catalogs.default,
    environmentId: launch.id,
  });
  expect(asked).toMatchObject({
    delivery: "pull_request",
    outcome: "moves",
  });
  expect(asked.choices).toBeUndefined();
  await InternalMcpCatalogModel.update(catalogs.default, {
    environmentId: launch.id,
  });
  const moved = await moveServerGuardrails({
    ...caller,
    server,
    environmentId: launch.id,
  });

  expect(pulls.pulls).toHaveLength(1);
  const pull = pulls.pulls[0] as ServedPull;
  expect(moved).toMatchObject({
    state: "applied",
    pullRequest: { number: pull.number },
  });
  // Launch holds the policy's rule already: the policy's leaves, Launch's
  // policy stays, and the file goes whole into its folder.
  expect(changesOf(pulls, pull)).toEqual({
    "appa.toml": ROOT,
    "environments/launch/mcp/payments_api.toml": SERVER_FILE,
    "mcp/payments_api.toml": null,
  });
  expect(changesOf(pulls, pull)).toEqual(writtenBy(asked.documents));
  expect(pull.body).toContain("Nothing a call is ruled by changes.");
  expect(await messageOf(pull)).toMatch(
    new RegExp(
      `\\nCarries-environment-guardrails: move payments_api payments_api default ${launch.id}$`,
    ),
  );
  expect(runOf(pulls, pull)).toMatchObject(ACCEPTED);
  expect(pulls.merges).toEqual([{ number: pull.number, sha: pull.head }]);
  expect(await OpenAppaGithubSyncModel.find(organizationId)).toMatchObject({
    sourceCommit: repo.head,
    lastSyncError: null,
  });
  expect(
    await failedCalls(organizationId, {
      [`payments_api.${launch.id}__get_invoice`]: "deny",
      [`payments_api.${launch.id}__refund_payment`]: "deny",
    }),
  ).toEqual([]);
});

test("a carry-over pull request a server leaving the built-in environment opened before it was asked which rules stand names no answer: the check accepts it as the environment's own rules kept, which is what such a move wrote then, and the App merges it; it refuses one that names no answer and writes what replacing them would", async ({
  makeOrganization,
  makeAdmin,
  makeMember,
}) => {
  const organizationId = (await makeOrganization()).id;
  const admin = await makeAdmin();
  await makeMember(admin.id, organizationId, { role: "admin" });
  const { pulls, launch, catalogs, caller } = await leavingForLaunch({
    organizationId,
    adminId: admin.id,
  });
  const asked = await previewServerGuardrailsMove({
    ...caller,
    catalogId: catalogs.default,
    environmentId: launch.id,
  });
  expect(asked).toMatchObject({ outcome: "choice" });
  await InternalMcpCatalogModel.update(catalogs.default, {
    environmentId: launch.id,
  });
  const open = (files: Record<string, string | null>) =>
    pulls.open({
      ref: `archestra/openappa-carry-over-payments_api-${(pulls.pulls.length + 1).toString(16).padStart(8, "0")}`,
      message: `Guardrails for payments_api, moved from Default to Launch\n\nCarries-environment-guardrails: move payments_api payments_api default ${launch.id}`,
      files,
    });
  const replaced = open(writtenBy(asked.choices?.replace));
  const kept = open(writtenBy(asked.choices?.keep));
  await checkAppaPullRequestsSoon(organizationId);

  expect(runOf(pulls, kept)).toMatchObject(ACCEPTED);
  expect(runOf(pulls, replaced)).toMatchObject({
    conclusion: "failure",
    output: {
      title:
        "This pull request is not only a carry-over of a server's guardrails",
      summary:
        "environments/launch/appa.toml is not the move of the guardrails of the payments_api__ tools out of the built-in environment's policy and nothing more.",
    },
  });
  expect(pulls.merges).toEqual([{ number: kept.number, sha: kept.head }]);
});

test("a server that leaves the built-in environment for one whose policy holds the very rule the policy's file for it holds for one of its tools is asked nothing either: the rule is the same, only written in the other file", async ({
  makeOrganization,
  makeAdmin,
  makeMember,
}) => {
  const organizationId = (await makeOrganization()).id;
  const admin = await makeAdmin();
  await makeMember(admin.id, organizationId, { role: "admin" });
  const scaffold = await environmentLevelScaffold({
    level: "",
    servers: "mcp",
  });
  // The built-in environment blocks refunds through the policy's file for
  // the server, and Launch's policy blocks them the same way.
  const { pulls, launch, catalogs, server, caller } = await leavingForLaunch({
    organizationId,
    adminId: admin.id,
    root: ROOT,
    level: `${scaffold}\n${ROOT_REFUNDS}`,
  });

  await expect(
    assertServerGuardrailsCanMove({
      ...caller,
      server,
      environmentId: launch.id,
    }),
  ).resolves.toBeUndefined();
  const asked = await previewServerGuardrailsMove({
    ...caller,
    catalogId: catalogs.default,
    environmentId: launch.id,
  });
  expect(asked).toMatchObject({
    delivery: "pull_request",
    outcome: "moves",
  });
  expect(pulls.pulls).toHaveLength(0);
});

test("a server that leaves the built-in environment for one whose policy holds the policy's rule for one of its tools as a copy of it is written, routed to an annotator only the policy declares, is asked nothing: it is the same rule", async ({
  makeOrganization,
  makeAdmin,
  makeMember,
}) => {
  const organizationId = (await makeOrganization()).id;
  const admin = await makeAdmin();
  await makeMember(admin.id, organizationId, { role: "admin" });
  const scaffold = await environmentLevelScaffold({
    level: "",
    servers: "mcp",
  });
  const checked = rule(
    "payments_api__get_invoice",
    'annotator = "payments_api.invoice-check"',
  );
  const { launch, catalogs, caller } = await leavingForLaunch({
    organizationId,
    adminId: admin.id,
    root: `${ROOT}\n[[policy.annotator]]\nname = "payments_api.invoice-check"\nbuiltin = "archestra"\n\n${checked}`,
    level: `${scaffold}\n${checked}`,
  });

  const asked = await previewServerGuardrailsMove({
    ...caller,
    catalogId: catalogs.default,
    environmentId: launch.id,
  });
  expect(asked).toMatchObject({
    delivery: "pull_request",
    outcome: "moves",
  });
  expect(asked.choices).toBeUndefined();
});

test("a server that leaves the built-in environment for one whose policy binds the server's name to another server is asked nothing and takes nothing there, as before: the rules under that name are the other server's, and replacing them is not offered", async ({
  makeOrganization,
  makeAdmin,
  makeMember,
}) => {
  const organizationId = (await makeOrganization()).id;
  const admin = await makeAdmin();
  await makeMember(admin.id, organizationId, { role: "admin" });
  const scaffold = await environmentLevelScaffold({
    level: "",
    servers: "mcp",
  });
  const { launch, catalogs, caller } = await leavingForLaunch({
    organizationId,
    adminId: admin.id,
    level: `${scaffold}\n${LAUNCH_INVOICES}\n[aliases.mcp]\npayments_api = ["billing"]\n`,
  });

  const asked = await previewServerGuardrailsMove({
    ...caller,
    catalogId: catalogs.default,
    environmentId: launch.id,
  });
  expect(asked.outcome).toBe("none");
  expect(asked.rulesStay).toBe(true);
  expect(asked.choices).toBeUndefined();
});

test("while Git sync reads the policy without the App, a server that leaves the built-in environment for one whose policy rules one of its tools another way, where keeping that environment's rules writes nothing, moves as before: nothing asks which rules stand or refuses it, and no pull request is opened", async ({
  makeOrganization,
  makeAdmin,
  makeMember,
}) => {
  const organizationId = (await makeOrganization()).id;
  const admin = await makeAdmin();
  await makeMember(admin.id, organizationId, { role: "admin" });
  const scaffold = await environmentLevelScaffold({
    level: "",
    servers: "mcp",
  });
  // Explore's payments_api follows the policy's rules, so none of them
  // leaves it; Launch opens invoices, and blocks refunds as the policy's
  // file does.
  const { pulls, launch, catalogs } = await connected({
    organizationId,
    servers: ["default", "explore"],
    files: {
      "appa.toml": `${ROOT}\n${ROOT_INVOICES}`,
      "environments/launch/appa.toml": `${scaffold}\n${LAUNCH_INVOICES}`,
      "environments/launch/mcp/payments_api.toml": SERVER_FILE,
    },
  });
  const caller = { organizationId, userId: admin.id };
  const server = {
    prefix: "payments_api",
    name: "payments_api",
    catalogId: catalogs.default,
    environmentId: null,
  };
  // Through the App, the move asks which rules stand.
  expect(
    await previewServerGuardrailsMove({
      ...caller,
      catalogId: catalogs.default,
      environmentId: launch.id,
    }),
  ).toMatchObject({ outcome: "choice" });

  await connectPublicPolicy(organizationId);
  await syncAppaGithubPolicy(organizationId);
  await expect(
    assertServerGuardrailsCanMove({
      ...caller,
      server,
      environmentId: launch.id,
    }),
  ).resolves.toBeUndefined();
  const asked = await previewServerGuardrailsMove({
    ...caller,
    catalogId: catalogs.default,
    environmentId: launch.id,
  });
  expect(asked.outcome).toBe("none");
  expect(asked.rulesStay).toBe(true);
  expect(asked.choices).toBeUndefined();
  await InternalMcpCatalogModel.update(catalogs.default, {
    environmentId: launch.id,
  });
  expect(
    await moveServerGuardrails({
      ...caller,
      server,
      environmentId: launch.id,
    }),
  ).toBeNull();
  expect(pulls.pulls).toHaveLength(0);
});

test("a server that leaves the built-in environment for one whose folder's file for it rules one of its tools another way than the policy's file is asked which rules stand; replaced, that rule of the file gives way to the policy's file's, its other rules stay, and the check accepts the pull request", async ({
  makeOrganization,
  makeAdmin,
  makeMember,
}) => {
  const organizationId = (await makeOrganization()).id;
  const admin = await makeAdmin();
  await makeMember(admin.id, organizationId, { role: "admin" });
  const scaffold = await environmentLevelScaffold({
    level: "",
    servers: "mcp",
  });
  // Launch's own file for payments_api, as Explore's above: refunds open,
  // invoices blocked. The policy's file blocks refunds; the policy itself
  // holds no rule for it.
  const { repo, pulls, launch, catalogs, server, caller } =
    await leavingForLaunch({
      organizationId,
      adminId: admin.id,
      root: ROOT,
      level: scaffold,
      file: EXPLORE_FILE,
    });

  await expect(
    assertServerGuardrailsCanMove({
      ...caller,
      server,
      environmentId: launch.id,
    }),
  ).rejects.toMatchObject({
    statusCode: 409,
    message: LAUNCH_HOLDS,
    internalCode: "guardrails_move_choice",
  });
  const asked = await previewServerGuardrailsMove({
    ...caller,
    catalogId: catalogs.default,
    environmentId: launch.id,
  });
  expect(asked).toMatchObject({ outcome: "choice", reason: LAUNCH_HOLDS });
  // Kept, Launch's file stays as it is, and the policy's leaves.
  expect(writtenBy(asked.choices?.keep)).toEqual({
    "mcp/payments_api.toml": null,
  });
  // Replaced, its rule for refunds gives way to the policy's file's, which
  // goes in after its rule for invoices; the policy's file leaves too.
  const replaced = writtenBy(asked.choices?.replace);
  expect(replaced).toEqual({
    "environments/launch/mcp/payments_api.toml": `[policy]\nversion = 2\n\n${ROOT_INVOICES}\n${ROOT_REFUNDS}`,
    "mcp/payments_api.toml": null,
  });
  expect(pulls.pulls).toHaveLength(0);

  await InternalMcpCatalogModel.update(catalogs.default, {
    environmentId: launch.id,
  });
  const moved = await moveServerGuardrails({
    ...caller,
    server,
    environmentId: launch.id,
    held: "replace",
  });
  expect(pulls.pulls).toHaveLength(1);
  const pull = pulls.pulls[0] as ServedPull;
  expect(moved).toMatchObject({
    state: "applied",
    pullRequest: { number: pull.number },
  });
  expect(changesOf(pulls, pull)).toEqual(replaced);
  expect(await messageOf(pull)).toContain(
    `\nCarries-environment-guardrails: move payments_api payments_api default ${launch.id} replace`,
  );
  expect(runOf(pulls, pull)).toMatchObject(ACCEPTED);
  expect(pulls.merges).toEqual([{ number: pull.number, sha: pull.head }]);
  expect(await OpenAppaGithubSyncModel.find(organizationId)).toMatchObject({
    sourceCommit: repo.head,
    lastSyncError: null,
  });
  expect(
    await failedCalls(organizationId, {
      [`payments_api.${launch.id}__refund_payment`]: "deny",
      [`payments_api.${launch.id}__get_invoice`]: "deny",
    }),
  ).toEqual([]);
});

for (const where of ["policy", "file"] as const)
  test(`a server that leaves the built-in environment for one whose ${where === "policy" ? "policy" : "file for it"} rules one of its tools another way than the ${where === "policy" ? "policy's file" : "policy itself"} does: replaced, that rule is taken out of it even though nothing is copied into it, and the check accepts the pull request`, async ({
    makeOrganization,
    makeAdmin,
    makeMember,
  }) => {
    const organizationId = (await makeOrganization()).id;
    const admin = await makeAdmin();
    await makeMember(admin.id, organizationId, { role: "admin" });
    const scaffold = await environmentLevelScaffold({
      level: "",
      servers: "mcp",
    });
    const OPEN_REFUNDS = rule("payments_api__refund_payment");
    // The built-in environment blocks refunds: through the policy's file
    // for the server, or through the policy itself, which has no file for
    // it. Launch opens them in the other place.
    const { repo, pulls, launch, catalogs, server, caller } =
      await leavingForLaunch(
        where === "policy"
          ? {
              organizationId,
              adminId: admin.id,
              root: ROOT,
              level: `${scaffold}\n${OPEN_REFUNDS}\n${LAUNCH_LISTING}`,
            }
          : {
              organizationId,
              adminId: admin.id,
              root: `${ROOT}\n${ROOT_REFUNDS}`,
              rootFile: null,
              level: scaffold,
              file: EXPLORE_FILE,
            },
      );

    await expect(
      assertServerGuardrailsCanMove({
        ...caller,
        server,
        environmentId: launch.id,
      }),
    ).rejects.toMatchObject({
      statusCode: 409,
      message: LAUNCH_HOLDS,
      internalCode: "guardrails_move_choice",
    });
    const asked = await previewServerGuardrailsMove({
      ...caller,
      catalogId: catalogs.default,
      environmentId: launch.id,
    });
    expect(asked).toMatchObject({ outcome: "choice", reason: LAUNCH_HOLDS });
    const replaced = writtenBy(asked.choices?.replace);
    expect(replaced).toEqual(
      where === "policy"
        ? {
            // Launch's rule for refunds leaves its policy, and the policy's
            // file goes whole into its folder.
            "environments/launch/appa.toml": `${scaffold}\n${LAUNCH_LISTING}`,
            "environments/launch/mcp/payments_api.toml": SERVER_FILE,
            "mcp/payments_api.toml": null,
          }
        : {
            // Launch's rule for refunds leaves its file, which keeps its rule
            // for invoices, and the policy's rule goes into Launch's policy.
            "appa.toml": ROOT,
            "environments/launch/appa.toml": `${scaffold}\n${ROOT_REFUNDS}`,
            "environments/launch/mcp/payments_api.toml": `[policy]\nversion = 2\n\n${ROOT_INVOICES}`,
          },
    );

    await InternalMcpCatalogModel.update(catalogs.default, {
      environmentId: launch.id,
    });
    await moveServerGuardrails({
      ...caller,
      server,
      environmentId: launch.id,
      held: "replace",
    });
    expect(pulls.pulls).toHaveLength(1);
    const pull = pulls.pulls[0] as ServedPull;
    expect(changesOf(pulls, pull)).toEqual(replaced);
    expect(runOf(pulls, pull)).toMatchObject(ACCEPTED);
    expect(pulls.merges).toEqual([{ number: pull.number, sha: pull.head }]);
    expect(await OpenAppaGithubSyncModel.find(organizationId)).toMatchObject({
      sourceCommit: repo.head,
      lastSyncError: null,
    });
    // Its refunds are blocked in Launch, as they were in the built-in
    // environment.
    expect(
      await failedCalls(organizationId, {
        [`payments_api.${launch.id}__refund_payment`]: "deny",
        ...(where === "policy"
          ? { [`payments_api.${launch.id}__list_payments`]: "deny" }
          : { [`payments_api.${launch.id}__get_invoice`]: "deny" }),
      }),
    ).toEqual([]);
  });

test("with the policy in a subfolder and the validations at the repository's root, the copies go into the policy's folder and Default's validation leaves the root's; the check refuses the pull request once it changes anything else outside the policy's folder, and once merged, Git sync reads the copies as the environments' own", async ({
  makeOrganization,
  makeAdmin,
  makeMember,
}) => {
  const organizationId = (await makeOrganization()).id;
  const admin = await makeAdmin();
  await makeMember(admin.id, organizationId, { role: "admin" });
  const { repo, pulls, launch, explore } = await connected({
    organizationId,
    policy: "policy/",
  });

  expect(pulls.pulls).toHaveLength(1);
  const pull = pulls.pulls[0] as ServedPull;
  expect(pulls.changedPaths(pull)).toEqual([
    "policy/environments/explore/mcp/payments_api.toml",
    "policy/environments/explore/traces/mixed.appa",
    "policy/environments/explore/traces/refund.appa",
    "policy/environments/launch/mcp/payments_api.toml",
    "policy/environments/launch/traces/mixed.appa",
    "policy/environments/launch/traces/refund.appa",
    "policy/mcp/payments_api.toml",
    "traces/refund.appa",
  ]);
  const files = pulls.filesOf(pull);
  for (const folder of ["launch", "explore"]) {
    const copies = `policy/environments/${folder}/traces`;
    expect(files[`${copies}/refund.appa`]).toBe(REFUND);
    expect(files[`${copies}/mixed.appa`]).toBe(MIXED);
  }
  expect(files["traces/refund.appa"]).toBeUndefined();
  expect(files["traces/mixed.appa"]).toBe(MIXED);
  expect(files["traces/shell.appa"]).toBe(SHELL);
  expect(pull.body).toContain(
    "Removed from Default's validations, since every environment with a server they call now holds them:\n\n- `traces/refund.appa`\n",
  );

  const own = changesOf(pulls, pull);
  const open = (changes: Record<string, string | null>) =>
    pulls.open({ ref: ENVIRONMENTS_MOVE_BRANCH, files: changes });
  // Another of Default's validations, a file Git sync never reads,
  // and a copy with one more byte.
  const validation = open({ ...own, "traces/shell.appa": `${SHELL}# kept\n` });
  const unrelated = open({ ...own, "docs/notes.md": "Notes.\n" });
  const altered = open({
    ...own,
    "policy/environments/explore/traces/mixed.appa": `${MIXED}\n`,
  });
  await checkAppaPullRequestsSoon(organizationId);
  expect(runOf(pulls, pull)).toMatchObject(ACCEPTED);
  expect(runOf(pulls, validation)).toMatchObject({
    conclusion: "failure",
    output: {
      title: NOT_THE_MOVE,
      summary: `It changes traces/shell.appa, which ${THE_MOVE} does not change.`,
    },
  });
  expect(runOf(pulls, unrelated)).toMatchObject({
    conclusion: "failure",
    output: {
      summary: `It changes docs/notes.md, which ${THE_MOVE} does not change.`,
    },
  });
  expect(runOf(pulls, altered)).toMatchObject({
    conclusion: "failure",
    output: {
      summary: `policy/environments/explore/traces/mixed.appa is not what ${THE_MOVE} leaves there.`,
    },
  });

  // Someone merges the move: the pull accepts it, nothing is left to move,
  // and each copy is read as its environment's own validation.
  for (const other of [validation, unrelated, altered]) other.state = "closed";
  mergeByHand(repo, pull);
  await syncAppaGithubPolicy(organizationId);
  expect(await OpenAppaGithubSyncModel.find(organizationId)).toMatchObject({
    sourceCommit: pull.head,
    lastSyncError: null,
  });
  expect(await getEnvironmentsMoveState(organizationId)).toMatchObject({
    state: "current",
    moved: [],
  });
  const collection = await getOpenAppaPolicyTests(organizationId, admin.id);
  expect(collection).toMatchObject({ error: null, environmentsError: null });
  expect(collection.files.map((file) => file.path)).toEqual([
    "policy/environments/explore/traces/mixed.appa",
    "policy/environments/explore/traces/refund.appa",
    "policy/environments/launch/traces/mixed.appa",
    "policy/environments/launch/traces/refund.appa",
    "traces/mixed.appa",
    "traces/shell.appa",
  ]);
  expect(collection.environments).toEqual(
    expect.arrayContaining([
      {
        environment: launch.id,
        name: "Launch",
        folder: "policy/environments/launch/traces",
      },
      {
        environment: explore.id,
        name: "Explore",
        folder: "policy/environments/explore/traces",
      },
    ]),
  );
  // Each validation says where a run checks it now: an environment's own
  // there, and one beside the policy in the built-in environment, whose
  // policy that is.
  const inExplore = { environment: explore.id, name: "Explore" };
  const inLaunch = { environment: launch.id, name: "Launch" };
  const inDefault = { environment: "default", name: "Default" };
  expect(collection.runsIn).toEqual([
    { path: "policy/environments/explore/traces/mixed.appa", ...inExplore },
    { path: "policy/environments/explore/traces/refund.appa", ...inExplore },
    { path: "policy/environments/launch/traces/mixed.appa", ...inLaunch },
    { path: "policy/environments/launch/traces/refund.appa", ...inLaunch },
    { path: "traces/mixed.appa", ...inDefault },
    { path: "traces/shell.appa", ...inDefault },
  ]);
});

test("a server's editor who may not update the Guardrails policy moves its rules into the environments whose server they may edit: the check accepts the pull request with the validations it takes along, and refuses it with one copy's bytes changed, with another validation added, or with a validation removed that the move keeps", async ({
  makeOrganization,
  makeUser,
  makeMember,
}) => {
  const organizationId = (await makeOrganization()).id;
  const pat = await makeUser({ email: "pat@example.com", name: "Pat" });
  await makeMember(pat.id, organizationId);
  const { repo, pulls, catalogs } = await connected({
    organizationId,
    selfService: true,
    editor: { id: pat.id, edits: ["launch", "explore"] },
  });

  const proposed = await proposeServerRulesChange({
    organizationId,
    userId: pat.id,
    catalogId: catalogs.launch,
    content: EDITED,
    expectedCommit: repo.head,
    summary: "Invoices are read by anyone in Launch.",
  });
  expect(proposed).toMatchObject({
    stage: "proposed",
    moved: { from: "mcp/payments_api.toml", removed: true },
    validations: {
      copied: [
        { file: "traces/mixed.appa", to: "Explore and Launch" },
        { file: "traces/refund.appa", to: "Explore and Launch" },
      ],
      removed: ["traces/refund.appa"],
      kept: [{ file: "traces/mixed.appa", reasons: [MIXED_STAYS] }],
    },
  });
  const pull = pulls.pulls.find(
    (each) => each.number === proposed.number,
  ) as ServedPull;
  expect(pulls.changedPaths(pull)).toEqual([
    "environments/explore/mcp/payments_api.toml",
    "environments/explore/traces/mixed.appa",
    "environments/explore/traces/refund.appa",
    "environments/launch/mcp/payments_api.toml",
    "environments/launch/traces/mixed.appa",
    "environments/launch/traces/refund.appa",
    "mcp/payments_api.toml",
    "traces/refund.appa",
  ]);
  const files = pulls.filesOf(pull);
  expect(files["environments/launch/mcp/payments_api.toml"]).toBe(EDITED);
  expect(files["environments/explore/mcp/payments_api.toml"]).toBe(SERVER_FILE);
  for (const folder of ["environments/launch", "environments/explore"]) {
    expect(files[`${folder}/traces/refund.appa`]).toBe(REFUND);
    expect(files[`${folder}/traces/mixed.appa`]).toBe(MIXED);
  }
  expect(files["traces/refund.appa"]).toBeUndefined();
  expect(pull.body).toContain(
    "- `traces/refund.appa` into Explore and Launch\n\nRemoved from Default's validations, since every environment with a server they call now holds them:\n\n- `traces/refund.appa`\n",
  );
  expect(pull.body).toContain(`- \`traces/mixed.appa\`: ${MIXED_STAYS}`);

  const own = changesOf(pulls, pull);
  const altered = asPat(pulls, "0000000a", {
    ...own,
    "environments/launch/traces/refund.appa": `${REFUND}\n`,
  });
  const added = asPat(pulls, "0000000b", {
    ...own,
    "environments/launch/traces/extra.appa": REFUND,
  });
  const greedy = asPat(pulls, "0000000c", {
    ...own,
    "traces/mixed.appa": null,
  });
  await checkAppaPullRequestsSoon(organizationId);
  expect(runOf(pulls, pull)).toMatchObject(ACCEPTED);
  // A copy that is not Default's validation takes none along: each
  // is then a validation the requester wrote.
  expect(runOf(pulls, altered)).toMatchObject({
    conclusion: "failure",
    output: {
      title: "The requester may not change these rules",
      summary: expect.stringMatching(
        /^pat@example\.com may not change environments\/(launch|explore)\/traces\/(refund|mixed)\.appa: that takes the guardrailsPolicy:update permission\.$/,
      ),
    },
  });
  expect(runOf(pulls, added)).toMatchObject({
    conclusion: "failure",
    output: {
      title: "The requester may not change these rules",
      summary:
        "pat@example.com may not change environments/launch/traces/extra.appa: that takes the guardrailsPolicy:update permission.",
    },
  });
  expect(runOf(pulls, greedy)).toMatchObject({
    conclusion: "failure",
    output: {
      title: "The requester may not change the policy",
      summary:
        "pat@example.com may not change traces/mixed.appa: that takes the guardrailsPolicy:update permission.",
    },
  });
});

test("an editor of one environment's server takes the validations into that environment alone: none leaves Default's, and the check refuses the pull request once it removes one", async ({
  makeOrganization,
  makeUser,
  makeMember,
}) => {
  const organizationId = (await makeOrganization()).id;
  const pat = await makeUser({ email: "pat@example.com", name: "Pat" });
  await makeMember(pat.id, organizationId);
  const { repo, pulls, catalogs } = await connected({
    organizationId,
    selfService: true,
    editor: { id: pat.id, edits: ["launch"] },
  });

  const proposed = await proposeServerRulesChange({
    organizationId,
    userId: pat.id,
    catalogId: catalogs.launch,
    content: EDITED,
    expectedCommit: repo.head,
    summary: "Invoices are read by anyone in Launch.",
  });
  // Explore's server still follows Default's file, and its checks.
  expect(proposed).toMatchObject({
    moved: { from: "mcp/payments_api.toml", removed: false, copiedTo: [] },
    validations: {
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
    },
  });
  const pull = pulls.pulls.find(
    (each) => each.number === proposed.number,
  ) as ServedPull;
  expect(pulls.changedPaths(pull)).toEqual([
    "environments/launch/mcp/payments_api.toml",
    "environments/launch/traces/mixed.appa",
    "environments/launch/traces/refund.appa",
  ]);
  expect(pulls.filesOf(pull)).toMatchObject({
    "environments/launch/traces/refund.appa": REFUND,
    "environments/launch/traces/mixed.appa": MIXED,
    "traces/refund.appa": REFUND,
    "mcp/payments_api.toml": SERVER_FILE,
  });
  expect(pull.body).not.toContain("Removed from Default's validations");

  const greedy = asPat(pulls, "0000000d", {
    ...changesOf(pulls, pull),
    "traces/refund.appa": null,
  });
  await checkAppaPullRequestsSoon(organizationId);
  expect(runOf(pulls, pull)).toMatchObject(ACCEPTED);
  expect(runOf(pulls, greedy)).toMatchObject({
    conclusion: "failure",
    output: {
      title: "The requester may not change the policy",
      summary:
        "pat@example.com may not change traces/refund.appa: that takes the guardrailsPolicy:update permission.",
    },
  });
});

test("while GitHub cannot list the validations, the check refuses neither the move Archestra proposed nor the one a server's editor asked for", async ({
  makeOrganization,
  makeUser,
  makeMember,
}) => {
  const organizationId = (await makeOrganization()).id;
  const pat = await makeUser({ email: "pat@example.com", name: "Pat" });
  await makeMember(pat.id, organizationId);
  const { repo, pulls, catalogs } = await connected({
    organizationId,
    selfService: true,
    editor: { id: pat.id, edits: ["launch", "explore"] },
  });
  await proposeServerRulesChange({
    organizationId,
    userId: pat.id,
    catalogId: catalogs.launch,
    content: EDITED,
    expectedCommit: repo.head,
    summary: "Invoices are read by anyone in Launch.",
  });
  expect(pulls.pulls).toHaveLength(2);

  server.use(
    http.get(
      ({ request }) =>
        request.url.startsWith(`${POLICY_REPOSITORY_API}/contents/traces?`),
      () => new HttpResponse(null, { status: 503 }),
    ),
  );
  await checkAppaPullRequestsSoon(organizationId);
  expect(
    pulls.runs
      .filter((run) => run.conclusion === "failure")
      .map((run) => run.output?.summary),
  ).toEqual([]);
});

test("a server's editor moves the rules into an environment with no file for the server and into one whose file holds fewer of them: the validation of a call only Default's file ruled goes into both and leaves, and the check accepts the pull request, and refuses it with one copy changed or with a validation removed that the move keeps", async ({
  makeOrganization,
  makeUser,
  makeMember,
}) => {
  const organizationId = (await makeOrganization()).id;
  const pat = await makeUser({ email: "pat@example.com", name: "Pat" });
  await makeMember(pat.id, organizationId);
  // Explore keeps a file for payments_api already, without the rule for
  // get_invoice; Launch has none. Default's validation calls
  // get_invoice alone.
  const { repo, pulls, catalogs } = await connected({
    organizationId,
    selfService: true,
    editor: { id: pat.id, edits: ["launch", "explore"] },
    files: {
      "mcp/payments_api.toml": BOTH_RULES,
      "environments/explore/mcp/payments_api.toml": SERVER_FILE,
      "traces/invoice.appa": INVOICE,
      "traces/refund.appa": null,
    },
  });

  const proposed = await proposeServerRulesChange({
    organizationId,
    userId: pat.id,
    catalogId: catalogs.launch,
    content: STRICTER,
    expectedCommit: repo.head,
    summary: "Invoices wait for a person in Launch.",
  });
  expect(proposed).toMatchObject({
    stage: "proposed",
    moved: { from: "mcp/payments_api.toml", removed: true },
    validations: {
      copied: [
        { file: "traces/invoice.appa", to: "Explore and Launch" },
        { file: "traces/mixed.appa", to: "Explore and Launch" },
      ],
      removed: ["traces/invoice.appa"],
      kept: [{ file: "traces/mixed.appa", reasons: [MIXED_STAYS] }],
    },
  });
  const pull = pulls.pulls.find(
    (each) => each.number === proposed.number,
  ) as ServedPull;
  expect(pulls.changedPaths(pull)).toEqual([
    "environments/explore/mcp/payments_api.toml",
    "environments/explore/traces/invoice.appa",
    "environments/explore/traces/mixed.appa",
    "environments/launch/mcp/payments_api.toml",
    "environments/launch/traces/invoice.appa",
    "environments/launch/traces/mixed.appa",
    "mcp/payments_api.toml",
    "traces/invoice.appa",
  ]);
  const files = pulls.filesOf(pull);
  expect(files["environments/launch/mcp/payments_api.toml"]).toBe(STRICTER);
  // Explore's file keeps its own rule and gains the one it lacked.
  expect(files["environments/explore/mcp/payments_api.toml"]).toBe(BOTH_RULES);
  for (const folder of ["environments/launch", "environments/explore"]) {
    expect(files[`${folder}/traces/invoice.appa`]).toBe(INVOICE);
    expect(files[`${folder}/traces/mixed.appa`]).toBe(MIXED);
  }
  expect(files["mcp/payments_api.toml"]).toBeUndefined();
  expect(files["traces/invoice.appa"]).toBeUndefined();
  expect(files["traces/mixed.appa"]).toBe(MIXED);

  const own = changesOf(pulls, pull);
  const altered = asPat(pulls, "0000000e", {
    ...own,
    "environments/explore/traces/invoice.appa": `${INVOICE}# and more\n`,
  });
  const greedy = asPat(pulls, "0000000f", {
    ...own,
    "traces/mixed.appa": null,
  });
  await checkAppaPullRequestsSoon(organizationId);
  expect(runOf(pulls, pull)).toMatchObject(ACCEPTED);
  expect(runOf(pulls, altered)).toMatchObject({
    conclusion: "failure",
    output: {
      title: "The requester may not change these rules",
      summary: expect.stringMatching(
        /^pat@example\.com may not change environments\/(launch|explore)\/traces\/(invoice|mixed)\.appa: that takes the guardrailsPolicy:update permission\.$/,
      ),
    },
  });
  expect(runOf(pulls, greedy)).toMatchObject({
    conclusion: "failure",
    output: {
      title: "The requester may not change the policy",
      summary:
        "pat@example.com may not change traces/mixed.appa: that takes the guardrailsPolicy:update permission.",
    },
  });
});

test("an environment that holds another validation under Default's file name keeps its own: the move copies Default's into the other environment alone and leaves it Default's, saying why, and the check refuses the pull request once it removes it", async ({
  makeOrganization,
}) => {
  const organizationId = (await makeOrganization()).id;
  const { pulls } = await connected({
    organizationId,
    files: { "environments/launch/traces/refund.appa": LAUNCH_REFUND },
  });

  expect(pulls.pulls).toHaveLength(1);
  const pull = pulls.pulls[0] as ServedPull;
  expect(pull).toMatchObject({ ref: ENVIRONMENTS_MOVE_BRANCH, state: "open" });
  // Neither Launch's refund.appa nor Default's is among the changes.
  expect(pulls.changedPaths(pull)).toEqual([
    "environments/explore/mcp/payments_api.toml",
    "environments/explore/traces/mixed.appa",
    "environments/explore/traces/refund.appa",
    "environments/launch/mcp/payments_api.toml",
    "environments/launch/traces/mixed.appa",
    "mcp/payments_api.toml",
  ]);
  const files = pulls.filesOf(pull);
  expect(files["environments/explore/traces/refund.appa"]).toBe(REFUND);
  expect(files["environments/launch/traces/refund.appa"]).toBe(LAUNCH_REFUND);
  expect(files["traces/refund.appa"]).toBe(REFUND);
  expect(pull.body).toContain(
    [
      "- `traces/mixed.appa` into Explore and Launch",
      "- `traces/refund.appa` into Explore",
      "",
      "Kept as Default's validations, checked there as before:",
      "",
      `- \`traces/mixed.appa\`: ${MIXED_STAYS}`,
      "- `traces/refund.appa`: Launch holds another validation under its name",
    ].join("\n"),
  );
  expect(pull.body).not.toContain("Removed from Default's validations");

  const own = changesOf(pulls, pull);
  const greedy = pulls.open({
    ref: ENVIRONMENTS_MOVE_BRANCH,
    files: { ...own, "traces/refund.appa": null },
  });
  // Launch's own validation replaced by Default's is no move either.
  const overwritten = pulls.open({
    ref: ENVIRONMENTS_MOVE_BRANCH,
    files: { ...own, "environments/launch/traces/refund.appa": REFUND },
  });
  await checkAppaPullRequestsSoon(organizationId);
  expect(runOf(pulls, pull)).toMatchObject(ACCEPTED);
  expect(runOf(pulls, greedy)).toMatchObject({
    conclusion: "failure",
    output: {
      title: NOT_THE_MOVE,
      summary: `It changes traces/refund.appa, which ${THE_MOVE} does not change.`,
    },
  });
  expect(runOf(pulls, overwritten)).toMatchObject({
    conclusion: "failure",
    output: {
      title: NOT_THE_MOVE,
      summary: `It changes environments/launch/traces/refund.appa, which ${THE_MOVE} does not change.`,
    },
  });
});

test("a look while GitHub cannot list the validations leaves the open move pull request as it is and reports the failure; once they can be read again, the same pull request stands", async ({
  makeOrganization,
}) => {
  const organizationId = (await makeOrganization()).id;
  const { pulls } = await connected({ organizationId });
  expect(pulls.pulls).toHaveLength(1);
  const pull = pulls.pulls[0] as ServedPull;
  const head = pull.head;
  const body = pull.body;
  expect(pulls.changedPaths(pull)).toContain(
    "environments/launch/traces/refund.appa",
  );

  let down = true;
  server.use(
    http.get(
      ({ request }) =>
        request.url.startsWith(`${POLICY_REPOSITORY_API}/contents/traces?`),
      () => (down ? new HttpResponse(null, { status: 503 }) : undefined),
    ),
  );
  // The look a pull ends with, and a whole pull of the unchanged branch.
  const looked = await maintainEnvironmentsMove(organizationId);
  expect(looked).toMatchObject({
    state: "unavailable",
    moved: [{ path: "mcp/payments_api.toml", removed: true }],
    pull: { number: pull.number },
    detail: "GitHub could not load policy tests (HTTP 503)",
  });
  await syncAppaGithubPolicy(organizationId);
  expect(await OpenAppaGithubSyncModel.find(organizationId)).toMatchObject({
    sourceCommit: FIRST,
    lastSyncError: null,
  });
  expect(await getEnvironmentsMoveState(organizationId)).toMatchObject({
    state: "unavailable",
    pull: { number: pull.number },
  });
  expect(pulls.pulls).toHaveLength(1);
  expect(pull).toMatchObject({ state: "open", head, body });
  expect(pulls.changedPaths(pull)).toContain(
    "environments/launch/traces/refund.appa",
  );

  down = false;
  expect(await maintainEnvironmentsMove(organizationId)).toMatchObject({
    state: "pull_open",
    pull: { number: pull.number },
  });
  expect(pulls.pulls).toHaveLength(1);
  expect(pull).toMatchObject({ state: "open", head, body });
});

test("while GitHub's request limit is used up for the validations' listing, a look leaves the open move pull request as it is and says they could not be loaded, and the check posts no verdict on it; once they can be read again, the same pull request stands and the check accepts it", async ({
  makeOrganization,
}) => {
  const organizationId = (await makeOrganization()).id;
  const { pulls } = await connected({ organizationId });
  expect(pulls.pulls).toHaveLength(1);
  const pull = pulls.pulls[0] as ServedPull;
  const head = pull.head;
  const body = pull.body;
  const changed = pulls.changedPaths(pull);
  expect(changed).toContain("environments/launch/traces/refund.appa");

  // GitHub answers a used-up quota as it answers a denied credential, 403,
  // and tells them apart by the remaining count.
  let limited = true;
  server.use(
    http.get(
      ({ request }) =>
        request.url.startsWith(`${POLICY_REPOSITORY_API}/contents/traces?`),
      () =>
        limited
          ? HttpResponse.json(
              { message: "API rate limit exceeded for installation." },
              { status: 403, headers: { "x-ratelimit-remaining": "0" } },
            )
          : undefined,
    ),
  );
  expect(await maintainEnvironmentsMove(organizationId)).toMatchObject({
    state: "unavailable",
    moved: [{ path: "mcp/payments_api.toml", removed: true }],
    pull: { number: pull.number },
    detail:
      "GitHub's request limit is used up, so the policy tests could not be loaded. Try again later.",
  });
  await syncAppaGithubPolicy(organizationId);
  expect(await OpenAppaGithubSyncModel.find(organizationId)).toMatchObject({
    sourceCommit: FIRST,
    lastSyncError: null,
  });
  expect(await getEnvironmentsMoveState(organizationId)).toMatchObject({
    state: "unavailable",
    pull: { number: pull.number },
  });
  expect(pulls.pulls).toHaveLength(1);
  expect(pull).toMatchObject({ state: "open", head, body });
  expect(pulls.changedPaths(pull)).toEqual(changed);
  // The check cannot tell what the move takes along: it says nothing yet.
  await checkAppaPullRequestsSoon(organizationId);
  expect(pulls.runs.filter((run) => run.head_sha === pull.head)).toEqual([]);

  limited = false;
  expect(await maintainEnvironmentsMove(organizationId)).toMatchObject({
    state: "pull_open",
    pull: { number: pull.number },
  });
  expect(pulls.pulls).toHaveLength(1);
  expect(pull).toMatchObject({ state: "open", head, body });
  await checkAppaPullRequestsSoon(organizationId);
  expect(runOf(pulls, pull)).toMatchObject(ACCEPTED);
});

test("a validation whose bytes are not UTF-8 text is the repository's answer, not a read to try again: the look proposes the move of the servers' rules without any validation, and the check accepts that pull request", async ({
  makeOrganization,
}) => {
  const organizationId = (await makeOrganization()).id;
  const { pulls } = await connected({
    organizationId,
    raw: { "traces/remboursement.appa": LATIN_1 },
  });

  expect(pulls.pulls).toHaveLength(1);
  const pull = pulls.pulls[0] as ServedPull;
  expect(pull).toMatchObject({ ref: ENVIRONMENTS_MOVE_BRANCH, state: "open" });
  // The validations are no collection Git sync reads, so none goes along.
  expect(pulls.changedPaths(pull)).toEqual([
    "environments/explore/mcp/payments_api.toml",
    "environments/launch/mcp/payments_api.toml",
    "mcp/payments_api.toml",
  ]);
  expect(pulls.filesOf(pull)).toMatchObject({
    "environments/launch/mcp/payments_api.toml": SERVER_FILE,
    "environments/explore/mcp/payments_api.toml": SERVER_FILE,
    "traces/refund.appa": REFUND,
    "traces/mixed.appa": MIXED,
  });
  expect(pull.body).not.toContain(
    "Validations that call these servers go along",
  );
  expect(pull.body).not.toContain("Default's validations");
  const state = await getEnvironmentsMoveState(organizationId);
  expect(state).toMatchObject({
    state: "pull_open",
    moved: [{ path: "mcp/payments_api.toml", removed: true }],
    kept: [],
    pull: { number: pull.number },
  });
  expect(state).not.toHaveProperty("detail");

  // The next look reads the same bytes, and plans the same move.
  const head = pull.head;
  expect(await maintainEnvironmentsMove(organizationId)).toMatchObject({
    state: "pull_open",
    pull: { number: pull.number },
  });
  expect(pulls.pulls).toHaveLength(1);
  expect(pull).toMatchObject({ state: "open", head });
  await checkAppaPullRequestsSoon(organizationId);
  expect(runOf(pulls, pull)).toMatchObject(ACCEPTED);
});

test("the validations are read only for a move that takes some along: a server file beside the policy whose server no environment has stays there, and the look ends as current, with why the file stays, while GitHub cannot list the validations", async ({
  makeOrganization,
}) => {
  const organizationId = (await makeOrganization()).id;
  const { pulls } = await connected({
    organizationId,
    files: { "mcp/payments_api.toml": null, "mcp/ledger.toml": LEDGER_FILE },
  });
  expect(pulls.pulls).toEqual([]);

  let listed = 0;
  server.use(
    http.get(
      ({ request }) =>
        request.url.startsWith(`${POLICY_REPOSITORY_API}/contents/traces?`),
      () => {
        listed++;
        return new HttpResponse(null, { status: 503 });
      },
    ),
  );
  const looked = await maintainEnvironmentsMove(organizationId);
  expect(looked).toMatchObject({
    state: "current",
    moved: [],
    kept: [
      {
        path: "mcp/ledger.toml",
        reasons: ["No MCP server in any environment answers to its name."],
      },
    ],
  });
  expect(looked).not.toHaveProperty("detail");
  expect(await getEnvironmentsMoveState(organizationId)).toMatchObject({
    state: "current",
  });
  // Nothing is carried, so the listing GitHub cannot give was not asked for.
  expect(listed).toBe(0);
  expect(pulls.pulls).toEqual([]);
});

// ===

/** Launch's file as its editor changes it: Default's rules, and one more. */
const EDITED = `${SERVER_FILE}\n${rule("payments_api__get_invoice")}`;

/** Default's file with a rule for each of the server's tools. */
const BOTH_RULES = `${SERVER_FILE}\n${rule("payments_api__get_invoice")}`;
/** Launch's file as its editor changes that one: invoices wait for a person too. */
const STRICTER = `${SERVER_FILE}\n${rule("payments_api__get_invoice", 'requires = { attention = ["blocked"] }')}`;
/** Calls the one tool that only Default's file rules while Explore's holds fewer rules. */
const INVOICE = "mcp/payments_api/get_invoice {}\nexpect allow\n";
/** Launch's own validation under Default's file name, saying something else. */
const LAUNCH_REFUND =
  'mcp/payments_api/refund_payment {\n  payment_id: "pay_launch"\n}\nexpect deny\n';
/** A validation saved as Latin-1: its accented letter is one byte, which no UTF-8 text holds. */
const LATIN_1 = Buffer.from(
  "# Un remboursement attend une personne, jamais un agent autoris\u00e9\nmcp/payments_api/refund_payment {}\nexpect deny\n",
  "latin1",
);
/** A server file for a server no environment has. */
const LEDGER_FILE = `[policy]\nversion = 2\n\n${rule("ledger__export")}`;

/**
 * An organization whose policy repository holds the policy, its file
 * for payments_api, the three validations at the repository's root, and a
 * folder for Launch and Explore; Launch and Explore each have a
 * payments_api server. Git sync has accepted its first commit, and proposed
 * what it proposes after a pull.
 */
test("an environment deleted with its servers moved to another one takes their rules along as a move of each does: one pull request per server the App merges, the file in the folder it goes to and out of the one it left; a server whose rules could not follow keeps the environment from being deleted", async ({
  makeOrganization,
  makeAdmin,
  makeMember,
}) => {
  const organizationId = (await makeOrganization()).id;
  const admin = await makeAdmin();
  await makeMember(admin.id, organizationId, { role: "admin" });
  const { repo, pulls, launch, explore, catalogs } = await connected({
    organizationId,
    servers: ["explore"],
    files: {
      "mcp/payments_api.toml": null,
      "environments/explore/mcp/payments_api.toml": EXPLORE_FILE,
    },
  });
  const carryOvers = () =>
    pulls.pulls.filter((pull) => pull.title.startsWith("Guardrails for "));

  // Into the built-in environment while Launch has a server of its name,
  // its rules would rule that one too: nothing moves, and Explore stays.
  const twin = await InternalMcpCatalogModel.create(
    {
      name: "payments_api",
      serverType: "remote",
      serverUrl: "https://server.example.com/mcp",
      scope: "org",
      environmentId: launch.id,
    },
    { organizationId },
  );
  const asked = await listEnvironmentDependents({
    id: explore.id,
    organizationId,
    userId: admin.id,
    targetEnvironmentId: null,
  });
  expect(
    asked.dependents.map(({ name, blockedReason }) => ({
      name,
      blockedReason,
    })),
  ).toEqual([
    {
      name: "payments_api",
      blockedReason:
        "Its Guardrails rules would go to the policy of Default, which every other environment follows, and another MCP server named payments_api would follow them too. Move them in the policy repository first.",
    },
  ]);
  await expect(
    deleteEnvironmentAndReassign({
      id: explore.id,
      organizationId,
      userId: admin.id,
      targetEnvironmentId: null,
      reportStatus: () => {},
    }),
  ).rejects.toMatchObject({
    statusCode: 400,
    message: expect.stringContaining("Nothing was moved."),
  });
  expect(carryOvers()).toHaveLength(0);
  expect(await EnvironmentModel.findById(explore.id)).not.toBeNull();
  await InternalMcpCatalogModel.delete(twin.id);

  // Moved to Launch, the server takes its file there.
  await deleteEnvironmentAndReassign({
    id: explore.id,
    organizationId,
    userId: admin.id,
    targetEnvironmentId: launch.id,
    reportStatus: () => {},
  });
  expect(
    await InternalMcpCatalogModel.findById(catalogs.explore, {
      expandSecrets: false,
    }),
  ).toMatchObject({ environmentId: launch.id });
  expect(await EnvironmentModel.findById(explore.id)).toBeNull();
  const [pull] = carryOvers();
  expect(carryOvers()).toHaveLength(1);
  expect(pull?.title).toBe(
    "Guardrails for payments_api, moved from Explore to Launch",
  );
  expect(changesOf(pulls, pull as ServedPull)).toEqual({
    "environments/explore/mcp/payments_api.toml": null,
    "environments/launch/mcp/payments_api.toml": EXPLORE_FILE,
  });
  expect(runOf(pulls, pull as ServedPull)).toMatchObject(ACCEPTED);
  expect(pulls.merges).toContainEqual({
    number: pull?.number,
    sha: pull?.head,
  });
  expect(
    repo.commits[repo.head]?.["environments/launch/mcp/payments_api.toml"],
  ).toBe(EXPLORE_FILE);
  // Its calls are ruled in Launch as they were in Explore.
  expect(
    await failedCalls(organizationId, {
      [`payments_api.${launch.id}__refund_payment`]: "allow",
      [`payments_api.${launch.id}__get_invoice`]: "deny",
    }),
  ).toEqual([]);
});

test("an environment deleted while the pull request that carries a moved server's rules has not merged stays, since its folder still holds them, however often the delete is tried: the server has moved, and once the pull request merges the environment is deleted", async ({
  makeOrganization,
  makeAdmin,
  makeMember,
}) => {
  const organizationId = (await makeOrganization()).id;
  const admin = await makeAdmin();
  await makeMember(admin.id, organizationId, { role: "admin" });
  const { repo, pulls, launch, explore, catalogs } = await connected({
    organizationId,
    servers: ["explore"],
    files: {
      "mcp/payments_api.toml": null,
      "environments/explore/mcp/payments_api.toml": EXPLORE_FILE,
    },
  });
  const carryOvers = () =>
    pulls.pulls.filter((pull) => pull.title.startsWith("Guardrails for "));
  // GitHub does not merge it while the delete waits for it.
  server.use(
    http.put(`${POLICY_REPOSITORY_API}/pulls/:number/merge`, () =>
      HttpResponse.json(
        { message: "Pull Request is not mergeable" },
        { status: 405 },
      ),
    ),
  );
  const remove = () =>
    deleteEnvironmentAndReassign({
      id: explore.id,
      organizationId,
      userId: admin.id,
      targetEnvironmentId: launch.id,
      reportStatus: () => {},
    });

  const refused = await remove().catch((error: unknown) => error);
  expect(carryOvers()).toHaveLength(1);
  expect(refused).toMatchObject({
    statusCode: 409,
    message: `payments_api moved, and pull request #${carryOvers()[0]?.number} carries its Guardrails rules along. They stay in this environment's folder until it merges: delete the environment once it has.`,
  });
  expect(pulls.merges).toEqual([]);
  expect(await EnvironmentModel.findById(explore.id)).not.toBeNull();
  expect(
    await InternalMcpCatalogModel.findById(catalogs.explore, {
      expandSecrets: false,
    }),
  ).toMatchObject({ environmentId: launch.id });

  // Tried again before it merges, the delete finds no server left to move,
  // and is still refused: the folder holds the rules the pull request carries.
  await expect(remove()).rejects.toMatchObject({
    statusCode: 409,
    message: `Pull request #${carryOvers()[0]?.number} carries payments_api's Guardrails rules out of this environment's folder, which goes with the environment. Delete the environment once it has merged.`,
  });
  expect(await EnvironmentModel.findById(explore.id)).not.toBeNull();
  expect(carryOvers()).toHaveLength(1);

  // Merged by hand, the rules are in Launch's folder, and the environment goes.
  const [pull] = carryOvers();
  mergeByHand(repo, pull as ServedPull);
  expect(
    repo.commits[repo.head]?.["environments/launch/mcp/payments_api.toml"],
  ).toBe(EXPLORE_FILE);
  await remove();
  expect(await EnvironmentModel.findById(explore.id)).toBeNull();
}, 60_000);

test("an environment's delete moves every server and agent before it is refused for the pull requests still open: nothing is left behind in the environment, and the refusal names each pull request", async ({
  makeOrganization,
  makeAdmin,
  makeMember,
  makeAgent,
}) => {
  const organizationId = (await makeOrganization()).id;
  const admin = await makeAdmin();
  await makeMember(admin.id, organizationId, { role: "admin" });
  const { pulls, launch, explore, catalogs } = await connected({
    organizationId,
    servers: ["explore"],
    files: {
      "mcp/payments_api.toml": null,
      "environments/explore/mcp/payments_api.toml": EXPLORE_FILE,
      "environments/explore/mcp/crm.toml": `[policy]\nversion = 2\n\n${rule("crm__find_contact")}`,
    },
  });
  const crm = await InternalMcpCatalogModel.create(
    {
      name: "crm",
      serverType: "remote",
      serverUrl: "https://server.example.com/mcp",
      scope: "org",
      environmentId: explore.id,
    },
    { organizationId },
  );
  await ToolModel.createToolIfNotExists({
    name: "crm__find_contact",
    description: "tool",
    parameters: {},
    catalogId: crm.id,
  });
  const agent = await makeAgent({
    organizationId,
    name: "Triage",
    agentType: "agent",
    environmentId: explore.id,
  });
  server.use(
    http.put(`${POLICY_REPOSITORY_API}/pulls/:number/merge`, () =>
      HttpResponse.json(
        { message: "Pull Request is not mergeable" },
        { status: 405 },
      ),
    ),
  );

  const refused = await deleteEnvironmentAndReassign({
    id: explore.id,
    organizationId,
    userId: admin.id,
    targetEnvironmentId: launch.id,
    reportStatus: () => {},
  }).catch((error: unknown) => error);
  const numbers = pulls.pulls
    .filter((pull) => pull.title.startsWith("Guardrails for "))
    .map((pull) => `#${pull.number}`);
  expect(numbers).toHaveLength(2);
  expect(refused).toMatchObject({ statusCode: 409 });
  const { message } = refused as Error;
  expect(message).toMatch(
    /^(crm and payments_api|payments_api and crm) moved, and pull requests #\d+ and #\d+ carry their Guardrails rules along\. They stay in this environment's folder until those merge: delete the environment once they have\.$/,
  );
  for (const number of numbers) expect(message).toContain(number);
  expect(await EnvironmentModel.findById(explore.id)).not.toBeNull();
  for (const id of [catalogs.explore, crm.id])
    expect(
      await InternalMcpCatalogModel.findById(id, { expandSecrets: false }),
    ).toMatchObject({ environmentId: launch.id });
  expect(await AgentModel.findById(agent.id)).toMatchObject({
    environmentId: launch.id,
  });
}, 120_000);

test("servers moved out of an environment at once are each remembered: the delete waits for every pull request that carries rules out of its folder, not only the one noted last", async ({
  makeOrganization,
  makeAdmin,
  makeMember,
}) => {
  const organizationId = (await makeOrganization()).id;
  const admin = await makeAdmin();
  await makeMember(admin.id, organizationId, { role: "admin" });
  const { repo, pulls, launch, explore } = await connected({
    organizationId,
    servers: ["explore"],
    files: {
      "mcp/payments_api.toml": null,
      "environments/explore/mcp/payments_api.toml": EXPLORE_FILE,
    },
  });
  server.use(
    http.put(`${POLICY_REPOSITORY_API}/pulls/:number/merge`, () =>
      HttpResponse.json(
        { message: "Pull Request is not mergeable" },
        { status: 405 },
      ),
    ),
  );
  const remove = () =>
    deleteEnvironmentAndReassign({
      id: explore.id,
      organizationId,
      userId: admin.id,
      targetEnvironmentId: launch.id,
      reportStatus: () => {},
    });
  // payments_api moves, and its pull request stays open.
  await remove().catch(() => undefined);
  const [carried] = pulls.pulls.filter((pull) =>
    pull.title.startsWith("Guardrails for "),
  );
  // Seven more servers left Explore at the same moment, each with a pull
  // request of its own that is still open.
  const others = await Promise.all(
    Array.from({ length: 7 }, async (_, index) => {
      const catalog = await InternalMcpCatalogModel.create(
        {
          name: `crm_${index}`,
          serverType: "remote",
          serverUrl: "https://server.example.com/mcp",
          scope: "org",
          environmentId: launch.id,
        },
        { organizationId },
      );
      const pull = pulls.open({
        ref: `archestra/openappa-carry-over-crm_${index}-0000000${index}`,
        files: { [`environments/launch/mcp/crm_${index}.toml`]: EXPLORE_FILE },
      });
      return { catalog, pull };
    }),
  );
  await Promise.all(
    others.map(({ catalog, pull }) =>
      noteRulesLeaving({
        organizationId,
        environmentId: explore.id,
        leaving: {
          catalogId: catalog.id,
          name: catalog.name,
          prefix: catalog.name,
          number: pull.number,
        },
      }),
    ),
  );

  // payments_api's pull request merges: the others still hold the folder.
  mergeByHand(repo, carried as ServedPull);
  for (const { catalog, pull } of others) {
    await expect(remove()).rejects.toMatchObject({
      statusCode: 409,
      message: `Pull request #${pull.number} carries ${catalog.name}'s Guardrails rules out of this environment's folder, which goes with the environment. Delete the environment once it has merged.`,
    });
    expect(await EnvironmentModel.findById(explore.id)).not.toBeNull();
    mergeByHand(repo, pull);
  }
  await remove();
  expect(await EnvironmentModel.findById(explore.id)).toBeNull();
}, 120_000);

test("a deleted server in a named environment takes its rules out of that environment's folder: its file there whole, and its rules in the environment's own policy, in one pull request the check accepts and the App merges; a server of its name in another environment keeps its own, and before it is deleted the form shows the same files", async ({
  makeOrganization,
  makeAdmin,
  makeMember,
}) => {
  const organizationId = (await makeOrganization()).id;
  const admin = await makeAdmin();
  await makeMember(admin.id, organizationId, { role: "admin" });
  const level = await environmentLevelScaffold({ level: "", servers: "mcp" });
  const voids = rule("payments_api__void_payment");
  const { repo, pulls, explore, catalogs } = await connected({
    organizationId,
    files: {
      "mcp/payments_api.toml": null,
      "environments/explore/appa.toml": `${level}\n${voids}`,
      "environments/explore/mcp/payments_api.toml": EXPLORE_FILE,
      "environments/launch/mcp/payments_api.toml": SERVER_FILE,
    },
  });
  const deletions = () =>
    pulls.pulls.filter((pull) =>
      pull.title.startsWith("Delete the Guardrails"),
    );
  const removal = await serverRemovalBy({
    organizationId,
    userId: admin.id,
    catalogItem: {
      id: catalogs.explore,
      name: "payments_api",
      environmentId: explore.id,
    },
  });
  // Launch's payments_api still carries the prefix: only Explore's own go.
  const shown = await previewServerGuardrailsMove({
    organizationId,
    userId: admin.id,
    catalogId: catalogs.explore,
    environmentId: explore.id,
    deleting: true,
  });
  expect(shown).toMatchObject({ delivery: "pull_request", outcome: "moves" });
  expect(
    (shown.documents ?? []).map((document) => [document.path, document.change]),
  ).toEqual([
    ["environments/explore/mcp/payments_api.toml", "removed"],
    ["environments/explore/appa.toml", "changed"],
  ]);

  await InternalMcpCatalogModel.delete(catalogs.explore);
  const outcome = await deleteServerGuardrails(removal);
  const [pull] = deletions();
  expect(deletions()).toHaveLength(1);
  expect(changesOf(pulls, pull as ServedPull)).toEqual({
    "environments/explore/mcp/payments_api.toml": null,
    "environments/explore/appa.toml": level,
  });
  expect(runOf(pulls, pull as ServedPull)).toMatchObject(ACCEPTED);
  expect(pulls.merges).toContainEqual({
    number: pull?.number,
    sha: pull?.head,
  });
  expect(outcome).toMatchObject({
    state: "applied",
    pullRequest: { number: pull?.number },
  });
  const held = repo.commits[repo.head] ?? {};
  expect(held["environments/explore/mcp/payments_api.toml"]).toBeUndefined();
  expect(held["environments/launch/mcp/payments_api.toml"]).toBe(SERVER_FILE);
}, 60_000);

test("the check refuses a pull request that names a deleted server's rules in its environment's folder and changes more there, or another environment's file", async ({
  makeOrganization,
  makeAdmin,
  makeMember,
}) => {
  const organizationId = (await makeOrganization()).id;
  const admin = await makeAdmin();
  await makeMember(admin.id, organizationId, { role: "admin" });
  const level = await environmentLevelScaffold({ level: "", servers: "mcp" });
  const voids = rule("payments_api__void_payment");
  const { pulls, explore, catalogs } = await connected({
    organizationId,
    files: {
      "mcp/payments_api.toml": null,
      "environments/explore/appa.toml": `${level}\n${voids}`,
      "environments/explore/mcp/payments_api.toml": EXPLORE_FILE,
      "environments/launch/mcp/payments_api.toml": SERVER_FILE,
    },
  });
  // The pull request stays open: GitHub does not merge it yet.
  server.use(
    http.put(
      `${POLICY_REPOSITORY_API}/pulls/:number/merge`,
      () => new HttpResponse(null, { status: 405 }),
    ),
  );
  const removal = await serverRemovalBy({
    organizationId,
    userId: admin.id,
    catalogItem: {
      id: catalogs.explore,
      name: "payments_api",
      environmentId: explore.id,
    },
  });
  await InternalMcpCatalogModel.delete(catalogs.explore);
  await deleteServerGuardrails(removal);
  const pull = pulls.pulls.find((each) =>
    each.title.startsWith("Delete the Guardrails"),
  ) as ServedPull;
  const own = changesOf(pulls, pull);
  const message = await messageOf(pull);
  expect(message).toContain(
    `\nRemoves-environment-guardrails: ${explore.id} payments_api`,
  );
  const as = (suffix: string, files: Record<string, string | null>) =>
    pulls.open({
      ref: `archestra/openappa-carry-over-payments_api-${suffix}`,
      message,
      files,
    });
  const more = as("0000000a", {
    ...own,
    "environments/explore/appa.toml": `${level}\n${rule("payments_api__refund_payment")}`,
  });
  const elsewhere = as("0000000b", {
    ...own,
    "environments/launch/mcp/payments_api.toml": null,
  });
  await checkAppaPullRequestsSoon(organizationId);
  expect(runOf(pulls, pull)).toMatchObject(ACCEPTED);
  expect(runOf(pulls, more)).toMatchObject({
    conclusion: "failure",
    output: {
      summary:
        "environments/explore/appa.toml is not the guardrails of payments_api deleted and nothing more.",
    },
  });
  expect(runOf(pulls, elsewhere)).toMatchObject({ conclusion: "failure" });
  expect(runOf(pulls, elsewhere)?.output?.summary).toContain(
    "environments/launch/mcp/payments_api.toml",
  );
}, 60_000);

async function connected(params: {
  organizationId: string;
  /** The policy's folder with its slash; the repository's root unless given. */
  policy?: string;
  selfService?: boolean;
  /** A member, and the environments whose payments_api they may edit; they may use the others'. */
  editor?: { id: string; edits: Array<"launch" | "explore"> };
  /** The environments with a payments_api server: Launch and Explore unless given. */
  servers?: Array<"default" | "launch" | "explore">;
  /** What the first commit holds otherwise, by path from the repository's root: a text, or null for a file it lacks. */
  files?: Record<string, string | null>;
  /** Files the first commit holds whose bytes are not UTF-8 text, by path from the repository's root. */
  raw?: Record<string, Uint8Array>;
}) {
  const { organizationId, policy = "", editor } = params;
  config.openappa.enabled = true;
  const launch = await EnvironmentModel.create({
    organizationId,
    name: "Launch",
  });
  const explore = await EnvironmentModel.create({
    organizationId,
    name: "Explore",
  });
  const catalogs = { default: "", launch: "", explore: "" };
  const servers = params.servers ?? ["launch", "explore"];
  for (const [name, environmentId] of [
    ["default", null],
    ["launch", launch.id],
    ["explore", explore.id],
  ] as const) {
    if (!servers.includes(name)) continue;
    const catalog = await InternalMcpCatalogModel.create(
      {
        name: "payments_api",
        serverType: "remote",
        serverUrl: "https://server.example.com/mcp",
        scope: "org",
        environmentId,
      },
      {
        organizationId,
        ...(editor
          ? accessGrants({
              users: [editor.id],
              preset:
                name !== "default" && editor.edits.includes(name)
                  ? "edit"
                  : "use",
            })
          : {}),
      },
    );
    catalogs[name] = catalog.id;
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
    [`${policy}environments/${name}/environment.toml`]: environmentManifestText(
      { key, name: title, organizationId },
    ),
    [`${policy}environments/${name}/appa.toml`]: level,
  });
  const first: Record<string, string> = {
    [`${policy}appa.toml`]: ROOT,
    [`${policy}mcp/payments_api.toml`]: SERVER_FILE,
    "traces/refund.appa": REFUND,
    "traces/mixed.appa": MIXED,
    "traces/shell.appa": SHELL,
    ...folder("launch", launch.id, "Launch"),
    ...folder("explore", explore.id, "Explore"),
  };
  for (const [path, text] of Object.entries(params.files ?? {}))
    if (text === null) delete first[path];
    else first[path] = text;
  // A commit holds texts: the bytes themselves are served for these paths.
  for (const [path, bytes] of Object.entries(params.raw ?? {}))
    first[path] = Buffer.from(bytes).toString("latin1");
  const repo: PolicyRepository = {
    head: FIRST,
    commits: { [FIRST]: first },
    parents: {},
  };
  servePolicyRepository(server, repo, { template: true, raw: params.raw });
  const pulls = servePolicyPullRequests(server, repo);
  await connectPolicyApp(server, {
    organizationId,
    path: `${policy}appa.toml`,
    validationDirectory: "traces",
    selfService: params.selfService,
  });
  await syncAppaGithubPolicy(organizationId);
  expect(await OpenAppaGithubSyncModel.find(organizationId)).toMatchObject({
    sourceCommit: FIRST,
    lastSyncError: null,
  });
  return { repo, pulls, launch, explore, catalogs };
}

/**
 * The calls among `calls` the composed policy does not decide as expected,
 * replayed by the production engine. A call is named as it is ruled:
 * `<prefix>.<environment id>__<tool>` for another environment's server, the
 * plain name for the built-in environment's.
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

/**
 * A payments_api server in the built-in environment, about to move to
 * Launch, whose folder holds rules of its own: by default the policy blocks
 * its invoices and the policy's file for it its refunds, while Launch's
 * policy opens invoices and blocks listing payments, a tool the policy holds
 * no rule for.
 */
async function leavingForLaunch(params: {
  organizationId: string;
  adminId: string;
  /** The policy's `appa.toml`. */
  root?: string;
  /** The policy's file for payments_api: `SERVER_FILE` unless given, null for none. */
  rootFile?: string | null;
  /** Launch's `appa.toml`. */
  level?: string;
  /** Launch's own file for payments_api, if any. */
  file?: string;
}) {
  const { organizationId } = params;
  const scaffold = await environmentLevelScaffold({
    level: "",
    servers: "mcp",
  });
  const connection = await connected({
    organizationId,
    servers: ["default"],
    files: {
      "appa.toml": params.root ?? `${ROOT}\n${ROOT_INVOICES}`,
      ...(params.rootFile !== undefined
        ? { "mcp/payments_api.toml": params.rootFile }
        : {}),
      "environments/launch/appa.toml":
        params.level ?? `${scaffold}\n${LAUNCH_INVOICES}\n${LAUNCH_LISTING}`,
      ...(params.file
        ? { "environments/launch/mcp/payments_api.toml": params.file }
        : {}),
    },
  });
  const { catalogs, pulls } = connection;
  await ToolModel.createToolIfNotExists({
    name: "payments_api__list_payments",
    description: "tool",
    parameters: {},
    catalogId: catalogs.default,
  });
  // Nothing is proposed while it is in the built-in environment.
  expect(pulls.pulls).toHaveLength(0);
  return {
    ...connection,
    /** An environment's `appa.toml` as Archestra starts it, with no rule. */
    scaffold,
    server: {
      prefix: "payments_api",
      name: "payments_api",
      catalogId: catalogs.default,
      environmentId: null,
    },
    caller: { organizationId, userId: params.adminId },
  };
}

/** What a previewed move writes: each path's text after it, null for a file it removes. */
function writtenBy(
  documents:
    | ReadonlyArray<{ path: string; change: string; after: string }>
    | undefined,
): Record<string, string | null> {
  return Object.fromEntries(
    (documents ?? []).map((document) => [
      document.path,
      document.change === "removed" ? null : document.after,
    ]),
  );
}

/** The messages of the commits a pull request adds, as GitHub lists them. */
async function messageOf(pull: ServedPull): Promise<string> {
  const response = await fetch(
    `${POLICY_REPOSITORY_API}/pulls/${pull.number}/commits`,
  );
  const commits = (await response.json()) as Array<{
    commit: { message: string };
  }>;
  return commits.map((each) => each.commit.message).join("\n\n");
}

type Pulls = ReturnType<typeof servePolicyPullRequests>;

/** What a pull request changes: each path's text at its head, null for a file it removes. */
function changesOf(
  pulls: Pulls,
  pull: ServedPull,
): Record<string, string | null> {
  const files = pulls.filesOf(pull);
  return Object.fromEntries(
    pulls.changedPaths(pull).map((path) => [path, files[path] ?? null]),
  );
}

/** The check run posted last on a pull request's head. */
function runOf(pulls: Pulls, pull: ServedPull) {
  return pulls.runs.findLast((run) => run.head_sha === pull.head);
}

/**
 * A pull request as Archestra opens one for Pat's change to payments_api's
 * rules: one commit of the App's on a server's branch, naming who asked.
 */
function asPat(
  pulls: Pulls,
  suffix: string,
  files: Record<string, string | null>,
) {
  return pulls.open({
    ref: `archestra/openappa-server-payments_api-${suffix}`,
    message:
      "Guardrails rules for payments_api in Launch\n\nRequested-by: pat@example.com",
    files,
  });
}

/** A person merges a pull request made on the branch's head: the branch moves to its commit. */
function mergeByHand(repo: PolicyRepository, pull: ServedPull) {
  repo.head = pull.head;
  Object.assign(pull, { state: "closed", merged: true, mergeSha: pull.head });
}
