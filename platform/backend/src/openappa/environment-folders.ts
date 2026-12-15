import { parse as parseToml } from "smol-toml";
import {
  DEFAULT_ENVIRONMENT_KEY,
  environmentKey,
} from "@/openappa/environment-key";
import {
  serverRulesNamespace,
  withServerRulesFolderIncluded,
} from "@/openappa/policy-text";

/**
 * Where an environment's own policy is kept among the policy's files: in a
 * folder of its own under `environments/`, beside the policy. With Git
 * sync, the folder holds `environment.toml`, the manifest that names the
 * environment by its id, `appa.toml`, the environment's level, and
 * `mcp/<server>.toml`, the files of its servers, which the level includes
 * relative to its own folder. A folder is found by its manifest, never by
 * its name: an environment renamed in Archestra keeps its folder until a
 * pull request renames the folder too.
 *
 * The built-in environment has no folder and no manifest: its policy is the
 * policy itself, so its files are the policy's own folder, whatever the
 * environment is named.
 */

/** The folder the environments' folders are in, beside the policy. */
export const ENVIRONMENTS_FOLDER = "environments";

/** The manifest of an environment's folder. */
export const ENVIRONMENT_MANIFEST_FILE = "environment.toml";

/** The environment's level, in its folder. */
export const ENVIRONMENT_POLICY_FILE = "appa.toml";

/** The folder, in an environment's folder, that holds its validations. */
export const ENVIRONMENT_VALIDATIONS_FOLDER = "traces";

/**
 * The branch of the pull request that keeps the environments' folders in
 * line with the environments in Archestra: one folder for each, its manifest
 * naming it as it is now, and a deleted one's marked deleted. It changes no
 * rule, so it merges once its checks pass, whatever auto-merge says.
 */
export const ENVIRONMENTS_BRANCH = "archestra/openappa-environments";

/**
 * The branch of the pull request that moves the organization's MCP server
 * files into the environments' folders. It changes which file rules a call
 * and nothing a call is ruled by. With auto-merge on, the App merges it once
 * its checks pass, as it merges the other pull requests it opens; with it
 * off, people review and merge it.
 */
export const ENVIRONMENTS_MOVE_BRANCH = "archestra/openappa-environments-move";

/** The path of an environment's own policy, from the policy's folder. */
export function environmentPolicyPath(name: string): string {
  return `${ENVIRONMENTS_FOLDER}/${environmentFolderName(name)}/${ENVIRONMENT_POLICY_FILE}`;
}

/** One folder under `environments/`, as a commit holds it. */
export type EnvironmentFolderListing = {
  /** Its path from the policy's folder: `environments/<name>`. */
  folder: string;
  /** Its manifest's text; null when it has none. */
  manifest: string | null;
  /** Its level's text; null when it has none, which reads as an empty level. */
  policy: string | null;
};

/**
 * The folder each environment's level is read from at one commit, by
 * environment key. `errors` says why the commit cannot be read so: a
 * manifest that cannot be read, two folders for one environment, or a
 * folder with no manifest. Git keeps no empty folder, so every folder listed
 * holds files, and files in a folder without a manifest are no
 * environment's: most often an environment's folder was renamed while a pull
 * request still wrote into its old one. `skipped` names each folder left
 * out, and why: one for an environment marked deleted, for an environment
 * this organization does not have, or for another organization.
 */
export function resolveEnvironmentFolders(params: {
  listings: readonly EnvironmentFolderListing[];
  organizationId: string;
  /**
   * The keys of the organization's environments that have a folder now,
   * which the built-in one never has; every key a manifest names counts
   * as one when not given.
   */
  live?: ReadonlySet<string>;
  /**
   * The manifest a folder without one held before, by folder, where the
   * caller could find it: the environment it names tells where that
   * environment's folder is now.
   */
  formerManifests?: ReadonlyMap<string, string>;
}): {
  folders: Map<string, EnvironmentFolderListing>;
  errors: string[];
  skipped: string[];
} {
  const errors: string[] = [];
  const skipped: string[] = [];
  // Every folder a manifest names an environment in, also one left out:
  // one environment has one folder.
  const claimed = new Map<
    string,
    Array<{ listing: EnvironmentFolderListing; applies: boolean }>
  >();
  const orphans: string[] = [];
  for (const listing of params.listings) {
    const { folder } = listing;
    if (listing.manifest === null) {
      orphans.push(folder);
      continue;
    }
    const manifest = parseEnvironmentManifest(listing.manifest);
    if ("errors" in manifest) {
      for (const error of manifest.errors)
        errors.push(`${folder}/${ENVIRONMENT_MANIFEST_FILE}: ${error}.`);
      continue;
    }
    const reason = manifest.deleted
      ? "the environment is marked deleted"
      : manifest.organization !== null &&
          manifest.organization !== params.organizationId
        ? "the folder is for another organization"
        : params.live && !params.live.has(manifest.key)
          ? `no environment here has the id ${JSON.stringify(manifest.key)}`
          : null;
    if (reason !== null)
      skipped.push(`${folder}: ${reason}, so its policy is not read.`);
    claimed.set(manifest.key, [
      ...(claimed.get(manifest.key) ?? []),
      { listing, applies: reason === null },
    ]);
  }
  for (const folder of orphans) {
    const former = params.formerManifests?.get(folder);
    const parsed = former ? parseEnvironmentManifest(former) : null;
    const now =
      parsed && !("errors" in parsed) ? claimed.get(parsed.key) : undefined;
    const renamedTo =
      now?.length === 1 && now[0]?.listing.folder !== folder
        ? now[0]?.listing.folder
        : undefined;
    errors.push(
      renamedTo
        ? `${folder} holds files but no ${ENVIRONMENT_MANIFEST_FILE}: the environment's folder was renamed to ${renamedTo}. Move these files into ${renamedTo}.`
        : `${folder} holds files but no ${ENVIRONMENT_MANIFEST_FILE}, so they are no environment's. If the environment's folder was renamed, move these files into the environment's folder; a new environment's folder starts with an ${ENVIRONMENT_MANIFEST_FILE} that holds schema = ${MANIFEST_SCHEMA} and the environment's id.`,
    );
  }
  const folders = new Map<string, EnvironmentFolderListing>();
  for (const [key, entries] of claimed) {
    if (entries.length > 1) {
      errors.push(
        `${entries
          .map(({ listing }) => listing.folder)
          .sort()
          .join(
            " and ",
          )} are each for the environment ${JSON.stringify(key)}: keep one folder for it.`,
      );
      continue;
    }
    const [entry] = entries;
    if (entry?.applies) folders.set(key, entry.listing);
  }
  return { folders, errors, skipped };
}

/**
 * The manifest Archestra writes in an environment's folder, the same bytes
 * for the same environment every time: its id, its name now, the
 * organization, and for an environment deleted in Archestra when and by
 * whom. A pull request that changes a manifest is checked against these
 * bytes.
 */
export function environmentManifestText(params: {
  /** The environment's key: its id. */
  key: string;
  name: string;
  organizationId: string;
  deleted?: { at: string; by: string };
}): string {
  const lines = [
    "# Archestra writes this file. It names the environment this folder is",
    "# for by its id, which stays the same when the environment is renamed.",
    `schema = ${MANIFEST_SCHEMA}`,
    `id = ${tomlString(environmentKey(params.key))}`,
    `name = ${tomlString(params.name)}`,
    `organization = ${tomlString(params.organizationId)}`,
  ];
  if (params.deleted)
    lines.push(
      "",
      "# Deleted in Archestra: the policy in this folder is not read.",
      "[deleted]",
      `at = ${tomlDateTime(params.deleted.at)}`,
      `by = ${tomlString(params.deleted.by)}`,
    );
  return `${lines.join("\n")}\n`;
}

/**
 * Whether a manifest is one Archestra writes for this organization: the
 * text of a live environment as it is named now, or of an environment gone
 * from Archestra marked deleted. Anything else in a manifest was written by
 * hand, or for an environment as it was before.
 */
export function isArchestraManifest(params: {
  text: string;
  organizationId: string;
  /** The organization's environments now, by key, with their names. */
  live: ReadonlyMap<string, string>;
}): boolean {
  const manifest = parseEnvironmentManifest(params.text);
  if ("errors" in manifest) return false;
  const { key } = manifest;
  const name = params.live.get(key);
  if (name !== undefined)
    return (
      manifest.deleted === null &&
      params.text ===
        environmentManifestText({
          key,
          name,
          organizationId: params.organizationId,
        })
    );
  return (
    manifest.deleted !== null &&
    params.text ===
      environmentManifestText({
        key,
        name: manifest.name ?? "",
        organizationId: params.organizationId,
        deleted: manifest.deleted,
      })
  );
}

/**
 * The level a new environment folder starts with: the environment's level
 * as stored, including the servers' files of its own folder, so a server's
 * first file there applies with no change to it. A level whose include list
 * cannot take the entry starts as stored, and the first server file's
 * change adds it.
 */
export async function environmentLevelScaffold(params: {
  /** The environment's level as stored; empty for one it has none of. */
  level: string;
  /** The source's self-service folder, which each environment's has its own of. */
  servers: string;
}): Promise<string> {
  try {
    return await withServerRulesFolderIncluded(params.level, params.servers);
  } catch {
    return params.level;
  }
}

/**
 * What each folder's manifest says, by folder: the environment's key, the
 * name and organization it states, and the deletion it records. A folder
 * whose manifest is missing or cannot be read is left out.
 */
export function environmentManifests(
  listings: readonly EnvironmentFolderListing[],
): Map<string, EnvironmentManifest> {
  const read = new Map<string, EnvironmentManifest>();
  for (const listing of listings) {
    if (listing.manifest === null) continue;
    const manifest = parseEnvironmentManifest(listing.manifest);
    if (!("errors" in manifest)) read.set(listing.folder, manifest);
  }
  return read;
}

/**
 * Where each environment's folder belongs, by key: the folder its manifest
 * names it in now (`from`, null when it has none; one marked deleted counts),
 * and the folder named after its name (`folder`). A folder already named
 * after the name keeps its name, a `-2`, `-3`... one too; any other moves.
 * A new name takes the first of `<name>`, `<name>-2`, `<name>-3`... that no
 * folder holds and no other environment takes, in key order, so the same
 * repository and names place the same folders.
 */
export function placedEnvironmentFolders(params: {
  listings: readonly EnvironmentFolderListing[];
  organizationId: string;
  /** Each environment to place; the built-in one has no folder to place. */
  wanted: ReadonlyArray<{ key: string; name: string }>;
}): Map<string, { folder: string; from: string | null }> {
  const manifests = environmentManifests(params.listings);
  // An environment's folder now: the first, by name, whose manifest names
  // it for this organization.
  const current = new Map<string, string>();
  for (const [folder, manifest] of [...manifests].sort(([a], [b]) =>
    a.localeCompare(b),
  ))
    if (
      (manifest.organization === null ||
        manifest.organization === params.organizationId) &&
      !current.has(manifest.key)
    )
      current.set(manifest.key, folder);
  const taken = new Set(params.listings.map((listing) => listing.folder));
  const wanted = [...params.wanted]
    .map(({ key, name }) => ({ key: environmentKey(key), name }))
    .sort((a, b) => a.key.localeCompare(b.key));
  const placed = new Map<string, { folder: string; from: string | null }>();
  // Folders already named for their environment stay first, so a new or
  // renamed one never takes the name of one that stays.
  for (const { key, name } of wanted) {
    const from = current.get(key) ?? null;
    if (from && namedFor(from, name)) placed.set(key, { folder: from, from });
  }
  for (const { key, name } of wanted) {
    if (placed.has(key)) continue;
    const base = `${ENVIRONMENTS_FOLDER}/${environmentFolderName(name)}`;
    let folder = base;
    for (let suffix = 2; taken.has(folder); suffix++)
      folder = `${base}-${suffix}`;
    taken.add(folder);
    placed.set(key, { folder, from: current.get(key) ?? null });
  }
  return placed;
}

/** Where a policy-relative path sits in an environment's folder. */
export type EnvironmentPath = {
  /** The folder, `environments/<name>`. */
  folder: string;
  /**
   * `manifest`: its `environment.toml`. `level`: its `appa.toml`. `server`:
   * one of its servers' files, `<servers>/<namespace>.toml`. `validation`:
   * one of its validations, `traces/<name>.appa`. `other`: any other file in
   * it.
   */
  file: "manifest" | "level" | "server" | "validation" | "other";
  /** A server file's namespace: the tool prefix it is named for. */
  namespace?: string;
};

/**
 * Where a path from the policy's folder sits among the environments'
 * folders; null for a path outside them. `servers` is the source's
 * self-service folder, which each environment's folder has its own of.
 */
export function environmentPathOf(
  path: string,
  servers: string,
): EnvironmentPath | null {
  const [top, name, ...rest] = path.split("/");
  if (top !== ENVIRONMENTS_FOLDER || !name || rest.length === 0) return null;
  const folder = `${ENVIRONMENTS_FOLDER}/${name}`;
  const inFolder = rest.join("/");
  if (inFolder === ENVIRONMENT_MANIFEST_FILE)
    return { folder, file: "manifest" };
  if (inFolder === ENVIRONMENT_POLICY_FILE) return { folder, file: "level" };
  if (
    rest.length === 2 &&
    rest[0] === ENVIRONMENT_VALIDATIONS_FOLDER &&
    inFolder.endsWith(".appa")
  )
    return { folder, file: "validation" };
  const namespace = serverRulesNamespace(servers, inFolder);
  return namespace !== null
    ? { folder, file: "server", namespace }
    : { folder, file: "other" };
}

// ===

/** An environment's manifest, as its folder's `environment.toml` states it. */
type EnvironmentManifest = {
  /** The environment's key: its id lower-cased. */
  key: string;
  /** The name it states; null when it states none. */
  name: string | null;
  /** The organization the folder is for; null when the manifest names none. */
  organization: string | null;
  /** When and by whom it was deleted in Archestra; null for a live one. */
  deleted: { at: string; by: string } | null;
};

/**
 * An environment's manifest, or why it cannot be read. It holds `schema = 1`
 * and the environment's `id`, and
 * may hold the environment's `name` when the folder was written, its
 * `organization`, and a `[deleted]` table, with `at` and `by`, for an
 * environment deleted in Archestra. Other keys are left for what later
 * versions keep there. The id `default` is refused: the built-in
 * environment's files are the policy's own folder.
 */
function parseEnvironmentManifest(
  text: string,
): EnvironmentManifest | { errors: string[] } {
  let document: Record<string, unknown>;
  try {
    document = parseToml(text) as Record<string, unknown>;
  } catch (error) {
    const reason = error instanceof Error ? error.message.split("\n")[0] : "";
    return { errors: [`not valid TOML${reason ? `: ${reason}` : ""}`] };
  }
  const errors: string[] = [];
  if (document.schema === undefined)
    errors.push(`start the file with schema = ${MANIFEST_SCHEMA}`);
  else if (document.schema !== MANIFEST_SCHEMA)
    errors.push(
      `schema = ${JSON.stringify(document.schema)} is not one this version of Archestra reads: write schema = ${MANIFEST_SCHEMA}`,
    );
  const { id, name, organization, deleted } = document;
  if (typeof id !== "string" || id.trim() === "")
    errors.push("set id to the environment's id");
  else if (environmentKey(id) === DEFAULT_ENVIRONMENT_KEY)
    errors.push(
      `id = ${JSON.stringify(id)} names the built-in environment, which has no folder under ${ENVIRONMENTS_FOLDER}/: its files are the policy's own folder. Move this folder's files there, or set id to another environment's id`,
    );
  if (name !== undefined && typeof name !== "string")
    errors.push("write name as text");
  if (organization !== undefined && typeof organization !== "string")
    errors.push("write organization as text");
  if (
    deleted !== undefined &&
    (typeof deleted !== "object" ||
      deleted === null ||
      Array.isArray(deleted) ||
      deleted instanceof Date)
  )
    errors.push("write [deleted] as a table, with at and by");
  if (errors.length > 0) return { errors };
  return {
    key: environmentKey(id as string),
    name: (name as string | undefined) ?? null,
    organization: (organization as string | undefined) ?? null,
    deleted:
      deleted === undefined
        ? null
        : deletionOf(deleted as Record<string, unknown>),
  };
}

/** A `[deleted]` table's time and author, as text; either may be missing. */
function deletionOf(table: Record<string, unknown>): {
  at: string;
  by: string;
} {
  const { at, by } = table;
  return {
    at:
      at instanceof Date ? at.toISOString() : typeof at === "string" ? at : "",
    by: typeof by === "string" ? by : "",
  };
}

/** The manifest schema this version reads. */
const MANIFEST_SCHEMA = 1;

/**
 * The name of an environment's folder: the environment's name in lower-case
 * letters, digits and hyphens. A name that holds none of them gives
 * `environment`.
 */
function environmentFolderName(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "environment";
}

/** Whether a folder is named for this name: `<name>`, or `<name>-<n>` past 1. */
function namedFor(folder: string, name: string): boolean {
  const base = `${ENVIRONMENTS_FOLDER}/${environmentFolderName(name)}`;
  if (folder === base) return true;
  const suffix = folder.startsWith(`${base}-`)
    ? folder.slice(base.length + 1)
    : "";
  return /^[1-9][0-9]*$/.test(suffix) && Number(suffix) >= 2;
}

/** A TOML basic string: JSON's escapes are TOML's. */
function tomlString(value: string): string {
  return JSON.stringify(value);
}

/** A TOML offset date-time, to the second, in UTC. */
function tomlDateTime(at: string): string {
  const time = new Date(at);
  return Number.isNaN(time.getTime())
    ? tomlString(at)
    : time.toISOString().replace(/\.\d{3}Z$/, "Z");
}
