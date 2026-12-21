import { createHash, generateKeyPairSync } from "node:crypto";
import type {
  NocturneChangeKind,
  NocturneScope,
} from "@archestra/shared/nocturne";
import { vi } from "vitest";
import RuntimeCredentialConnectionModel from "@/models/runtime-credential-connection";
import { createRuntimeCredentialDefinition } from "@/services/agent-runtime/runtime-credentials";
import { landedProposals } from "@/services/nocturne-pipeline/stages/curate/landed";
import { beforeEach, describe, expect, test } from "@/test";
import { nocturneProposalBody } from "@/test/nocturne-proposal-body";
import { useNocturneTestApp } from "@/test/nocturne-route-app";

const REPO = "github.com/archestra-ai/archestra";

describe("POST /api/nocturne/proposals/:id/apply", () => {
  const ctx = useNocturneTestApp();
  let github: FakeGithub;

  beforeEach(() => {
    github = new FakeGithub();
    vi.stubGlobal("fetch", (input: string, init?: RequestInit) =>
      github.handle(String(input), init),
    );
  });

  const apply = (user: { id: string }, id: string) =>
    ctx.app.inject({
      method: "POST",
      url: `/api/nocturne/proposals/${id}/apply`,
      headers: ctx.as(user),
    });

  const getProposal = async (user: { id: string }, id: string) =>
    (
      await ctx.app.inject({
        method: "GET",
        url: `/api/nocturne/proposals/${id}`,
        headers: ctx.as(user),
      })
    ).json();

  let sessionsSent = false;
  beforeEach(() => {
    sessionsSent = false;
  });

  /**
   * A proposal the Curator wrote in a finished run, citing a session of
   * Alice and one of Bob in the archestra repo: the team's by default.
   */
  async function propose(params: {
    changeKind?: NocturneChangeKind;
    scope?: NocturneScope;
    target: string;
    edits: Array<{ old: string; new: string }>;
    newSkill?: {
      name: string;
      references: Array<{ file: string; text: string }>;
    };
    runId?: string;
    intentKey?: string;
  }) {
    if (!sessionsSent) {
      await ctx.publish(ctx.alice, [{ sessionId: "s1" }]);
      await ctx.publish(ctx.bob, [{ sessionId: "b1" }]);
      sessionsSent = true;
    }
    const runId = params.runId ?? (await ctx.makeRun());
    const scope = params.scope ?? "team";
    const cite = (user: { id: string }, pieceKey: string) => ({
      pieceKey,
      userId: user.id,
      canonicalRepo: REPO,
      day: "2026-12-01",
    });
    return ctx.makeProposal({
      runId,
      scope,
      changeKind: params.changeKind ?? "rule",
      target: params.target,
      intentKey: params.intentKey,
      citations:
        scope === "team"
          ? [cite(ctx.alice, "s1"), cite(ctx.bob, "b1")]
          : [cite(ctx.alice, "s1")],
      body: nocturneProposalBody({
        to: { scope, path: params.target, destination: params.target },
        edits: params.edits,
        new_skill: params.newSkill ?? null,
      }),
      insightIds: [],
    });
  }

  /**
   * Save the repository access as `user`: this GitHub App or token, and the
   * repositories it reads and opens pull requests in.
   */
  function chooseCredential(
    user: { id: string },
    credentialId: string,
    repoAllowlist: string[] | null = [REPO],
  ) {
    return ctx.app.inject({
      method: "PUT",
      url: "/api/nocturne/settings/repo-access",
      headers: ctx.as(user),
      payload: { githubAppConfigId: credentialId, repoAllowlist },
    });
  }

  /** An organization GitHub App for the archestra repo, chosen by an admin. */
  async function chooseGithubApp() {
    const definition = await createRuntimeCredentialDefinition({
      organizationId: ctx.organizationId,
      userId: ctx.admin.id,
      definition: {
        description: "",
        icon: null,
        key: "pr-app",
        name: "PR App",
        kind: "github_app",
        allowPersonal: false,
        allowOrganization: true,
        githubUrl: "https://api.github.com",
        appId: "123",
        installationId: "456",
      },
    });
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    await RuntimeCredentialConnectionModel.upsert({
      organizationId: ctx.organizationId,
      userId: null,
      credentialId: "pr-app",
      scope: "organization",
      value: privateKey.export({ type: "pkcs1", format: "pem" }).toString(),
    });
    const unknown = await chooseCredential(ctx.admin, crypto.randomUUID());
    expect(unknown.statusCode).toBe(400);
    // Only who changes the organization's settings chooses it.
    const member = await chooseCredential(ctx.member, definition.id);
    expect(member.statusCode).toBe(403);
    const saved = await chooseCredential(ctx.admin, definition.id);
    expect(saved.statusCode, saved.body).toBe(200);
    expect(saved.json().githubAppConfigId).toBe(definition.id);
  }

  test("a new skill is written where the Curator put it, with its references; a second click opens nothing more", async () => {
    await chooseGithubApp();
    const skill =
      "---\nname: release-notes\ndescription: Use when writing release notes\n---\n\nRead the merged PRs since the last tag.\n";
    const id = await propose({
      changeKind: "new_skill",
      target: ".agents/skills/release-notes/SKILL.md",
      edits: [{ old: "", new: skill }],
      newSkill: {
        name: "release-notes",
        references: [{ file: "tags.md", text: "# Tags\n" }],
      },
    });

    const first = await apply(ctx.member, id);
    expect(first.statusCode, first.body).toBe(200);
    expect(first.json()).toMatchObject({
      sink: "pull_request",
      state: "done",
      url: "https://github.com/archestra-ai/archestra/pull/7",
      error: null,
    });
    expect(github.written).toEqual([
      { path: ".agents/skills/release-notes/SKILL.md", content: skill },
      {
        path: ".agents/skills/release-notes/references/tags.md",
        content: "# Tags\n",
      },
    ]);
    expect(github.pulls).toHaveLength(1);
    expect(github.pulls[0]).toMatchObject({
      head: `nocturne/${id}`,
      base: "main",
      title: "chore: add the release-notes skill",
    });
    expect(github.pulls[0].body).toContain(
      "Seen in 2 of the 5 pieces the run looked at, by 2 people.",
    );
    expect(github.pulls[0].body).not.toContain("Alice");

    const second = await apply(ctx.member, id);
    expect(second.json()).toMatchObject({
      state: "done",
      url: first.json().url,
    });
    expect(github.pulls).toHaveLength(1);

    // Everyone who sees the proposal sees its pull request.
    expect(await getProposal(ctx.carol, id)).toMatchObject({
      sink: "pull_request",
      apply: { state: "done", url: first.json().url },
    });
  });

  test("a rule's edits go into the file the Curator chose; an edit whose text is gone goes at its end", async () => {
    await chooseGithubApp();
    const rule = await propose({
      target: "AGENTS.md",
      edits: [{ old: "", new: "- Ask before pushing.\n" }],
    });
    expect((await apply(ctx.member, rule)).json().state).toBe("done");
    expect(github.written.at(-1)).toEqual({
      path: "AGENTS.md",
      content: "# Agents\n- Ask before pushing.\n",
    });

    const edit = await propose({
      changeKind: "skill_edit",
      target: ".agents/skills/ci-debug/SKILL.md",
      edits: [
        { old: "Read the log.", new: "Read the log, then the runner image." },
        { old: "Gone from the file", new: "Pin the image." },
      ],
    });
    expect((await apply(ctx.member, edit)).json().state).toBe("done");
    expect(github.written.at(-1)).toEqual({
      path: ".agents/skills/ci-debug/SKILL.md",
      content: "# CI\n\nRead the log, then the runner image.\nPin the image.\n",
    });
    expect(github.pulls.at(-1)).toMatchObject({
      title: "chore: update the ci-debug skill",
    });
  });

  test("a setup change edits a file of the repo in a pull request, and never makes one", async () => {
    await chooseGithubApp();
    const setup = await propose({
      changeKind: "setup",
      target: "AGENTS.md",
      edits: [{ old: "# Agents", new: "# Agents\n\nRun `make check` first." }],
    });
    expect((await apply(ctx.member, setup)).json().state).toBe("done");
    expect(github.written.at(-1)).toEqual({
      path: "AGENTS.md",
      content: "# Agents\n\nRun `make check` first.\n",
    });
    expect(github.pulls.at(-1)).toMatchObject({
      title: "chore: update AGENTS.md",
    });

    const missing = await propose({
      changeKind: "setup",
      target: ".gitignore",
      edits: [{ old: "", new: "dist/\n" }],
    });
    expect((await apply(ctx.member, missing)).json()).toMatchObject({
      state: "failed",
      error: expect.stringContaining(".gitignore is not on"),
    });
  });

  test("a personal proposal is applied by no one but the person it comes from", async () => {
    const personal = await propose({
      scope: "personal",
      target: "AGENTS.md",
      edits: [{ old: "", new: "- Mine.\n" }],
    });
    expect((await apply(ctx.alice, personal)).statusCode).toBe(400);
    expect((await apply(ctx.member, personal)).statusCode).toBe(400);
    expect(await getProposal(ctx.alice, personal)).toMatchObject({
      sink: null,
      apply: null,
    });
  });

  test("a proposal labeled bad, or superseded by a newer one, is not applied", async () => {
    await chooseGithubApp();
    const bad = await propose({
      target: "AGENTS.md",
      edits: [{ old: "", new: "- Too generic.\n" }],
    });
    const labeled = await ctx.app.inject({
      method: "PUT",
      url: "/api/nocturne/labels",
      headers: ctx.as(ctx.carol),
      payload: {
        targetType: "proposal",
        targetId: bad,
        label: "bad",
        feedback: "Too generic",
      },
    });
    expect(labeled.statusCode, labeled.body).toBe(200);
    expect(await getProposal(ctx.member, bad)).toMatchObject({ sink: null });
    const labeledBad = await apply(ctx.member, bad);
    expect(labeledBad.statusCode).toBe(400);
    expect(labeledBad.json()).toMatchObject({
      error: { message: "This proposal is labeled bad." },
    });

    const older = await propose({
      target: ".agents/skills/ci-debug/SKILL.md",
      changeKind: "skill_edit",
      intentKey: "same intent",
      edits: [{ old: "Read the log.", new: "Read the log first." }],
    });
    await propose({
      target: ".agents/skills/ci-debug/SKILL.md",
      changeKind: "skill_edit",
      intentKey: "same intent",
      edits: [{ old: "Read the log.", new: "Read the whole log." }],
    });
    expect(await getProposal(ctx.member, older)).toMatchObject({ sink: null });
    const superseded = await apply(ctx.member, older);
    expect(superseded.statusCode).toBe(400);
    expect(superseded.json()).toMatchObject({
      error: { message: "A newer proposal supersedes this one." },
    });
    expect(github.pulls).toHaveLength(0);
  });

  test("a GitHub token opens the pull request, only in a listed repository", async () => {
    const token = await createRuntimeCredentialDefinition({
      organizationId: ctx.organizationId,
      userId: ctx.admin.id,
      definition: {
        description: "",
        icon: null,
        key: "pr-token",
        name: "PR token",
        kind: "secret",
        allowPersonal: false,
        allowOrganization: true,
      },
    });
    await RuntimeCredentialConnectionModel.upsert({
      organizationId: ctx.organizationId,
      userId: null,
      credentialId: "pr-token",
      scope: "organization",
      value: "ghp_org",
    });
    const id = await propose({
      target: "AGENTS.md",
      edits: [{ old: "", new: "- Ask before pushing.\n" }],
    });

    const other = await chooseCredential(ctx.admin, token.id, [
      "github.com/archestra-ai/other",
    ]);
    expect(other.statusCode, other.body).toBe(200);
    expect((await apply(ctx.member, id)).json()).toMatchObject({
      state: "failed",
      error: `Add ${REPO} to the repositories under Repository access in the Nocturne settings, then try again.`,
    });
    expect(github.pulls).toHaveLength(0);

    expect((await chooseCredential(ctx.admin, token.id)).statusCode).toBe(200);
    expect((await apply(ctx.member, id)).json()).toMatchObject({
      state: "done",
      error: null,
    });
    expect(github.pullAuthorizations).toEqual(["Bearer ghp_org"]);
  });

  test("a proposal says when its pull request was closed or merged", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      await chooseGithubApp();
      const id = await propose({
        target: "AGENTS.md",
        edits: [{ old: "", new: "- Ask before pushing.\n" }],
      });
      expect((await apply(ctx.member, id)).json()).toMatchObject({
        state: "done",
        pullRequestState: "open",
      });
      const shownLater = async () => {
        vi.setSystemTime(Date.now() + 60_000);
        return (await getProposal(ctx.member, id)).apply;
      };
      const url = "https://github.com/archestra-ai/archestra/pull/7";

      github.pullState = { state: "closed", merged: false };
      expect(await shownLater()).toMatchObject({ pullRequestState: "closed" });

      // Reopened, then GitHub does not answer: what was known stays.
      github.pullState = { state: "open", merged: false };
      expect(await shownLater()).toMatchObject({ pullRequestState: "open" });
      github.pullState = null;
      expect(await shownLater()).toMatchObject({
        state: "done",
        url,
        pullRequestState: "open",
        error: null,
      });

      github.pullState = { state: "closed", merged: true };
      expect(await shownLater()).toMatchObject({
        state: "done",
        url,
        pullRequestState: "merged",
      });
      const listed = await ctx.app.inject({
        method: "GET",
        url: "/api/nocturne/proposals",
        headers: ctx.as(ctx.member),
      });
      expect(listed.json()).toMatchObject([
        { id, apply: { pullRequestState: "merged" } },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  test("a repo's landed proposals hold a pull request once it merged, checked on GitHub, with when it merged", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      await chooseGithubApp();
      const id = await propose({
        target: "AGENTS.md",
        edits: [{ old: "", new: "- Ask before pushing.\n" }],
      });
      expect((await apply(ctx.member, id)).json()).toMatchObject({
        state: "done",
        pullRequestState: "open",
      });
      const landedLater = () => {
        vi.setSystemTime(Date.now() + 60_000);
        return landedProposals({
          organizationId: ctx.organizationId,
          scope: { repo: REPO, owner: null },
        });
      };

      expect(await landedLater()).toEqual([]);
      github.pullState = { state: "closed", merged: false, merged_at: null };
      expect(await landedLater()).toEqual([]);

      // Reopened and merged since it was last seen closed.
      const mergedAt = "2026-12-10T12:00:00Z";
      github.pullState = { state: "closed", merged: true, merged_at: mergedAt };
      expect(await landedLater()).toMatchObject([
        { wire: { change: "rule", path: "AGENTS.md", merged_at: mergedAt } },
      ]);
      // A merged one is not checked again, and keeps its time.
      github.pullState = null;
      expect(await landedLater()).toMatchObject([
        { wire: { merged_at: mergedAt } },
      ]);
      expect(
        await landedProposals({
          organizationId: ctx.organizationId,
          scope: { repo: "github.com/archestra-ai/other", owner: null },
        }),
      ).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  test("a failure is kept with its reason and tried again on the next click", async () => {
    const id = await propose({
      target: "AGENTS.md",
      edits: [{ old: "", new: "- Ask before pushing.\n" }],
    });

    const failed = await apply(ctx.member, id);
    expect(failed.json()).toMatchObject({
      state: "failed",
      url: null,
      error: expect.stringContaining("No GitHub App or GitHub token is chosen"),
    });

    await chooseGithubApp();
    const retried = await apply(ctx.member, id);
    expect(retried.json()).toMatchObject({ state: "done", error: null });
  });
});

/**
 * GitHub's API for one repo, archestra-ai/archestra, in memory: AGENTS.md
 * and one skill in `.agents/skills` on `main`.
 */
class FakeGithub {
  /** The files each new tree wrote. */
  written: Array<{ path: string; content: string }> = [];
  pulls: Array<{ title: string; body: string; head: string; base: string }> =
    [];
  /** Where every pull request is now; null when GitHub fails to say. */
  pullState: {
    state: string;
    merged: boolean;
    merged_at?: string | null;
  } | null = {
    state: "open",
    merged: false,
  };
  /** The Authorization header each new pull request came with. */
  pullAuthorizations: string[] = [];

  private readonly files: Record<string, string> = {
    "AGENTS.md": "# Agents\n",
    ".agents/skills/ci-debug/SKILL.md": "# CI\n\nRead the log.\n",
  };

  /** A folder's tree sha: the base commit's root is `sha("root")`. */
  private treeSha(folder: string): string {
    return folder === ""
      ? sha("root")
      : createHash("sha1").update(`tree:${folder}`).digest("hex");
  }

  private folderOf(treeSha: string): string | undefined {
    const folders = new Set([""]);
    for (const path of Object.keys(this.files)) {
      const parts = path.split("/").slice(0, -1);
      parts.forEach((_, i) => folders.add(parts.slice(0, i + 1).join("/")));
    }
    return [...folders].find((folder) => this.treeSha(folder) === treeSha);
  }

  /** A folder's direct entries, as a non-recursive git tree lists them. */
  private entriesOf(folder: string) {
    const prefix = folder === "" ? "" : `${folder}/`;
    const entries = new Map<
      string,
      { path: string; mode: string; type: string; sha: string }
    >();
    for (const path of Object.keys(this.files)) {
      if (!path.startsWith(prefix)) continue;
      const [name, ...rest] = path.slice(prefix.length).split("/");
      entries.set(
        name,
        rest.length === 0
          ? {
              path: name,
              mode: "100644",
              type: "blob",
              sha: sha(`blob:${path}`),
            }
          : {
              path: name,
              mode: "040000",
              type: "tree",
              sha: this.treeSha(`${prefix}${name}`),
            },
      );
    }
    return [...entries.values()];
  }

  async handle(url: string, init?: RequestInit): Promise<Response> {
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const { hostname, pathname, searchParams } = new URL(url);
    if (hostname === "raw.githubusercontent.com") {
      const [, , , ref, ...path] = pathname.split("/");
      const file = this.files[decodeURIComponent(path.join("/"))];
      return ref === sha("base") && file !== undefined
        ? new Response(file)
        : json({ message: "Not Found" }, 404);
    }
    const repo = "/repos/archestra-ai/archestra";
    const route = `${method} ${pathname.replace(repo, "")}`;
    if (route === "POST /app/installations/456/access_tokens") {
      return json({
        token: "ghs_test",
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      });
    }
    if (route === "GET ") return json({ default_branch: "main" });
    if (route === "GET /commits/main") return json({ sha: sha("base") });
    if (route === `GET /git/commits/${sha("base")}`) {
      return json({ tree: { sha: sha("root") } });
    }
    const tree = /^GET \/git\/trees\/([0-9a-f]{40})$/.exec(route);
    if (tree) {
      const folder = this.folderOf(tree[1]);
      return folder === undefined
        ? json({ message: "Not Found" }, 404)
        : json({ tree: this.entriesOf(folder), truncated: false });
    }
    const contents = /^HEAD \/contents\/(.+)$/.exec(route);
    if (contents) {
      return this.files[decodeURIComponent(contents[1])] === undefined
        ? json({}, 404)
        : json({});
    }
    if (route === "GET /pulls") {
      const head = searchParams.get("head")?.split(":")[1];
      return json(
        this.pulls.flatMap((pull, index) =>
          pull.head === head
            ? [{ number: index + 7, html_url: pullUrl(index + 7) }]
            : [],
        ),
      );
    }
    if (/^GET \/pulls\/\d+$/.test(route)) {
      return this.pullState
        ? json(this.pullState)
        : json({ message: "Server Error" }, 500);
    }
    if (route === "POST /git/trees") {
      this.written.push(
        ...body.tree.map((item: { path: string; content: string }) => ({
          path: item.path,
          content: item.content,
        })),
      );
      return json({ sha: sha("tree") });
    }
    if (route === "POST /git/commits") return json({ sha: sha("commit") });
    if (route === "POST /git/refs") return json({});
    if (route === "POST /pulls") {
      this.pulls.push(body);
      this.pullAuthorizations.push(
        new Headers(init?.headers).get("authorization") ?? "",
      );
      const number = this.pulls.length + 6;
      return json({ number, html_url: pullUrl(number) });
    }
    return json({ message: `Not Found: ${route}` }, 404);
  }
}

function sha(name: string): string {
  return Buffer.from(name).toString("hex").padEnd(40, "0").slice(0, 40);
}

function pullUrl(number: number): string {
  return `https://github.com/archestra-ai/archestra/pull/${number}`;
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
}
