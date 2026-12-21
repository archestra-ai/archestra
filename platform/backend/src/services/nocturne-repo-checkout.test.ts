import { execFileSync } from "node:child_process";
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import {
  access,
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HttpResponse, http } from "msw";
import { vi } from "vitest";
import { GithubAppConfigModel } from "@/models";
import type { CanonicalRepo } from "@/models/nocturne-canonical-repo";
import RuntimeCredentialConnectionModel from "@/models/runtime-credential-connection";
import { secretManager } from "@/secrets-manager";
import { createRuntimeCredentialDefinition } from "@/services/agent-runtime/runtime-credentials";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import { useMswServer } from "@/test/msw";
import { nocturneCore } from "./nocturne-pipeline/core";
import { CheckoutBlame } from "./nocturne-pipeline/stages/curate/checkout";
import {
  BlobBytesTally,
  gitRunner,
  isolatedGitEnv,
  materializeRepoCheckout,
  memoizedUntilFailure,
  type RepoRemote,
} from "./nocturne-repo-checkout";

const server = useMswServer();
const WIDGETS = "github.com/acme/widgets" as CanonicalRepo;
const NO_ACCESS = { githubAppConfigId: null, repoAllowlist: null };

let scratch: string;
let cacheDir: string;

beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), "nocturne-checkout-test-"));
  cacheDir = join(scratch, "cache");
});

afterEach(async () => {
  // The checkouts are read-only; give write back so they can go.
  execFileSync("chmod", ["-R", "u+w", scratch]);
  await rm(scratch, { recursive: true, force: true });
});

describe("materializeRepoCheckout", () => {
  test("checks out the default branch read-only at its commit, with history to depth", async ({
    makeOrganization,
  }) => {
    const source = await sourceRepo(55);
    const head = gitOut(source, "rev-parse", "HEAD");

    const result = await materializeRepoCheckout(
      {
        organizationId: (await makeOrganization()).id,
        repo: WIDGETS,
        settings: NO_ACCESS,
      },
      { cacheDir, remoteUrlOf: localRemote(source) },
    );

    if (result.kind !== "checkout") throw new Error(result.reason);
    expect(result.commitSha).toBe(head);
    expect(gitOut(result.repoRoot, "rev-parse", "HEAD")).toBe(head);
    expect(gitOut(result.repoRoot, "rev-list", "--count", "HEAD")).toBe("50");
    // Blobs of older commits are there: git show needs no network.
    expect(gitOut(result.repoRoot, "show", "HEAD~40:counter")).toBe("15");
    await expect(
      writeFile(join(result.repoRoot, "counter"), "tampered"),
    ).rejects.toThrow();
    await expect(access(join(result.repoRoot, "new-file"))).rejects.toThrow();
  });

  test("checks out the whole history of a repository shorter than the depth", async ({
    makeOrganization,
  }) => {
    const source = await sourceRepo(3);

    const result = await materializeRepoCheckout(
      {
        organizationId: (await makeOrganization()).id,
        repo: WIDGETS,
        settings: NO_ACCESS,
      },
      { cacheDir, remoteUrlOf: localRemote(source) },
    );

    if (result.kind !== "checkout") throw new Error(result.reason);
    expect(gitOut(result.repoRoot, "rev-list", "--count", "HEAD")).toBe("3");
  });

  test("reaches back to the history's start: a line edited after the evidence, older than the depth, is known to blame", async ({
    makeOrganization,
  }) => {
    const { source, edited } = await busyRepo({ bigBlobBytes: 0 });
    const organizationId = (await makeOrganization()).id;

    const shallow = await materializeRepoCheckout(
      { organizationId, repo: WIDGETS, settings: NO_ACCESS },
      { cacheDir: join(scratch, "shallow"), remoteUrlOf: localRemote(source) },
    );
    const deep = await materializeRepoCheckout(
      {
        organizationId,
        repo: WIDGETS,
        settings: NO_ACCESS,
        historySince: HISTORY_SINCE,
      },
      { cacheDir, remoteUrlOf: localRemote(source) },
    );

    if (shallow.kind !== "checkout") throw new Error(shallow.reason);
    if (deep.kind !== "checkout") throw new Error(deep.reason);
    // The depth alone ends after the edit: its line blames to the boundary.
    expect(await blameOf(shallow).check(EDITED_LINE)).toBeNull();
    expect(await blameOf(deep).check(EDITED_LINE)).toMatchObject({
      code: "touched_lines_edited_after_evidence",
      commit: edited,
      committed: "2026-01-10",
    });
    // Within the depth's commits too, and the depth is still all there.
    expect(
      Number(gitOut(deep.repoRoot, "rev-list", "--count", "HEAD")),
    ).toBeGreaterThan(BUSY_COMMITS);
  });

  test("history past its share of the clone's room stays at the depth, and its lines unknown", async ({
    makeOrganization,
  }) => {
    // Added and removed before the edit: only the deeper history holds it.
    const { source } = await busyRepo({ bigBlobBytes: 512 * 1024 });

    const result = await materializeRepoCheckout(
      {
        organizationId: (await makeOrganization()).id,
        repo: WIDGETS,
        settings: NO_ACCESS,
        historySince: HISTORY_SINCE,
      },
      {
        cacheDir,
        cacheMaxBytes: 1024 ** 3,
        stagingMaxBytes: 800 * 1024,
        remoteUrlOf: localRemote(source),
      },
    );

    if (result.kind !== "checkout") throw new Error(result.reason);
    expect(gitOut(result.repoRoot, "rev-list", "--count", "HEAD")).toBe("50");
    expect(await blameOf(result).check(EDITED_LINE)).toBeNull();
  });

  test("serves a pinned commit without a token only while the remote answers anonymously", async ({
    makeOrganization,
  }) => {
    const organizationId = (await makeOrganization()).id;
    const { app, installationId } = await makeGithubApp(organizationId);
    server.use(
      http.post(
        `https://api.github.com/app/installations/${installationId}/access_tokens`,
        () =>
          HttpResponse.json({
            token: "ghs_token",
            expires_at: new Date(Date.now() + 3_600_000).toISOString(),
          }),
      ),
      http.get("https://api.github.com/repos/acme/widgets", () =>
        HttpResponse.json({ id: 4242, private: true }),
      ),
    );
    const source = await sourceRepo(2);
    const viaApp = await materializeRepoCheckout(
      {
        organizationId,
        repo: WIDGETS,
        settings: { githubAppConfigId: app, repoAllowlist: [WIDGETS] },
      },
      { cacheDir, remoteUrlOf: localRemote(source) },
    );
    if (viaApp.kind !== "checkout") throw new Error(viaApp.reason);
    viaApp.release();
    commit(source, "3");
    const resume = (remoteUrlOf: (remote: RepoRemote) => string) =>
      materializeRepoCheckout(
        {
          organizationId,
          repo: WIDGETS,
          // The admin removed the App and the allowlist; the run resumes.
          settings: NO_ACCESS,
          commitSha: viaApp.commitSha,
        },
        { cacheDir, remoteUrlOf },
      );

    const unreadable = await resume(() => `file://${join(scratch, "gone")}`);
    const readable = await resume(localRemote(source));

    // The cached private tree stays unread once the remote does not answer.
    expect(unreadable).toMatchObject({ kind: "abstain" });
    // A public remote keeps the run on the commit it pinned.
    expect(readable).toMatchObject({
      kind: "checkout",
      repoRoot: viaApp.repoRoot,
      commitSha: viaApp.commitSha,
    });
  });

  test("removes staging and evicting directories a dead process left behind", async ({
    makeOrganization,
  }) => {
    const source = await sourceRepo(1);
    const repoDir = join(cacheDir, "0".repeat(32));
    const abandoned = [
      `.evicting.${"d".repeat(12)}`,
      `.${"a".repeat(40)}.${"d".repeat(12)}`,
    ].map((name) => join(repoDir, name));
    const fresh = join(repoDir, `.evicting.${"f".repeat(12)}`);
    for (const dir of [...abandoned, fresh]) {
      await mkdir(join(dir, "sub"), { recursive: true });
      await writeFile(join(dir, "sub", "file"), "x");
    }
    const hourAgo = new Date(Date.now() - 3_600_000);
    for (const dir of abandoned) {
      // A half-made checkout may already be read-only.
      await chmod(join(dir, "sub"), 0o500);
      await utimes(dir, hourAgo, hourAgo);
    }

    const result = await materializeRepoCheckout(
      {
        organizationId: (await makeOrganization()).id,
        repo: WIDGETS,
        settings: NO_ACCESS,
      },
      { cacheDir, remoteUrlOf: localRemote(source) },
    );

    expect(result.kind).toBe("checkout");
    for (const dir of abandoned) await expect(access(dir)).rejects.toThrow();
    // A recent one may belong to a clone still running in another worker.
    expect((await stat(fresh)).isDirectory()).toBe(true);
  });

  test("never deletes what the cache did not name, however old", async ({
    makeOrganization,
  }) => {
    const source = await sourceRepo(1);
    const hourAgo = new Date(Date.now() - 3_600_000);
    // A shared root: someone else's folders, and odd names in a repo folder.
    const foreign = [
      join(cacheDir, "project", "data"),
      join(cacheDir, "project", `.evicting.${"d".repeat(12)}`),
      join(cacheDir, "0".repeat(32), "notes"),
      join(cacheDir, "0".repeat(32), ".evicting.dead"),
    ];
    for (const dir of foreign) {
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "file"), "keep");
      await utimes(dir, hourAgo, hourAgo);
    }

    const result = await materializeRepoCheckout(
      {
        organizationId: (await makeOrganization()).id,
        repo: WIDGETS,
        settings: NO_ACCESS,
      },
      {
        cacheDir,
        cacheMaxBytes: 1,
        stagingMaxBytes: 1024 ** 3,
        remoteUrlOf: localRemote(source),
      },
    );

    expect(result.kind).toBe("checkout");
    for (const dir of foreign)
      expect(await readFile(join(dir, "file"), "utf8")).toBe("keep");
  });

  test("ignores the host's git configuration: a rewrite in the global config of HOME is never applied", async ({
    makeOrganization,
  }) => {
    const source = await sourceRepo(1);
    const home = join(scratch, "home");
    await mkdir(home);
    await writeFile(
      join(home, ".gitconfig"),
      [`[url "file://${source}"]`, "\tinsteadOf = file:///unreadable", ""].join(
        "\n",
      ),
    );
    // The fixture does rewrite for a git that reads HOME.
    expect(
      execFileSync("git", ["ls-remote", "file:///unreadable", "HEAD"], {
        env: { ...gitFreeEnv(), HOME: home, XDG_CONFIG_HOME: home },
        encoding: "utf8",
      }),
    ).toContain("HEAD");
    const saved = { HOME: process.env.HOME, XDG: process.env.XDG_CONFIG_HOME };
    process.env.HOME = home;
    process.env.XDG_CONFIG_HOME = home;
    let result: Awaited<ReturnType<typeof materializeRepoCheckout>>;
    try {
      result = await materializeRepoCheckout(
        {
          organizationId: (await makeOrganization()).id,
          repo: WIDGETS,
          settings: NO_ACCESS,
        },
        { cacheDir, remoteUrlOf: () => "file:///unreadable" },
      );
    } finally {
      restoreEnv("HOME", saved.HOME);
      restoreEnv("XDG_CONFIG_HOME", saved.XDG);
    }

    expect(result).toMatchObject({ kind: "abstain" });
  });

  test("a pinned commit cached through the App is not served from a remote that no longer has it", async ({
    makeOrganization,
  }) => {
    const organizationId = (await makeOrganization()).id;
    const { app, installationId } = await makeGithubApp(organizationId);
    server.use(
      http.post(
        `https://api.github.com/app/installations/${installationId}/access_tokens`,
        () =>
          HttpResponse.json({
            token: "ghs_token",
            expires_at: new Date(Date.now() + 3_600_000).toISOString(),
          }),
      ),
      http.get("https://api.github.com/repos/acme/widgets", () =>
        HttpResponse.json({ id: 4242, private: true }),
      ),
    );
    const privateSource = await sourceRepo(2);
    const viaApp = await materializeRepoCheckout(
      {
        organizationId,
        repo: WIDGETS,
        settings: { githubAppConfigId: app, repoAllowlist: [WIDGETS] },
      },
      { cacheDir, remoteUrlOf: localRemote(privateSource) },
    );
    if (viaApp.kind !== "checkout") throw new Error(viaApp.reason);
    viaApp.release();

    // The name now belongs to another, public repository.
    const reused = await sourceRepo(0);
    commit(reused, "another repository");
    const resumed = await materializeRepoCheckout(
      {
        organizationId,
        repo: WIDGETS,
        settings: NO_ACCESS,
        commitSha: viaApp.commitSha,
      },
      { cacheDir, remoteUrlOf: localRemote(reused) },
    );

    expect(resumed).toMatchObject({ kind: "abstain" });
  });

  test("a pinned commit cached through the App is proven with the App's current token too", async ({
    makeOrganization,
  }) => {
    const organizationId = (await makeOrganization()).id;
    const { app, installationId } = await makeGithubApp(organizationId);
    server.use(
      http.post(
        `https://api.github.com/app/installations/${installationId}/access_tokens`,
        () =>
          HttpResponse.json({
            token: "ghs_token",
            expires_at: new Date(Date.now() + 3_600_000).toISOString(),
          }),
      ),
      http.get("https://api.github.com/repos/acme/widgets", () =>
        HttpResponse.json({ id: 4242, private: true }),
      ),
    );
    const settings = { githubAppConfigId: app, repoAllowlist: [WIDGETS] };
    const original = await sourceRepo(2);
    const first = await materializeRepoCheckout(
      { organizationId, repo: WIDGETS, settings },
      { cacheDir, remoteUrlOf: localRemote(original) },
    );
    if (first.kind !== "checkout") throw new Error(first.reason);
    first.release();
    const resume = (source: string) =>
      materializeRepoCheckout(
        { organizationId, repo: WIDGETS, settings, commitSha: first.commitSha },
        { cacheDir, remoteUrlOf: localRemote(source) },
      );

    // The name now belongs to another repository the App also covers.
    const reused = await sourceRepo(0);
    commit(reused, "another repository");
    const onReused = await resume(reused);
    const onOriginal = await resume(original);

    expect(onReused).toMatchObject({ kind: "abstain" });
    expect(onOriginal).toMatchObject({
      kind: "checkout",
      repoRoot: first.repoRoot,
    });
  });

  test("concurrent clones share the cache's room: one that does not fit waits for the other", async ({
    makeOrganization,
  }) => {
    const organizationId = (await makeOrganization()).id;
    const source = await sourceRepo(3);
    const shas = [
      gitOut(source, "rev-parse", "HEAD~1"),
      gitOut(source, "rev-parse", "HEAD~2"),
    ];
    const stagingMaxBytes = 1024 ** 2;
    const cloneBoth = async (cacheMaxBytes: number) => {
      const log = join(scratch, `serves-${randomUUID()}.log`);
      // Each fetch's upload-pack logs when it starts and ends.
      const helper = join(scratch, `slow-${randomUUID()}.sh`);
      await writeFile(
        helper,
        [
          `echo start >> ${log}`,
          "sleep 1",
          `git -c uploadpack.allowAnySHA1InWant=true upload-pack ${source}`,
          `echo end >> ${log}`,
          "",
        ].join("\n"),
      );
      const own = join(scratch, `cache-${randomUUID()}`);
      const results = await Promise.all(
        shas.map((commitSha) =>
          materializeRepoCheckout(
            { organizationId, repo: WIDGETS, settings: NO_ACCESS, commitSha },
            {
              cacheDir: own,
              cacheMaxBytes,
              stagingMaxBytes,
              remoteUrlOf: () => `ext::sh ${helper}`,
            },
          ),
        ),
      );
      return {
        kinds: results.map((result) => result.kind),
        served: (await readFile(log, "utf8")).trim().split("\n"),
      };
    };

    const tight = await cloneBoth(1.5 * stagingMaxBytes);
    const roomy = await cloneBoth(3 * stagingMaxBytes);

    expect(tight).toEqual({
      kinds: ["checkout", "checkout"],
      served: ["start", "end", "start", "end"],
    });
    expect(roomy).toEqual({
      kinds: ["checkout", "checkout"],
      served: ["start", "start", "end", "end"],
    });
  });

  test("a clone that outgrows the room the cache leaves it stops, and leaves nothing behind", async ({
    makeOrganization,
  }) => {
    const source = await sourceRepo(2);
    await writeFile(join(source, "big"), "x".repeat(256 * 1024));
    git(source, "add", "big");
    git(source, "commit", "--quiet", "-m", "big");

    const result = await materializeRepoCheckout(
      {
        organizationId: (await makeOrganization()).id,
        repo: WIDGETS,
        settings: NO_ACCESS,
      },
      {
        cacheDir,
        stagingMaxBytes: 64 * 1024,
        remoteUrlOf: localRemote(source),
      },
    );

    expect(result).toEqual({ kind: "abstain", reason: "clone_failed" });
    const [repoDir] = await readdir(cacheDir);
    expect(await readdir(join(cacheDir, repoDir))).toEqual([]);
  });

  test("reuses the checkout of a commit and makes a new one when the branch moves", async ({
    makeOrganization,
  }) => {
    const organizationId = (await makeOrganization()).id;
    const source = await sourceRepo(2);
    const checkout = () =>
      materializeRepoCheckout(
        { organizationId, repo: WIDGETS, settings: NO_ACCESS },
        { cacheDir, remoteUrlOf: localRemote(source) },
      );

    const first = await checkout();
    const again = await checkout();
    commit(source, "3");
    const moved = await checkout();

    if (
      first.kind !== "checkout" ||
      again.kind !== "checkout" ||
      moved.kind !== "checkout"
    )
      throw new Error("expected checkouts");
    expect(again.repoRoot).toBe(first.repoRoot);
    expect((await stat(again.repoRoot)).ino).toBe(
      (await stat(first.repoRoot)).ino,
    );
    expect(moved.commitSha).toBe(gitOut(source, "rev-parse", "HEAD"));
    expect(moved.repoRoot).not.toBe(first.repoRoot);
  });

  test("never contacts a host other than github.com without an App for it", async ({
    makeOrganization,
  }) => {
    const organizationId = (await makeOrganization()).id;
    const contacted: RepoRemote[] = [];

    for (const repo of [
      "gitlab.internal/a/b",
      "169.254.169.254/latest/meta-data",
      "ghe.corp.example/acme/widgets",
    ])
      expect(
        await materializeRepoCheckout(
          { organizationId, repo: repo as CanonicalRepo, settings: NO_ACCESS },
          {
            cacheDir,
            remoteUrlOf: (remote) => {
              contacted.push(remote);
              return "file:///nonexistent";
            },
          },
        ),
      ).toEqual({ kind: "abstain", reason: "unsupported_host" });
    // MSW fails the test on any HTTP request; no git ran either.
    expect(contacted).toEqual([]);
  });

  test("abstains from a repository outside the allowlist", async ({
    makeOrganization,
  }) => {
    const source = await sourceRepo(1);

    const result = await materializeRepoCheckout(
      {
        organizationId: (await makeOrganization()).id,
        repo: WIDGETS,
        settings: {
          githubAppConfigId: null,
          repoAllowlist: ["https://github.com/acme/other.git"],
        },
      },
      { cacheDir, remoteUrlOf: localRemote(source) },
    );

    expect(result).toEqual({ kind: "abstain", reason: "not_allowlisted" });
  });

  test("never uses the App for a repository the admin did not list", async ({
    makeOrganization,
  }) => {
    const organizationId = (await makeOrganization()).id;
    const { app } = await makeGithubApp(organizationId);
    const contacted: RepoRemote[] = [];
    // MSW fails the test on any request to the GitHub API: no token is minted.

    const enterprise = await materializeRepoCheckout(
      {
        organizationId,
        repo: "ghe.corp.example/acme/widgets" as CanonicalRepo,
        settings: { githubAppConfigId: app, repoAllowlist: null },
      },
      {
        cacheDir,
        remoteUrlOf: (remote) => {
          contacted.push(remote);
          return "file:///nonexistent";
        },
      },
    );
    const publicClone = await materializeRepoCheckout(
      {
        organizationId,
        repo: WIDGETS,
        settings: { githubAppConfigId: app, repoAllowlist: null },
      },
      {
        cacheDir,
        remoteUrlOf: (remote) => {
          contacted.push(remote);
          return "file:///nonexistent";
        },
      },
    );

    expect(enterprise).toEqual({ kind: "abstain", reason: "unsupported_host" });
    // Anonymous, from github.com: the one host that needs no App.
    expect(publicClone).toEqual({ kind: "abstain", reason: "clone_failed" });
    expect(contacted).toEqual([
      { webOrigin: "https://github.com", owner: "acme", name: "widgets" },
    ]);
  });

  test("evicts the least recently used checkouts over the byte bound, never a leased one", async ({
    makeOrganization,
  }) => {
    const organizationId = (await makeOrganization()).id;
    const source = await sourceRepo(1);
    const checkout = async () => {
      const result = await materializeRepoCheckout(
        { organizationId, repo: WIDGETS, settings: NO_ACCESS },
        {
          cacheDir,
          cacheMaxBytes: 1,
          stagingMaxBytes: 1024 ** 3,
          remoteUrlOf: localRemote(source),
        },
      );
      if (result.kind !== "checkout") throw new Error(result.reason);
      return result;
    };

    const first = await checkout();
    commit(source, "2");
    // The first stays leased, so the bound cannot take it.
    const second = await checkout();
    expect((await stat(first.repoRoot)).isDirectory()).toBe(true);
    expect((await stat(second.repoRoot)).isDirectory()).toBe(true);

    first.release();
    second.release();
    commit(source, "3");
    const third = await checkout();

    // Both released ones went; the third is leased and the cache's newest.
    await expect(access(first.repoRoot)).rejects.toThrow();
    await expect(access(second.repoRoot)).rejects.toThrow();
    expect((await stat(third.repoRoot)).isDirectory()).toBe(true);
  });

  test("reads through the App with a token narrowed to the repository and read-only contents", async ({
    makeOrganization,
  }) => {
    const organizationId = (await makeOrganization()).id;
    const { app, installationId } = await makeGithubApp(organizationId);
    const narrowedRequests: unknown[] = [];
    server.use(
      http.post(
        `https://api.github.com/app/installations/${installationId}/access_tokens`,
        async ({ request }) => {
          const body = await request.text();
          if (body) narrowedRequests.push(JSON.parse(body));
          return HttpResponse.json({
            token: body ? "ghs_narrowed-secret" : "ghs_installation-wide",
            expires_at: new Date(Date.now() + 3_600_000).toISOString(),
          });
        },
      ),
      http.get("https://api.github.com/repos/acme/widgets", ({ request }) => {
        expect(request.headers.get("authorization")).toBe(
          "Bearer ghs_installation-wide",
        );
        return HttpResponse.json({ id: 4242, private: true });
      }),
    );
    const source = await sourceRepo(2);

    const result = await materializeRepoCheckout(
      {
        organizationId,
        repo: WIDGETS,
        settings: { githubAppConfigId: app, repoAllowlist: [WIDGETS] },
      },
      { cacheDir, remoteUrlOf: localRemote(source) },
    );

    if (result.kind !== "checkout") throw new Error(result.reason);
    expect(narrowedRequests).toEqual([
      {
        repository_ids: [4242],
        permissions: { contents: "read", metadata: "read" },
      },
    ]);
    const gitConfig = await readFile(
      join(result.repoRoot, ".git", "config"),
      "utf8",
    );
    expect(gitConfig).not.toContain("ghs_narrowed-secret");
    expect(gitConfig).not.toContain(
      Buffer.from("x-access-token:ghs_narrowed-secret").toString("base64"),
    );
  });

  test("reads an allowlisted repository with a GitHub token, kept out of the checkout", async ({
    makeOrganization,
    makeUser,
  }) => {
    const organizationId = (await makeOrganization()).id;
    const token = await createRuntimeCredentialDefinition({
      organizationId,
      userId: (await makeUser()).id,
      definition: {
        description: "",
        icon: null,
        key: "nocturne-token",
        name: "Nocturne token",
        kind: "secret",
        allowPersonal: false,
        allowOrganization: true,
      },
    });
    await RuntimeCredentialConnectionModel.upsert({
      organizationId,
      userId: null,
      credentialId: "nocturne-token",
      scope: "organization",
      value: "ghp_token-secret",
    });
    const source = await sourceRepo(2);

    // MSW fails the test on any request to the GitHub API: a token needs no App call.
    const result = await materializeRepoCheckout(
      {
        organizationId,
        repo: WIDGETS,
        settings: { githubAppConfigId: token.id, repoAllowlist: [WIDGETS] },
      },
      { cacheDir, remoteUrlOf: localRemote(source) },
    );

    if (result.kind !== "checkout") throw new Error(result.reason);
    const gitConfig = await readFile(
      join(result.repoRoot, ".git", "config"),
      "utf8",
    );
    expect(gitConfig).not.toContain("ghp_token-secret");
  });

  test("abstains from an Enterprise repository the App does not cover", async ({
    makeOrganization,
  }) => {
    const organizationId = (await makeOrganization()).id;
    const { app, installationId } = await makeGithubApp(
      organizationId,
      "https://ghe.corp.example/api/v3",
    );
    server.use(
      http.post(
        `https://ghe.corp.example/api/v3/app/installations/${installationId}/access_tokens`,
        () =>
          HttpResponse.json({
            token: "ghs_installation-wide",
            expires_at: new Date(Date.now() + 3_600_000).toISOString(),
          }),
      ),
      http.get(
        "https://ghe.corp.example/api/v3/repos/acme/widgets",
        () => new HttpResponse(null, { status: 404 }),
      ),
    );
    const repo = "ghe.corp.example/acme/widgets" as CanonicalRepo;

    const result = await materializeRepoCheckout(
      {
        organizationId,
        repo,
        settings: { githubAppConfigId: app, repoAllowlist: [repo] },
      },
      { cacheDir, remoteUrlOf: () => "file:///nonexistent" },
    );

    expect(result).toEqual({ kind: "abstain", reason: "private_no_access" });
  });
});

describe("gitRunner", () => {
  test("a timeout stops git with its transport helper and returns at the deadline", async () => {
    const pidFile = join(scratch, "helper.pid");
    // The helper keeps git's stderr open; killing git alone would not close it.
    const helper = join(scratch, "hang.sh");
    await writeFile(helper, `echo $$ > ${pidFile}\nexec sleep 30\n`);
    const url = `ext::sh ${helper}`;
    const started = Date.now();

    await expect(
      gitRunner({ token: null, url })(["ls-remote", "--", url, "HEAD"], {
        timeoutMs: 1_000,
      }),
    ).rejects.toThrow(/timed out/);

    expect(Date.now() - started).toBeLessThan(5_000);
    const pid = (await readFile(pidFile, "utf8")).trim();
    await expect.poll(() => isRunning(pid), { timeout: 2_000 }).toBe(false);
  });
});

describe("gitRunner, with no temp directory", () => {
  test("fails no one until it runs git, then fails that call, and works once the directory is back", async () => {
    const saved = process.env.TMPDIR;
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    // A module of its own: no git home was made in this process yet.
    vi.resetModules();
    const fresh = await import("./nocturne-repo-checkout");
    try {
      process.env.TMPDIR = join(scratch, "no-such-dir");
      const run = fresh.gitRunner({ token: null, url: "file:///nowhere" });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(unhandled).toEqual([]);

      await expect(
        run(["--version"], { timeoutMs: 10_000 }),
      ).rejects.toMatchObject({
        code: "ENOENT",
      });

      restoreEnv("TMPDIR", saved);
      expect(String(await run(["--version"], { timeoutMs: 10_000 }))).toMatch(
        /^git version/,
      );
    } finally {
      restoreEnv("TMPDIR", saved);
      process.off("unhandledRejection", onUnhandled);
    }
  });
});

describe("BlobBytesTally", () => {
  test("sums a listing's blobs however its records are split between chunks", async () => {
    const source = await sourceRepo(1);
    await mkdir(join(source, "dir"));
    await writeFile(join(source, "dir", "twelve bytes"), "x".repeat(12));
    git(source, "add", "dir");
    git(source, "commit", "--quiet", "-m", "dir");
    const listing = execFileSync("git", ["ls-tree", "-r", "-l", "-z", "HEAD"], {
      cwd: source,
      env: gitFreeEnv(),
    });
    // The counter holds "1": one byte, plus the twelve.
    const total = 13;

    for (let split = 0; split <= listing.length; split++) {
      const tally = new BlobBytesTally();
      tally.push(listing.subarray(0, split));
      expect(tally.push(listing.subarray(split))).toBe(total);
    }
    const byteByByte = new BlobBytesTally();
    for (const byte of listing) byteByByte.push(Buffer.from([byte]));
    expect(byteByByte.bytes).toBe(total);
  });
});

describe("memoizedUntilFailure", () => {
  test("retries after a failure, then keeps the first success", async () => {
    let calls = 0;
    const make = memoizedUntilFailure(async () => {
      calls += 1;
      if (calls === 1) throw new Error("temp disk full");
      return `home-${calls}`;
    });

    await expect(make()).rejects.toThrow("temp disk full");
    expect(await make()).toBe("home-2");
    expect(await make()).toBe("home-2");
    expect(calls).toBe(2);
  });
});

describe("isolatedGitEnv", () => {
  test("keeps the host's CA settings and drops its other git and TLS overrides", async () => {
    const host = {
      GIT_SSL_CAINFO: "/etc/ssl/corp-ca.pem",
      GIT_SSL_CAPATH: "/etc/ssl/corp",
      SSL_CERT_FILE: "/etc/ssl/bundle.pem",
      GIT_SSL_NO_VERIFY: "1",
      GIT_SSL_CERT: "/secret/client.pem",
      GIT_SSL_KEY: "/secret/client.key",
    };
    const saved = Object.fromEntries(
      Object.keys(host).map((key) => [key, process.env[key]]),
    );
    Object.assign(process.env, host);
    let env: NodeJS.ProcessEnv;
    try {
      env = await isolatedGitEnv({});
    } finally {
      for (const [key, value] of Object.entries(saved)) restoreEnv(key, value);
    }

    expect(env).toMatchObject({
      GIT_SSL_CAINFO: host.GIT_SSL_CAINFO,
      GIT_SSL_CAPATH: host.GIT_SSL_CAPATH,
      SSL_CERT_FILE: host.SSL_CERT_FILE,
    });
    expect(env.GIT_SSL_NO_VERIFY).toBeUndefined();
    expect(env.GIT_SSL_CERT).toBeUndefined();
    expect(env.GIT_SSL_KEY).toBeUndefined();
  });
});

// ===== Helpers =====

/** Alive and not a zombie waiting to be reaped. */
function isRunning(pid: string): boolean {
  try {
    const state = execFileSync("ps", ["-o", "stat=", "-p", pid], {
      encoding: "utf8",
    }).trim();
    return state !== "" && !state.startsWith("Z");
  } catch {
    return false;
  }
}

function restoreEnv(key: string, value: string | undefined) {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

function localRemote(source: string) {
  return () => `file://${source}`;
}

function git(cwd: string, ...args: string[]) {
  return execFileSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
    { cwd, env: gitFreeEnv(), encoding: "utf8" },
  );
}

function gitOut(cwd: string, ...args: string[]) {
  return git(cwd, ...args).trim();
}

function gitFreeEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
  );
}

function commit(source: string, counter: string) {
  execFileSync("sh", ["-c", `printf %s "$0" > counter`, counter], {
    cwd: source,
  });
  git(source, "add", "counter");
  git(source, "commit", "--quiet", "-m", `counter ${counter}`);
}

async function sourceRepo(commits: number): Promise<string> {
  const source = join(scratch, `source-${randomUUID()}`);
  execFileSync("git", ["init", "--quiet", "--initial-branch=main", source], {
    env: gitFreeEnv(),
  });
  for (let i = 1; i <= commits; i++) commit(source, String(i));
  return source;
}

/** Commits after the edit, more than the depth keeps. */
const BUSY_COMMITS = 60;
const HISTORY_SINCE = new Date("2026-01-01T00:00:00Z");
/** The evidence is from before the edit of `AGENTS.md`'s second line. */
const EDITED_LINE = {
  evidence_day: "2026-01-08",
  files: [{ path: "AGENTS.md", ranges: [{ start: 2, end: 2 }] }],
};

/**
 * A repository whose `AGENTS.md` had its second line edited on 2026-01-10,
 * then `BUSY_COMMITS` commits to another file; with `bigBlobBytes`, a file
 * of that many random bytes added and removed before the edit.
 */
async function busyRepo(params: {
  bigBlobBytes: number;
}): Promise<{ source: string; edited: string }> {
  const source = join(scratch, `source-${randomUUID()}`);
  execFileSync("git", ["init", "--quiet", "--initial-branch=main", source], {
    env: gitFreeEnv(),
  });
  const commitAt = (date: string, message: string) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@example.com",
        "commit",
        "--quiet",
        "-m",
        message,
      ],
      {
        cwd: source,
        env: {
          ...gitFreeEnv(),
          GIT_AUTHOR_DATE: date,
          GIT_COMMITTER_DATE: date,
        },
      },
    );
  await writeFile(join(source, "AGENTS.md"), "# Agents\nold rule\nkeep\n");
  git(source, "add", "AGENTS.md");
  commitAt("2026-01-02T12:00:00Z", "agents");
  if (params.bigBlobBytes > 0) {
    await writeFile(join(source, "big.bin"), randomBytes(params.bigBlobBytes));
    git(source, "add", "big.bin");
    commitAt("2026-01-03T12:00:00Z", "big");
    git(source, "rm", "--quiet", "big.bin");
    commitAt("2026-01-04T12:00:00Z", "no big");
  }
  await writeFile(join(source, "AGENTS.md"), "# Agents\nnew rule\nkeep\n");
  git(source, "add", "AGENTS.md");
  commitAt("2026-01-10T12:00:00Z", "edit");
  const edited = gitOut(source, "rev-parse", "HEAD");
  for (let i = 1; i <= BUSY_COMMITS; i++) {
    await writeFile(join(source, "counter"), String(i));
    git(source, "add", "counter");
    commitAt(`2026-01-11T12:${String(i).padStart(2, "0")}:00Z`, `c${i}`);
  }
  return { source, edited };
}

function blameOf(checkout: { repoRoot: string; commitSha: string }) {
  return new CheckoutBlame({
    root: checkout.repoRoot,
    commitSha: checkout.commitSha,
    // Blame reads the checkout alone.
    index: nocturneCore.checkoutIndex({ repo: WIDGETS, files: [] }),
  });
}

async function makeGithubApp(
  organizationId: string,
  githubUrl = "https://api.github.com",
): Promise<{ app: string; installationId: string }> {
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  const secret = await secretManager().createSecret(
    { apiToken: privateKey },
    "nocturne-repo-app",
  );
  const installationId = randomUUID();
  const config = await GithubAppConfigModel.create({
    organizationId,
    name: "Nocturne App",
    githubUrl,
    appId: "123",
    installationId,
    secretId: secret.id,
  });
  return { app: config.id, installationId };
}
