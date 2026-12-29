"use client";

// What the organization has for the agents, one kind at a time: the servers,
// the skills or the plugins. A tile of the page opens it on its kind. Rows stay one line and link to the item's own page, which holds
// everything else (a server's tools, a skill's instructions).

import { Search } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import Link from "@/components/link";
import { McpCatalogIcon } from "@/components/mcp-catalog-icon";
import { SCOPE_META } from "@/components/scope-vocabulary";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { useSkillsPaginated } from "@/lib/skills/skill.query";
import { cn } from "@/lib/utils/tailwind";
import { skillDetailHref } from "../../skills/_parts/skill-page-config";
import type { ConnectedAgent, ConnectOverview } from "./use-connect-overview";

export type BrowseTab = "servers" | "skills" | "plugins";

/** What the dialog is open on: a kind, for every agent or for one. */
export interface Browse {
  tab: BrowseTab;
  agent: ConnectedAgent | null;
}

export function BrowseDialog({
  browse,
  onBrowse,
  overview,
}: {
  /** Null: closed. */
  browse: Browse | null;
  onBrowse: (browse: Browse | null) => void;
  overview: ConnectOverview;
}) {
  // The last one it was open on, so its content stays while it closes.
  const [shown, setShown] = useState<Browse | null>(browse);
  useEffect(() => {
    if (browse) setShown(browse);
  }, [browse]);
  const open = browse !== null;
  const tab = shown?.tab ?? "servers";
  const agent = shown?.agent ?? null;
  const lists = useBrowseLists({ open, tab, overview });
  const title = titleOf(overview, tab, agent);
  const skillsProblem = skillsBlocker(lists, overview);

  return (
    <Dialog open={open} onOpenChange={(next) => !next && onBrowse(null)}>
      {/* Sized to its rows, so a short list is a short dialog. */}
      <DialogContent className="max-h-[85dvh] max-w-2xl">
        <DialogHeader className="px-6">
          <DialogTitle>{title.name}</DialogTitle>
          <DialogDescription>{title.fact}</DialogDescription>
        </DialogHeader>
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="px-6 pt-4">
            <div className="relative">
              <Search className="absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={lists.q}
                onChange={(event) => lists.setQ(event.target.value)}
                placeholder={`Search ${tab}`}
                aria-label={`Search ${tab}`}
                className="pl-8"
              />
            </div>
          </div>
          <DialogBody className="px-6 pt-3 pb-6">
            {tab === "servers" && (
              <div>
                {overview.allServers && (
                  <p className="pb-2 text-xs text-muted-foreground">
                    New servers your org adds join automatically.
                  </p>
                )}
                {lists.servers.length === 0 ? (
                  <EmptyLine>
                    {overview.servers.length === 0
                      ? "No MCP servers on this gateway yet."
                      : "No servers match."}
                  </EmptyLine>
                ) : (
                  <ul className="divide-y rounded-lg border">
                    {lists.servers.map((server) => (
                      <li
                        key={server.key}
                        className="flex items-center gap-3 px-3 py-2.5 text-sm"
                      >
                        <McpCatalogIcon
                          icon={server.icon}
                          catalogId={server.catalogId ?? undefined}
                          size={18}
                        />
                        {server.catalogId && lists.canReadRegistry ? (
                          <Link
                            href={`/mcp/registry/${server.catalogId}`}
                            className={cn(LINK_CLASS, "min-w-0")}
                          >
                            {nameOf(server)}
                          </Link>
                        ) : (
                          <span className="min-w-0 truncate font-medium">
                            {nameOf(server)}
                          </span>
                        )}
                        <span className="ml-auto shrink-0 text-right text-xs text-muted-foreground tabular-nums">
                          {server.toolCount === 0
                            ? "Tools not discovered yet"
                            : `${fmt(server.toolCount)} ${server.toolCount === 1 ? "tool" : "tools"}`}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
            {tab === "skills" && (
              <div>
                {skillsProblem ? (
                  <EmptyLine>{skillsProblem}</EmptyLine>
                ) : (
                  <>
                    <ul className="divide-y rounded-lg border">
                      {lists.skills.map((skill) => {
                        const { label, icon: ScopeIcon } =
                          SCOPE_META[skill.scope];
                        return (
                          <li
                            key={skill.id}
                            className="flex items-center gap-3 px-3 py-2.5 text-sm"
                          >
                            <div className="min-w-0 flex-1">
                              <Link
                                href={skillDetailHref(skill.id)}
                                className={cn(LINK_CLASS, "block")}
                              >
                                {skill.name}
                              </Link>
                              {skill.description && (
                                <p className="truncate text-xs text-muted-foreground">
                                  {skill.description}
                                </p>
                              )}
                            </div>
                            <span className="inline-flex shrink-0 items-center gap-1 text-xs text-muted-foreground">
                              <ScopeIcon className="size-3" />
                              <span>{label}</span>
                            </span>
                          </li>
                        );
                      })}
                    </ul>
                    {lists.moreSkills && (
                      <Button
                        variant="ghost"
                        size="sm"
                        className="mt-2 w-full"
                        disabled={lists.skillsFetching}
                        onClick={lists.loadMoreSkills}
                      >
                        {`Show ${fmt(Math.min(PAGE, lists.skillTotal - lists.skills.length))} more`}
                      </Button>
                    )}
                  </>
                )}
              </div>
            )}
            {tab === "plugins" && (
              <div>
                {lists.plugins.length === 0 ? (
                  <EmptyLine>
                    {overview.pluginList.length === 0
                      ? "No plugins for your agents yet."
                      : "No plugins match."}
                  </EmptyLine>
                ) : (
                  <ul className="divide-y rounded-lg border">
                    {lists.plugins.map((plugin) => (
                      <li key={plugin.id} className="px-3 py-2.5 text-sm">
                        {/* The plugin's own page shows what it contains. */}
                        <Link
                          href={`/plugins/${encodeURIComponent(plugin.id)}`}
                          className={LINK_CLASS}
                        >
                          {plugin.name}
                        </Link>
                        {plugin.description && (
                          <p className="truncate text-xs text-muted-foreground">
                            {plugin.description}
                          </p>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </DialogBody>
        </div>
      </DialogContent>
    </Dialog>
  );
}

// ===

export const PAGE = 20;

const LINK_CLASS =
  "truncate font-medium underline decoration-muted-foreground/40 underline-offset-2 hover:decoration-foreground";

function fmt(count: number) {
  return count.toLocaleString("en-US");
}

/** The catalog's name of a server, else a word for tools of no server. */
export function nameOf(server: { catalogName: string | null }) {
  return server.catalogName ?? "Other tools";
}

/**
 * A part of one agent's setup as the app reported it: on, or left out.
 * Null where nothing says: every agent, or a setup the app did not make.
 */
function partOf(
  agent: ConnectedAgent | null,
  part: "tools" | "skills" | "proxy" | "plugins",
): boolean | null {
  if (!agent?.parts) return null;
  return agent.parts.some(
    (entry) => entry.part === part && entry.state === "done",
  );
}

const LEFT_OUT = "Not in this agent's setup.";

/**
 * What the dialog is on, as its title, and one line under it: the total, or
 * that the agent it was opened for has none of it.
 */
export function titleOf(
  overview: ConnectOverview,
  tab: BrowseTab,
  agent: ConnectedAgent | null,
): { name: string; fact: string } {
  const of = agent ? ` of ${agent.client.label}` : "";
  switch (tab) {
    case "servers": {
      const servers = overview.mcpServers ?? 0;
      const tools = overview.mcpTools ?? 0;
      return {
        name: `MCP servers${of}`,
        fact:
          partOf(agent, "tools") === false
            ? LEFT_OUT
            : `${fmt(servers)} ${servers === 1 ? "server" : "servers"}, ${fmt(tools)} ${tools === 1 ? "tool" : "tools"}.`,
      };
    }
    case "skills": {
      const skills = overview.skills ?? 0;
      return {
        name: `Skills${of}`,
        fact:
          partOf(agent, "skills") === false
            ? LEFT_OUT
            : `${fmt(skills)} ${skills === 1 ? "skill" : "skills"}, read when a task needs one.`,
      };
    }
    case "plugins": {
      const plugins = overview.plugins ?? 0;
      return {
        name: `Plugins${of}`,
        fact:
          partOf(agent, "plugins") === false
            ? LEFT_OUT
            : `${fmt(plugins)} ${plugins === 1 ? "plugin" : "plugins"}, installed in the agent.`,
      };
    }
  }
}

/** Everything the dialog lists, filtered by its one search box. */
export function useBrowseLists(params: {
  open: boolean;
  tab: BrowseTab;
  overview: ConnectOverview;
}) {
  const { open, tab, overview } = params;
  const [q, setQ] = useState("");
  const [skillSearch, setSkillSearch] = useState("");
  const [limit, setLimit] = useState(PAGE);
  useEffect(() => {
    const timer = setTimeout(() => {
      setSkillSearch(q);
      setLimit(PAGE);
    }, 250);
    return () => clearTimeout(timer);
  }, [q]);
  useEffect(() => {
    if (open) {
      setQ("");
      setSkillSearch("");
      setLimit(PAGE);
    }
  }, [open]);
  const { data: canReadSkills } = useHasPermissions({ skill: ["read"] });
  const { data: canReadRegistry } = useHasPermissions({
    mcpRegistry: ["read"],
  });
  const skillQuery = useSkillsPaginated(
    {
      limit,
      offset: 0,
      search: skillSearch || undefined,
      includeContent: false,
    },
    {
      enabled:
        open &&
        tab === "skills" &&
        overview.skills !== null &&
        canReadSkills === true,
    },
  );
  const needle = q.trim().toLowerCase();
  const skills = skillQuery.data?.data ?? [];
  const skillTotal = skillQuery.data?.pagination.total ?? 0;
  return {
    q,
    setQ,
    servers: overview.servers.filter((server) =>
      nameOf(server).toLowerCase().includes(needle),
    ),
    plugins: overview.pluginList.filter((plugin) =>
      `${plugin.name} ${plugin.description ?? ""}`
        .toLowerCase()
        .includes(needle),
    ),
    skills,
    skillTotal,
    skillsPending: skillQuery.isPending,
    skillsError: skillQuery.isError,
    skillsFetching: skillQuery.isFetching,
    moreSkills: skills.length < skillTotal,
    loadMoreSkills: () => setLimit((current) => current + PAGE),
    canReadSkills,
    canReadRegistry: canReadRegistry === true,
  };
}

function EmptyLine({ children }: { children: ReactNode }) {
  return (
    <div className="px-4 py-6 text-center text-sm text-muted-foreground">
      {children}
    </div>
  );
}

/** Why the skills list is empty or missing, or null when it can show. */
export function skillsBlocker(
  lists: ReturnType<typeof useBrowseLists>,
  overview: ConnectOverview,
) {
  if (lists.canReadSkills === false) return "You don’t have access to skills.";
  if (overview.skills === null)
    return "Your admin hasn't shared skills with agents yet.";
  if (lists.skillsPending) return "Loading skills…";
  if (lists.skillsError) return "Skills could not be loaded.";
  if (lists.skills.length === 0)
    return overview.skills === 0
      ? "No skills in your org yet."
      : "No skills match.";
  return null;
}
