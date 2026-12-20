// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.

import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { RouteId } from "@archestra/shared";
import type { FastifyReply } from "fastify";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { isRateLimited } from "@/agents/utils";
import { CacheKey, cacheManager } from "@/cache-manager";
import config from "@/config";
import { ApiError, constructResponseSchema } from "@/types";
import {
  MFILES_VAF_ADD_ON_PACKAGE_PATH,
  MFILES_VAF_ADD_ON_SCRIPT_PATH,
} from "../route-paths";

/**
 * Distribution of the Archestra VAF Add On. The connector form shows one
 * static command — `irm '<origin>/api/mfiles-vaf-add-on/script' | iex` —
 * and the script route below serves a bootstrap that runs the installer
 * with the server-resolved package source. Nothing else rides along: the
 * add-on takes no credentials or identities, the installer picks the vault
 * interactively, so the command needs no per-form parameters, no tokens and
 * no one-time links.
 *
 * The bootstrap and the form's download link install the same package,
 * decided server-side by `resolveVafAddOnDistribution`: the package compiled
 * into this platform image, else the newest release that actually carries
 * the package — never a URL that is known to 404.
 */
const mfilesVafAddOnRoutes: FastifyPluginAsyncZod = async (fastify) => {
  fastify.get(
    MFILES_VAF_ADD_ON_SCRIPT_PATH,
    {
      schema: {
        operationId: RouteId.GetMfilesVafAddOnScript,
        description:
          "Serve the M-Files connector's VAF Add On install bootstrap: a tiny PowerShell " +
          "script that fetches the static installer and runs it with the " +
          "server-resolved package source. Identical for every caller — it " +
          "carries no credentials or per-user state.",
        tags: ["Knowledge Bases"],
        // no `response` schema: returns text/plain PowerShell. The global
        // error handler formats 4xx/5xx as JSON, which `irm | iex` refuses
        // to execute, so error bodies are never run.
      },
    },
    async (request, reply) => {
      assertMfilesConnectorEnabled();
      const limited = await isRateLimited(
        `${CacheKey.MfilesVafAddOnPackageRateLimit}-script-${request.ip}`,
        { windowMs: 60_000, maxRequests: 10 },
      );
      if (limited) throw new ApiError(429, "Too many requests");

      const distribution = await resolveVafAddOnDistribution();
      return reply
        .header("Content-Type", "text/plain; charset=utf-8")
        .header("Cache-Control", "no-store")
        .header("X-Content-Type-Options", "nosniff")
        .send(renderVafAddOnBootstrap(distribution.install));
    },
  );

  fastify.get(
    "/api/mfiles-vaf-add-on/distribution",
    {
      schema: {
        operationId: RouteId.GetMfilesVafAddOnDistribution,
        description:
          "Resolve how the M-Files connector's VAF Add On is distributed to this " +
          "installation: a verified direct package download URL (the package " +
          "compiled into this platform image, served by the backend's package " +
          "route, or a release asset), or null when the install script " +
          "compiles from source instead. The connector form probes this for " +
          "its download link.",
        tags: ["Knowledge Bases"],
        response: constructResponseSchema(
          z.object({
            /**
             * Verified package URL — absolute for release assets, relative
             * (this backend's package route) for the package compiled into
             * the platform image. Null when no pre-built package exists for
             * this installation.
             */
            packageDownloadUrl: z.string().nullable(),
          }),
        ),
      },
    },
    async (_request, reply) => {
      assertMfilesConnectorEnabled();
      const distribution = await resolveVafAddOnDistribution();
      return reply.send({ packageDownloadUrl: distribution.downloadUrl });
    },
  );

  fastify.get(
    MFILES_VAF_ADD_ON_PACKAGE_PATH,
    {
      schema: {
        operationId: RouteId.GetMfilesVafAddOnPackage,
        description:
          "Serve the M-Files connector's VAF Add On package compiled into this " +
          "platform image. 404 when the image carries none.",
        tags: ["Knowledge Bases"],
        // no `response` schema: streams the binary `.mfappx`.
      },
    },
    async (request, reply) => {
      assertMfilesConnectorEnabled();
      const limited = await isRateLimited(
        `${CacheKey.MfilesVafAddOnPackageRateLimit}-${request.ip}`,
        { windowMs: 60_000, maxRequests: 10 },
      );
      if (limited) throw new ApiError(429, "Too many requests");

      const packed = await resolvePackedPackage();
      if (packed) {
        // Read per request rather than pinning the bytes in memory: the file
        // is local, ~1MB, and the route is rate-limited. The versioned
        // filename means a file a person keeps says which version it is.
        return sendPackage(reply, packed.filename, await readFile(packed.path));
      }

      throw new ApiError(404, "No add-on package compiled into this image.");
    },
  );
};

export default mfilesVafAddOnRoutes;

// ===================================================================
// Internal helpers
// ===================================================================

/**
 * These routes are public (the install command must be fetchable from the
 * M-Files server without a session), so while the M-Files connector beta
 * flag is off they answer 404 — indistinguishable from the feature not
 * existing.
 */
function assertMfilesConnectorEnabled(): void {
  if (!config.kb.mfilesConnectorEnabled) {
    throw new ApiError(404, "Not found");
  }
}

/** The package download response. */
function sendPackage(
  reply: FastifyReply,
  filename: string,
  bytes: Buffer,
): FastifyReply {
  return reply
    .header("Content-Type", "application/octet-stream")
    .header("Content-Disposition", `attachment; filename="${filename}"`)
    .header("Cache-Control", "no-store")
    .send(bytes);
}

/** Single-quote a value for PowerShell (embedded quotes double). */
function psQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/**
 * The bootstrap the copyable command pipes into `iex`: fetch the static
 * installer from the public frontend origin and run it with the resolved
 * package source. With no source resolved the installer runs on its own
 * defaults — it compiles from source (its vault picker asks for everything
 * else interactively).
 */
function renderVafAddOnBootstrap(source: VafAddOnInstallSource | null): string {
  const origin = config.frontendBaseUrl.replace(/\/+$/, "");
  const lines = [
    "# VAF Add On install (from the M-Files connector form)",
    '$ErrorActionPreference = "Stop"',
    `$installer = Invoke-RestMethod ${psQuote(`${origin}/scripts/install-m-files-vaf-add-on.ps1`)}`,
    "$vafAddOnParams = @{",
  ];
  if (source) {
    const packageUrl = source.packageUrl.startsWith("/")
      ? `${origin}${source.packageUrl}`
      : source.packageUrl;
    lines.push(`    PackageUrl = ${psQuote(packageUrl)}`);
    lines.push(`    Ref = ${psQuote(source.ref)}`);
  }
  lines.push("}", "& ([scriptblock]::Create($installer)) @vafAddOnParams", "");
  return lines.join("\n");
}

const VAF_ADD_ON_ASSET_NAME = "archestra-m-files-vaf-add-on.mfappx";

/**
 * What the install command distributes, beyond the installer's defaults: a
 * pre-built package, with the platform release's tag as the build-from-source
 * fallback ref. A packageUrl starting with `/` is this backend's package route
 * and is made absolute against the public frontend origin at render time.
 */
interface VafAddOnInstallSource {
  packageUrl: string;
  ref: string;
}

interface VafAddOnDistribution {
  /** Installer parameters; null = the installer's own defaults. */
  install: VafAddOnInstallSource | null;
  /**
   * Direct package download: the backend package route; null = no pre-built
   * package exists.
   */
  downloadUrl: string | null;
}

/**
 * Decides what the install command and the form's download link distribute:
 *
 * 1. The package compiled into this platform image (the Dockerfile's
 *    vaf-add-on-builder stage): built from the exact source this platform
 *    ships with and served by the package route, with no GitHub involved.
 * 2. Otherwise (deployments running outside the image, such as dev stacks),
 *    the installer's defaults: it compiles the add-on from source, and the
 *    form offers no download link.
 */
async function resolveVafAddOnDistribution(): Promise<VafAddOnDistribution> {
  const packed = await resolvePackedPackage();
  if (!packed) return { install: null, downloadUrl: null };
  const packageUrl = MFILES_VAF_ADD_ON_PACKAGE_PATH;
  return {
    install: { packageUrl, ref: packed.ref },
    downloadUrl: packageUrl,
  };
}

interface PackedVafAddOnPackage {
  /** Absolute path of the versioned `.mfappx` on disk. */
  path: string;
  /** Its versioned filename — what a downloaded file is called. */
  filename: string;
  /**
   * The installer's build-from-source fallback ref: this platform release's
   * tag, which holds the add-on source the package was built from.
   */
  ref: string;
}

/**
 * The add-on package compiled into this platform image, or null where the
 * configured directory holds no versioned package — deployments running
 * outside the image (dev stacks). The versioned file is required (the
 * stable-named copy alone carries no version to derive the ref from); the
 * image always writes both. Resolved once per directory — image contents
 * don't change under a running backend.
 */
const packedPackageCache = new Map<
  string,
  Promise<PackedVafAddOnPackage | null>
>();
function resolvePackedPackage(): Promise<PackedVafAddOnPackage | null> {
  const dir = config.kb.mfilesVafAddOnPackageDir;
  let resolved = packedPackageCache.get(dir);
  if (!resolved) {
    resolved = readPackedPackage(dir);
    packedPackageCache.set(dir, resolved);
  }
  return resolved;
}

async function readPackedPackage(
  dir: string,
): Promise<PackedVafAddOnPackage | null> {
  try {
    const versioned = (await readdir(dir))
      .filter(isVersionedVafAddOnAssetName)
      // Newest when several are present (never the case in the image);
      // numeric compare so 1.10.0 sorts above 1.9.0.
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
      .pop();
    if (!versioned) return null;
    return {
      path: join(dir, versioned),
      filename: versioned,
      ref: platformSourceRef(),
    };
  } catch {
    return null;
  }
}

/**
 * The git ref of the source this platform was built from: its release tag
 * (`platform-v1.6.0`, `platform-v1.6.0-rc.7`) for a released version, else
 * main (development builds, which have no tag).
 */
function platformSourceRef(): string {
  const version = config.api.version;
  return /^\d+\.\d+\.\d+(-rc\.\d+)?$/.test(version)
    ? `platform-v${version}`
    : "main";
}

/** `archestra-m-files-vaf-add-on-<version>.mfappx`, e.g. `-1.0.0`. */
function isVersionedVafAddOnAssetName(name: string): boolean {
  const [base, extension] = [
    VAF_ADD_ON_ASSET_NAME.replace(/\.mfappx$/, ""),
    ".mfappx",
  ];
  return (
    name.startsWith(`${base}-`) &&
    name.endsWith(extension) &&
    name.length > base.length + 1 + extension.length
  );
}
