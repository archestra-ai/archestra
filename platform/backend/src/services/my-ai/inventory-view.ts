import type {
  MyAiReportedServer,
  MyAiServer,
  MyAiServerNote,
  MyAiServerOutcome,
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
export function mergeServers(reported: MyAiReportedServer[]): MyAiServer[] {
  const groups = new Map<string, MyAiReportedServer[]>();
  for (const server of reported) {
    const key = serverKey(server);
    groups.set(key, [...(groups.get(key) ?? []), server]);
  }
  return [...groups.entries()]
    .map(([key, group]) => toServer(key, group))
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

function toServer(key: string, group: MyAiReportedServer[]): MyAiServer {
  const ordered = [...group].sort(
    (a, b) =>
      HARNESS_ORDER[a.harness] - HARNESS_ORDER[b.harness] ||
      SCOPE_ORDER[a.scope] - SCOPE_ORDER[b.scope],
  );
  const primary = ordered[0];
  const notes = serverNotes(primary, ordered);
  return {
    id: key,
    name: primary.name,
    transport: primary.transport,
    sources: ordered.map((server) => ({
      harness: server.harness,
      scope: server.scope,
      scopeRef: server.scopeRef ?? null,
      name: server.name,
      enabled: server.enabled,
    })),
    notes,
    outcome: outcomeOf(notes),
    config: normalizedConfig(primary),
  };
}

function serverKey(server: MyAiReportedServer): string {
  if (server.transport !== "stdio") {
    return `url:${normalizeUrl(server.url ?? "")}`;
  }
  const command = (server.command ?? "").trim().toLowerCase();
  return `stdio:${JSON.stringify([command, ...normalizeArgs(command, server.args)])}`;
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

function serverNotes(
  primary: MyAiReportedServer,
  all: MyAiReportedServer[],
): MyAiServerNote[] {
  const notes: MyAiServerNote[] = [];
  if (primary.url && isArchestraGatewayUrl(primary.url)) {
    notes.push({ kind: "already_archestra", count: null });
  }
  if (all.every((server) => !server.enabled)) {
    notes.push({ kind: "disabled", count: null });
  }
  if (dependsOnComputer(primary)) {
    notes.push({ kind: "depends_on_computer", count: null });
  }
  const inlineSecrets = new Set(primary.inlineSecretKeys).size;
  if (inlineSecrets > 0) {
    notes.push({ kind: "inline_secrets", count: inlineSecrets });
  }
  return notes;
}

function outcomeOf(notes: MyAiServerNote[]): MyAiServerOutcome {
  const has = (kind: MyAiServerNote["kind"]) =>
    notes.some((note) => note.kind === kind);
  if (has("already_archestra")) return "already_archestra";
  if (has("disabled")) return "disabled";
  if (has("depends_on_computer")) return "stays_on_computer";
  return "moves";
}

function isArchestraGatewayUrl(url: string): boolean {
  return /\/v1\/mcp(\/|$|\?)/.test(url);
}

/**
 * The server cannot run anywhere but this computer: a stdio command that
 * names a local file or an app bundle, or a URL of this computer or its
 * private network, or one a variable of the computer's environment fills in.
 */
function dependsOnComputer(server: MyAiReportedServer): boolean {
  if (server.transport === "stdio") {
    return [server.command ?? "", ...server.args].some(isLocalPath);
  }
  const url = server.url ?? "";
  if (/\$\{[^}]*\}|\$[A-Za-z_]|%[A-Za-z_]+%/.test(url)) return true;
  try {
    return isPrivateHost(new URL(url).hostname);
  } catch {
    return false;
  }
}

function isLocalPath(arg: string): boolean {
  // `--config=/path` names a file too.
  const value =
    arg.startsWith("-") && arg.includes("=")
      ? arg.slice(arg.indexOf("=") + 1)
      : arg;
  return (
    value.startsWith("/") ||
    value.startsWith("./") ||
    value.startsWith("../") ||
    value.startsWith("~/") ||
    value.startsWith(".\\") ||
    value.startsWith("..\\") ||
    value.startsWith("~\\") ||
    value.startsWith("\\\\") ||
    /^[A-Za-z]:[\\/]/.test(value) ||
    /\.app([\\/]|$)/.test(value)
  );
}

function isPrivateHost(rawHostname: string): boolean {
  const hostname = rawHostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (hostname.includes(":")) {
    // IPv6: loopback, unspecified, unique local (fc00::/7), link-local.
    return (
      hostname === "::1" ||
      hostname === "::" ||
      /^f[cd][0-9a-f]{0,2}:/.test(hostname) ||
      hostname.startsWith("fe80:")
    );
  }
  if (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") ||
    hostname === "host.docker.internal"
  ) {
    return true;
  }
  const octets = hostname.split(".");
  if (octets.length !== 4 || !octets.every((o) => /^\d{1,3}$/.test(o))) {
    return false;
  }
  const [a, b] = octets.map(Number);
  return (
    a === 127 ||
    a === 10 ||
    a === 0 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254)
  );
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
