import { generateKeyPairSync, randomUUID } from "node:crypto";
import {
  ARCHESTRA_MCP_SERVER_NAME,
  MCP_SERVER_TOOL_NAME_SEPARATOR,
} from "@archestra/shared";
import { HttpResponse, http } from "msw";
import config from "@/config";
import { GithubAppConfigModel } from "@/models";
import AuditLogModel from "@/models/audit-log";
import OpenAppaGithubSyncModel from "@/models/openappa-github-sync";
import { secretManager } from "@/secrets-manager";
import {
  guardrailsPolicyService,
  initialPolicy,
} from "@/services/guardrails-policy";
import { beforeEach, describe, expect, test, vi } from "@/test";
import { setupTestCacheManager } from "@/test/cache-manager";
import { useMswServer } from "@/test/msw";
import {
  POLICY_REPOSITORY,
  POLICY_REPOSITORY_API,
  type PolicyRepository,
  servePolicyPullRequests,
  servePolicyRepository,
} from "@/test/openappa-policy-repository";
import { type ArchestraContext, executeArchestraTool } from ".";

const server = useMswServer();
// What Git sync proposes after a pull is kept in the shared cache: with it,
// the pull requests for the template's files and the environments' folders
// open beside what these tests connect and pull.
setupTestCacheManager();
const CONNECT = `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}connect_guardrails_repository`;
const SYNC = `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}sync_guardrails_repository`;
const commit = "d".repeat(40);
const repositoryPolicy =
  '[policy]\nversion = 2\n[[policy.tool]]\nname = "read"\ndelta = {}\n[externals]\ntimeout_ms = 2000\nmax_body_bytes = 65536\n';

describe("connect_guardrails_repository", () => {
  let organizationId: string;
  let context: ArchestraContext;
  let githubAppConfigId: string;
  let currentPolicy: string;

  beforeEach(async ({ makeOrganization, makeUser, makeMember, makeAgent }) => {
    config.openappa.enabled = true;
    organizationId = (await makeOrganization()).id;
    const user = await makeUser();
    await makeMember(user.id, organizationId, { role: "admin" });
    const agent = await makeAgent({ organizationId });
    context = {
      agent: { id: agent.id, name: agent.name },
      userId: user.id,
      organizationId,
    };
    currentPolicy = `${initialPolicy()}\n# Saved before the repository was connected\n`;
    await guardrailsPolicyService.update({
      organizationId,
      userId: user.id,
      content: currentPolicy,
      expectedRevision: 0,
    });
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
    githubAppConfigId = (
      await GithubAppConfigModel.create({
        organizationId,
        name: "Policy App",
        githubUrl: "https://api.github.com",
        appId: "123",
        installationId,
        secretId: secret.id,
      })
    ).id;
    server.use(
      http.post(
        `https://api.github.com/app/installations/${installationId}/access_tokens`,
        () =>
          HttpResponse.json({
            token: "test-installation-token",
            expires_at: new Date(Date.now() + 3600000).toISOString(),
          }),
      ),
      http.get(
        "https://api.github.com/repos/example/existing-policy/commits/:ref",
        ({ params }) => {
          expect(params.ref).toBe("HEAD");
          return HttpResponse.json({ sha: commit });
        },
      ),
    );
  });

  test("makes an existing repository's policy file the policy and keeps syncing it", async () => {
    const { requests } = serveRepository({
      head: commit,
      commits: { [commit]: { "policies/appa.toml": repositoryPolicy } },
    });

    const response = await executeArchestraTool(
      CONNECT,
      {
        repo: POLICY_REPOSITORY,
        path: "policies/appa.toml",
        githubAppConfigId,
      },
      context,
    );

    expect(response.isError).toBeFalsy();
    // No branch was named, so the repository's head is asked for, and the
    // policy file is read at that commit with the App's token.
    expect(
      new Set(
        requests
          .map(({ path }) => path)
          .filter((path) => /^commits\/[^/]+$/.test(path)),
      ),
    ).toEqual(new Set(["commits/HEAD"]));
    const policyReads = requests.filter(
      ({ path }) => path === "contents/policies/appa.toml",
    );
    expect(policyReads.length).toBeGreaterThan(0);
    for (const read of policyReads)
      expect(read).toMatchObject({
        ref: commit,
        authorization: "Bearer test-installation-token",
      });
    expect(response.structuredContent).toMatchObject({
      source: {
        repo: POLICY_REPOSITORY,
        path: "policies/appa.toml",
        ref: null,
        // No schedule given: every 15 minutes, as in the settings.
        interval: "15m",
        sourceCommit: commit,
        lastSyncError: null,
      },
      hasPolicy: true,
    });
    expect((await guardrailsPolicyService.get(organizationId)).content).toBe(
      repositoryPolicy,
    );
    await vi.waitFor(async () => {
      const { data } = await AuditLogModel.findPaginated({
        organizationId,
        resourceType: "organization",
        limit: 10,
        offset: 0,
      });
      expect(data).toHaveLength(1);
      expect(data[0]).toMatchObject({
        action: "organization.updated",
        after: { repo: POLICY_REPOSITORY, hasPolicy: true },
      });
      expect(data[0].after).not.toHaveProperty("content");
    });
  });

  test("connects nothing and keeps the current policy when the first pull fails", async () => {
    server.use(
      http.get(
        "https://api.github.com/repos/example/existing-policy/contents/appa.toml",
        () => new HttpResponse(null, { status: 404 }),
      ),
    );

    const response = await executeArchestraTool(
      CONNECT,
      { repo: "example/existing-policy", githubAppConfigId },
      context,
    );

    expect(response.isError).toBe(true);
    // A missing policy file is named as such, not as a bare HTTP status.
    expect(JSON.stringify(response.content)).toContain(
      "Could not connect example/existing-policy: Policy file not found: appa.toml in example/existing-policy.",
    );
    expect((await guardrailsPolicyService.get(organizationId)).content).toBe(
      currentPolicy,
    );
    expect(await OpenAppaGithubSyncModel.find(organizationId)).toMatchObject({
      interval: null,
    });
  });

  test("explains a file path the source cannot use and saves nothing", async () => {
    const response = await executeArchestraTool(
      CONNECT,
      {
        repo: "example/existing-policy",
        path: "../policy.toml",
        githubAppConfigId,
      },
      context,
    );

    expect(response.isError).toBe(true);
    expect(JSON.stringify(response.content)).toContain(
      "Use a repository-relative .toml file path",
    );
    expect(await OpenAppaGithubSyncModel.find(organizationId)).toBeNull();
  });

  test("explains a repository the source cannot use and saves nothing", async () => {
    // The tool advertises `repo` as a plain string, so the source schema's
    // owner/repository check is what refuses it.
    for (const repo of ["example", "example//policy", "/example/policy"]) {
      const response = await executeArchestraTool(
        CONNECT,
        { repo, githubAppConfigId },
        context,
      );

      expect(response.isError).toBe(true);
      expect(JSON.stringify(response.content)).toContain(
        "Use owner/repository, or group/project on GitLab",
      );
    }
    expect(await OpenAppaGithubSyncModel.find(organizationId)).toBeNull();
  });

  test("refuses to replace a sync that is already running", async () => {
    await OpenAppaGithubSyncModel.save(organizationId, {
      repo: "example/current-policy",
      ref: null,
      path: "appa.toml",
      interval: "1d",
      githubPatId: null,
      githubAppConfigId,
    });

    const response = await executeArchestraTool(
      CONNECT,
      { repo: "example/existing-policy", githubAppConfigId },
      context,
    );

    expect(response.isError).toBe(true);
    expect(JSON.stringify(response.content)).toContain(
      "Stop the current Git sync before connecting another repository",
    );
    expect(await OpenAppaGithubSyncModel.find(organizationId)).toMatchObject({
      repo: "example/current-policy",
    });
  });

  test("pulls the connected repository's policy on demand", async () => {
    const { repo } = serveRepository({
      head: commit,
      commits: { [commit]: { "appa.toml": repositoryPolicy } },
    });
    const connected = await executeArchestraTool(
      CONNECT,
      { repo: POLICY_REPOSITORY, githubAppConfigId },
      context,
    );
    expect(connected.isError).toBeFalsy();

    const served = `${repositoryPolicy}# Merged after the repository was connected\n`;
    const merged = "e".repeat(40);
    repo.commits[merged] = { "appa.toml": served };
    repo.parents = { ...repo.parents, [merged]: commit };
    repo.head = merged;
    const response = await executeArchestraTool(SYNC, {}, context);

    expect(response.isError).toBeFalsy();
    expect(response.structuredContent).toMatchObject({
      source: {
        repo: POLICY_REPOSITORY,
        sourceCommit: merged,
        lastSyncError: null,
      },
      hasPolicy: true,
    });
    expect((await guardrailsPolicyService.get(organizationId)).content).toBe(
      served,
    );
  });

  test("explains that there is nothing to sync without a connected repository", async () => {
    const response = await executeArchestraTool(SYNC, {}, context);

    expect(response.isError).toBe(true);
    expect(JSON.stringify(response.content)).toContain(
      "Connect a GitHub source first",
    );
    expect((await guardrailsPolicyService.get(organizationId)).content).toBe(
      currentPolicy,
    );
  });
});

// ===

/**
 * A repository as the App reads and writes it: its commits' files and
 * folders, and the pull requests Git sync opens after a pull. Every request
 * for it is noted, with the commit it reads and the credential it carries.
 */
function serveRepository(repo: PolicyRepository) {
  const requests: Array<{
    path: string;
    ref: string | null;
    authorization: string | null;
  }> = [];
  servePolicyRepository(server, repo);
  servePolicyPullRequests(server, repo);
  const api = new URL(POLICY_REPOSITORY_API).pathname;
  server.use(
    // Notes the request and leaves the answer to the repository.
    http.get(
      ({ request }) => request.url.startsWith(`${POLICY_REPOSITORY_API}/`),
      ({ request }) => {
        const url = new URL(request.url);
        requests.push({
          path: decodeURIComponent(url.pathname.slice(api.length + 1)),
          ref: url.searchParams.get("ref"),
          authorization: request.headers.get("authorization"),
        });
      },
    ),
  );
  return { repo, requests };
}
