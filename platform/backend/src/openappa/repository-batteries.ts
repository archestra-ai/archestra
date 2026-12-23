import type { BatteryPackage } from "@archestra/openappa-rs";
import {
  BATTERY_PACKAGE_MAX_FILES,
  type BatteryPackageFile,
} from "@/types/openappa-batteries";

/**
 * The batteries of the policy repository's `batteries/` folder at one commit,
 * by the content hash their include entries spell.
 */
export type RepositoryBatteries = ReadonlyMap<string, BatteryPackage>;

/** One regular file of the repository, by its path and blob id. */
export type RepositoryTreeFile = { path: string; blob: string };

/** A submodule or a symbolic link of the repository. Neither is ever followed. */
export type RepositoryTreeLink = {
  path: string;
  kind: "submodule" | "symlink";
};

/** What one folder of the repository holds, by paths relative to it. */
export type RepositoryTree = {
  files: RepositoryTreeFile[];
  links: RepositoryTreeLink[];
};

/** The folder, beside the policy file, the batteries are kept in. */
export const REPOSITORY_BATTERIES_FOLDER = "batteries";

/**
 * The battery folders among `files`, whose paths are relative to `batteries/`,
 * each with its files in path order. A folder is a battery's when it holds an
 * `appa.toml` or a package manifest; hidden files and Python's caches are left
 * out, as is a file directly in `batteries/`.
 */
export function batteryFolders(
  files: Iterable<RepositoryTreeFile>,
): Map<string, RepositoryTreeFile[]> {
  const folders = new Map<string, RepositoryTreeFile[]>();
  for (const { path, blob } of files) {
    const segments = path.split("/");
    if (segments.length < 2 || segments.some(isIgnored)) continue;
    const [name, ...rest] = segments as [string, ...string[]];
    folders.set(name, [
      ...(folders.get(name) ?? []),
      { path: rest.join("/"), blob },
    ]);
  }
  return new Map(
    [...folders]
      .filter(([, held]) =>
        held.some(({ path }) => path === POLICY_FILE || path === MANIFEST_FILE),
      )
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([name, held]) => [
        name,
        held.sort((a, b) => (a.path < b.path ? -1 : 1)),
      ]),
  );
}

/** Why the folders cannot be read whole, or none. */
export function batteryFolderErrors(
  folders: ReadonlyMap<string, readonly RepositoryTreeFile[]>,
  links: readonly RepositoryTreeLink[],
): string[] {
  const linked = batteryLinks(folders, links);
  if (linked.length > 0)
    return linked.map(
      ({ path, kind }) =>
        `${REPOSITORY_BATTERIES_FOLDER}/${path} is ${LINK_NAMES[kind]}, and those are not read. Commit the battery's own files there instead.`,
    );
  if (folders.size > MAX_BATTERIES)
    return [
      `${REPOSITORY_BATTERIES_FOLDER}/ holds ${folders.size} batteries; at most ${MAX_BATTERIES} are read`,
    ];
  return [...folders].flatMap(([name, files]) =>
    files.length > BATTERY_PACKAGE_MAX_FILES
      ? [
          `${REPOSITORY_BATTERIES_FOLDER}/${name} holds ${files.length} files; a battery has at most ${BATTERY_PACKAGE_MAX_FILES}`,
        ]
      : [],
  );
}

/**
 * The batteries the folders hold, checked together: each by the checks an
 * uploaded package passes, held to its own servers, and apart from the
 * built-in batteries and each other. Any refused folder leaves none.
 */
export async function inspectBatteryFolders(params: {
  folders: ReadonlyMap<string, BatteryPackageFile[]>;
  /** The identity of a package's bytes, as an include entry spells it. */
  hash: (files: BatteryPackageFile[]) => string;
}): Promise<{ batteries: RepositoryBatteries; errors: string[] }> {
  const folders = [...params.folders].map(([name, files]) => ({ name, files }));
  if (folders.length === 0) return { batteries: new Map(), errors: [] };
  const native = await import("@archestra/openappa-rs");
  const results = await native.inspectOpenappaBatteryFolders(folders);
  const batteries = new Map<string, BatteryPackage>();
  const errors: string[] = [];
  for (const [index, { name, files }] of folders.entries()) {
    const result = results[index];
    if (result?.battery) batteries.set(params.hash(files), result.battery);
    else
      errors.push(
        `${REPOSITORY_BATTERIES_FOLDER}/${name}: ${result?.error ?? "it could not be checked"}`,
      );
  }
  return errors.length > 0
    ? { batteries: new Map(), errors }
    : { batteries, errors };
}

const POLICY_FILE = "appa.toml";
const MANIFEST_FILE = "appa-package.toml";

/** The most batteries one policy repository may hold. */
const MAX_BATTERIES = 64;

const LINK_NAMES: Record<RepositoryTreeLink["kind"], string> = {
  submodule: "a Git submodule",
  symlink: "a symbolic link",
};

/**
 * The links that stand where a battery or one of its files belongs. Left out
 * silently, such a battery would look installed and guard nothing.
 */
function batteryLinks(
  folders: ReadonlyMap<string, readonly RepositoryTreeFile[]>,
  links: readonly RepositoryTreeLink[],
): RepositoryTreeLink[] {
  return links.filter(({ path, kind }) => {
    const segments = path.split("/");
    if (segments.some(isIgnored)) return false;
    const [name, ...rest] = segments as [string, ...string[]];
    // No battery's name has a dot, so such a link is to a file: a README.
    if (rest.length === 0) return kind === "submodule" || !name.includes(".");
    const file = rest.join("/");
    return folders.has(name) || file === POLICY_FILE || file === MANIFEST_FILE;
  });
}

function isIgnored(segment: string): boolean {
  return (
    segment.startsWith(".") ||
    segment === "__pycache__" ||
    segment.endsWith(".pyc")
  );
}
