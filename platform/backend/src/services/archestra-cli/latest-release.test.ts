import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import config from "@/config";
import {
  compareVersions,
  LatestReleaseFollower,
  parseSha256Sums,
  pickLatestTag,
} from "./latest-release";
import { servedProgramService } from "./served-program";

const API = "https://api.github.com/repos/archestra-ai/archestra";
const PROGRAMS = [
  "archestra-darwin-arm64",
  "archestra-darwin-x86_64",
  "archestra-linux-arm64",
  "archestra-linux-x86_64",
  "archestra-windows-arm64.exe",
  "archestra-windows-x86_64.exe",
];

describe("following the newest desktop release", () => {
  let pinnedDir: string;
  let github: FakeGithub;
  let latestReleaseFollower: LatestReleaseFollower;

  beforeEach(async () => {
    pinnedDir = await mkdtemp(path.join(tmpdir(), "archestra-cli-pinned-"));
    config.archestraCli.downloadDir = pinnedDir;
    await writeFile(path.join(pinnedDir, "archestra-darwin-arm64"), "0.5.5");
    await writeFile(
      path.join(pinnedDir, "manifest.json"),
      JSON.stringify({ version: "0.5.5" }),
    );
    github = new FakeGithub();
    latestReleaseFollower = new LatestReleaseFollower();
    vi.stubGlobal("fetch", github.fetch);
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    servedProgramService.useDownloadDir(null);
    await rm(pinnedDir, { recursive: true, force: true });
  });

  test("serves a published release that is newer than the pinned one", async () => {
    github.publish("0.5.6");

    await latestReleaseFollower.syncOnce();

    expect(await servedProgramService.getServedProgram("Darwin-arm64")).toEqual(
      { version: "0.5.6", sha256: sha256Of("0.5.6 archestra-darwin-arm64") },
    );
    expect(
      (await servedProgramService.findAppFile("darwin-arm64"))?.size,
    ).toBeGreaterThan(0);
  });

  test("keeps the pinned release when a file does not match SHA256SUMS", async () => {
    github.publish("0.5.6", { corrupt: "archestra-linux-x86_64" });

    await latestReleaseFollower.syncOnce();

    expect(await servedProgramService.getVersion()).toBe("0.5.5");
  });

  test("keeps the pinned release while the tag has no published release", async () => {
    github.tags = ["archestra-desktop-v0.5.6"];

    await latestReleaseFollower.syncOnce();

    expect(await servedProgramService.getVersion()).toBe("0.5.5");
  });

  test("never serves a release older than the pinned one", async () => {
    github.publish("0.5.4");

    await latestReleaseFollower.syncOnce();

    expect(await servedProgramService.getVersion()).toBe("0.5.5");
    expect(github.downloads).toBe(0);
  });

  test("goes back to the pinned files once the image pins the same release", async () => {
    github.publish("0.5.6");
    await latestReleaseFollower.syncOnce();
    expect(await servedProgramService.getVersion()).toBe("0.5.6");

    await writeFile(
      path.join(pinnedDir, "manifest.json"),
      JSON.stringify({ version: "0.5.6" }),
    );
    await latestReleaseFollower.syncOnce();

    expect((await servedProgramService.findFile("darwin-arm64"))?.path).toBe(
      path.join(pinnedDir, "archestra-darwin-arm64"),
    );
  });

  test("asks for the tags with the ETag it got, and downloads a release once", async () => {
    github.publish("0.5.6");

    await latestReleaseFollower.syncOnce();
    const downloads = github.downloads;
    await latestReleaseFollower.syncOnce();

    expect(github.lastTagsEtag).toBe('"tags-1"');
    expect(github.downloads).toBe(downloads);
  });
});

describe("pickLatestTag", () => {
  test("takes the highest desktop version, not the newest-looking string", () => {
    expect(
      pickLatestTag([
        "refs/tags/archestra-desktop-v0.5.10",
        "refs/tags/archestra-desktop-v0.5.9",
        "refs/tags/archestra-desktop-v0.6.0-rc.1",
        "refs/tags/archestra-desktop-vlatest",
      ]),
    ).toBe("archestra-desktop-v0.5.10");
    expect(pickLatestTag([])).toBeNull();
  });
});

describe("parseSha256Sums", () => {
  test("keeps the served files and fails on a line it cannot read", () => {
    const sha = "a".repeat(64);
    expect(
      parseSha256Sums(
        `${sha}  archestra-darwin-arm64\n${sha}  notes.txt\n${sha} *Archestra-darwin-arm64.dmg\n`,
      ),
    ).toEqual(
      new Map([
        ["archestra-darwin-arm64", sha],
        ["Archestra-darwin-arm64.dmg", sha],
      ]),
    );
    expect(() => parseSha256Sums("not a checksum")).toThrow();
  });
});

describe("compareVersions", () => {
  test("compares numerically", () => {
    expect(compareVersions("0.5.10", "0.5.9")).toBe(1);
    expect(compareVersions("0.5.6", "0.5.6")).toBe(0);
    expect(compareVersions("0.4.99", "0.5.0")).toBe(-1);
  });
});

// === Helpers

function sha256Of(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

/** GitHub's API and release downloads, as far as the follower uses them. */
class FakeGithub {
  tags: string[] = [];
  releases = new Map<string, Record<string, string>>();
  downloads = 0;
  lastTagsEtag: string | null = null;

  publish(version: string, options: { corrupt?: string } = {}): void {
    const tag = `archestra-desktop-v${version}`;
    const files: Record<string, string> = {};
    for (const name of [...PROGRAMS, "Archestra-darwin-arm64.dmg"]) {
      files[name] = `${version} ${name}`;
    }
    const sums = Object.entries(files)
      .map(([name, content]) => `${sha256Of(content)}  ${name}`)
      .join("\n");
    if (options.corrupt) files[options.corrupt] = "something else";
    files.SHA256SUMS = `${sums}\n`;
    this.tags.push(tag);
    this.releases.set(tag, files);
  }

  fetch = async (
    input: string | URL,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = String(input);
    if (url === `${API}/git/matching-refs/tags/archestra-desktop-v`) {
      const etag = `"tags-${this.tags.length}"`;
      const asked = new Headers(init?.headers).get("If-None-Match");
      this.lastTagsEtag = asked;
      if (asked === etag) return new Response(null, { status: 304 });
      return Response.json(
        this.tags.map((tag) => ({ ref: `refs/tags/${tag}` })),
        { headers: { etag } },
      );
    }
    const releaseTag = url.match(/\/releases\/tags\/(.+)$/)?.[1];
    if (releaseTag) {
      const files = this.releases.get(releaseTag);
      if (!files) return new Response("Not Found", { status: 404 });
      return Response.json({
        tag_name: releaseTag,
        draft: false,
        prerelease: false,
        assets: Object.keys(files).map((name) => ({
          name,
          browser_download_url: `https://github.com/download/${releaseTag}/${name}`,
        })),
      });
    }
    const [, tag, name] =
      url.match(/^https:\/\/github\.com\/download\/([^/]+)\/(.+)$/) ?? [];
    const content = tag ? this.releases.get(tag)?.[name] : undefined;
    if (content === undefined)
      return new Response("Not Found", { status: 404 });
    this.downloads++;
    return new Response(content);
  };
}
