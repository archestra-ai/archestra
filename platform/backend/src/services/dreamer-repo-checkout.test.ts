import { execFileSync } from "node:child_process";
import { generateKeyPairSync, randomUUID } from "node:crypto";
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
import { GithubAppConfigModel } from "@/models";
import { secretManager } from "@/secrets-manager";
import type { CanonicalRepo } from "@/services/dreamer-canonical-repo";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import { useMswServer } from "@/test/msw";
import {
  materializeRepoCheckout,
  type RepoRemote,
} from "./dreamer-repo-checkout";

const server = useMswServer();
const WIDGETS = "github.com/acme/widgets" as CanonicalRepo;
const NO_ACCESS = { githubAppConfigId: null, repoAllowlist: null };

let scratch: string;
let cacheDir: string;

beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), "dreamer-checkout-test-"));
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

// ===== Helpers =====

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
    "dreamer-repo-app",
  );
  const installationId = randomUUID();
  const config = await GithubAppConfigModel.create({
    organizationId,
    name: "Dreamer App",
    githubUrl,
    appId: "123",
    installationId,
    secretId: secret.id,
  });
  return { app: config.id, installationId };
}
