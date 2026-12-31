"use client";

import { TOOL_LOAD_SKILL_SHORT_NAME } from "@archestra/shared";
import { BookOpen } from "lucide-react";
import Link from "@/components/link";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";

/** A skill a session loaded from an MCP server, on the version it is kept on. */
export type SessionSkillLoad = {
  mcpServerId: string;
  uri: string;
  /** The skill's page ID; null once its server no longer lists the skill. */
  skillId: string | null;
  serverName: string | null;
  skillName: string | null;
  manifestDigest: string | null;
  loadedAt: string;
};

/**
 * The session skill a `load_skill` call read, or null. A call that reads one
 * file of a skill counts: it is served from the same version.
 */
export function skillLoadedByToolCall(params: {
  toolName: string;
  input: unknown;
  skills: SessionSkillLoad[];
}): SessionSkillLoad | null {
  const { toolName, input, skills } = params;
  if (
    toolName !== TOOL_LOAD_SKILL_SHORT_NAME &&
    !toolName.endsWith(`__${TOOL_LOAD_SKILL_SHORT_NAME}`)
  ) {
    return null;
  }
  if (typeof input !== "object" || input === null) return null;
  const { name } = input as { name?: unknown };
  if (typeof name !== "string") return null;
  // Two servers that serve one skill name make the model qualify it, as
  // "server [scope:server id prefix] / name".
  const qualified = /^(.+) \[(?:personal|team|org):([^ ]+)\] \/ (.+)$/.exec(
    name,
  );
  const matches = qualified
    ? skills.filter(
        (skill) =>
          skill.skillName === qualified[3]?.trim() &&
          skill.mcpServerId.startsWith(qualified[2] ?? ""),
      )
    : skills.filter((skill) => skill.skillName === name);
  const servers = new Set(matches.map((skill) => skill.mcpServerId));
  // A name that still fits more than one server names no skill for sure.
  return servers.size === 1 ? (matches[0] ?? null) : null;
}

/**
 * Under a `load_skill` call: the MCP-served skill it read, the version the
 * session is kept on, and the server it came from.
 */
export function SkillLoadNote({ skill }: { skill: SessionSkillLoad }) {
  const name = skill.skillName ?? skill.uri;
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 border-t px-3 py-2 text-xs text-muted-foreground">
      <BookOpen className="size-3 shrink-0" aria-hidden="true" />
      <span>Skill</span>
      {skill.skillId ? (
        <Link
          href={`/skills/external/${skill.skillId}?mcpServerId=${skill.mcpServerId}`}
          className="min-w-0 truncate text-foreground underline-offset-2 hover:underline"
        >
          {name}
        </Link>
      ) : (
        <span className="min-w-0 truncate text-foreground">{name}</span>
      )}
      {skill.manifestDigest ? (
        <Tooltip>
          <TooltipTrigger asChild>
            <span className="shrink-0 rounded-sm bg-muted px-1 font-mono text-[11px] leading-[18px]">
              {shortDigest(skill.manifestDigest)}
            </span>
          </TooltipTrigger>
          <TooltipContent className="max-w-72 space-y-1">
            <p>
              The version this session loaded. It keeps this version even if the
              server changes the skill later.
            </p>
            <p className="font-mono text-[11px] break-all opacity-80">
              {skill.manifestDigest}
            </p>
          </TooltipContent>
        </Tooltip>
      ) : null}
      {skill.serverName ? <span>from {skill.serverName}</span> : null}
    </div>
  );
}

/** A version digest as git shows a commit: its first eight characters. */
function shortDigest(digest: string): string {
  return digest.replace(/^sha256:/, "").slice(0, 8);
}
