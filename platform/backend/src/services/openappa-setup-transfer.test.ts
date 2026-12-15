/**
 * Setting up Git sync on a repository that already holds a policy proposes
 * the current policy there as one pull request, with what it reads beside
 * it. The environments' own validations, kept locally until then, go into
 * the environments' folders: the folder the repository already has for an
 * environment, or a new one with its manifest and its level. From a
 * repository Git sync already reads, an environment's servers' files come
 * along with its validations into a folder setup starts for it.
 */
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { HttpResponse, http } from "msw";
import config from "@/config";
import EnvironmentModel from "@/models/environment";
import GithubAppConfigModel from "@/models/github-app-config";
import InternalMcpCatalogModel from "@/models/internal-mcp-catalog";
import OpenAppaGithubSyncModel from "@/models/openappa-github-sync";
import OpenAppaPolicyTestsModel from "@/models/openappa-policy-tests";
import ToolModel from "@/models/tool";
import {
  environmentLevelScaffold,
  environmentManifestText,
} from "@/openappa/environment-folders";
import { secretManager } from "@/secrets-manager";
import { guardrailsPolicyService } from "@/services/guardrails-policy";
import {
  createAppaGithubRepository,
  syncAppaGithubPolicy,
} from "@/services/openappa-github-sync";
import { expect, type TestFixtures, test } from "@/test";
import { setupTestCacheManager } from "@/test/cache-manager";
import { useMswServer } from "@/test/msw";
import {
  manifest,
  POLICY_REPOSITORY_API,
  type PolicyRepository,
  type ServedPull,
  servePolicyPullRequests,
  servePolicyRepository,
  TEMPLATE_FILES,
} from "@/test/openappa-policy-repository";

const server = useMswServer();
setupTestCacheManager();

const FIRST = "1".repeat(40);
/** The policy the repository holds before setup, which is not the organization's. */
const THEIRS =
  '[policy]\nversion = 2\n\n[[policy.tool]]\nname = "theirs"\ndelta = {}\n';
const ORGANIZATION_CHECK = "host/shell/run {}\nexpect deny\n";
const PRODUCTION_CHECK =
  'mcp/payments_api/refund_payment {\n  payment_id: "pay_prod"\n}\nexpect deny\n';
const STAGING_CHECK = "mcp/payments_api/get_invoice {}\nexpect allow\n";

test("setup on a repository that already has a folder for a renamed environment puts that environment's validation into the folder with no second manifest, starts a folder with manifest, level and validation for an environment that has none, and counts only the validations as carried files", async ({
  makeOrganization,
  makeAdmin,
  makeMember,
}) => {
  config.openappa.enabled = true;
  const organizationId = (await makeOrganization()).id;
  const admin = await makeAdmin();
  await makeMember(admin.id, organizationId, { role: "admin" });
  // The repository named Production's folder when it was still "Prod".
  const production = await EnvironmentModel.create({
    organizationId,
    name: "Production",
  });
  const staging = await EnvironmentModel.create({
    organizationId,
    name: "Staging",
  });
  const local = (await guardrailsPolicyService.get(organizationId)).content;
  expect(local).not.toBe(THEIRS);
  // The validations kept locally: the organization's, and one of each
  // environment's own, saved under the environment's id.
  expect(
    await OpenAppaPolicyTestsModel.saveLocal({
      organizationId,
      files: [
        {
          path: `environments/${production.id}/traces/refund.appa`,
          content: PRODUCTION_CHECK,
        },
        {
          path: `environments/${staging.id}/traces/invoice.appa`,
          content: STAGING_CHECK,
        },
        { path: "traces/shell.appa", content: ORGANIZATION_CHECK },
      ],
      expectedVersion: "empty",
    }),
  ).not.toBeNull();

  const level = await environmentLevelScaffold({ level: "", servers: "mcp" });
  const prodManifest = manifest({
    id: production.id,
    name: "Prod",
    organizationId,
  });
  const repo: PolicyRepository = {
    head: FIRST,
    commits: {
      [FIRST]: {
        "appa.toml": THEIRS,
        "environments/prod/environment.toml": prodManifest,
        "environments/prod/appa.toml": level,
      },
    },
    parents: {},
  };
  servePolicyRepository(server, repo, { template: true });
  const pulls = servePolicyPullRequests(server, repo);
  const app = await policyApp(organizationId);
  serveGitTrees(repo);

  const connected = await createAppaGithubRepository({
    organizationId,
    userId: admin.id,
    owner: "example",
    name: "policies",
    githubAppConfigId: app.id,
    interval: "1h",
    existing: true,
  });

  expect(pulls.pulls).toHaveLength(1);
  const pull = pulls.pulls[0] as ServedPull;
  expect(pull).toMatchObject({
    state: "open",
    title: "Seed current OpenAPPA policy",
  });
  expect(pull.ref).toMatch(/^archestra\/openappa-setup-/);
  expect(connected.source).toMatchObject({
    repo: "example/policies",
    setupPullRequestNumber: pull.number,
  });
  // Production's validation goes into the folder the repository has for it;
  // Staging gets a folder of its own, named for it.
  expect(pulls.changedPaths(pull)).toEqual([
    "appa.toml",
    "environments/prod/traces/refund.appa",
    "environments/staging/appa.toml",
    "environments/staging/environment.toml",
    "environments/staging/traces/invoice.appa",
    "traces/shell.appa",
  ]);
  const files = pulls.filesOf(pull);
  expect(files).toMatchObject({
    "appa.toml": local,
    "traces/shell.appa": ORGANIZATION_CHECK,
    "environments/prod/environment.toml": prodManifest,
    "environments/prod/appa.toml": level,
    "environments/prod/traces/refund.appa": PRODUCTION_CHECK,
    "environments/staging/environment.toml": environmentManifestText({
      key: staging.id,
      name: "Staging",
      organizationId,
    }),
    "environments/staging/appa.toml": level,
    "environments/staging/traces/invoice.appa": STAGING_CHECK,
  });
  // One manifest names Production, the repository's own.
  expect(
    Object.entries(files)
      .filter(
        ([path, text]) =>
          path.endsWith("/environment.toml") && text.includes(production.id),
      )
      .map(([path]) => path),
  ).toEqual(["environments/prod/environment.toml"]);
  expect(
    Object.keys(files).filter((path) =>
      path.startsWith("environments/production/"),
    ),
  ).toEqual([]);
  // The three validations are the files it carries: Staging's manifest and
  // level start its folder, and are not counted among them.
  expect(pull.body).toBe(
    "This pull request puts your current OpenAPPA policy in place of the one in this repository. It also carries the 3 validations. An environment's folder this repository already holds keeps its own policy, and gets that environment's validations. Merge it as it is, or change this branch first to combine the two. Your current policy stays active until this pull request is merged.",
  );
  // Until someone merges it, the repository and the policy in force stay.
  expect(repo.head).toBe(FIRST);
  expect((await guardrailsPolicyService.get(organizationId)).content).toBe(
    local,
  );
  expect(await OpenAppaGithubSyncModel.find(organizationId)).toMatchObject({
    setupPullRequestNumber: pull.number,
    lastSyncError: null,
  });
});

test("setup on another repository, while Git sync reads one where Launch's folder holds a server file and a validation, starts Launch's folder there with its manifest, its level, the server file byte for byte and the validation, and the pull request's text counts the server file and the validation", async ({
  makeOrganization,
  makeAdmin,
  makeMember,
}) => {
  const { organizationId, admin, app, launch, local, level } = await syncing({
    makeOrganization,
    makeAdmin,
    makeMember,
  });
  // The other repository holds a policy of its own, and no folder for Launch.
  const repo: PolicyRepository = {
    head: FIRST,
    commits: { [FIRST]: { "appa.toml": THEIRS } },
    parents: {},
  };
  servePolicyRepository(server, repo, { template: true });
  const pulls = servePolicyPullRequests(server, repo);
  serveGitTrees(repo);

  const connected = await createAppaGithubRepository({
    organizationId,
    userId: admin.id,
    owner: "example",
    name: "policies",
    githubAppConfigId: app.id,
    interval: "1h",
    existing: true,
    replace: true,
  });

  expect(pulls.pulls).toHaveLength(1);
  const pull = pulls.pulls[0] as ServedPull;
  expect(pull).toMatchObject({
    state: "open",
    title: "Seed current OpenAPPA policy",
  });
  expect(connected.source).toMatchObject({
    repo: "example/policies",
    setupPullRequestNumber: pull.number,
  });
  expect(pulls.changedPaths(pull)).toEqual([
    "appa.toml",
    "environments/launch/appa.toml",
    "environments/launch/environment.toml",
    "environments/launch/mcp/payments_api.toml",
    "environments/launch/traces/refund.appa",
  ]);
  expect(pulls.filesOf(pull)).toMatchObject({
    "appa.toml": local,
    "environments/launch/environment.toml": environmentManifestText({
      key: launch.id,
      name: "Launch",
      organizationId,
    }),
    "environments/launch/appa.toml": level,
    "environments/launch/mcp/payments_api.toml": LAUNCH_SERVER_FILE,
    "environments/launch/traces/refund.appa": LAUNCH_CHECK,
  });
  // The server file is what Launch's policy reads beside itself.
  expect(pull.body).toBe(
    "This pull request puts your current OpenAPPA policy in place of the one in this repository. It also carries the file the policy reads beside itself and the validation. Merge it as it is, or change this branch first to combine the two. Your current policy stays active until this pull request is merged.",
  );
  expect(repo.head).toBe(FIRST);
});

test("setup on another repository that already holds Launch's folder, while Git sync reads one where Launch's folder holds a server file and a validation, puts the validation alone into that folder: no server file and no manifest, and the pull request's text says the folder keeps its own policy", async ({
  makeOrganization,
  makeAdmin,
  makeMember,
}) => {
  const { organizationId, admin, app, launch, local } = await syncing({
    makeOrganization,
    makeAdmin,
    makeMember,
  });
  // The other repository's folder for Launch: its manifest, and a level that
  // holds no rule of its own.
  const theirManifest = environmentManifestText({
    key: launch.id,
    name: "Launch",
    organizationId,
  });
  const theirLevel = await environmentLevelScaffold({
    level: "",
    servers: "mcp",
  });
  const repo: PolicyRepository = {
    head: FIRST,
    commits: {
      [FIRST]: {
        "appa.toml": THEIRS,
        "environments/launch/environment.toml": theirManifest,
        "environments/launch/appa.toml": theirLevel,
      },
    },
    parents: {},
  };
  servePolicyRepository(server, repo, { template: true });
  const pulls = servePolicyPullRequests(server, repo);
  serveGitTrees(repo);

  await createAppaGithubRepository({
    organizationId,
    userId: admin.id,
    owner: "example",
    name: "policies",
    githubAppConfigId: app.id,
    interval: "1h",
    existing: true,
    replace: true,
  });

  expect(pulls.pulls).toHaveLength(1);
  const pull = pulls.pulls[0] as ServedPull;
  expect(pulls.changedPaths(pull)).toEqual([
    "appa.toml",
    "environments/launch/traces/refund.appa",
  ]);
  const files = pulls.filesOf(pull);
  expect(files).toMatchObject({
    "appa.toml": local,
    "environments/launch/environment.toml": theirManifest,
    "environments/launch/appa.toml": theirLevel,
    "environments/launch/traces/refund.appa": LAUNCH_CHECK,
  });
  expect(
    Object.keys(files).filter((path) =>
      path.startsWith("environments/launch/mcp/"),
    ),
  ).toEqual([]);
  expect(pull.body).toBe(
    "This pull request puts your current OpenAPPA policy in place of the one in this repository. It also carries the validation. An environment's folder this repository already holds keeps its own policy, and gets that environment's validations. Merge it as it is, or change this branch first to combine the two. Your current policy stays active until this pull request is merged.",
  );
});

// ===

/** The repository Git sync reads before setup, and the one commit it holds. */
const LEFT = "example/guardrails";
const LEFT_API = `https://api.github.com/repos/${LEFT}`;
const LEFT_COMMIT = "a".repeat(40);
/** Launch's file for payments_api there. Bytes a rewrite would change: a dash, trailing spaces, no last newline. */
const LAUNCH_SERVER_FILE =
  '# Refunds wait for a person — never an agent  \n[policy]\nversion = 2\n\n[[policy.tool]]\nname = "payments_api__refund_payment"\nrequires = { attention = ["blocked"] }';
/** Launch's own validation there. */
const LAUNCH_CHECK =
  'mcp/payments_api/refund_payment {\n  payment_id: "pay_launch"\n}\nexpect deny\n';

/**
 * An organization whose Git sync reads a repository that holds its policy
 * and a folder for Launch with a rule in its level, a
 * file for Launch's payments_api and one validation. Git sync has accepted
 * that repository's commit.
 */
async function syncing(
  fixtures: Pick<TestFixtures, "makeOrganization" | "makeAdmin" | "makeMember">,
) {
  config.openappa.enabled = true;
  const organizationId = (await fixtures.makeOrganization()).id;
  const admin = await fixtures.makeAdmin();
  await fixtures.makeMember(admin.id, organizationId, { role: "admin" });
  const launch = await EnvironmentModel.create({
    organizationId,
    name: "Launch",
  });
  const catalog = await InternalMcpCatalogModel.create(
    {
      name: "payments_api",
      serverType: "remote",
      serverUrl: "https://server.example.com/mcp",
      scope: "org",
      environmentId: launch.id,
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
  const local = (await guardrailsPolicyService.get(organizationId)).content;
  // Launch's level there: a rule of its own, and its servers' files.
  const level = await environmentLevelScaffold({
    level:
      '[policy]\nversion = 2\n\n[[policy.tool]]\nname = "payments_api__get_invoice"\ndelta = {}\n',
    servers: "mcp",
  });
  serveLeftRepository({
    ...TEMPLATE_FILES,
    "appa.toml": local,
    "environments/launch/environment.toml": environmentManifestText({
      key: launch.id,
      name: "Launch",
      organizationId,
    }),
    "environments/launch/appa.toml": level,
    "environments/launch/mcp/payments_api.toml": LAUNCH_SERVER_FILE,
    "environments/launch/traces/refund.appa": LAUNCH_CHECK,
  });
  const app = await policyApp(organizationId);
  await OpenAppaGithubSyncModel.save(organizationId, {
    repo: LEFT,
    ref: "main",
    path: "appa.toml",
    interval: "1h",
    githubAppConfigId: app.id,
    githubPatId: null,
    validationDirectory: "traces",
  });
  await syncAppaGithubPolicy(organizationId);
  expect(await OpenAppaGithubSyncModel.find(organizationId)).toMatchObject({
    repo: LEFT,
    sourceCommit: LEFT_COMMIT,
    lastSyncError: null,
  });
  return { organizationId, admin, app, launch, local, level };
}

/**
 * The repository Git sync reads before setup, read-only: its branch head,
 * and each folder's listing and each file's text at its one commit. A folder
 * it does not hold answers 404.
 */
function serveLeftRepository(files: Record<string, string>) {
  const contents = `${LEFT_API}/contents`;
  server.use(
    http.get(`${LEFT_API}/commits/:ref`, () =>
      HttpResponse.json({ sha: LEFT_COMMIT }),
    ),
    http.get(
      ({ request }) =>
        request.url.startsWith(`${contents}?`) ||
        request.url.startsWith(`${contents}/`),
      ({ request }) => {
        const url = new URL(request.url);
        if (url.searchParams.get("ref") !== LEFT_COMMIT)
          return new HttpResponse(null, { status: 404 });
        const path = decodeURIComponent(
          url.pathname.slice(new URL(contents).pathname.length + 1),
        );
        const text = files[path];
        if (text !== undefined) return HttpResponse.text(text);
        const prefix = path ? `${path}/` : "";
        const entries = new Map<string, object>();
        for (const [file, content] of Object.entries(files)) {
          if (!file.startsWith(prefix)) continue;
          const [name = "", ...deeper] = file.slice(prefix.length).split("/");
          entries.set(
            name,
            deeper.length === 0
              ? {
                  type: "file",
                  name,
                  path: file,
                  sha: createHash("sha1").update(content).digest("hex"),
                  size: Buffer.byteLength(content),
                }
              : { type: "dir", name, path: `${prefix}${name}` },
          );
        }
        if (path !== "" && entries.size === 0)
          return new HttpResponse(null, { status: 404 });
        return HttpResponse.json([...entries.values()]);
      },
    ),
  );
}

/** A GitHub App installed on the policy repository, whose job tokens are minted; no source is saved. */
async function policyApp(organizationId: string) {
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  const installationId = randomUUID();
  const secret = await secretManager().createSecret(
    { apiToken: privateKey },
    "test-setup-transfer-app",
  );
  let minted = 0;
  server.use(
    http.get("https://api.github.com/app", () =>
      HttpResponse.json({ slug: "acme-guardrails", name: "Policy App" }),
    ),
    http.get(`${POLICY_REPOSITORY_API}/rules/branches/:branch`, () =>
      HttpResponse.json([]),
    ),
    http.post(
      `https://api.github.com/app/installations/${installationId}/access_tokens`,
      () =>
        HttpResponse.json({
          token: `token-${++minted}`,
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        }),
    ),
  );
  return GithubAppConfigModel.create({
    organizationId,
    name: "Policy App",
    githubUrl: "https://api.github.com",
    appId: "123",
    installationId,
    secretId: secret.id,
  });
}

/**
 * What setup reads of the branch through the git data API before it writes:
 * the branch's head, and the tree along each path it writes, to refuse one
 * that is no regular file. A commit's tree is asked for by the commit's id,
 * a folder's by an id made from its path.
 */
function serveGitTrees(repo: PolicyRepository) {
  const folderId = (folder: string) =>
    createHash("sha1").update(`tree ${folder}`).digest("hex");
  server.use(
    http.get(`${POLICY_REPOSITORY_API}/git/ref/heads/:branch`, () =>
      HttpResponse.json({ object: { sha: repo.head } }),
    ),
    http.get(`${POLICY_REPOSITORY_API}/git/trees/:sha`, ({ params }) => {
      const held = Object.keys(repo.commits[repo.head] ?? {});
      const folders = new Set<string>();
      for (const path of held) {
        const parts = path.split("/");
        for (let index = 1; index < parts.length; index++)
          folders.add(parts.slice(0, index).join("/"));
      }
      const at =
        [...folders].find((folder) => folderId(folder) === params.sha) ?? "";
      const prefix = at ? `${at}/` : "";
      const direct = (path: string) =>
        path.startsWith(prefix) && !path.slice(prefix.length).includes("/");
      return HttpResponse.json({
        truncated: false,
        tree: [
          ...[...folders].filter(direct).map((folder) => ({
            path: folder.slice(prefix.length),
            type: "tree",
            mode: "040000",
            sha: folderId(folder),
          })),
          ...held.filter(direct).map((path) => ({
            path: path.slice(prefix.length),
            type: "blob",
            mode: "100644",
          })),
        ],
      });
    }),
  );
}
