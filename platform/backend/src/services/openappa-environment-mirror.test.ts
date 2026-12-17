/**
 * Under Git sync each environment has its folder under `environments/` in
 * the policy repository, named for it, with a manifest that names it by its
 * id. The built-in environment has none: its files are the policy's own
 * folder. When an environment is created, renamed or deleted in Archestra,
 * one pull request on a fixed branch brings the folders in line; the policy
 * check accepts it as Archestra's own, and the App merges it with auto-merge
 * off.
 */
import { archestraMcpBranding } from "@/archestra-mcp-server/branding";
import config from "@/config";
import EnvironmentModel from "@/models/environment";
import GuardrailsEnvironmentPolicyModel from "@/models/guardrails-environment-policy";
import InternalMcpCatalogModel from "@/models/internal-mcp-catalog";
import OpenAppaGithubSyncModel from "@/models/openappa-github-sync";
import ToolModel from "@/models/tool";
import { openappaBatteriesService } from "@/openappa/batteries";
import {
  ENVIRONMENTS_BRANCH,
  environmentManifestText,
} from "@/openappa/environment-folders";
import { withServerRulesFolderIncluded } from "@/openappa/policy-text";
import {
  createEnvironment,
  deleteEnvironment,
  updateEnvironment,
} from "@/services/environments/environment";
import { createGitlabToken } from "@/services/git-credentials";
import { guardrailsPolicyService } from "@/services/guardrails-policy";
import {
  environmentFoldersSoon,
  maintainEnvironmentFolders,
  previewEnvironmentFolders,
} from "@/services/openappa-environment-mirror";
import {
  checkAppaPullRequestsSoon,
  getAppaGithubSync,
  syncAppaGithubPolicy,
} from "@/services/openappa-github-sync";
import { updateDefaultEnvironment } from "@/services/organization-settings";
import { expect, test } from "@/test";
import { setupTestCacheManager } from "@/test/cache-manager";
import {
  createRestrictedEnvironment,
  grantEnvironmentUse,
} from "@/test/environments";
import { FakeGitlab } from "@/test/fake-gitlab";
import { useMswServer } from "@/test/msw";
import {
  connectPolicyApp,
  type PolicyRepository,
  servePolicyPullRequests,
  servePolicyRepository,
} from "@/test/openappa-policy-repository";

const server = useMswServer();
setupTestCacheManager();

const FIRST = "1".repeat(40);
const BLOCKED = 'requires = { attention = ["blocked"] }';
const rule = (name: string, requires = "delta = {}") =>
  `[[policy.tool]]\nname = "${name}"\n${requires}\n`;
const ROOT = `include = ["mcp/*.toml"]\n\n[policy]\nversion = 2\n`;
const ROOT_SERVER_FILE = `[policy]\nversion = 2\n\n${rule("payments_api__export_ledger", BLOCKED)}`;
const SERVER_FILE = `[policy]\nversion = 2\n\n${rule("payments_api__refund_payment", BLOCKED)}`;

test("the first pull proposes a folder for each environment with its stored level and none for the built-in one; the check accepts it, the App merges it with auto-merge off, and the next pull reads the folders as they were", async ({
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
  const repo = repository();
  servePolicyRepository(server, repo, { template: true });
  const pulls = servePolicyPullRequests(server, repo);
  await connectPolicyApp(server, { organizationId });

  await syncAppaGithubPolicy(organizationId);
  expect(
    (await OpenAppaGithubSyncModel.find(organizationId))?.lastSyncError,
  ).toBeNull();
  // The repository's root holds a server file, so the move of its rules is
  // proposed beside this one, on a branch of its own.
  const [pull] = folderPulls(pulls);
  expect(folderPulls(pulls)).toHaveLength(1);
  expect(pull).toMatchObject({
    number: 41,
    ref: ENVIRONMENTS_BRANCH,
    state: "open",
    title: "Bring the environments' folders in line with Archestra",
  });
  const including = (level: string) =>
    withServerRulesFolderIncluded(level, "mcp");
  // The built-in environment gets no folder: the policy's own is its.
  expect(pulls.changedPaths(pull as NonNullable<typeof pull>)).toEqual([
    "environments/explore/appa.toml",
    "environments/explore/environment.toml",
    "environments/launch/appa.toml",
    "environments/launch/environment.toml",
  ]);
  const files = pulls.filesOf(pull);
  // The manifest as Archestra writes it, byte for byte.
  expect(files["environments/launch/environment.toml"]).toBe(
    `# Archestra writes this file. It names the environment this folder is\n# for by its id, which stays the same when the environment is renamed.\nschema = 1\nid = "${launch.id}"\nname = "Launch"\norganization = "${organizationId}"\n`,
  );
  // Each level as stored, including the folder's own servers' files.
  expect(files["environments/explore/appa.toml"]).toBe(
    await including(exploreLevel),
  );
  expect(files["environments/launch/appa.toml"]).toBe(await including(""));
  expect(files["environments/launch/appa.toml"]).toContain(
    'include = ["mcp/*.toml"]',
  );
  expect(pull?.body).toContain(
    "- Creates environments/explore for the Explore environment.",
  );
  expect(await environmentFolders(organizationId)).toEqual({
    state: "pull_open",
    changes: [
      "Creates environments/explore for the Explore environment.",
      "Creates environments/launch for the Launch environment.",
    ],
    pull: {
      number: 41,
      url: "https://github.com/example/policies/pull/41",
    },
    autoMerge: true,
    checkedAt: expect.any(String),
  });
  // A look that finds the same change leaves the pull request as it is.
  const head = pull?.head;
  await maintainEnvironmentFolders(organizationId);
  expect(pull?.head).toBe(head);

  // Auto-merge is off: the check passes, and the App merges it all the same.
  expect(
    (await OpenAppaGithubSyncModel.find(organizationId))
      ?.selfServiceAutoMerge ?? false,
  ).toBe(false);
  await checkAppaPullRequestsSoon(organizationId);
  expect(pulls.runs.filter((run) => run.head_sha === head)).toEqual([
    expect.objectContaining({ conclusion: "success" }),
  ]);
  expect(pulls.merges).toEqual([{ number: 41, sha: head }]);

  // The pull after the merge reads each folder's level: the scaffold's
  // include of a servers' folder that holds no file yet folds to nothing.
  await syncAppaGithubPolicy(organizationId);
  expect(await OpenAppaGithubSyncModel.find(organizationId)).toMatchObject({
    sourceCommit: repo.head,
    lastSyncError: null,
  });
  expect(
    (await openappaBatteriesService.getEffectivePolicy(organizationId))
      .lastError,
  ).toBeNull();
  expect(
    await GuardrailsEnvironmentPolicyModel.findLatest({
      organizationId,
      environmentRef: explore.id,
    }),
  ).toMatchObject({ content: await including(exploreLevel) });
  expect(await environmentFolders(organizationId)).toMatchObject({
    state: "current",
    changes: [],
  });
});

test("an environment created, renamed or deleted replaces the open pull request: a renamed folder moves with its files' bytes and its manifest names the new name, a deleted one's folder goes; the check refuses anything else on that branch, a current repository closes the pull request, and a folder left without a manifest refuses the pull", async ({
  makeOrganization,
  makeAdmin,
  makeMember,
}) => {
  config.openappa.enabled = true;
  const organizationId = (await makeOrganization()).id;
  const admin = await makeAdmin({ email: "admin@example.com" });
  await makeMember(admin.id, organizationId, { role: "admin" });
  const { launch, explore, servers } =
    await environmentsWithServers(organizationId);
  const sandbox = await EnvironmentModel.create({
    organizationId,
    name: "Sandbox",
  });
  const repo = repository();
  servePolicyRepository(server, repo, { template: true });
  const pulls = servePolicyPullRequests(server, repo);
  await connectPolicyApp(server, { organizationId });
  // The folders are in, and Launch's folder holds a server file of its own.
  await syncAppaGithubPolicy(organizationId);
  await checkAppaPullRequestsSoon(organizationId);
  expect(pulls.merges).toHaveLength(1);
  commitOnHead(repo, {
    "environments/launch/mcp/payments_api.toml": SERVER_FILE,
  });
  await syncAppaGithubPolicy(organizationId);
  expect(
    (await OpenAppaGithubSyncModel.find(organizationId))?.lastSyncError,
  ).toBeNull();
  const launchLevel =
    repo.commits[repo.head]?.["environments/launch/appa.toml"];

  // Before it is created, the form shows the folder its pull request
  // writes, the id it gets still to come; nothing is opened.
  const asked = await previewEnvironmentFolders({
    organizationId,
    userId: admin.id,
    environmentId: null,
    name: "Staging",
  });
  expect(asked).toMatchObject({
    delivery: "pull_request",
    outcome: "moves",
    changes: ["Creates environments/staging for the Staging environment."],
  });
  expect(
    asked.documents.map(({ path, change, kind, environment }) => ({
      path,
      change,
      kind,
      environment,
    })),
  ).toEqual([
    {
      path: "environments/staging/appa.toml",
      change: "added",
      kind: "policy",
      environment: "Staging",
    },
    {
      path: "environments/staging/environment.toml",
      change: "added",
      kind: "manifest",
      environment: "Staging",
    },
  ]);
  expect(folderPulls(pulls)).toHaveLength(1);

  // Created: a new pull request opens with the folder.
  const staging = await createEnvironment({
    organizationId,
    data: { name: "Staging" },
  });
  await environmentFoldersSoon(organizationId);
  const pull = folderPulls(pulls)[1];
  expect(pull).toMatchObject({ state: "open" });
  expect(pulls.changedPaths(pull as NonNullable<typeof pull>)).toEqual([
    "environments/staging/appa.toml",
    "environments/staging/environment.toml",
  ]);
  const created = pull?.head;
  // The folder's level is what the form showed; its manifest names the id
  // the environment got.
  expect(pulls.filesOf(pull)["environments/staging/appa.toml"]).toBe(
    asked.documents.find((document) => document.kind === "policy")?.after,
  );
  expect(pulls.filesOf(pull)["environments/staging/environment.toml"]).toBe(
    asked.documents
      .find((document) => document.kind === "manifest")
      ?.after.replace("(given when saved)", staging.id),
  );

  // Before a rename, the form shows every file the replaced pull request
  // writes, the folder it is still waiting with included.
  const renaming = await previewEnvironmentFolders({
    organizationId,
    userId: admin.id,
    environmentId: launch.id,
    name: "Production",
  });
  expect(renaming.changes).toContain(
    "Renames environments/launch to environments/production: the environment is named Production now.",
  );

  // Renamed: the same pull request moves Launch's folder, the same bytes
  // under the new name, and its manifest names it anew.
  await updateEnvironment({
    id: launch.id,
    organizationId,
    data: { name: "Production" },
  });
  await environmentFoldersSoon(organizationId);
  expect(folderPulls(pulls)).toHaveLength(2);
  expect(pull?.head).not.toBe(created);
  expect(pulls.changedPaths(pull as NonNullable<typeof pull>)).toEqual([
    "environments/launch/appa.toml",
    "environments/launch/environment.toml",
    "environments/launch/mcp/payments_api.toml",
    "environments/production/appa.toml",
    "environments/production/environment.toml",
    "environments/production/mcp/payments_api.toml",
    "environments/staging/appa.toml",
    "environments/staging/environment.toml",
  ]);
  let files = pulls.filesOf(pull);
  expect(
    Object.fromEntries(
      renaming.documents.map((document) => [
        document.path,
        document.change === "removed" ? null : document.after,
      ]),
    ),
  ).toEqual(
    Object.fromEntries(
      pulls
        .changedPaths(pull as NonNullable<typeof pull>)
        .map((path) => [path, files[path] ?? null]),
    ),
  );
  expect(
    renaming.documents.find(
      (document) => document.path === "environments/launch/appa.toml",
    ),
  ).toMatchObject({ change: "removed", environment: "Launch" });
  expect(
    renaming.documents.find(
      (document) => document.path === "environments/production/appa.toml",
    ),
  ).toMatchObject({ change: "added", environment: "Production" });
  expect(files["environments/production/appa.toml"]).toBe(launchLevel);
  expect(files["environments/production/mcp/payments_api.toml"]).toBe(
    SERVER_FILE,
  );
  expect(files["environments/production/environment.toml"]).toBe(
    environmentManifestText({
      key: launch.id,
      name: "Production",
      organizationId,
    }),
  );
  expect(pull?.body).toContain(
    "- Renames environments/launch to environments/production: the environment is named Production now.",
  );

  // Before it is deleted, the form shows that Explore's folder goes, every
  // file of it, named by its name.
  const explorePaths = Object.keys(repo.commits[repo.head] ?? {})
    .filter((path) => path.startsWith("environments/explore/"))
    .sort();
  expect(explorePaths.length).toBeGreaterThan(1);
  const deleting = await previewEnvironmentFolders({
    organizationId,
    userId: admin.id,
    environmentId: explore.id,
  });
  expect(deleting.changes).toContain(
    `Removes environments/explore: the Explore environment was deleted in ${archestraMcpBranding.appName}.`,
  );
  expect(
    deleting.documents
      .filter((document) => document.path.startsWith("environments/explore/"))
      .map(({ path, change, environment }) => ({ path, change, environment })),
  ).toEqual(
    explorePaths.map((path) => ({
      path,
      change: "removed",
      environment: "Explore",
    })),
  );

  // Deleted: Explore's folder and Sandbox's go, every file in them.
  // An environment is deleted once its servers are gone.
  await InternalMcpCatalogModel.delete(servers.get(explore.id) ?? "");
  await deleteEnvironment({ id: explore.id, organizationId });
  await deleteEnvironment({ id: sandbox.id, organizationId });
  await environmentFoldersSoon(organizationId);
  expect(folderPulls(pulls)).toHaveLength(2);
  expect(pull?.body).toContain(
    "- Removes environments/explore: the Explore environment was deleted",
  );
  const removed = pulls
    .changedPaths(pull as NonNullable<typeof pull>)
    .filter(
      (path) =>
        path.startsWith("environments/explore/") ||
        path.startsWith("environments/sandbox/"),
    );
  expect(removed).toEqual(
    expect.arrayContaining([
      ...explorePaths,
      "environments/sandbox/environment.toml",
    ]),
  );
  files = pulls.filesOf(pull);
  for (const path of removed) expect(files[path]).toBeUndefined();
  // Gone from Archestra, its folder is still named by its name, as its
  // manifest says, in what the next deletion shows.
  const next = await previewEnvironmentFolders({
    organizationId,
    userId: admin.id,
    environmentId: staging.id,
  });
  expect(
    next.documents
      .filter((document) => document.path.startsWith("environments/explore/"))
      .map((document) => document.environment),
  ).toEqual(explorePaths.map(() => "Explore"));

  // On that branch, the check refuses anything the App did not write, and
  // anything but folders brought in line.
  const sabotaged = pulls.open({
    ref: ENVIRONMENTS_BRANCH,
    files: {
      "environments/launch/environment.toml": `${environmentManifestText({
        key: launch.id,
        name: "Launch",
        organizationId,
      })}# kept by hand\n`,
    },
  });
  const loosened = pulls.open({
    ref: ENVIRONMENTS_BRANCH,
    files: {
      "environments/launch/appa.toml": `${launchLevel}\n${rule("payments_api__export_ledger")}`,
    },
  });
  const pushed = pulls.push({
    pull: pull as NonNullable<typeof pull>,
    files: { "environments/staging/appa.toml": rule("payments_api__x") },
  });
  await checkAppaPullRequestsSoon(organizationId);
  const runOf = (sha: string | undefined) =>
    pulls.runs.findLast((run) => run.head_sha === sha);
  const appName = archestraMcpBranding.appName;
  expect(runOf(sabotaged.head)).toMatchObject({
    conclusion: "failure",
    output: {
      title:
        "This pull request is not only the environments' folders brought in line",
      summary: `environments/launch/environment.toml is not ${appName}'s record of an environment, nor its folder moved under the environment's name, and nothing more.`,
    },
  });
  expect(runOf(loosened.head)).toMatchObject({
    conclusion: "failure",
    output: {
      summary: `environments/launch/appa.toml is not ${appName}'s record of an environment, nor its folder moved under the environment's name, and nothing more.`,
    },
  });
  expect(runOf(pushed)).toMatchObject({
    conclusion: "failure",
    output: {
      summary: `It has commits ${appName} did not make, so it is not the pull request ${appName} opened. Close it: ${appName} opens a new one when an environment changes again.`,
    },
  });
  expect(pulls.merges).toHaveLength(1);
  sabotaged.state = "closed";
  loosened.state = "closed";

  // The next look replaces the pushed commit, and the check lets it merge.
  await maintainEnvironmentFolders(organizationId);
  expect(pull?.head).not.toBe(pushed);
  await checkAppaPullRequestsSoon(organizationId);
  expect(pulls.merges).toEqual([
    expect.objectContaining({ number: 41 }),
    { number: pull?.number, sha: pull?.head },
  ]);
  await syncAppaGithubPolicy(organizationId);
  expect(await OpenAppaGithubSyncModel.find(organizationId)).toMatchObject({
    sourceCommit: repo.head,
    lastSyncError: null,
  });
  const merged = repo.commits[repo.head] ?? {};
  expect(merged["environments/launch/appa.toml"]).toBeUndefined();
  expect(merged["environments/production/mcp/payments_api.toml"]).toBe(
    SERVER_FILE,
  );
  expect(await environmentFolders(organizationId)).toMatchObject({
    state: "current",
  });

  // A change undone before its pull request merges: the repository is
  // current again, and the pull request closes.
  const temporary = await createEnvironment({
    organizationId,
    data: { name: "Temporary" },
  });
  await environmentFoldersSoon(organizationId);
  const third = folderPulls(pulls).at(-1);
  expect(third).not.toBe(pull);
  expect(third).toMatchObject({ state: "open" });
  await deleteEnvironment({ id: temporary.id, organizationId });
  await environmentFoldersSoon(organizationId);
  expect(third?.state).toBe("closed");
  expect(await environmentFolders(organizationId)).toMatchObject({
    state: "current",
    changes: [],
  });

  // A pull request that still wrote into Launch's old folder: the pull
  // refuses the folder without a manifest, and says where its files go.
  const accepted = repo.head;
  commitOnHead(repo, {
    "environments/launch/mcp/payments_api.toml": SERVER_FILE,
  });
  await syncAppaGithubPolicy(organizationId);
  expect(await OpenAppaGithubSyncModel.find(organizationId)).toMatchObject({
    sourceCommit: accepted,
    lastSyncError:
      "environments/launch holds files but no environment.toml: the environment's folder was renamed to environments/production. Move these files into environments/production.",
  });
  expect(staging.name).toBe("Staging");
});

test("the built-in environment has no folder: none is proposed, renaming it changes nothing in the repository, and a folder whose manifest names it is refused", async ({
  makeOrganization,
}) => {
  config.openappa.enabled = true;
  const organizationId = (await makeOrganization()).id;
  const repo = repository();
  servePolicyRepository(server, repo, { template: true });
  const pulls = servePolicyPullRequests(server, repo);
  await connectPolicyApp(server, { organizationId });
  await syncAppaGithubPolicy(organizationId);
  expect(folderPulls(pulls)).toEqual([]);
  expect(await environmentFolders(organizationId)).toMatchObject({
    state: "current",
    changes: [],
  });

  await updateDefaultEnvironment({ organizationId, body: { name: "Main" } });
  await environmentFoldersSoon(organizationId);
  expect(folderPulls(pulls)).toEqual([]);
  expect(await environmentFolders(organizationId)).toMatchObject({
    state: "current",
    changes: [],
  });

  // A folder written by hand for the built-in environment: the pull refuses
  // it, and no pull request marks it deleted or moves it.
  const accepted = repo.head;
  commitOnHead(repo, {
    "environments/main/environment.toml": 'schema = 1\nid = "default"\n',
    "environments/main/appa.toml": rule("payments_api__refund_payment"),
  });
  await syncAppaGithubPolicy(organizationId);
  expect(await OpenAppaGithubSyncModel.find(organizationId)).toMatchObject({
    sourceCommit: accepted,
    lastSyncError:
      "environments/main/environment.toml: id = \"default\" names the built-in environment, which has no folder under environments/: its files are the policy's own folder. Move this folder's files there, or set id to another environment's id.",
  });
  await maintainEnvironmentFolders(organizationId);
  expect(folderPulls(pulls)).toEqual([]);
});

test("on GitLab the folders are proposed as a merge request that people merge, and a rename opens its successor", async ({
  makeOrganization,
}) => {
  config.openappa.enabled = true;
  const organizationId = (await makeOrganization()).id;
  const explore = await EnvironmentModel.create({
    organizationId,
    name: "Explore",
  });
  const GITLAB = "https://gitlab.example.test";
  const gitlab = new FakeGitlab(GITLAB, "glpat-policy");
  server.use(...gitlab.handlers());
  const project = "platform/policies";
  gitlab.addProject({ path: project, files: { "appa.toml": ROOT } });
  const gitlabTokenId = (
    await createGitlabToken({
      organizationId,
      data: { name: "GitLab", gitlabUrl: GITLAB, token: "glpat-policy" },
    })
  ).id;
  await OpenAppaGithubSyncModel.save(organizationId, {
    repo: project,
    ref: "main",
    path: "appa.toml",
    interval: "1h",
    githubAppConfigId: null,
    githubPatId: null,
    validationDirectory: "",
    gitlabTokenId,
  });

  await syncAppaGithubPolicy(organizationId);
  const requests = () => gitlab.projects.get(project)?.mergeRequests ?? [];
  const folders = requests().find((request) =>
    request.title.startsWith("Bring the environments' folders"),
  );
  expect(folders).toMatchObject({ state: "opened", targetBranch: "main" });
  expect(
    gitlab.files(project, gitlab.sourceBranch(project, folders?.iid ?? 0)),
  ).toMatchObject({
    "environments/explore/environment.toml": environmentManifestText({
      key: explore.id,
      name: "Explore",
      organizationId,
    }),
  });
  expect(
    Object.keys(
      gitlab.files(project, gitlab.sourceBranch(project, folders?.iid ?? 0)),
    ).filter((path) => path.startsWith("environments/")),
  ).toEqual([
    "environments/explore/appa.toml",
    "environments/explore/environment.toml",
  ]);
  const status = await environmentFolders(organizationId);
  expect(status).toMatchObject({
    state: "pull_open",
    autoMerge: false,
    pull: { number: folders?.iid },
  });

  await updateEnvironment({
    id: explore.id,
    organizationId,
    data: { name: "Research" },
  });
  await environmentFoldersSoon(organizationId);
  const successor = requests().at(-1);
  expect(successor?.iid).toBeGreaterThan(folders?.iid ?? 0);
  expect(
    gitlab.files(project, gitlab.sourceBranch(project, successor?.iid ?? 0)),
  ).toHaveProperty(
    ["environments/research/environment.toml"],
    environmentManifestText({
      key: explore.id,
      name: "Research",
      organizationId,
    }),
  );
  // The merge request it replaces is closed.
  expect(gitlab.requests).toContainEqual({
    method: "PUT",
    path: `projects/${project}/merge_requests/${folders?.iid}`,
  });
});

// ===

/** The policy repository as the tests start it: the root and its server file. */
/** The pull requests that bring the environments' folders in line, oldest first. */
function folderPulls(pulls: ReturnType<typeof servePolicyPullRequests>) {
  return pulls.pulls.filter((pull) => pull.ref === ENVIRONMENTS_BRANCH);
}

function repository(): PolicyRepository {
  return {
    head: FIRST,
    commits: {
      [FIRST]: { "appa.toml": ROOT, "mcp/payments_api.toml": ROOT_SERVER_FILE },
    },
    parents: {},
  };
}

/** A commit someone pushed onto the branch, on top of its head. */
function commitOnHead(
  repo: PolicyRepository,
  files: Record<string, string | null>,
) {
  const parent = repo.head;
  const next = Object.keys(repo.commits).length.toString(16).padStart(40, "a");
  const after = { ...(repo.commits[parent] ?? {}) };
  for (const [path, text] of Object.entries(files))
    if (text === null) delete after[path];
    else after[path] = text;
  repo.commits[next] = after;
  repo.parents ??= {};
  repo.parents[next] = parent;
  repo.head = next;
}

/** Launch and Explore, each with a payments_api server of four tools. */
test("the folders' preview shows an environment's files only to who may read that environment's policy: anyone else gets what the change does, one line each", async ({
  makeOrganization,
  makeAdmin,
  makeUser,
  makeMember,
  makeCustomRole,
}) => {
  config.openappa.enabled = true;
  const organizationId = (await makeOrganization()).id;
  const admin = await makeAdmin({ email: "admin@example.com" });
  await makeMember(admin.id, organizationId, { role: "admin" });
  const vault = await createRestrictedEnvironment({
    organizationId,
    data: { name: "Vault" },
  });
  const repo = repository();
  servePolicyRepository(server, repo, { template: true });
  const pulls = servePolicyPullRequests(server, repo);
  await connectPolicyApp(server, { organizationId });
  await syncAppaGithubPolicy(organizationId);
  await checkAppaPullRequestsSoon(organizationId);
  expect(pulls.merges).toHaveLength(1);
  commitOnHead(repo, {
    "environments/vault/mcp/payments_api.toml": SERVER_FILE,
  });
  await syncAppaGithubPolicy(organizationId);

  // Pat reads the Guardrails policy and the environments, but not Vault.
  const pat = await makeUser({ email: "pat@example.com" });
  const role = await makeCustomRole(organizationId, {
    permission: { guardrailsPolicy: ["read"], environment: ["read"] },
  });
  await makeMember(pat.id, organizationId, { role: role.role });
  const removes = `Removes environments/vault: the Vault environment was deleted in ${archestraMcpBranding.appName}.`;
  const inVault = (preview: { documents: Array<{ path: string }> }) =>
    preview.documents
      .map((document) => document.path)
      .filter((path) => path.startsWith("environments/vault/"));
  for (const change of [{}, { name: "Strongroom" }]) {
    const hidden = await previewEnvironmentFolders({
      organizationId,
      userId: pat.id,
      environmentId: vault.id,
      ...change,
    });
    expect(hidden.outcome).toBe("moves");
    expect(hidden.changes.length).toBeGreaterThan(0);
    expect(hidden.documents).toEqual([]);
  }
  const hidden = await previewEnvironmentFolders({
    organizationId,
    userId: pat.id,
    environmentId: vault.id,
  });
  expect(hidden.changes).toContain(removes);
  expect(JSON.stringify(hidden)).not.toContain("refund_payment");

  // With access to Vault, its files are shown, as they are to the admin.
  const shown = await previewEnvironmentFolders({
    organizationId,
    userId: admin.id,
    environmentId: vault.id,
  });
  expect(inVault(shown)).toContain("environments/vault/mcp/payments_api.toml");
  await grantEnvironmentUse({
    organizationId,
    environmentId: vault.id,
    userId: pat.id,
  });
  expect(
    inVault(
      await previewEnvironmentFolders({
        organizationId,
        userId: pat.id,
        environmentId: vault.id,
      }),
    ),
  ).toEqual(inVault(shown));
});

async function environmentsWithServers(organizationId: string) {
  const launch = await EnvironmentModel.create({
    organizationId,
    name: "Launch",
  });
  const explore = await EnvironmentModel.create({
    organizationId,
    name: "Explore",
  });
  const servers = new Map<string, string>();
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
    for (const tool of ["refund_payment", "get_invoice", "export_ledger", "x"])
      await ToolModel.createToolIfNotExists({
        name: `payments_api__${tool}`,
        description: "tool",
        parameters: {},
        catalogId: catalog.id,
      });
    servers.set(environment.id, catalog.id);
  }
  return { launch, explore, servers };
}

/** What the status says of the environments' folders, once a source is connected. */
async function environmentFolders(organizationId: string) {
  const sync = await getAppaGithubSync(organizationId);
  return "environmentFolders" in sync ? sync.environmentFolders : undefined;
}
