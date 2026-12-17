"use client";

// "What your agents get": what the organization has for the agents, one kind
// at a time. Each kind is a card with its total, and picking one shows it
// below: the servers, the skills, the plugins, or what the LLM proxy and the
// guardrails do. A tile of the page, or a badge of an agent, opens it on its
// kind. Rows stay one line and link to the item's own page, which holds
// everything else (a server's tools, a skill's instructions).

import { requiredPagePermissionsMap } from "@archestra/shared/access-control";
import { NATIVE_SESSION_CLIENT_LABELS } from "@archestra/shared/connection-setup";
import * as TabsPrimitive from "@radix-ui/react-tabs";
import {
  ArrowRight,
  BookOpen,
  Cpu,
  Puzzle,
  Search,
  Server,
  ShieldCheck,
} from "lucide-react";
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
import type {
  ConnectedAgent,
  ConnectOverview,
  GuardrailsMode,
} from "./use-connect-overview";

export type BrowseTab =
  | "servers"
  | "skills"
  | "proxy"
  | "guardrails"
  | "plugins";

/** What the dialog is open on: a kind, for every agent or for one. */
export interface Browse {
  tab: BrowseTab;
  agent: ConnectedAgent | null;
}

interface Card {
  key: BrowseTab;
  icon: ReactNode;
  count: string;
  label: string;
  fact: string;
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
  const cards = cardsOf(overview, agent);
  const searchable = tab === "servers" || tab === "skills" || tab === "plugins";
  const skillsProblem = skillsBlocker(lists, overview);

  return (
    <Dialog open={open} onOpenChange={(next) => !next && onBrowse(null)}>
      {/* Sized to its rows, so a short list is a short dialog. */}
      <DialogContent className="max-h-[85dvh] max-w-3xl">
        <DialogHeader className="px-6">
          <DialogTitle>
            {agent ? `What ${agent.client.label} gets` : "What your agents get"}
          </DialogTitle>
          <DialogDescription className="sr-only">
            The MCP servers, skills and plugins your organization has for your
            agents, and how their model calls and tool calls are handled.
          </DialogDescription>
        </DialogHeader>
        <TabsPrimitive.Root
          value={tab}
          onValueChange={(next) => onBrowse({ tab: next as BrowseTab, agent })}
          className="flex min-h-0 flex-1 flex-col"
        >
          <div className="space-y-3 px-6 pt-4">
            <TabsPrimitive.List
              aria-label="What your agents get"
              className="grid grid-cols-2 gap-2 sm:grid-flow-col sm:auto-cols-fr sm:grid-cols-none"
            >
              {cards.map((card) => (
                <TabsPrimitive.Trigger
                  key={card.key}
                  value={card.key}
                  className={cn(
                    "flex min-w-0 flex-col items-start rounded-lg border px-3 py-2.5 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    "hover:bg-muted/40 data-[state=active]:border-foreground/60 data-[state=active]:bg-muted/40 data-[state=active]:ring-1 data-[state=active]:ring-foreground/20",
                  )}
                >
                  <span className="flex items-center gap-1.5 text-xs text-muted-foreground [&_svg]:size-3.5">
                    {card.icon}
                    <span>{card.label}</span>
                  </span>
                  <span className="text-xl leading-tight font-semibold tabular-nums">
                    {card.count}
                  </span>
                  <span className="w-full truncate text-xs text-muted-foreground max-sm:hidden">
                    {card.fact}
                  </span>
                </TabsPrimitive.Trigger>
              ))}
            </TabsPrimitive.List>
            {searchable && (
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
            )}
          </div>
          <DialogBody className="px-6 pt-3 pb-6">
            <TabsPrimitive.Content value="servers" className="outline-none">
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
            </TabsPrimitive.Content>
            <TabsPrimitive.Content value="skills" className="outline-none">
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
            </TabsPrimitive.Content>
            <TabsPrimitive.Content value="proxy" className="outline-none">
              <About
                text={
                  overview.llmProxyOn
                    ? "The model calls of your connected agents go through the LLM proxy. Your organization sees what they cost, and its limits and guardrails apply to them."
                    : "Your admin has not turned the LLM proxy on for connected agents. They keep their own model routing."
                }
                href="/llm/proxy"
                link="Open LLM Proxy"
              />
            </TabsPrimitive.Content>
            <TabsPrimitive.Content value="guardrails" className="outline-none">
              <About
                text={[
                  overview.guardrails
                    ? GUARDRAILS[overview.guardrails].text
                    : "",
                  agent ? nativeText(agent) : "",
                ]
                  .filter(Boolean)
                  .join(" ")}
                href={lists.canReadGuardrails ? "/openappa" : null}
                link="Open Guardrails"
              />
            </TabsPrimitive.Content>
            <TabsPrimitive.Content value="plugins" className="outline-none">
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
            </TabsPrimitive.Content>
          </DialogBody>
        </TabsPrimitive.Root>
      </DialogContent>
    </Dialog>
  );
}

// ===

const PAGE = 20;

const LINK_CLASS =
  "truncate font-medium underline decoration-muted-foreground/40 underline-offset-2 hover:decoration-foreground";

const GUARDRAILS: Record<GuardrailsMode, { value: string; text: string }> = {
  enforced: {
    value: "Enforced",
    text: "Each tool call of an agent whose model calls go through the LLM proxy is checked against your organization's policy.",
  },
  observe: {
    value: "Observe only",
    text: "Each tool call of an agent whose model calls go through the LLM proxy is checked against your organization's policy and recorded, but not blocked.",
  },
  off: {
    value: "Off",
    text: "Your admin has not turned guardrails on, so the tool calls of your agents are not checked against a policy.",
  },
};

/** Whether guardrails know this agent's conversations by themselves. */
function nativeText(agent: ConnectedAgent): string {
  return agent.clientId in NATIVE_SESSION_CLIENT_LABELS
    ? `Guardrails support ${agent.client.label} natively: they follow each of its conversations.`
    : `Guardrails do not recognize ${agent.client.label}, so your organization's rule for unrecognized agents applies to it.`;
}

function fmt(count: number) {
  return count.toLocaleString("en-US");
}

/** The catalog's name of a server, else a word for tools of no server. */
function nameOf(server: { catalogName: string | null }) {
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

const LEFT_OUT = "Not in this setup";

/** The cards of what the organization has: the kinds the page has tiles for. */
function cardsOf(
  overview: ConnectOverview,
  agent: ConnectedAgent | null,
): Card[] {
  const cards: Card[] = [];
  if (overview.mcpServers !== null) {
    const tools = overview.mcpTools ?? 0;
    cards.push({
      key: "servers",
      icon: <Server />,
      count: fmt(overview.mcpServers),
      label: overview.mcpServers === 1 ? "MCP server" : "MCP servers",
      fact:
        partOf(agent, "tools") === false
          ? LEFT_OUT
          : `${fmt(tools)} ${tools === 1 ? "tool" : "tools"}`,
    });
  }
  if (overview.skills !== null)
    cards.push({
      key: "skills",
      icon: <BookOpen />,
      count: fmt(overview.skills),
      label: overview.skills === 1 ? "Skill" : "Skills",
      fact: partOf(agent, "skills") === false ? LEFT_OUT : "Read when needed",
    });
  if (overview.llmProxyOn !== null)
    cards.push({
      key: "proxy",
      icon: <Cpu />,
      count: overview.llmProxyOn ? "On" : "Off",
      label: "LLM proxy",
      fact:
        partOf(agent, "proxy") === false
          ? LEFT_OUT
          : overview.llmProxyOn
            ? "Routes model calls"
            : "Not routed",
    });
  if (overview.guardrails)
    cards.push({
      key: "guardrails",
      icon: <ShieldCheck />,
      count: GUARDRAILS[overview.guardrails].value,
      label: "Guardrails",
      fact:
        overview.guardrails === "off" ? "Not checked" : "Tool calls checked",
    });
  if (overview.plugins !== null)
    cards.push({
      key: "plugins",
      icon: <Puzzle />,
      count: fmt(overview.plugins),
      label: overview.plugins === 1 ? "Plugin" : "Plugins",
      fact:
        partOf(agent, "plugins") === false ? LEFT_OUT : "Installed in agents",
    });
  return cards;
}

/** Everything the dialog lists, filtered by its one search box. */
function useBrowseLists(params: {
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
  const { data: canReadGuardrails } = useHasPermissions(
    requiredPagePermissionsMap["/openappa"] ?? {},
  );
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
    canReadGuardrails: canReadGuardrails === true,
  };
}

/** A kind with no list: what it does, and where it is managed. */
function About({
  text,
  href,
  link,
}: {
  text: string;
  /** Null: the reader may not open the page. */
  href: string | null;
  link: string;
}) {
  return (
    <div className="rounded-lg border px-4 py-4 text-sm">
      <p>{text}</p>
      {href && (
        <Button asChild variant="outline" size="sm" className="mt-3">
          <Link href={href}>
            <span>{link}</span>
            <ArrowRight />
          </Link>
        </Button>
      )}
    </div>
  );
}

function EmptyLine({ children }: { children: ReactNode }) {
  return (
    <div className="px-4 py-6 text-center text-sm text-muted-foreground">
      {children}
    </div>
  );
}

/** Why the skills list is empty or missing, or null when it can show. */
function skillsBlocker(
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
