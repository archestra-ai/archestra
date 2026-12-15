/**
 * Under Git sync, a change to one environment's own Guardrails policy is a
 * pull request (a merge request on GitLab) on the `appa.toml` in that
 * environment's folder of the policy repository, as one to the
 * organization's policy is on its own file. A folder the environment does
 * not have yet comes with its manifest. Merged and pulled, the environment's
 * level is the new text, and its calls are ruled by it.
 */
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { HttpResponse, http } from "msw";
import {
  type ArchestraContext,
  executeArchestraTool,
} from "@/archestra-mcp-server";
import config from "@/config";
import AuditLogModel from "@/models/audit-log";
import EnvironmentModel from "@/models/environment";
import GithubAppConfigModel from "@/models/github-app-config";
import GuardrailsEnvironmentPolicyModel from "@/models/guardrails-environment-policy";
import InternalMcpCatalogModel from "@/models/internal-mcp-catalog";
import OpenAppaGithubSyncModel from "@/models/openappa-github-sync";
import ResourcePermissionPolicyModel from "@/models/resource-permission-policy";
import ToolModel from "@/models/tool";
import { openappaBatteriesService } from "@/openappa/batteries";
import { environmentManifestText } from "@/openappa/environment-folders";
import { isPolicyChangeBranch } from "@/openappa/policy-text";
import { OPENAPPA_TEMPLATE } from "@/openappa/template.generated";
import { secretManager } from "@/secrets-manager";
import { createGitlabToken } from "@/services/git-credentials";
import { guardrailsPolicyService } from "@/services/guardrails-policy";
import { syncAppaGithubPolicy } from "@/services/openappa-github-sync";
import { expect, test, vi } from "@/test";
import { setupTestCacheManager } from "@/test/cache-manager";
import {
  createRestrictedEnvironment,
  grantEnvironmentDeployKinds,
} from "@/test/environments";
import { FakeGitlab } from "@/test/fake-gitlab";
import { useMswServer } from "@/test/msw";
import {
  getOpenAppaPolicyChangeStatus,
  publishOpenAppaLevelChange,
} from "./openappa-policy-change";

const server = useMswServer();
setupTestCacheManager();

const REPO = "https://api.github.com/repos/example/policies";
const FIRST = "1".repeat(40);
const SECOND = "2".repeat(40);

/** The template's files beside the policy: no pull proposes an update to them. */
const TEMPLATE_FILES = Object.fromEntries(
  OPENAPPA_TEMPLATE.files
    .filter((file) => file.path !== "appa.toml")
    .map((file) => [file.path, file.content]),
);

const BLOCKED = 'requires = { attention = ["blocked"] }';
const rule = (name: string, requires = "delta = {}") =>
  `[[policy.tool]]\nname = "${name}"\n${requires}\n`;

/** The organization's policy: every payments_api reads invoices and refunds. */
const ROOT = `[policy]\nversion = 2\n\n${rule("payments_api__refund_payment")}\n${rule("payments_api__get_invoice")}`;
/** Launch's level in the repository: nothing of its own yet. */
const LAUNCH = "# Launch's own rules.\n";
/** The change: nobody refunds in Launch. */
const NO_REFUNDS = `${LAUNCH}${rule("payments_api__refund_payment", BLOCKED)}`;

test("on GitHub, a change to an environment's own policy opens a pull request on the appa.toml in its folder, found by its manifest, in the requester's name; one for an environment without a folder brings the folder with its manifest; nothing applies until a merge is pulled", async ({
  makeOrganization,
  makeUser,
  makeMember,
}) => {
  config.openappa.enabled = true;
  const organizationId = (await makeOrganization()).id;
  const admin = await makeUser({ email: "admin@example.com" });
  await makeMember(admin.id, organizationId, { role: "admin" });
  const { launch, explore } = await environmentsWithServers(organizationId);
  // Launch's folder was written under another name: it is found by its id.
  const repo = githubRepository({
    "appa.toml": ROOT,
    "environments/launch-old/environment.toml": environmentManifestText({
      key: launch.id,
      name: "Launch",
      organizationId,
    }),
    "environments/launch-old/appa.toml": LAUNCH,
  });
  await connectApp({ organizationId });
  await syncAppaGithubPolicy(organizationId);
  expect(
    await guardrailsPolicyService.getLevel({
      organizationId,
      environment: launch.id,
    }),
  ).toMatchObject({ revision: 1, content: LAUNCH });

  const opened = await publishOpenAppaLevelChange({
    organizationId,
    userId: admin.id,
    environment: launch.id,
    content: NO_REFUNDS,
    expectedRevision: 1,
    title: "No refunds in Launch",
    summary: "Refunds stop in Launch.",
  });
  const [pull] = repo.policyPulls();
  expect(pull).toMatchObject({
    title: "No refunds in Launch",
    body: "Refunds stop in Launch.",
    base: "main",
  });
  expect(opened).toMatchObject({
    delivery: "pull_request",
    environment: launch.id,
    number: pull?.number,
    url: `https://github.com/example/policies/pull/${pull?.number}`,
    repo: "example/policies",
    path: "environments/launch-old/appa.toml",
    before: LAUNCH,
    after: NO_REFUNDS,
    autoMerge: false,
    instruction: expect.stringContaining("merges it on GitHub"),
  });
  // One commit on the accepted one, that changes the level alone and names
  // who asked.
  expect(repo.changedBy(pull?.commit)).toEqual({
    "environments/launch-old/appa.toml": NO_REFUNDS,
  });
  expect(repo.messageOf(pull?.commit)).toMatch(
    /^No refunds in Launch\n\nRequested-by: admin@example\.com$/,
  );
  // Nothing applies before the merge is pulled.
  expect(
    await guardrailsPolicyService.getLevel({
      organizationId,
      environment: launch.id,
    }),
  ).toMatchObject({ revision: 1, content: LAUNCH });
  // It is followed as the organization's policy's pull request is.
  expect(
    await getOpenAppaPolicyChangeStatus({
      organizationId,
      userId: admin.id,
      number: opened.delivery === "pull_request" ? opened.number : 0,
    }),
  ).toMatchObject({ number: pull?.number, state: "open" });

  // Explore has no folder: the pull request brings it, manifest and all.
  const own = rule("payments_api__get_invoice", BLOCKED);
  const created = await publishOpenAppaLevelChange({
    organizationId,
    userId: admin.id,
    environment: explore.id,
    content: own,
    expectedRevision: 0,
  });
  expect(created).toMatchObject({
    delivery: "pull_request",
    path: "environments/explore/appa.toml",
    before: "",
    after: own,
  });
  const explored = repo.policyPulls().at(-1);
  expect(explored?.title).toBe("Update OpenAPPA policy");
  expect(repo.changedBy(explored?.commit)).toEqual({
    "environments/explore/environment.toml": environmentManifestText({
      key: explore.id,
      name: "Explore",
      organizationId,
    }),
    "environments/explore/appa.toml": own,
  });

  // Merged and pulled: Explore's level is the new text, and rules its calls.
  repo.merge(explored?.commit);
  await syncAppaGithubPolicy(organizationId);
  expect(await OpenAppaGithubSyncModel.find(organizationId)).toMatchObject({
    sourceCommit: explored?.commit,
    lastSyncError: null,
  });
  expect(
    await guardrailsPolicyService.getLevel({
      organizationId,
      environment: explore.id,
    }),
  ).toMatchObject({ content: own, updatedBy: null });
  expect(
    await failedCalls(organizationId, {
      [`payments_api.${explore.id}__get_invoice`]: "deny",
      [`payments_api.${launch.id}__get_invoice`]: "allow",
      [`payments_api.${launch.id}__refund_payment`]: "allow",
    }),
  ).toEqual([]);
});

test("a change on a stale level or a stale commit, one that changes nothing, and one by someone who may not change the environment or read the Git credential opens nothing", async ({
  makeOrganization,
  makeUser,
  makeMember,
  makeCustomRole,
}) => {
  config.openappa.enabled = true;
  const organizationId = (await makeOrganization()).id;
  const admin = await makeUser();
  await makeMember(admin.id, organizationId, { role: "admin" });
  const { launch } = await environmentsWithServers(organizationId);
  const repo = githubRepository({
    "appa.toml": ROOT,
    "environments/launch/environment.toml": environmentManifestText({
      key: launch.id,
      name: "Launch",
      organizationId,
    }),
    "environments/launch/appa.toml": LAUNCH,
  });
  await connectApp({ organizationId });
  await syncAppaGithubPolicy(organizationId);
  const change = {
    organizationId,
    environment: launch.id,
    content: NO_REFUNDS,
    expectedRevision: 1,
  };

  await expect(
    publishOpenAppaLevelChange({
      ...change,
      userId: admin.id,
      expectedRevision: 0,
    }),
  ).rejects.toMatchObject({
    statusCode: 409,
    message: "The policy changed. Read it again before proposing changes.",
  });
  await expect(
    publishOpenAppaLevelChange({
      ...change,
      userId: admin.id,
      content: LAUNCH,
    }),
  ).rejects.toMatchObject({
    statusCode: 400,
    message: "The proposed policy has no changes",
  });

  // A member who may update the policy: an environment nobody is granted is
  // hidden from them until they may read it, read-only until they may deploy
  // MCP servers there, and the Git credential is read in their name.
  const restricted = await createRestrictedEnvironment({
    organizationId,
    data: { name: "Staging" },
  });
  const author = await makeUser();
  const role = await makeCustomRole(organizationId, {
    permission: { guardrailsPolicy: ["read", "update"] },
  });
  await makeMember(author.id, organizationId, { role: role.role });
  const staging = {
    ...change,
    userId: author.id,
    environment: restricted.id,
    expectedRevision: 0,
  };
  await expect(publishOpenAppaLevelChange(staging)).rejects.toMatchObject({
    statusCode: 404,
    message: "Environment not found",
  });
  const policy = await ResourcePermissionPolicyModel.find({
    organizationId,
    resource: "environment",
    scope: restricted.id,
  });
  await ResourcePermissionPolicyModel.replace({
    organizationId,
    resource: "environment",
    scope: restricted.id,
    revision: policy?.revision ?? 0,
    grants: [
      ...(policy?.grants ?? []),
      { subject: { type: "user", id: author.id }, actions: ["read"] },
    ],
  });
  await expect(publishOpenAppaLevelChange(staging)).rejects.toMatchObject({
    statusCode: 403,
    message: expect.stringContaining(
      "You can read the Guardrails policy of Staging, and not change it.",
    ),
  });
  await grantEnvironmentDeployKinds({
    organizationId,
    environmentId: restricted.id,
    userId: author.id,
    kinds: ["mcpRegistry"],
  });
  await expect(publishOpenAppaLevelChange(staging)).rejects.toMatchObject({
    statusCode: 403,
    message: "GitHub credential read permission is required",
  });

  // The branch moved past the accepted commit: sync first.
  repo.push(SECOND, { "appa.toml": `${ROOT}\n# Edited on GitHub.\n` });
  await expect(
    publishOpenAppaLevelChange({ ...change, userId: admin.id }),
  ).rejects.toMatchObject({
    statusCode: 409,
    message:
      "GitHub has changed since the last policy sync. Sync the policy, then review the new revision.",
  });
  expect(repo.policyPulls()).toEqual([]);
});

test("with auto-merge on, the pull request on an environment's level says it merges by itself; merged and pulled, the environment's level is the new text and rules its calls", async ({
  makeOrganization,
  makeUser,
  makeMember,
}) => {
  config.openappa.enabled = true;
  const organizationId = (await makeOrganization()).id;
  const admin = await makeUser({ email: "admin@example.com" });
  await makeMember(admin.id, organizationId, { role: "admin" });
  const { launch, explore } = await environmentsWithServers(organizationId);
  const repo = githubRepository({
    "appa.toml": ROOT,
    "environments/launch/environment.toml": environmentManifestText({
      key: launch.id,
      name: "Launch",
      organizationId,
    }),
    "environments/launch/appa.toml": LAUNCH,
  });
  await connectApp({ organizationId, autoMerge: true });
  await syncAppaGithubPolicy(organizationId);

  const opened = await publishOpenAppaLevelChange({
    organizationId,
    userId: admin.id,
    environment: launch.id,
    content: NO_REFUNDS,
    expectedRevision: 1,
  });
  expect(opened).toMatchObject({
    delivery: "pull_request",
    autoMerge: true,
    instruction: expect.stringContaining(
      "call get_guardrails_policy_change_status with this number and wait=true",
    ),
  });
  // The App merges it once its checks pass; here it lands as that merge
  // would, and the next pull applies it.
  const [pull] = repo.policyPulls();
  repo.merge(pull?.commit);
  await syncAppaGithubPolicy(organizationId);
  expect(
    await guardrailsPolicyService.getLevel({
      organizationId,
      environment: launch.id,
    }),
  ).toMatchObject({ revision: 2, content: NO_REFUNDS });
  expect(
    await failedCalls(organizationId, {
      [`payments_api.${launch.id}__refund_payment`]: "deny",
      [`payments_api.${launch.id}__get_invoice`]: "allow",
      [`payments_api.${explore.id}__refund_payment`]: "allow",
    }),
  ).toEqual([]);
});

test("on GitLab, a change to an environment's own policy opens a merge request on the appa.toml in its folder; merged and pulled, the level is the new text", async ({
  makeOrganization,
  makeUser,
  makeMember,
}) => {
  config.openappa.enabled = true;
  const organizationId = (await makeOrganization()).id;
  const admin = await makeUser();
  await makeMember(admin.id, organizationId, { role: "admin" });
  const { launch } = await environmentsWithServers(organizationId);
  const GITLAB = "https://gitlab.example.test";
  const gitlab = new FakeGitlab(GITLAB, "glpat-policy");
  server.use(...gitlab.handlers());
  const project = "platform/policies";
  gitlab.addProject({
    path: project,
    files: {
      "appa.toml": ROOT,
      "environments/launch/environment.toml": environmentManifestText({
        key: launch.id,
        name: "Launch",
        organizationId,
      }),
      "environments/launch/appa.toml": LAUNCH,
    },
  });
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

  const opened = await publishOpenAppaLevelChange({
    organizationId,
    userId: admin.id,
    environment: launch.id,
    content: NO_REFUNDS,
    expectedRevision: 1,
  });
  if (opened.delivery !== "pull_request")
    throw new Error("Expected a merge request");
  const request = gitlab.projects
    .get(project)
    ?.mergeRequests.find((entry) => entry.iid === opened.number);
  expect(request).toMatchObject({
    title: "Update OpenAPPA policy",
    targetBranch: "main",
    state: "opened",
  });
  expect(opened).toMatchObject({
    url: `${GITLAB}/${project}/-/merge_requests/${opened.number}`,
    path: "environments/launch/appa.toml",
  });
  // As the organization's policy's: a merge request is left to people.
  expect(opened).not.toHaveProperty("autoMerge");
  const branch = gitlab.sourceBranch(project, opened.number);
  expect(isPolicyChangeBranch(branch)).toBe(true);
  expect(gitlab.files(project, branch)).toMatchObject({
    "appa.toml": ROOT,
    "environments/launch/appa.toml": NO_REFUNDS,
  });
  expect(
    await guardrailsPolicyService.getLevel({
      organizationId,
      environment: launch.id,
    }),
  ).toMatchObject({ revision: 1, content: LAUNCH });

  gitlab.merge(project, opened.number);
  await syncAppaGithubPolicy(organizationId);
  expect(
    await guardrailsPolicyService.getLevel({
      organizationId,
      environment: launch.id,
    }),
  ).toMatchObject({ revision: 2, content: NO_REFUNDS });
});

test("the APPA Keeper's preview names the file the pull request changes, against the level Git sync applied, and its publish opens that pull request, recorded as the organization's is", async ({
  makeOrganization,
  makeUser,
  makeMember,
  makeAgent,
  seedAndAssignArchestraTools,
}) => {
  config.openappa.enabled = true;
  const organizationId = (await makeOrganization()).id;
  const admin = await makeUser({ email: "admin@example.com" });
  await makeMember(admin.id, organizationId, { role: "admin" });
  const agent = await makeAgent({ organizationId });
  await seedAndAssignArchestraTools(agent.id);
  const { launch } = await environmentsWithServers(organizationId);
  // The policy is in a folder of a shared repository: so is Launch's.
  const repo = githubRepository({
    "guardrails/appa.toml": ROOT,
    "guardrails/environments/launch/environment.toml": environmentManifestText({
      key: launch.id,
      name: "Launch",
      organizationId,
    }),
    "guardrails/environments/launch/appa.toml": LAUNCH,
  });
  await connectApp({ organizationId, path: "guardrails/appa.toml" });
  await syncAppaGithubPolicy(organizationId);
  const context: ArchestraContext = {
    agent: { id: agent.id, name: agent.name },
    organizationId,
    userId: admin.id,
  };
  const call = (tool: string, args: Record<string, unknown>) =>
    executeArchestraTool(`archestra__${tool}`, args, context);
  const change = {
    environment: launch.id,
    edits: [{ oldText: LAUNCH, newText: NO_REFUNDS }],
    expectedRevision: 1,
  };

  const previewed = modelText(
    await call("preview_guardrails_policy_change", change),
  );
  expect(previewed).toMatchObject({
    stage: "preview",
    valid: true,
    environment: { id: launch.id, name: "Launch" },
    delivery: "pull_request",
    autoMerge: false,
    turnsOnEnforcement: false,
    path: "guardrails/environments/launch/appa.toml",
    changed: { added: 3, removed: 0 },
  });
  expect(previewed.diff).toContain(
    "+++ b/guardrails/environments/launch/appa.toml\n",
  );
  expect(repo.policyPulls()).toEqual([]);

  const published = modelText(
    await call("update_guardrails_policy", {
      ...change,
      title: "No refunds in Launch",
    }),
  );
  const [pull] = repo.policyPulls();
  expect(published).toMatchObject({
    delivery: "pull_request",
    number: pull?.number,
    url: `https://github.com/example/policies/pull/${pull?.number}`,
    environment: { id: launch.id, name: "Launch" },
    path: "guardrails/environments/launch/appa.toml",
    diff: previewed.diff,
    autoMerge: false,
  });
  expect(published).not.toHaveProperty("enforcement");
  expect(repo.changedBy(pull?.commit)).toEqual({
    "guardrails/environments/launch/appa.toml": NO_REFUNDS,
  });
  // Recorded as the organization's pull request is: the level as it stands,
  // since nothing applies until the merge is pulled.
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
    expect(record).toMatchObject({ outcome: "success", actorId: admin.id });
    expect(record?.after).toMatchObject({ revision: 1 });
    expect(record?.after).toEqual(record?.before);
  });
  expect(
    await GuardrailsEnvironmentPolicyModel.findLatest({
      organizationId,
      environmentRef: launch.id,
    }),
  ).toMatchObject({ revision: 1, content: LAUNCH });
});

// ===

/** Launch and Explore, each with a payments_api of its own. */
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
        serverUrl: "https://payments.example.com/mcp",
        scope: "org",
        environmentId: environment.id,
      },
      { organizationId },
    );
    for (const tool of ["refund_payment", "get_invoice"])
      await ToolModel.createToolIfNotExists({
        name: `payments_api__${tool}`,
        description: tool,
        parameters: {},
        catalogId: catalog.id,
      });
  }
  return { launch, explore };
}

/**
 * A GitHub App source for `example/policies`, its tokens minted as GitHub
 * mints them, with self-service off and auto-merge as given.
 */
async function connectApp(params: {
  organizationId: string;
  path?: string;
  autoMerge?: boolean;
}) {
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  const installationId = randomUUID();
  const secret = await secretManager().createSecret(
    { apiToken: privateKey },
    "test-policy-app",
  );
  const app = await GithubAppConfigModel.create({
    organizationId: params.organizationId,
    name: "Policy App",
    githubUrl: "https://api.github.com",
    appId: "123",
    installationId,
    secretId: secret.id,
  });
  await OpenAppaGithubSyncModel.save(params.organizationId, {
    repo: "example/policies",
    ref: "main",
    path: params.path ?? "appa.toml",
    interval: "1h",
    githubAppConfigId: app.id,
    githubPatId: null,
    validationDirectory: "",
    selfServiceAutoMerge: params.autoMerge ?? false,
  });
  server.use(
    http.get("https://api.github.com/app", () =>
      HttpResponse.json({ slug: "acme-guardrails", name: "Policy App" }),
    ),
    http.get(`${REPO}/rules/branches/:branch`, () => HttpResponse.json([])),
    http.post(
      `https://api.github.com/app/installations/${installationId}/access_tokens`,
      () =>
        HttpResponse.json({
          token: `token-${randomUUID()}`,
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        }),
    ),
  );
}

/**
 * `example/policies` on GitHub, whose `main` starts at FIRST with `files`
 * and the template's files beside them: read through the contents API at a
 * commit, written as Git objects, a branch and a pull request, as GitHub
 * does. `merge` moves `main` to a pull request's commit.
 */
function githubRepository(files: Record<string, string>) {
  const state = {
    head: FIRST,
    commits: new Map<string, Record<string, string>>([
      [FIRST, { ...TEMPLATE_FILES, ...files }],
    ]),
    parents: new Map<string, string>(),
    messages: new Map<string, string>(),
    trees: new Map<string, Record<string, string>>(),
    refs: new Map<string, string>(),
  };
  const pulls: Array<{
    number: number;
    title: string;
    body: string;
    head: string;
    base: string;
    commit: string;
  }> = [];
  const treeOf = (commit: string) => {
    const sha = hash(`tree ${commit}`);
    state.trees.set(sha, state.commits.get(commit) ?? {});
    return sha;
  };
  const contents = `${REPO}/contents`;
  server.use(
    http.get(REPO, () => HttpResponse.json({ default_branch: "main" })),
    http.get(`${REPO}/commits/:ref`, ({ params }) => {
      const ref = String(params.ref);
      const sha = ref === "main" ? state.head : ref;
      return state.commits.has(sha)
        ? HttpResponse.json({ sha })
        : new HttpResponse(null, { status: 404 });
    }),
    http.get(`${REPO}/branches/:branch`, ({ params }) => {
      const sha =
        params.branch === "main"
          ? state.head
          : state.refs.get(String(params.branch));
      return sha
        ? HttpResponse.json({ name: params.branch, commit: { sha } })
        : new HttpResponse(null, { status: 404 });
    }),
    http.get(
      ({ request }) =>
        request.url.startsWith(`${contents}?`) ||
        request.url.startsWith(`${contents}/`),
      ({ request }) => {
        const url = new URL(request.url);
        const ref = url.searchParams.get("ref") ?? "main";
        const at = state.commits.get(ref === "main" ? state.head : ref);
        if (!at) return new HttpResponse(null, { status: 404 });
        const path = decodeURIComponent(
          url.pathname.slice(new URL(contents).pathname.length + 1),
        );
        const text = at[path];
        if (text !== undefined) return HttpResponse.text(text);
        const prefix = path ? `${path}/` : "";
        const entries = new Map<string, object>();
        for (const [file, content] of Object.entries(at)) {
          if (!file.startsWith(prefix)) continue;
          const rest = file.slice(prefix.length);
          const slash = rest.indexOf("/");
          const name = slash < 0 ? rest : rest.slice(0, slash);
          entries.set(
            name,
            slash < 0
              ? { type: "file", name, path: file, sha: blob(content) }
              : {
                  type: "dir",
                  name,
                  path: `${prefix}${name}`,
                  sha: "9".repeat(40),
                },
          );
        }
        if (path !== "" && entries.size === 0)
          return new HttpResponse(null, { status: 404 });
        return HttpResponse.json([...entries.values()]);
      },
    ),
    http.get(`${REPO}/git/commits/:sha`, ({ params }) => {
      const sha = String(params.sha);
      return state.commits.has(sha)
        ? HttpResponse.json({ sha, tree: { sha: treeOf(sha) } })
        : new HttpResponse(null, { status: 404 });
    }),
    http.post(`${REPO}/git/trees`, async ({ request }) => {
      const body = (await request.json()) as {
        base_tree: string;
        tree: Array<{ path: string; content?: string; sha?: string | null }>;
      };
      const next = { ...(state.trees.get(body.base_tree) ?? {}) };
      for (const entry of body.tree) {
        if (entry.sha === null) delete next[entry.path];
        else if (entry.content !== undefined) next[entry.path] = entry.content;
      }
      const sha = hash(`tree ${JSON.stringify(next)}`);
      state.trees.set(sha, next);
      return HttpResponse.json({ sha }, { status: 201 });
    }),
    http.post(`${REPO}/git/commits`, async ({ request }) => {
      const body = (await request.json()) as {
        message: string;
        tree: string;
        parents: string[];
      };
      const sha = hash(`commit ${body.tree} ${body.parents.join(" ")}`);
      state.commits.set(sha, state.trees.get(body.tree) ?? {});
      state.parents.set(sha, body.parents[0] ?? "");
      state.messages.set(sha, body.message);
      return HttpResponse.json({ sha }, { status: 201 });
    }),
    http.post(`${REPO}/git/refs`, async ({ request }) => {
      const body = (await request.json()) as { ref: string; sha: string };
      state.refs.set(body.ref.replace("refs/heads/", ""), body.sha);
      return HttpResponse.json({ ref: body.ref }, { status: 201 });
    }),
    http.delete(
      ({ request }) => request.url.startsWith(`${REPO}/git/refs/heads/`),
      ({ request }) => {
        state.refs.delete(
          decodeURIComponent(
            new URL(request.url).pathname.slice(
              new URL(`${REPO}/git/refs/heads/`).pathname.length,
            ),
          ),
        );
        return new HttpResponse(null, { status: 204 });
      },
    ),
    http.get(`${REPO}/pulls`, () => HttpResponse.json([])),
    http.post(`${REPO}/pulls`, async ({ request }) => {
      const body = (await request.json()) as {
        title: string;
        body: string;
        head: string;
        base: string;
      };
      const number = pulls.length + 1;
      pulls.push({ number, ...body, commit: state.refs.get(body.head) ?? "" });
      return HttpResponse.json(
        {
          number,
          html_url: `https://github.com/example/policies/pull/${number}`,
        },
        { status: 201 },
      );
    }),
    http.get(`${REPO}/pulls/:number`, ({ params }) => {
      const pull = pulls.find(
        (entry) => entry.number === Number(params.number),
      );
      return pull
        ? HttpResponse.json({
            number: pull.number,
            html_url: `https://github.com/example/policies/pull/${pull.number}`,
            state: "open",
            merged: false,
            mergeable: true,
            head: { ref: pull.head, sha: pull.commit },
          })
        : new HttpResponse(null, { status: 404 });
    }),
  );
  return {
    pulls,
    /** The pull requests a policy change opened, oldest first. */
    policyPulls: () => pulls.filter((pull) => isPolicyChangeBranch(pull.head)),
    /** The files a commit changed from its parent's, a removed one as null. */
    changedBy(commit: string | undefined) {
      const after = state.commits.get(commit ?? "") ?? {};
      const before = state.commits.get(state.parents.get(commit ?? "") ?? "");
      if (!before) return null;
      const changed: Record<string, string | null> = {};
      for (const path of new Set([
        ...Object.keys(before),
        ...Object.keys(after),
      ]))
        if (before[path] !== after[path]) changed[path] = after[path] ?? null;
      return changed;
    },
    messageOf: (commit: string | undefined) => state.messages.get(commit ?? ""),
    /** A commit someone pushed onto `main`. */
    push(sha: string, files: Record<string, string>) {
      state.commits.set(sha, {
        ...(state.commits.get(state.head) ?? {}),
        ...files,
      });
      state.parents.set(sha, state.head);
      state.head = sha;
    },
    /** A pull request merged: `main` moves to its commit. */
    merge(commit: string | undefined) {
      if (!commit || !state.commits.has(commit))
        throw new Error("No such commit");
      state.head = commit;
    },
  };
}

function hash(text: string): string {
  return createHash("sha1").update(text).digest("hex");
}

function blob(content: string): string {
  return hash(`blob ${content}`);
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

/** What the chat model reads: the text block, not structuredContent. */
function modelText(
  result: CallToolResult,
): Record<string, unknown> & { diff: string } {
  expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
  const [block] = result.content;
  if (block?.type !== "text") throw new Error("Expected a text block");
  return JSON.parse(block.text);
}
