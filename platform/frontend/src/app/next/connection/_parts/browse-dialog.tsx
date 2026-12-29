"use client";

import { Search } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "@/components/kit/button";
import { Chip } from "@/components/kit/chip";
import { Dialog } from "@/components/kit/dialog";
import { Input } from "@/components/kit/field";
import { RowList, RowListItem } from "@/components/kit/row-list";
import { Truncate } from "@/components/kit/truncate";
import { McpCatalogIcon } from "@/components/mcp-catalog-icon";
import { SCOPE_META } from "@/components/scope-vocabulary";
import {
  type Browse,
  nameOf,
  PAGE,
  skillsBlocker,
  titleOf,
  useBrowseLists,
} from "../../../connection/_parts/browse-dialog";
import type { ConnectOverview } from "../../../connection/_parts/use-connect-overview";
import { skillDetailHref } from "../../../skills/_parts/skill-page-config";

export type { Browse };

/**
 * What the organization has for the agents, one kind at a time: the MCP
 * servers, the skills or the plugins, with one search. Each row opens the
 * item's own page, which holds everything else.
 */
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
    <Dialog
      open={open}
      onOpenChange={(next) => !next && onBrowse(null)}
      title={title.name}
      description={title.fact}
      size="lg"
    >
      <div className="flex flex-col gap-3">
        <Input
          value={lists.q}
          onChange={(event) => lists.setQ(event.target.value)}
          placeholder={`Search ${tab}`}
          aria-label={`Search ${tab}`}
          prefix={<Search aria-hidden className="size-4" />}
        />
        {tab === "servers" && (
          <>
            {overview.allServers && (
              <p className="text-xs text-muted-foreground">
                New servers your org adds join automatically.
              </p>
            )}
            <RowList
              empty={
                overview.servers.length === 0
                  ? "No MCP servers on this gateway yet."
                  : "No servers match."
              }
            >
              {lists.servers.map((server) => (
                <RowListItem
                  key={server.key}
                  icon={
                    <McpCatalogIcon
                      icon={server.icon}
                      catalogId={server.catalogId ?? undefined}
                      size={16}
                    />
                  }
                  title={nameOf(server)}
                  href={
                    server.catalogId && lists.canReadRegistry
                      ? `/mcp/registry/${server.catalogId}`
                      : undefined
                  }
                  trailing={
                    <span className="text-muted-foreground tabular-nums">
                      {server.toolCount === 0
                        ? "Tools not discovered yet"
                        : `${fmt(server.toolCount)} ${server.toolCount === 1 ? "tool" : "tools"}`}
                    </span>
                  }
                />
              ))}
            </RowList>
          </>
        )}
        {tab === "skills" &&
          (skillsProblem ? (
            <RowList empty={skillsProblem} />
          ) : (
            <>
              <RowList>
                {lists.skills.map((skill) => {
                  const { label, icon: ScopeIcon } = SCOPE_META[skill.scope];
                  return (
                    <RowListItem
                      key={skill.id}
                      title={skill.name}
                      href={skillDetailHref(skill.id)}
                      description={
                        skill.description ? (
                          <Truncate>{skill.description}</Truncate>
                        ) : undefined
                      }
                      trailing={
                        <Chip tone="muted" icon={<ScopeIcon aria-hidden />}>
                          {label}
                        </Chip>
                      }
                    />
                  );
                })}
              </RowList>
              {lists.moreSkills && (
                <Button
                  variant="ghost"
                  disabled={lists.skillsFetching}
                  onClick={lists.loadMoreSkills}
                >
                  {`Show ${fmt(Math.min(PAGE, lists.skillTotal - lists.skills.length))} more`}
                </Button>
              )}
            </>
          ))}
        {tab === "plugins" && (
          <RowList
            empty={
              overview.pluginList.length === 0
                ? "No plugins for your agents yet."
                : "No plugins match."
            }
          >
            {lists.plugins.map((plugin) => (
              <RowListItem
                key={plugin.id}
                title={plugin.name}
                href={`/plugins/${encodeURIComponent(plugin.id)}`}
                description={
                  plugin.description ? (
                    <Truncate>{plugin.description}</Truncate>
                  ) : undefined
                }
              />
            ))}
          </RowList>
        )}
      </div>
    </Dialog>
  );
}

function fmt(count: number) {
  return count.toLocaleString("en-US");
}
