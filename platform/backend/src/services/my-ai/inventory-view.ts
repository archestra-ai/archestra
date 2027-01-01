import { createHash } from "node:crypto";
import type {
  MyAiReportedServer,
  MyAiServer,
  MyAiSkill,
  MyAiSkillMarketplace,
  MyAiStoredSkill,
} from "@/types/my-ai";

/**
 * What the My AI page shows of a reported inventory, derived when it is read
 * so the rules can change without a new release of the `archestra` program.
 * Pure: no database, no config.
 */

/**
 * One row per server: the same server found in several harnesses or scopes
 * is merged, matched by its normalized URL (http, sse) or by its command and
 * arguments (stdio). The Claude Code variant is the one shown.
 */
export function mergeServers(
  reported: MyAiReportedServer[],
  registry: RegistryEntry[] = [],
): MyAiServer[] {
  const entries = new Map<string, RegistryEntry>();
  for (const entry of registry) {
    const key = registryKey(entry);
    const known = key ? entries.get(key) : undefined;
    // The one the person already has, when several connect to the same thing.
    if (key && (!known || (entry.inList && !known.inList)))
      entries.set(key, entry);
  }
  const groups = new Map<string, MyAiReportedServer[]>();
  for (const server of reported) {
    const key = serverKey(server);
    groups.set(key, [...(groups.get(key) ?? []), server]);
  }
  return [...groups.entries()]
    .map(([key, group]) => {
      const entry = entries.get(key);
      return {
        ...toServer(key, group),
        registry: entry ? { id: entry.id, inList: entry.inList } : null,
      };
    })
    .sort(byName);
}

/**
 * One row per skill: the same skill (the same digest) found in both harnesses
 * is merged. Its marketplace status is the best any of its entries got. The
 * skills a harness ships with are left out: the person did not choose them.
 */
export function mergeSkills(stored: MyAiStoredSkill[]): MyAiSkill[] {
  const groups = new Map<string, MyAiStoredSkill[]>();
  for (const skill of stored) {
    if (isBuiltInSkill(skill)) continue;
    groups.set(skill.digest, [...(groups.get(skill.digest) ?? []), skill]);
  }
  return [...groups.entries()]
    .map(([digest, group]) => {
      const ordered = [...group].sort(skillPreference);
      const [first] = ordered;
      return {
        id: digest,
        name: first.name,
        description: first.description,
        sources: ordered.map((skill) => ({
          harness: skill.harness,
          source: skill.source,
          sourceRef: skill.sourceRef ?? null,
        })),
        marketplace: ordered
          .map((skill) => skill.marketplace)
          .sort(
            (a, b) => MARKETPLACE_RANK[a.status] - MARKETPLACE_RANK[b.status],
          )[0],
      };
    })
    .sort(byName);
}

// === internal ===

const HARNESS_ORDER = { claude_code: 0, codex: 1 } as const;
const SCOPE_ORDER = { user: 0, local: 1, project: 2, plugin: 3 } as const;
const SKILL_SOURCE_ORDER = {
  user: 0,
  project: 1,
  plugin: 2,
  synced: 3,
  system: 4,
} as const;
const MARKETPLACE_RANK: Record<MyAiSkillMarketplace["status"], number> = {
  uploaded: 0,
  failed: 1,
  not_uploaded: 2,
};

/**
 * The plugin marketplaces inside the Codex app: it installs and enables their
 * plugins by itself. `openai-curated` is not one, a person picks from it.
 */
const CODEX_BUILT_IN_MARKETPLACES = new Set([
  "openai-bundled",
  "openai-primary-runtime",
]);

/** Flags that only say "speak stdio", which some configs add and others leave out. */
const TRAILING_TRANSPORT_FLAGS = [
  ["--transport", "stdio"],
  ["--transport=stdio"],
  ["--stdio"],
  ["stdio"],
];

type RegistryEntry = {
  id: string;
  /** Among the person's own MCP servers. */
  inList: boolean;
  url: string | null;
  command: string | null;
  args: string[];
};

/** A registry entry's {@link serverKey}; null when it says nothing to match. */
function registryKey(entry: RegistryEntry): string | null {
  if (entry.url) return urlKey(entry.url);
  // A command may be kept whole, with its arguments.
  const [command, ...rest] = (entry.command ?? "").trim().split(/\s+/);
  return command ? commandKey(command, [...rest, ...entry.args]) : null;
}

function toServer(
  key: string,
  group: MyAiReportedServer[],
): Omit<MyAiServer, "registry"> {
  const ordered = [...group].sort(
    (a, b) =>
      HARNESS_ORDER[a.harness] - HARNESS_ORDER[b.harness] ||
      SCOPE_ORDER[a.scope] - SCOPE_ORDER[b.scope],
  );
  const primary = ordered[0];
  return {
    id: createHash("sha256").update(key).digest("hex"),
    name: primary.name,
    transport: primary.transport,
    sources: ordered.map((server) => ({
      harness: server.harness,
      scope: server.scope,
      scopeRef: server.scopeRef ?? null,
      name: server.name,
      enabled: server.enabled,
    })),
    inlineValueCount: new Set(primary.inlineSecretKeys).size,
    config: normalizedConfig(primary),
  };
}

function serverKey(server: MyAiReportedServer): string {
  if (server.transport !== "stdio") {
    return urlKey(server.url ?? "");
  }
  return commandKey(server.command ?? "", server.args);
}

function urlKey(url: string): string {
  return `url:${normalizeUrl(url)}`;
}

function commandKey(raw: string, args: string[]): string {
  const command = raw.trim().toLowerCase();
  return `stdio:${JSON.stringify([command, ...normalizeArgs(command, args)])}`;
}

function normalizeUrl(raw: string): string {
  const trimmed = raw.trim();
  try {
    const url = new URL(trimmed);
    // URL lowercases the scheme and host and drops a default port.
    const path = url.pathname.replace(/\/+$/, "");
    return `${url.protocol}//${url.host}${path}${url.search}`;
  } catch {
    // An env-interpolated URL is no URL yet: match it as written.
    return trimmed.replace(/\/+$/, "");
  }
}

function normalizeArgs(command: string, args: string[]): string[] {
  let result = args;
  // `npx -y pkg` and `npx pkg` run the same package.
  if (basename(command) === "npx") {
    result = result.filter((arg) => arg !== "-y" && arg !== "--yes");
  }
  for (const flag of TRAILING_TRANSPORT_FLAGS) {
    const tail = result.slice(-flag.length);
    if (
      tail.length === flag.length &&
      tail.every((arg, index) => arg.toLowerCase() === flag[index])
    ) {
      return result.slice(0, -flag.length);
    }
  }
  return result;
}

/**
 * The server's config as the deployment would keep it: the harness's own
 * shape, with each env or header value a reference to a secret, since the
 * program sends key names only.
 */
function normalizedConfig(server: MyAiReportedServer): Record<string, unknown> {
  const secrets = (keys: string[]) =>
    Object.fromEntries(
      [...new Set(keys)].map((key) => [
        key,
        { secret: slug(`${server.name}-${key}`) },
      ]),
    );
  if (server.transport === "stdio") {
    return {
      type: "stdio",
      command: server.command,
      args: server.args,
      ...(server.cwd ? { cwd: server.cwd } : {}),
      ...(server.envKeys.length > 0 ? { env: secrets(server.envKeys) } : {}),
    };
  }
  return {
    type: server.transport,
    url: server.url,
    ...(server.headerKeys.length > 0
      ? { headers: secrets(server.headerKeys) }
      : {}),
  };
}

function slug(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function basename(command: string): string {
  return (
    command
      .split(/[\\/]/)
      .pop()
      ?.replace(/\.(cmd|exe)$/, "") ?? ""
  );
}

/** Whether the skill came with its harness, itself or in one of its plugins. */
function isBuiltInSkill(skill: MyAiStoredSkill): boolean {
  if (skill.source === "system") return true;
  if (skill.source !== "plugin" || skill.harness !== "codex") return false;
  // A plugin's reference is `name@marketplace`.
  const marketplace = skill.sourceRef?.split("@").pop() ?? "";
  return CODEX_BUILT_IN_MARKETPLACES.has(marketplace);
}

function skillPreference(a: MyAiStoredSkill, b: MyAiStoredSkill): number {
  return (
    SKILL_SOURCE_ORDER[a.source] - SKILL_SOURCE_ORDER[b.source] ||
    HARNESS_ORDER[a.harness] - HARNESS_ORDER[b.harness]
  );
}

function byName(a: { name: string }, b: { name: string }): number {
  return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
}
