import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { trackedFiles } from "./dreamer-curator";

describe("trackedFiles", () => {
  let root: string | undefined;
  afterEach(async () => {
    if (root) await rm(root, { recursive: true, force: true });
  });

  test("sends the text of the manifests and docs the core reads, and of no other file or link", async () => {
    root = await mkdtemp(join(tmpdir(), "dreamer-tracked-"));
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
