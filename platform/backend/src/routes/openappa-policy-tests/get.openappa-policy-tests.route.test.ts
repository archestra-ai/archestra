import { HttpResponse, http } from "msw";
import config from "@/config";
import OpenAppaGithubSyncModel from "@/models/openappa-github-sync";
import OrganizationModel from "@/models/organization";
import { beforeEach, describe, expect, test } from "@/test";
import { useMswServer } from "@/test/msw";
import {
  POLICY_REPOSITORY,
  POLICY_REPOSITORY_API,
  type PolicyRepository,
  servePolicyRepository,
} from "@/test/openappa-policy-repository";
import { useRouteTestApp } from "@/test/route-test-app";
import routes from "./openappa-policy-tests.routes";

const commit = "a".repeat(40);
const content = "files/read {}\nexpect allow\n";
/** What the repository holds: the policy, a validation, and a file that is none. */
const held = {
  "appa.toml": "[policy]\nversion = 2\n",
  "traces/read.appa": content,
  "traces/run.sh": "x",
};
describe("Git policy test loading", () => {
  const ctx = useRouteTestApp(routes);
  const server = useMswServer();
  /**
   * Serve a repository, and note every request GitHub gets for it: its path
   * in the repository's API (`contents` lists the policy's folder) and the
   * commit it reads.
   */
  const serveRepository = (repo: PolicyRepository) => {
    const reads: Array<{ path: string; ref: string | null }> = [];
    servePolicyRepository(server, repo);
    const api = new URL(POLICY_REPOSITORY_API).pathname;
    server.use(
      // Notes the request and leaves the answer to the repository.
      http.get(
        ({ request }) => request.url.startsWith(`${POLICY_REPOSITORY_API}/`),
        ({ request }) => {
          const url = new URL(request.url);
          reads.push({
            path: decodeURIComponent(url.pathname.slice(api.length + 1)),
            ref: url.searchParams.get("ref"),
          });
        },
      ),
    );
    return reads;
  };
  beforeEach(async () => {
    config.openappa.enabled = true;
    await OpenAppaGithubSyncModel.save(ctx.organizationId, {
      repo: POLICY_REPOSITORY,
      path: "appa.toml",
      ref: "main",
      interval: "1h",
      githubPatId: null,
      githubAppConfigId: null,
    });
  });
  test("a blank configured directory gives an empty Git collection with no local fallback", async () => {
    await OpenAppaGithubSyncModel.save(ctx.organizationId, {
      repo: POLICY_REPOSITORY,
      path: "appa.toml",
      ref: "main",
      interval: "1h",
      githubPatId: null,
      githubAppConfigId: null,
      validationDirectory: "",
    });
    const response = await ctx.app.inject({
      method: "GET",
      url: "/api/openappa/policy-tests",
    });
    expect(response.json()).toMatchObject({
      source: "github",
      files: [],
      directory: "",
      activeDirectory: "",
      error: null,
      // With no validations' directory, no environment keeps any.
      environments: [],
      runsIn: [],
    });
  });
  test("reads only the accepted commit and retains imported definitions after disconnect", async () => {
    const source = await OpenAppaGithubSyncModel.find(ctx.organizationId);
    await OpenAppaGithubSyncModel.finish({
      organizationId: ctx.organizationId,
      revision: source?.revision ?? "missing",
      outcome: {
        content: "[policy]\nversion = 2\n",
        contentHash: "policy-hash",
        sourceCommit: commit,
      },
    });
    // The branch has moved on since: nothing is read at its head.
    const head = "b".repeat(40);
    const reads = serveRepository({
      head,
      commits: {
        [commit]: held,
        [head]: { ...held, "traces/later.appa": content },
      },
    });
    const response = await ctx.app.inject({
      method: "GET",
      url: "/api/openappa/policy-tests",
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({
      source: "github",
      sourceCommit: commit,
      files: [{ path: "traces/read.appa", content }],
      error: null,
      // The validations' directory is the built-in environment's folder,
      // and a file directly in it is that environment's.
      environments: [
        { environment: "default", name: "Default", folder: "traces" },
      ],
      environmentsError: null,
      runsIn: [
        { path: "traces/read.appa", environment: "default", name: "Default" },
      ],
    });
    // The policy's folder is listed for environments' folders, which this
    // repository has none of; then the validations, and the one file.
    expect(reads).toEqual([
      { path: "contents", ref: commit },
      { path: "contents/traces", ref: commit },
      { path: "contents/traces/read.appa", ref: commit },
    ]);
    await OpenAppaGithubSyncModel.setInterval(ctx.organizationId, null);
    const local = await ctx.app.inject({
      method: "GET",
      url: "/api/openappa/policy-tests",
    });
    expect(local.json()).toMatchObject({
      source: "local",
      files: [{ path: "traces/read.appa", content }],
      // Without Git sync its folder is the collection's root.
      environments: [{ environment: "default", name: "Default", folder: "" }],
      runsIn: [
        { path: "traces/read.appa", environment: "default", name: "Default" },
      ],
    });
  });
  test("the built-in environment is listed under the name the organization gave it", async () => {
    await OrganizationModel.patch(ctx.organizationId, {
      defaultEnvironmentName: "Main",
    });
    const response = await ctx.app.inject({
      method: "GET",
      url: "/api/openappa/policy-tests",
    });
    expect(response.json().environments[0]).toMatchObject({
      environment: "default",
      name: "Main",
    });
  });
  // Every Guardrails overview load used to list the directory and fetch each
  // file from GitHub, then take the policy lock to cache what it fetched.
  test("serves the cached copy while the source commit stands and refetches when it moves", async () => {
    const finishAt = async (sourceCommit: string) => {
      const source = await OpenAppaGithubSyncModel.find(ctx.organizationId);
      await OpenAppaGithubSyncModel.finish({
        organizationId: ctx.organizationId,
        revision: source?.revision ?? "missing",
        outcome: {
          content: "[policy]\nversion = 2\n",
          contentHash: `policy-hash-${sourceCommit.slice(0, 4)}`,
          sourceCommit,
        },
      });
    };
    const movedCommit = "b".repeat(40);
    const reads = serveRepository({
      head: movedCommit,
      commits: { [commit]: held, [movedCommit]: held },
    });
    const get = () =>
      ctx.app.inject({ method: "GET", url: "/api/openappa/policy-tests" });

    await finishAt(commit);
    const first = await get();
    expect(first.statusCode, first.body).toBe(200);
    // The policy's folder, the validations' folder, and the one validation.
    expect(reads).toHaveLength(3);

    const second = await get();
    expect(second.statusCode, second.body).toBe(200);
    expect(reads).toHaveLength(3);
    expect(second.json()).toEqual(first.json());
    expect(second.json()).toMatchObject({
      source: "github",
      sourceCommit: commit,
      files: [{ path: "traces/read.appa", content }],
    });

    await finishAt(movedCommit);
    const third = await get();
    expect(third.statusCode, third.body).toBe(200);
    expect(reads.slice(3)).toEqual([
      { path: "contents", ref: movedCommit },
      { path: "contents/traces", ref: movedCommit },
      { path: "contents/traces/read.appa", ref: movedCommit },
    ]);
    expect(third.json()).toMatchObject({ sourceCommit: movedCommit });
  });
  test("missing accepted commit is an explicit Git error without local fallback", async () => {
    const response = await ctx.app.inject({
      method: "GET",
      url: "/api/openappa/policy-tests",
    });
    expect(response.json()).toMatchObject({ source: "github", files: [] });
    expect(response.json().error).toContain("no accepted commit");
  });
  test("a failed fetch retains Git ownership and separates inaccessible directories", async () => {
    const source = await OpenAppaGithubSyncModel.find(ctx.organizationId);
    await OpenAppaGithubSyncModel.finish({
      organizationId: ctx.organizationId,
      revision: source?.revision ?? "missing",
      outcome: {
        content: "[policy]\nversion = 2\n",
        contentHash: "policy-hash",
        sourceCommit: commit,
      },
    });
    serveRepository({ head: commit, commits: { [commit]: held } });
    server.use(
      http.get(
        `${POLICY_REPOSITORY_API}/contents/traces`,
        () => new HttpResponse(null, { status: 403 }),
      ),
    );
    const response = await ctx.app.inject({
      method: "GET",
      url: "/api/openappa/policy-tests",
    });
    expect(response.json()).toMatchObject({ source: "github", files: [] });
    expect(response.json().error).toContain("denied access");
  });
});
