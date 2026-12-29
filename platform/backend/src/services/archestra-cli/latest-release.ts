import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import config from "@/config";
import logger from "@/logging";
import {
  MANIFEST_FILE,
  readManifestVersion,
  servedProgramService,
} from "@/services/archestra-cli/served-program";

/**
 * Serves the newest `archestra-desktop-v*` release on GitHub in place of the
 * release the image pins, when ARCHESTRA_CLI_FOLLOW_LATEST_RELEASE is on.
 *
 * Staging runs main, but the image carries the release that
 * `platform/desktop/release.lock.json` pins, and the lock moves only after
 * its pull request merges and staging deploys again. Following the release
 * itself lets the programs on staging's computers update minutes after it is
 * published.
 *
 * Every few minutes the follower lists the repository's
 * `archestra-desktop-v*` tags (with an ETag, so an unchanged list costs no
 * rate limit), takes the highest version, reads its release once it is
 * published, and downloads its files into a folder of this process under the
 * temporary directory. Each file must match the SHA-256
 * that the release's SHA256SUMS names, and all six programs must be there,
 * or the release is not served. Only then does the folder replace the
 * pinned one, with a `manifest.json` of its version. A version that is not
 * newer than the pinned one is never served: the program only moves forward.
 *
 * Any failure (GitHub unreachable, a file that does not match) leaves what is
 * served as it was and is tried again at the next check.
 *
 * @internal Exported for tests: each one gets a follower of its own.
 */
export class LatestReleaseFollower {
  private timer: NodeJS.Timeout | null = null;
  private syncing = false;
  private servedVersion: string | null = null;
  private servedDir: string | null = null;
  private tagsEtag: string | null = null;
  private latestTag: string | null = null;
  private workDir: string | null = null;

  start(): void {
    if (!config.archestraCli.followLatestRelease || this.timer) return;
    // A random first delay, so replicas that start together do not ask
    // GitHub together.
    const schedule = (delayMs: number) => {
      this.timer = setTimeout(async () => {
        await this.syncOnce();
        if (this.timer) schedule(jittered(CHECK_INTERVAL_MS));
      }, delayMs);
      this.timer.unref();
    };
    schedule(Math.random() * FIRST_CHECK_MAX_DELAY_MS);
    logger.info(
      { repository: REPOSITORY },
      "archestra program: following the newest desktop release on GitHub",
    );
  }

  stop(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  /** One check: serves a newer release when there is one. Never throws. */
  async syncOnce(): Promise<void> {
    if (this.syncing) return;
    this.syncing = true;
    try {
      const tag = await this.findLatestTag();
      const version = tag ? versionOfTag(tag) : null;
      if (!tag || !version) return;
      const pinned = await readManifestVersion(
        servedProgramService.configuredDir(),
      );
      if (pinned && compareVersions(version, pinned) <= 0) {
        // The image caught up (a deploy with the new lock): serve its files.
        await this.servePinned();
        return;
      }
      if (version === this.servedVersion) return;
      const release = await this.findRelease(tag, version);
      if (!release) return;
      const dir = await this.download(release);
      const previous = this.servedDir;
      servedProgramService.useDownloadDir(dir);
      this.servedDir = dir;
      this.servedVersion = version;
      logger.info(
        { version, pinned },
        "archestra program: serving the newest desktop release",
      );
      // A download that is still reading an old file keeps it: the file is
      // only unlinked.
      if (previous) await rm(previous, { recursive: true, force: true });
    } catch (error) {
      logger.warn(
        { err: error },
        "archestra program: could not follow the newest desktop release",
      );
    } finally {
      this.syncing = false;
    }
  }

  private async servePinned(): Promise<void> {
    if (!this.servedDir) return;
    servedProgramService.useDownloadDir(null);
    await rm(this.servedDir, { recursive: true, force: true });
    this.servedDir = null;
    this.servedVersion = null;
  }

  /** The highest `archestra-desktop-v*` tag, or null when there is none. */
  private async findLatestTag(): Promise<string | null> {
    const headers: Record<string, string> = { ...GITHUB_HEADERS };
    if (this.tagsEtag) headers["If-None-Match"] = this.tagsEtag;
    const response = await fetch(
      `https://api.github.com/repos/${REPOSITORY}/git/matching-refs/tags/${TAG_PREFIX}`,
      { headers, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) },
    );
    if (response.status === 304) return this.latestTag;
    if (!response.ok) {
      throw new Error(`GitHub answered ${response.status} for the tags`);
    }
    const refs = (await response.json()) as { ref: string }[];
    this.latestTag = pickLatestTag(refs.map((ref) => ref.ref));
    this.tagsEtag = response.headers.get("etag");
    return this.latestTag;
  }

  /**
   * The release of the tag, or null while it is not published: a tag comes
   * before its release, and a draft or prerelease is not served.
   */
  private async findRelease(
    tag: string,
    version: string,
  ): Promise<LatestRelease | null> {
    const response = await fetch(
      `https://api.github.com/repos/${REPOSITORY}/releases/tags/${tag}`,
      {
        headers: GITHUB_HEADERS,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      },
    );
    if (response.status === 404) return null;
    if (!response.ok) {
      throw new Error(`GitHub answered ${response.status} for ${tag}`);
    }
    const release = (await response.json()) as GithubRelease;
    if (release.draft || release.prerelease) return null;
    return {
      tag,
      version,
      assets: new Map(
        release.assets.map((asset) => [asset.name, asset.browser_download_url]),
      ),
    };
  }

  /** Downloads and checks the release; returns its folder. */
  private async download(release: LatestRelease): Promise<string> {
    this.workDir ??= await mkdtemp(path.join(os.tmpdir(), "archestra-cli-"));
    const target = path.join(this.workDir, release.version);
    const partial = `${target}.partial`;
    await rm(partial, { recursive: true, force: true });
    await mkdir(partial, { recursive: true });
    try {
      const sums = parseSha256Sums(
        await (await fetchAsset(release.assets, SUMS_FILE)).text(),
      );
      for (const name of PROGRAM_FILES) {
        if (!sums.has(name)) {
          throw new Error(`SHA256SUMS of ${release.tag} has no ${name}`);
        }
      }
      for (const [name, expected] of sums) {
        const actual = await downloadTo(
          await fetchAsset(release.assets, name),
          path.join(partial, name),
        );
        if (actual !== expected) {
          throw new Error(
            `${name} of ${release.tag} has SHA-256 ${actual}, not ${expected}`,
          );
        }
      }
      await writeFile(
        path.join(partial, MANIFEST_FILE),
        `${JSON.stringify({ version: release.version })}\n`,
      );
      await rm(target, { recursive: true, force: true });
      await rename(partial, target);
      return target;
    } catch (error) {
      await rm(partial, { recursive: true, force: true });
      throw error;
    }
  }
}

export const latestReleaseFollower = new LatestReleaseFollower();

/**
 * The tag of the highest desktop version among refs such as
 * `refs/tags/archestra-desktop-v0.5.6`, or null when none is one.
 *
 * @internal Exported for tests.
 */
export function pickLatestTag(refs: string[]): string | null {
  let latest: { tag: string; version: string } | null = null;
  for (const ref of refs) {
    const tag = ref.replace(/^refs\/tags\//, "");
    const version = versionOfTag(tag);
    if (!version) continue;
    if (latest && compareVersions(version, latest.version) <= 0) continue;
    latest = { tag, version };
  }
  return latest?.tag ?? null;
}

/**
 * The files of SHA256SUMS (`<sha256>  <name>` per line) that a deployment
 * serves. A line that names another file is left out; a malformed line fails.
 *
 * @internal Exported for tests.
 */
export function parseSha256Sums(text: string): Map<string, string> {
  const sums = new Map<string, string>();
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    const match = /^([0-9a-f]{64}) [ *]?(\S+)$/.exec(line.trim());
    if (!match) throw new Error(`SHA256SUMS has a line it cannot read`);
    const [, sha256, name] = match;
    if (PROGRAM_FILES.includes(name) || APP_FILES.includes(name)) {
      sums.set(name, sha256);
    }
  }
  return sums;
}

/**
 * -1, 0 or 1, as `a` is older than, the same as or newer than `b`.
 *
 * @internal Exported for tests.
 */
export function compareVersions(a: string, b: string): number {
  const parse = (version: string) =>
    (/^(\d+)\.(\d+)\.(\d+)/.exec(version) ?? []).slice(1, 4).map(Number);
  const [left, right] = [parse(a), parse(b)];
  for (let i = 0; i < 3; i++) {
    const difference = (left[i] ?? 0) - (right[i] ?? 0);
    if (difference !== 0) return Math.sign(difference);
  }
  return 0;
}

// === Internal helpers

const REPOSITORY = "archestra-ai/archestra";
const TAG_PREFIX = "archestra-desktop-v";
const TAG_PATTERN = /^archestra-desktop-v(\d+\.\d+\.\d+)$/;
const SUMS_FILE = "SHA256SUMS";
const PROGRAM_FILES = [
  "archestra-darwin-arm64",
  "archestra-darwin-x86_64",
  "archestra-linux-arm64",
  "archestra-linux-x86_64",
  "archestra-windows-arm64.exe",
  "archestra-windows-x86_64.exe",
];
// white-label-ok: the file names of the `archestra` program's macOS app, which keeps its name in every deployment
const APP_FILES = ["Archestra-darwin-arm64.dmg", "Archestra-darwin-x86_64.dmg"];

// Unauthenticated, GitHub allows 60 requests an hour from one address. An
// unchanged tag list (304) does not count, and the list changes only with a
// new desktop tag, so replicas checking every five minutes stay far under it.
const CHECK_INTERVAL_MS = 5 * 60 * 1000;
const FIRST_CHECK_MAX_DELAY_MS = 30 * 1000;
const REQUEST_TIMEOUT_MS = 30 * 1000;
const DOWNLOAD_TIMEOUT_MS = 5 * 60 * 1000;
const GITHUB_HEADERS = {
  Accept: "application/vnd.github+json",
  "User-Agent": "archestra-platform",
  "X-GitHub-Api-Version": "2022-11-28",
};

interface GithubRelease {
  tag_name: string;
  draft: boolean;
  prerelease: boolean;
  assets: { name: string; browser_download_url: string }[];
}

interface LatestRelease {
  tag: string;
  version: string;
  /** Download URL by file name. */
  assets: Map<string, string>;
}

function versionOfTag(tag: string): string | null {
  return TAG_PATTERN.exec(tag)?.[1] ?? null;
}

function jittered(ms: number): number {
  return ms * (0.75 + Math.random() * 0.5);
}

async function fetchAsset(
  assets: Map<string, string>,
  name: string,
): Promise<Response> {
  const url = assets.get(name);
  if (!url) throw new Error(`the release has no ${name}`);
  const response = await fetch(url, {
    headers: { "User-Agent": GITHUB_HEADERS["User-Agent"] },
    signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
  });
  if (!response.ok || !response.body) {
    throw new Error(`GitHub answered ${response.status} for ${name}`);
  }
  return response;
}

/** Writes the body to `file`; returns its SHA-256 in lower-case hex. */
async function downloadTo(response: Response, file: string): Promise<string> {
  const hash = createHash("sha256");
  await pipeline(
    Readable.fromWeb(response.body as WebReadableStream),
    new Transform({
      transform(chunk, _encoding, callback) {
        hash.update(chunk);
        callback(null, chunk);
      },
    }),
    createWriteStream(file, { mode: 0o644 }),
  );
  return hash.digest("hex");
}
