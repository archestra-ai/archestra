import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { HttpResponse, http } from "msw";
import type { setupServer } from "msw/node";
import GithubAppConfigModel from "@/models/github-app-config";
import OpenAppaGithubSyncModel from "@/models/openappa-github-sync";
import { OPENAPPA_TEMPLATE } from "@/openappa/template.generated";
import { secretManager } from "@/secrets-manager";

/**
 * A Git sync policy repository on GitHub, as tests serve it through MSW: its
 * commits' files through the contents API, its history, and the pull
 * requests the App opens, checks and merges through the git, pulls and
 * check-runs APIs. One state object holds the branch head and every
 * commit's files, so a test moves the head and reads what a pull request
 * wrote from the same place.
 */

type MswServer = ReturnType<typeof setupServer>;

export const POLICY_REPOSITORY = "example/policies";

export const POLICY_REPOSITORY_API = `https://api.github.com/repos/${POLICY_REPOSITORY}`;

/** The template's files beside the policy, as a fresh copy holds them. */
export const TEMPLATE_FILES: Readonly<Record<string, string>> =
  Object.fromEntries(
    OPENAPPA_TEMPLATE.files
      .filter((file) => file.path !== "appa.toml")
      .map((file) => [file.path, file.content]),
  );

/** The App the pull requests come from, as GitHub names its commits' author. */
export const POLICY_APP_BOT = {
  id: 900,
  login: "acme-guardrails[bot]",
  type: "Bot",
};

export type PolicyRepository = {
  /** The synced branch's head. */
  head: string;
  /** Each commit's files, by path from the repository's root. */
  commits: Record<string, Record<string, string>>;
  /** Each commit's parent, where known: history and merge bases follow it. */
  parents?: Record<string, string>;
};

/**
 * Serve a repository's commits: the branch head, each folder's listing and
 * each file's text at any commit, the commit that last changed a path, and
 * the comparison of two commits. With `template`, every commit also holds
 * the template's current files, so no pull proposes them. A path in `raw` is
 * served as those bytes at every commit that holds it, whatever text the
 * commit holds for it: a file that is not UTF-8 text.
 */
export function servePolicyRepository(
  server: MswServer,
  repo: PolicyRepository,
  options: { template?: boolean; raw?: Record<string, Uint8Array> } = {},
) {
  const contents = `${POLICY_REPOSITORY_API}/contents`;
  const filesAt = (commit: string) => {
    const files = repo.commits[commit];
    if (!files) return undefined;
    return options.template ? { ...TEMPLATE_FILES, ...files } : files;
  };
  server.use(
    http.get(`${POLICY_REPOSITORY_API}/commits/:ref`, () =>
      HttpResponse.json({ sha: repo.head }),
    ),
    // The synced branch as a write reads it before it opens a pull request.
    http.get(`${POLICY_REPOSITORY_API}/branches/:branch`, () =>
      HttpResponse.json({ commit: { sha: repo.head } }),
    ),
    // The commit that last changed a path, up to `sha`, with its parent.
    http.get(`${POLICY_REPOSITORY_API}/commits`, ({ request }) => {
      const url = new URL(request.url);
      const path = url.searchParams.get("path") ?? "";
      let at: string | undefined = url.searchParams.get("sha") ?? repo.head;
      while (at && repo.commits[at]) {
        const parent: string | undefined = repo.parents?.[at];
        const before = parent ? filesAt(parent)?.[path] : undefined;
        if (filesAt(at)?.[path] !== before)
          return HttpResponse.json([
            { sha: at, parents: parent ? [{ sha: parent }] : [] },
          ]);
        at = parent;
      }
      return HttpResponse.json([]);
    }),
    http.get(`${POLICY_REPOSITORY_API}/compare/:range`, ({ params }) => {
      const [from = "", to = ""] = String(params.range).split("...");
      const resolve = (ref: string) =>
        /^[a-f0-9]{40}$/.test(ref) ? ref : repo.head;
      const base = resolve(decodeURIComponent(from));
      const head = resolve(decodeURIComponent(to));
      const baseLine = lineage(repo, base);
      const headLine = lineage(repo, head);
      const mergeBase = headLine.find((commit) => baseLine.includes(commit));
      return HttpResponse.json({
        status:
          base === head
            ? "identical"
            : headLine.includes(base)
              ? "ahead"
              : baseLine.includes(head)
                ? "behind"
                : "diverged",
        ...(mergeBase ? { merge_base_commit: { sha: mergeBase } } : {}),
      });
    }),
    http.get(
      ({ request }) =>
        request.url.startsWith(`${contents}?`) ||
        request.url.startsWith(`${contents}/`),
      ({ request }) => {
        const url = new URL(request.url);
        const files = filesAt(url.searchParams.get("ref") ?? "");
        if (!files) return new HttpResponse(null, { status: 404 });
        const path = decodeURIComponent(
          url.pathname.slice(new URL(contents).pathname.length + 1),
        );
        const text = files[path];
        const bytes = options.raw?.[path];
        if (text !== undefined && bytes !== undefined)
          return new HttpResponse(Buffer.from(bytes));
        if (text !== undefined) return HttpResponse.text(text);
        const prefix = path ? `${path}/` : "";
        const entries = new Map<string, object>();
        for (const [file, content] of Object.entries(files)) {
          if (!file.startsWith(prefix)) continue;
          const rest = file.slice(prefix.length);
          const slash = rest.indexOf("/");
          entries.set(
            slash < 0 ? rest : rest.slice(0, slash),
            slash < 0
              ? {
                  type: "file",
                  name: rest,
                  path: file,
                  sha: createHash("sha1").update(content).digest("hex"),
                  size:
                    options.raw?.[file]?.byteLength ??
                    Buffer.byteLength(content),
                }
              : {
                  type: "dir",
                  name: rest.slice(0, slash),
                  path: `${prefix}${rest.slice(0, slash)}`,
                  sha: "9".repeat(40),
                },
          );
        }
        if (path !== "" && entries.size === 0)
          return new HttpResponse(null, { status: 404 });
        return HttpResponse.json([...entries.values()]);
      },
    ),
  );
}

/** One pull request the fake holds, open or settled. */
export type ServedPull = {
  number: number;
  ref: string;
  head: string;
  title: string;
  body: string;
  state: "open" | "closed";
  merged: boolean;
  mergeSha: string | null;
  /** When it opened. A test moves it back to have the pull request past the moments the App waits for checks to register. */
  openedAt: number;
};

/**
 * Serve the pull requests on a repository `servePolicyRepository` serves:
 * a commit written through the git API is the App's and signed for it, a
 * branch moves or goes, a pull request opens, changes, closes and merges,
 * and the check runs posted on a head are listed back. `open` opens one
 * from a commit of the App's own without the API; `push` adds a commit to a
 * branch, by a person unless told otherwise.
 */
export function servePolicyPullRequests(
  server: MswServer,
  repo: PolicyRepository,
) {
  repo.parents ??= {};
  const parents = repo.parents;
  const trees = new Map<
    string,
    Array<{ path: string; content?: string; sha?: null }>
  >();
  const made = new Map<
    string,
    { message: string; by: "app" | "person"; verified: boolean }
  >();
  const branches = new Map<string, string>();
  const pulls: ServedPull[] = [];
  const runs: Array<{
    head_sha: string;
    conclusion: string;
    output?: { title?: string; summary?: string };
  }> = [];
  const merges: Array<{ number: number; sha: string }> = [];
  let sequence = 0;
  const sha = (tag: string) =>
    createHash("sha1").update(`${tag}:${sequence++}`).digest("hex");
  const commit = (params: {
    parent: string;
    message: string;
    files: Record<string, string | null>;
    by?: "app" | "person";
  }) => {
    const id = sha("commit");
    const files = { ...(repo.commits[params.parent] ?? {}) };
    for (const [path, content] of Object.entries(params.files))
      if (content === null) delete files[path];
      else files[path] = content;
    repo.commits[id] = files;
    parents[id] = params.parent;
    const by = params.by ?? "app";
    made.set(id, { message: params.message, by, verified: by === "app" });
    return id;
  };
  const pullOf = (number: unknown) =>
    pulls.find((pull) => pull.number === Number(number));
  const branchOf = (params: { branch: unknown }) =>
    `archestra/${String(params.branch)}`;
  // The commits a pull request adds to the base branch, oldest first.
  const added = (pull: ServedPull) => {
    const base = lineage(repo, repo.head);
    return lineage(repo, pull.head)
      .filter((commit) => !base.includes(commit))
      .reverse();
  };
  const changedPaths = (pull: ServedPull) => {
    const own = added(pull);
    const from = parents[own[0] ?? ""] ?? pull.head;
    const before = repo.commits[from] ?? {};
    const after = repo.commits[pull.head] ?? {};
    return [...new Set([...Object.keys(before), ...Object.keys(after)])]
      .filter((path) => before[path] !== after[path])
      .sort();
  };
  const opened = (params: { ref: string; head: string; title: string }) => {
    const pull: ServedPull = {
      number: 41 + pulls.length,
      ref: params.ref,
      head: params.head,
      title: params.title,
      body: "",
      state: "open",
      merged: false,
      mergeSha: null,
      openedAt: Date.now(),
    };
    pulls.push(pull);
    branches.set(params.ref, params.head);
    return pull;
  };
  const pullJson = (pull: ServedPull) => ({
    number: pull.number,
    html_url: `https://github.com/${POLICY_REPOSITORY}/pull/${pull.number}`,
    title: pull.title,
    body: pull.body,
    state: pull.state,
    merged: pull.merged,
    merge_commit_sha: pull.mergeSha,
    mergeable_state: "clean",
    draft: false,
    base: { ref: "main" },
    head: { sha: pull.head, ref: pull.ref },
    changed_files: changedPaths(pull).length,
    created_at: new Date(pull.openedAt).toISOString(),
    user: POLICY_APP_BOT,
  });
  server.use(
    http.get(`${POLICY_REPOSITORY_API}/git/commits/:sha`, ({ params }) =>
      HttpResponse.json({
        tree: {
          sha: createHash("sha1").update(`tree:${params.sha}`).digest("hex"),
        },
      }),
    ),
    http.post(`${POLICY_REPOSITORY_API}/git/trees`, async ({ request }) => {
      const body = (await request.json()) as {
        tree: Array<{ path: string; content?: string; sha?: null }>;
      };
      const id = sha("tree");
      trees.set(id, body.tree);
      return HttpResponse.json({ sha: id });
    }),
    http.post(`${POLICY_REPOSITORY_API}/git/commits`, async ({ request }) => {
      const body = (await request.json()) as {
        message: string;
        tree: string;
        parents: string[];
      };
      return HttpResponse.json({
        sha: commit({
          parent: body.parents[0] as string,
          message: body.message,
          files: Object.fromEntries(
            (trees.get(body.tree) ?? []).map((entry) => [
              entry.path,
              entry.sha === null ? null : (entry.content ?? ""),
            ]),
          ),
        }),
      });
    }),
    http.post(`${POLICY_REPOSITORY_API}/git/refs`, async ({ request }) => {
      const body = (await request.json()) as { ref: string; sha: string };
      const branch = body.ref.replace(/^refs\/heads\//, "");
      if (branches.has(branch))
        return HttpResponse.json(
          { message: "Reference already exists" },
          { status: 422 },
        );
      branches.set(branch, body.sha);
      return HttpResponse.json({ ref: body.ref }, { status: 201 });
    }),
    http.patch(
      `${POLICY_REPOSITORY_API}/git/refs/heads/archestra/:branch`,
      async ({ params, request }) => {
        const branch = branchOf({ branch: params.branch });
        const body = (await request.json()) as { sha: string };
        if (!branches.has(branch))
          return HttpResponse.json(
            { message: "Reference does not exist" },
            { status: 422 },
          );
        branches.set(branch, body.sha);
        for (const pull of pulls)
          if (pull.state === "open" && pull.ref === branch)
            pull.head = body.sha;
        return HttpResponse.json({ object: { sha: body.sha } });
      },
    ),
    // A branch that goes closes the pull requests open from it, as on GitHub.
    http.delete(
      `${POLICY_REPOSITORY_API}/git/refs/heads/archestra/:branch`,
      ({ params }) => {
        const branch = branchOf({ branch: params.branch });
        if (!branches.delete(branch))
          return HttpResponse.json(
            { message: "Reference does not exist" },
            { status: 422 },
          );
        for (const pull of pulls)
          if (pull.state === "open" && pull.ref === branch)
            pull.state = "closed";
        return new HttpResponse(null, { status: 204 });
      },
    ),
    http.post(`${POLICY_REPOSITORY_API}/pulls`, async ({ request }) => {
      const body = (await request.json()) as {
        head: string;
        title: string;
        body: string;
      };
      const head = branches.get(body.head);
      if (!head)
        return HttpResponse.json(
          { message: "Validation Failed" },
          { status: 422 },
        );
      const pull = opened({ ref: body.head, head, title: body.title });
      pull.body = body.body;
      return HttpResponse.json(pullJson(pull), { status: 201 });
    }),
    http.get(`${POLICY_REPOSITORY_API}/pulls`, ({ request }) => {
      const head = new URL(request.url).searchParams.get("head");
      return HttpResponse.json(
        pulls
          .filter(
            (pull) =>
              pull.state === "open" && (!head || head.endsWith(`:${pull.ref}`)),
          )
          .map(pullJson),
      );
    }),
    http.get(`${POLICY_REPOSITORY_API}/pulls/:number`, ({ params }) => {
      const pull = pullOf(params.number);
      return pull
        ? HttpResponse.json(pullJson(pull))
        : new HttpResponse(null, { status: 404 });
    }),
    http.patch(
      `${POLICY_REPOSITORY_API}/pulls/:number`,
      async ({ params, request }) => {
        const pull = pullOf(params.number);
        if (!pull) return new HttpResponse(null, { status: 404 });
        const body = (await request.json()) as {
          title?: string;
          body?: string;
          state?: string;
        };
        if (body.title !== undefined) pull.title = body.title;
        if (body.body !== undefined) pull.body = body.body;
        if (body.state === "closed") pull.state = "closed";
        return HttpResponse.json(pullJson(pull));
      },
    ),
    http.get(`${POLICY_REPOSITORY_API}/pulls/:number/files`, ({ params }) => {
      const pull = pullOf(params.number);
      return HttpResponse.json(
        pull ? changedPaths(pull).map((filename) => ({ filename })) : [],
      );
    }),
    http.get(`${POLICY_REPOSITORY_API}/pulls/:number/commits`, ({ params }) => {
      const pull = pullOf(params.number);
      return HttpResponse.json(
        (pull ? added(pull) : []).map((id) => {
          const commit = made.get(id);
          const author =
            commit?.by === "person"
              ? { login: "riley-gh", type: "User" }
              : POLICY_APP_BOT;
          return {
            sha: id,
            parents: [{ sha: parents[id] }],
            commit: {
              message: commit?.message,
              verification: commit?.verified
                ? { verified: true, reason: "valid" }
                : { verified: false, reason: "unsigned" },
            },
            author,
            committer:
              commit?.by === "person"
                ? author
                : { login: "web-flow", type: "User" },
          };
        }),
      );
    }),
    http.post(`${POLICY_REPOSITORY_API}/check-runs`, async ({ request }) => {
      runs.push((await request.json()) as (typeof runs)[number]);
      return HttpResponse.json({ id: runs.length }, { status: 201 });
    }),
    http.get(
      `${POLICY_REPOSITORY_API}/commits/:sha/check-runs`,
      ({ params }) => {
        const listed = runs
          .filter((run) => run.head_sha === params.sha)
          .map((run) => ({
            name: OPENAPPA_POLICY_CHECK,
            status: "completed",
            conclusion: run.conclusion,
            completed_at: new Date().toISOString(),
          }));
        return HttpResponse.json({
          total_count: listed.length,
          check_runs: listed,
        });
      },
    ),
    http.get(POLICY_REPOSITORY_API, () =>
      HttpResponse.json({
        default_branch: "main",
        allow_merge_commit: true,
        allow_squash_merge: true,
        allow_rebase_merge: true,
      }),
    ),
    // A merge lays the pull request's changes on the branch head.
    http.put(
      `${POLICY_REPOSITORY_API}/pulls/:number/merge`,
      async ({ params, request }) => {
        const pull = pullOf(params.number);
        if (!pull || pull.state !== "open")
          return new HttpResponse(null, { status: 405 });
        const body = (await request.json()) as { sha: string };
        merges.push({ number: pull.number, sha: body.sha });
        const after = repo.commits[pull.head] ?? {};
        const merged = commit({
          parent: repo.head,
          message: `Merge pull request #${pull.number}`,
          files: Object.fromEntries(
            changedPaths(pull).map((path) => [path, after[path] ?? null]),
          ),
        });
        repo.head = merged;
        Object.assign(pull, {
          state: "closed",
          merged: true,
          mergeSha: merged,
        });
        return HttpResponse.json({ merged: true, sha: merged });
      },
    ),
  );
  return {
    pulls,
    runs,
    merges,
    branches,
    /** The files a pull request's head holds, from the repository's root. */
    filesOf: (pull: ServedPull | undefined) =>
      repo.commits[pull?.head ?? ""] ?? {},
    /** The paths a pull request changes. */
    changedPaths,
    /** Open a pull request from one commit the App made on the head. */
    open: (params: {
      ref: string;
      title?: string;
      message?: string;
      files: Record<string, string | null>;
    }) =>
      opened({
        ref: params.ref,
        title: params.title ?? "A change",
        head: commit({
          parent: repo.head,
          message: params.message ?? params.title ?? "A change",
          files: params.files,
        }),
      }),
    /** Push one more commit onto a pull request's branch. */
    push: (params: {
      pull: ServedPull;
      files: Record<string, string | null>;
      by?: "app" | "person";
    }) => {
      const id = commit({
        parent: params.pull.head,
        message: "A change pushed by hand",
        files: params.files,
        by: params.by ?? "person",
      });
      params.pull.head = id;
      branches.set(params.pull.ref, id);
      return id;
    },
  };
}

/**
 * A GitHub App source for the repository, which the App can write to: every
 * job token is minted, the App is `acme-guardrails`, and the branch has no
 * rules. Self-service is off unless told otherwise, and so are validations:
 * `validationDirectory` names the folder they are read from, from the
 * repository's root.
 */
export async function connectPolicyApp(
  server: MswServer,
  params: {
    organizationId: string;
    selfService?: boolean;
    path?: string;
    validationDirectory?: string;
  },
) {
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
    repo: POLICY_REPOSITORY,
    ref: "main",
    path: params.path ?? "appa.toml",
    interval: "1h",
    githubAppConfigId: app.id,
    githubPatId: null,
    validationDirectory: params.validationDirectory ?? "",
    selfService: params.selfService ?? false,
  });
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
}

/** A public source read without a credential: the pull alone. */
export async function connectPublicPolicy(organizationId: string) {
  await OpenAppaGithubSyncModel.save(organizationId, {
    repo: POLICY_REPOSITORY,
    ref: "main",
    path: "appa.toml",
    interval: "1h",
    githubAppConfigId: null,
    githubPatId: null,
    validationDirectory: "",
  });
}

/**
 * An environment's manifest written by hand: its id, name and organization,
 * and with `deleted` the table that marks it deleted.
 */
export function manifest(params: {
  id: string;
  name: string;
  organizationId: string;
  deleted?: boolean;
}): string {
  return `schema = 1\nid = "${params.id}"\nname = "${params.name}"\norganization = "${params.organizationId}"\n${
    params.deleted
      ? '\n[deleted]\nat = 2026-12-01T09:00:00Z\nby = "admin@example.com"\n'
      : ""
  }`;
}

// ===

/** The policy check's name for the tests' App, from the default template. */
const OPENAPPA_POLICY_CHECK = "Check OpenAPPA Guardrails";

/** A commit and its ancestors, newest first. */
function lineage(repo: PolicyRepository, commit: string): string[] {
  const line: string[] = [];
  for (
    let at: string | undefined = commit;
    at && !line.includes(at);
    at = repo.parents?.[at]
  )
    line.push(at);
  return line;
}
