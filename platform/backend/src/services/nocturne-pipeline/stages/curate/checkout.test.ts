import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { nocturneCore } from "../../core";
import { CheckoutBlame, trackedFiles } from "./checkout";

describe("trackedFiles", () => {
  let root: string | undefined;
  afterEach(async () => {
    if (root) await rm(root, { recursive: true, force: true });
  });

  test("sends the text of the manifests and docs the core reads, and of no other file or link", async () => {
    root = await mkdtemp(join(tmpdir(), "nocturne-tracked-"));
    const files: Record<string, string> = {
      "package.json": '{"name":"app"}',
      "web/package.json": '{"name":"web"}',
      "AGENTS.md": "# Agents\n",
      ".agents/skills/deploy/SKILL.md": "# Deploy\n",
      "README.md": "# App\n",
      "src/index.ts": "export {};\n",
    };
    for (const [file, text] of Object.entries(files)) {
      await mkdir(dirname(join(root, file)), { recursive: true });
      await writeFile(join(root, file), text);
    }
    await symlink("AGENTS.md", join(root, "CLAUDE.md"));
    const git = (...args: string[]) =>
      execFileSync(
        "git",
        ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
        { cwd: root, env: { PATH: process.env.PATH, HOME: root } },
      );
    git("init", "--quiet");
    git("add", "-A");
    git("commit", "--quiet", "-m", "fixture");

    const tracked = await trackedFiles(root);

    expect([...tracked].sort((a, b) => a.path.localeCompare(b.path))).toEqual(
      [
        { path: ".agents/skills/deploy/SKILL.md", text: "# Deploy\n" },
        { path: "AGENTS.md", text: "# Agents\n" },
        { path: "CLAUDE.md", link: "AGENTS.md" },
        { path: "README.md" },
        { path: "package.json", text: '{"name":"app"}' },
        { path: "src/index.ts" },
        { path: "web/package.json", text: '{"name":"web"}' },
      ].sort((a, b) => a.path.localeCompare(b.path)),
    );
  });
});

describe("CheckoutBlame", () => {
  let root: string | undefined;
  afterEach(async () => {
    if (root) await rm(root, { recursive: true, force: true });
  });

  /** A checkout of `dir` at its head, as a scope reads it. */
  async function checkoutOf(dir: string) {
    const commitSha = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: dir,
      encoding: "utf8",
    }).trim();
    return new CheckoutBlame({
      root: dir,
      commitSha,
      index: nocturneCore.checkoutIndex({
        repo: "github.com/acme/app",
        files: await trackedFiles(dir),
      }),
    });
  }

  const plan = (evidenceDay: string, line: number) => ({
    evidence_day: evidenceDay,
    files: [{ path: "AGENTS.md", ranges: [{ start: line, end: line }] }],
  });

  test("a line committed after the evidence's day rejects; the same day, a root commit's known date and a shallow boundary go by their dates", async () => {
    root = await mkdtemp(join(tmpdir(), "nocturne-blame-"));
    const source = join(root, "source");
    await mkdir(source);
    const env = { PATH: process.env.PATH, HOME: root };
    const git = (cwd: string, ...args: string[]) =>
      execFileSync(
        "git",
        ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
        { cwd, env, encoding: "utf8" },
      ).trim();
    const commitAt = async (text: string, date: string) => {
      await writeFile(join(source, "AGENTS.md"), text);
      git(source, "add", "-A");
      execFileSync(
        "git",
        ["-c", "user.name=t", "-c", "user.email=t@example.com"].concat([
          "commit",
          "--quiet",
          "-m",
          date,
        ]),
        { cwd: source, env: { ...env, GIT_COMMITTER_DATE: date } },
      );
    };
    git(source, "init", "--quiet");
    await commitAt("# Agents\n\nold rule\nkeep\n", "2026-01-10T12:00:00+00:00");
    // 2026-03-02 in UTC, though still March 1st where it was committed.
    await commitAt("# Agents\n\nnew rule\nkeep\n", "2026-03-01T23:30:00-01:00");
    const edited = git(source, "rev-parse", "HEAD");
    const full = await checkoutOf(source);

    expect(await full.check(plan("2026-03-01", 3))).toEqual({
      code: "touched_lines_edited_after_evidence",
      file: "AGENTS.md",
      commit: edited,
      committed: "2026-03-02",
      evidence: "2026-03-01",
    });
    expect(await full.check(plan("2026-03-02", 3))).toBeNull();
    // The first commit is the history's root, not a boundary: its date is known.
    expect(await full.check(plan("2026-01-09", 4))).toMatchObject({
      code: "touched_lines_edited_after_evidence",
      committed: "2026-01-10",
    });
    // Lines blame cannot read are unknown.
    expect(await full.check(plan("2026-01-01", 40))).toBeNull();
    // More ranges than blame runs at once: the edited one is still found.
    expect(
      await full.check({
        evidence_day: "2026-03-01",
        files: [
          {
            path: "AGENTS.md",
            ranges: [
              ...Array.from({ length: 12 }, (_, i) => ({
                start: 50 + i,
                end: 50 + i,
              })),
              { start: 3, end: 3 },
            ],
          },
        ],
      }),
    ).toMatchObject({
      code: "touched_lines_edited_after_evidence",
      commit: edited,
    });

    const shallow = join(root, "shallow");
    git(root, "clone", "--quiet", "--depth", "1", `file://${source}`, shallow);
    // Every line blames to the boundary commit, whose date is not the line's.
    expect(
      await (await checkoutOf(shallow)).check(plan("2026-01-01", 3)),
    ).toBeNull();
  });
});
