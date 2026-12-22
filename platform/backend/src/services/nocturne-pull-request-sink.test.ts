import type {
  NocturneChangeKind,
  NocturneProposalBody,
} from "@archestra/shared/nocturne";
import { HttpResponse, http } from "msw";
import { describe, expect, test } from "vitest";
import { GitHostClient } from "@/git-hosts/git-host-client";
import { useMswServer } from "@/test/msw";
import { nocturneProposalBody } from "@/test/nocturne-proposal-body";
import { openPullRequest } from "./nocturne-pull-request-sink";
import { NocturneSinkError, type NocturneSinkProposal } from "./nocturne-sink";

const server = useMswServer();
const client = new GitHostClient(
  {
    provider: "github",
    apiUrl: "https://api.github.com",
    webUrl: "https://github.com",
  },
  "installation-token",
);
const api = "https://api.github.com/repos/acme/app";
const raw = "https://raw.githubusercontent.com/acme/app/base";

type RepoFile = { body: string | Uint8Array<ArrayBuffer>; mode: string };

/** The repo on GitHub at its one commit, `base`. */
const FILES: Record<string, RepoFile> = {
  ".claude/settings.json": { body: '{ "hooks": {} }\n', mode: "100644" },
  ".claude/hooks/check.sh": { body: "#!/bin/sh\nexit 0\n", mode: "100755" },
  "CLAUDE.md": { body: "AGENTS.md", mode: "120000" },
  "notes.txt": { body: new Uint8Array([0x68, 0xff, 0x0a]), mode: "100644" },
  ".agents/skills/ci/references/run.md": { body: "Run.\n", mode: "100644" },
};

/** Paths the tests read that are not on the branch. */
const MISSING = [
  "missing.md",
  ".agents/skills/ci/SKILL.md",
  ".agents/skills/new/SKILL.md",
  ".agents/skills/release/SKILL.md",
  ".agents/skills/release/references/steps.md",
];

/**
 * Serves `FILES` the way the Sink reads them (raw text, existence, one git
 * tree per folder) and records every write: trees, commits, branches and
 * pull requests.
 */
function serveRepo() {
  const treeSha = (folder: string) => `t-${folder.replaceAll("/", "-")}`;
  const trees = new Map<string, unknown[]>();
  const entry = (folder: string, item: Record<string, string>) => {
    const sha = treeSha(folder);
    const tree = trees.get(sha) ?? [];
    if (!tree.some((other) => (other as { path: string }).path === item.path))
      tree.push(item);
    trees.set(sha, tree);
  };
  for (const [path, file] of Object.entries(FILES)) {
    const parts = path.split("/");
    parts.forEach((name, index) => {
      const folder = parts.slice(0, index).join("/");
      const last = index === parts.length - 1;
      entry(
        folder,
        last
          ? { path: name, mode: file.mode, type: "blob", sha: `b-${path}` }
          : {
              path: name,
              mode: "040000",
              type: "tree",
              sha: treeSha(parts.slice(0, index + 1).join("/")),
            },
      );
    });
  }
  const posted = {
    trees: [] as unknown[],
    commits: [] as unknown[],
    refs: [] as unknown[],
    pulls: [] as Array<{ title: string; body: string }>,
  };
  server.use(
    http.get(`${api}/pulls`, () => HttpResponse.json([])),
    http.get(api, () => HttpResponse.json({ default_branch: "main" })),
    http.get(`${api}/commits/main`, () => HttpResponse.json({ sha: "base" })),
    http.get(`${api}/git/commits/base`, () =>
      HttpResponse.json({ tree: { sha: treeSha("") } }),
    ),
    http.get(`${api}/git/trees/:sha`, ({ params }) =>
      HttpResponse.json({
        tree: trees.get(String(params.sha)),
        truncated: false,
      }),
    ),
    ...Object.entries(FILES).map(([path, file]) =>
      http.get(`${raw}/${path}`, () => new HttpResponse(file.body)),
    ),
    ...MISSING.flatMap((path) => [
      http.get(`${raw}/${path}`, () => new HttpResponse(null, { status: 404 })),
      http.head(
        `${api}/contents/${path}`,
        () => new HttpResponse(null, { status: 404 }),
      ),
    ]),
    http.post(`${api}/git/trees`, async ({ request }) => {
      posted.trees.push(await request.json());
      return HttpResponse.json({ sha: "tree" });
    }),
    http.post(`${api}/git/commits`, async ({ request }) => {
      posted.commits.push(await request.json());
      return HttpResponse.json({ sha: "commit" });
    }),
    http.post(`${api}/git/refs`, async ({ request }) => {
      posted.refs.push(await request.json());
      return HttpResponse.json({});
    }),
    http.post(`${api}/pulls`, async ({ request }) => {
      posted.pulls.push((await request.json()) as never);
      return HttpResponse.json({
        number: 7,
        html_url: "https://github.com/acme/app/pull/7",
      });
    }),
  );
  return posted;
}

describe("openPullRequest", () => {
  test("commits every file of a setup change at once, keeping an executable hook executable", async () => {
    const posted = serveRepo();

    const result = await openPullRequest({
      client,
      repo: "acme/app",
      proposal: setup([
        {
          path: ".claude/hooks/check.sh",
          edits: [{ old: "exit 0", new: "exit 1" }],
        },
      ]),
    });

    expect(result).toEqual({
      state: "done",
      url: "https://github.com/acme/app/pull/7",
      ref: { repo: "acme/app", number: 7, state: "open" },
    });
    expect(posted.trees).toEqual([
      {
        base_tree: "t-",
        tree: [
          {
            path: ".claude/settings.json",
            mode: "100644",
            type: "blob",
            content: '{ "hooks": { "x": 1 } }\n',
          },
          {
            path: ".claude/hooks/check.sh",
            mode: "100755",
            type: "blob",
            content: "#!/bin/sh\nexit 1\n",
          },
        ],
      },
    ]);
    expect(posted.commits).toHaveLength(1);
    expect(posted.pulls.map((pull) => pull.title)).toEqual([
      "chore: update .claude/settings.json and 1 other file",
    ]);
  });

  test("adds an edit whose text is gone at the end of its file, and names the file to move it in", async () => {
    const posted = serveRepo();

    await openPullRequest({
      client,
      repo: "acme/app",
      proposal: setup([
        {
          path: ".claude/hooks/check.sh",
          edits: [{ old: "exit 2", new: "exit 3" }],
        },
      ]),
    });

    const tree = posted.trees[0] as { tree: Array<{ content: string }> };
    expect(tree.tree[1]?.content).toBe("#!/bin/sh\nexit 0\nexit 3\n");
    expect(posted.pulls[0]?.body.split("\n\n")).toContain(
      "**To move by hand.** Edit 1 of `.claude/hooks/check.sh`: the text to replace is no longer in the file, so the new text is added at its end. Move it to where it belongs.",
    );
  });

  test("writes nothing when any file of the change cannot be changed", async () => {
    const refused: NocturneSinkProposal[] = [
      // A link, a file not on the branch, one that is not UTF-8.
      setup([{ path: "CLAUDE.md", edits: [{ old: "", new: "- A rule." }] }]),
      setup([{ path: "missing.md", edits: [{ old: "", new: "- A rule." }] }]),
      setup([{ path: "notes.txt", edits: [{ old: "", new: "more" }] }]),
      // The target again, under another spelling.
      setup([
        {
          path: "./.claude/settings.json",
          edits: [{ old: "", new: "- More.\n" }],
        },
      ]),
      // Another file is edited, never made.
      proposal("new_skill", ".agents/skills/new/SKILL.md", {
        edits: [{ old: "", new: "# New\n" }],
        additional_files: [additional("missing.md", [{ old: "", new: "x" }])],
      }),
      // A new skill's reference file already on the branch.
      proposal("new_skill", ".agents/skills/ci/SKILL.md", {
        edits: [{ old: "", new: "# CI\n" }],
        new_skill: { name: "ci", references: [{ file: "run.md", text: "" }] },
      }),
      // Two reference files at one path.
      proposal("new_skill", ".agents/skills/new/SKILL.md", {
        edits: [{ old: "", new: "# New\n" }],
        new_skill: {
          name: "new",
          references: [
            { file: "a.md", text: "1" },
            { file: " a.md", text: "2" },
          ],
        },
      }),
      proposal("handoff", "AGENTS.md"),
    ];
    for (const refusedProposal of refused) {
      const posted = serveRepo();
      await expect(
        openPullRequest({
          client,
          repo: "acme/app",
          proposal: refusedProposal,
        }),
      ).rejects.toThrow(NocturneSinkError);
      expect(posted).toEqual({ trees: [], commits: [], refs: [], pulls: [] });
    }
  });

  test("a new skill takes text out of a file that is there in the same pull request", async () => {
    const posted = serveRepo();

    await openPullRequest({
      client,
      repo: "acme/app",
      proposal: proposal("new_skill", ".agents/skills/new/SKILL.md", {
        edits: [{ old: "", new: "# New\n" }],
        additional_files: [
          additional(".claude/hooks/check.sh", [{ old: "exit 0\n", new: "" }]),
        ],
      }),
    });

    const tree = posted.trees[0] as {
      tree: Array<{ path: string; content: string }>;
    };
    expect(tree.tree.map(({ path, content }) => [path, content])).toEqual([
      [".agents/skills/new/SKILL.md", "# New\n"],
      [".claude/hooks/check.sh", "#!/bin/sh\n"],
    ]);
  });

  test("writes a new skill and its reference files as regular files", async () => {
    const posted = serveRepo();

    await openPullRequest({
      client,
      repo: "acme/app",
      proposal: proposal("new_skill", ".agents/skills/release/SKILL.md", {
        edits: [{ old: "", new: "# Release\n" }],
        new_skill: {
          name: "release",
          references: [{ file: "steps.md", text: "Tag it.\n" }],
        },
      }),
    });

    expect(posted.trees).toEqual([
      {
        base_tree: "t-",
        tree: [
          {
            path: ".agents/skills/release/SKILL.md",
            mode: "100644",
            type: "blob",
            content: "# Release\n",
          },
          {
            path: ".agents/skills/release/references/steps.md",
            mode: "100644",
            type: "blob",
            content: "Tag it.\n",
          },
        ],
      },
    ]);
  });
});

function additional(
  path: string,
  edits: Array<{ old: string; new: string }>,
): NocturneProposalBody["additional_files"][number] {
  return {
    path,
    destination: `repo:github.com/acme/app:${path}`,
    edits,
    fit: {
      changed_tokens: 3,
      net_tokens: 0,
      allowed_growth_tokens: 250,
      base_tokens: 6,
    },
  };
}

function setup(
  additionalFiles: Array<{
    path: string;
    edits: Array<{ old: string; new: string }>;
  }>,
): NocturneSinkProposal {
  return proposal("setup", ".claude/settings.json", {
    edits: [{ old: '"hooks": {}', new: '"hooks": { "x": 1 }' }],
    additional_files: additionalFiles.map((file) =>
      additional(file.path, file.edits),
    ),
  });
}

function proposal(
  changeKind: NocturneChangeKind,
  target: string,
  body: Partial<NocturneProposalBody> = {},
): NocturneSinkProposal {
  return {
    id: "p1",
    changeKind,
    scope: "team",
    repo: "github.com/acme/app",
    target,
    supportPieces: 2,
    corpusPieces: 5,
    peopleCount: 2,
    body: nocturneProposalBody(body),
  };
}
