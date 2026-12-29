import { type archestraApiTypes, GIT_PROVIDER_LABELS } from "@archestra/shared";
import {
  parseRepoFromSourceRef,
  repositoryLabel,
} from "@/lib/skills/skill-source";
import { formatRelativeTimeFromNow } from "@/lib/utils/date-time";

export type SkillItem =
  archestraApiTypes.GetSkillsResponses["200"]["data"][number];
export type ExternalSkill =
  archestraApiTypes.GetExternalMcpSkillsResponses["200"][number];
export type PluginSkill =
  archestraApiTypes.GetPluginSkillsResponses["200"][number];

/** One row of the Skills list: a skill of its own, from an MCP server, or from a plugin. */
export type ListedSkill =
  | { source: "standalone"; key: string; skill: SkillItem }
  | { source: "external_mcp"; key: string; skill: ExternalSkill }
  | { source: "plugin"; key: string; skill: PluginSkill };

export type SkillKind = "all" | "standalone" | "mcp" | "plugin";

export const SKILL_KIND_LABELS: Record<SkillKind, string> = {
  all: "All kinds",
  standalone: "Standalone skills",
  mcp: "MCP skills",
  plugin: "Skills from plugins",
};

export type SkillSortBy = "name" | "usageCount";

/** The /next pages of a skill. */
export const SKILLS_LIST_HREF = "/next/skills";

export function skillPageHref(id: string, section?: SkillPageSection) {
  const base = `${SKILLS_LIST_HREF}/${encodeURIComponent(id)}`;
  return section === "usage" ? `${base}?section=usage` : base;
}

/**
 * The record page's tabs. Settings is the page itself; Usage is a different
 * kind of content. The old page's Permissions tab is a section of Settings
 * here, so `?section=permissions` lands on Settings.
 */
export type SkillPageSection = "settings" | "usage";

/** The tab a `?section=` (or the legacy `?tab=`) names, else Settings. */
export function resolveSkillPageSection(
  value: string | null | undefined,
): SkillPageSection {
  return value === "usage" ? "usage" : "settings";
}

export function toListedSkills({
  standalone,
  external,
  plugin,
}: {
  standalone: SkillItem[];
  external: ExternalSkill[];
  plugin: PluginSkill[];
}): ListedSkill[] {
  return [
    ...standalone.map((skill) => ({
      source: "standalone" as const,
      key: `standalone:${skill.id}`,
      skill,
    })),
    ...external.map((skill) => ({
      source: "external_mcp" as const,
      key: `external_mcp:${skill.mcpServerId}:${skill.id}`,
      skill,
    })),
    ...plugin.map((skill) => ({
      source: "plugin" as const,
      key: `plugin:${skill.pluginId}:${skill.skillPath}`,
      skill,
    })),
  ];
}

/**
 * MCP and plugin skills arrive as whole lists, so the search (name,
 * description, and the server's or plugin's name) runs here.
 */
export function filterExternalSkills(
  skills: ExternalSkill[],
  search: string,
): ExternalSkill[] {
  const needle = search.trim().toLowerCase();
  if (!needle) return skills;
  return skills.filter(
    (skill) =>
      skill.name.toLowerCase().includes(needle) ||
      skill.description.toLowerCase().includes(needle) ||
      skill.serverName.toLowerCase().includes(needle),
  );
}

export function filterPluginSkills(
  skills: PluginSkill[],
  search: string,
): PluginSkill[] {
  const needle = search.trim().toLowerCase();
  if (!needle) return skills;
  return skills.filter(
    (skill) =>
      skill.name.toLowerCase().includes(needle) ||
      skill.description.toLowerCase().includes(needle) ||
      skill.pluginName.toLowerCase().includes(needle),
  );
}

/** Sorts the merged list the way the server sorts one page of it. */
export function sortListedSkills(
  items: ListedSkill[],
  sortBy: SkillSortBy,
  direction: "asc" | "desc",
): ListedSkill[] {
  const sign = direction === "asc" ? 1 : -1;
  return [...items].sort((a, b) => {
    const byName = a.skill.name.localeCompare(b.skill.name);
    if (sortBy === "name") return sign * byName;
    const byUses = a.skill.usageCount - b.skill.usageCount;
    return byUses !== 0 ? sign * byUses : byName;
  });
}

/** Only standalone skills are deleted or restored from the list. */
export function canBulkActOnSkill(item: ListedSkill) {
  return item.source === "standalone";
}

export function bulkRefusal(item: ListedSkill): string | undefined {
  if (item.source === "external_mcp")
    return "MCP skills are managed through their MCP server";
  if (item.source === "plugin")
    return "Plugin skills are managed through their plugin";
  return undefined;
}

export function listedSkillHref(item: ListedSkill) {
  if (item.source === "standalone") return skillPageHref(item.skill.id);
  if (item.source === "external_mcp") {
    return `${SKILLS_LIST_HREF}/external/${encodeURIComponent(item.skill.id)}?mcpServerId=${encodeURIComponent(item.skill.mcpServerId)}`;
  }
  const query = item.skill.skillPath
    ? `?skillPath=${encodeURIComponent(item.skill.skillPath)}`
    : "";
  return `${SKILLS_LIST_HREF}/plugins/${encodeURIComponent(item.skill.pluginId)}${query}`;
}

/** A chat with an MCP server's skill names the skill and its server. */
export function externalSkillChatHref(skill: ExternalSkill) {
  const params = new URLSearchParams({
    mcp_skill_id: skill.id,
    mcp_server_id: skill.mcpServerId,
    mcp_skill_uri: skill.uri,
    mcp_skill_name: skill.name,
    mcp_server_name: skill.serverName,
    mcp_skill_display_name: `${skill.serverName} [${skill.scope}:${skill.mcpServerId.slice(0, 8)}] / ${skill.name}`,
  });
  return `/chat/new?${params.toString()}`;
}

export function standaloneChatHref(skillId: string) {
  return `/chat/new?skill_id=${encodeURIComponent(skillId)}`;
}

export function listedSkillFileCount(item: ListedSkill) {
  return item.source === "external_mcp"
    ? (item.skill.resources?.length ?? 1)
    : item.skill.fileCount;
}

/**
 * Where a skill comes from, in words: "Built in", a repository, "Git",
 * "Manual", "Docs MCP", "Superpowers plugin".
 */
export function listedSkillSource(item: ListedSkill): {
  label: string;
  isRepo: boolean;
} {
  if (item.source === "external_mcp") {
    return { label: `${item.skill.serverName} MCP`, isRepo: false };
  }
  if (item.source === "plugin") {
    return { label: `${item.skill.pluginName} plugin`, isRepo: false };
  }
  if (item.skill.sourceType === "built_in") {
    return { label: "Built in", isRepo: false };
  }
  const repo = parseRepoFromSourceRef(
    item.skill.sourceRef,
    item.skill.sourceOrigin,
    item.skill.sourceProvider,
  );
  return repo
    ? { label: repositoryLabel(repo), isRepo: true }
    : {
        label: item.skill.sourceType === "github" ? "Git" : "Manual",
        isRepo: false,
      };
}

const SYNC_INTERVAL_PHRASES: Record<string, string> = {
  "15m": "Synced every 15 minutes",
  "1h": "Synced every hour",
  "1d": "Synced once a day",
};

/** The sync chip's tooltip: how often, from where, and the last outcome. */
export function syncDescription(skill: {
  githubSyncInterval: string | null;
  sourceProvider?: "github" | "gitlab" | null;
  lastSyncError?: string | null;
  lastSyncedAt?: string | null;
}): string {
  const every =
    SYNC_INTERVAL_PHRASES[skill.githubSyncInterval ?? "1d"] ??
    SYNC_INTERVAL_PHRASES["1d"];
  const provider = GIT_PROVIDER_LABELS[skill.sourceProvider ?? "github"];
  const outcome = skill.lastSyncError
    ? ` Last sync failed: ${skill.lastSyncError}`
    : ` Last synced ${formatRelativeTimeFromNow(skill.lastSyncedAt ?? null, {
        neverLabel: "not yet",
      }).toLowerCase()}.`;
  return `${every} from ${provider}, read-only until disconnected.${outcome}`;
}

/** The Uses cell's tooltip: all-time uses, users, and when last used. */
export function usageDescription(skill: {
  usageCount: number;
  usageUserCount: number;
  lastUsedAt: string | null;
}): string {
  const uses = `${skill.usageCount} ${skill.usageCount === 1 ? "use" : "uses"} in total`;
  const users =
    skill.usageUserCount > 0
      ? `${skill.usageUserCount} ${skill.usageUserCount === 1 ? "user" : "users"}`
      : null;
  const last = formatRelativeTimeFromNow(skill.lastUsedAt, {
    neverLabel: "never used",
  });
  return users
    ? `${uses} by ${users}, last ${last.toLowerCase()}`
    : `${uses}, ${last.toLowerCase()}`;
}

/**
 * Shift-click range selection: the keys between the last clicked row and
 * this one, inclusive, among those that can be selected.
 */
export function rangeKeys({
  keys,
  from,
  to,
  canSelect,
}: {
  keys: string[];
  from: string | null;
  to: string;
  canSelect: (key: string) => boolean;
}): string[] {
  const end = keys.indexOf(to);
  const start = from === null ? -1 : keys.indexOf(from);
  if (end < 0) return [];
  if (start < 0) return canSelect(to) ? [to] : [];
  const [lo, hi] = start < end ? [start, end] : [end, start];
  return keys.slice(lo, hi + 1).filter(canSelect);
}

/** Why a deleted built-in skill has no permanent delete. */
export const BUILT_IN_PURGE_REFUSAL =
  "A deleted built-in skill is already gone for good; its record is what stops it coming back on the next restart";
