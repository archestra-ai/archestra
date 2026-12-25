"use client";

import { POPULAR_PLUGIN_MARKETPLACES } from "@archestra/shared";
import { ArrowRight, FileText, GitBranch, Github, Search } from "lucide-react";
import { useState } from "react";
import { Avatar } from "@/components/kit/avatar";
import { PlainButton } from "@/components/kit/button";
import { Chip } from "@/components/kit/chip";
import { ChoiceCard, ChoiceGrid } from "@/components/kit/choice-card";
import { Input } from "@/components/kit/field";
import { Section } from "@/components/kit/section";

/**
 * The New page's first step: import from a Git repository, start from a
 * blank plugin, or pick one of the well-known marketplaces, which scans it
 * at once.
 */
export function PluginSourceStep({
  isFirstPlugin,
  onImport,
  onBlank,
  onImportMarketplace,
}: {
  /** No plugin exists yet: the page says what a plugin is. */
  isFirstPlugin: boolean;
  onImport: () => void;
  onBlank: () => void;
  onImportMarketplace: (repo: string) => void;
}) {
  const [search, setSearch] = useState("");
  const term = search.trim().toLowerCase();
  const marketplaces = term
    ? POPULAR_PLUGIN_MARKETPLACES.filter(
        (item) =>
          item.repo.toLowerCase().includes(term) ||
          item.description.toLowerCase().includes(term),
      )
    : POPULAR_PLUGIN_MARKETPLACES;
  const total = POPULAR_PLUGIN_MARKETPLACES.length;

  return (
    <div className="flex flex-col gap-12">
      {isFirstPlugin && (
        <p className="max-w-2xl text-base text-muted-foreground">
          A plugin bundles skills, scripts and hooks that extend an agent.
          Import one from a marketplace or write your own, then install it with
          one command.
        </p>
      )}
      <ChoiceGrid>
        <ChoiceCard
          icon={<GitBranch aria-hidden />}
          title="Git repository"
          description="GitHub or GitLab, public or private."
          onClick={onImport}
        />
        <ChoiceCard
          icon={<FileText aria-hidden />}
          title="Blank plugin"
          description="Write the plugin files here."
          onClick={onBlank}
        />
      </ChoiceGrid>

      <Section
        title="Popular marketplaces"
        aside={
          <Chip tone="muted">
            <span className="tabular-nums">
              {term ? `${marketplaces.length} of ${total}` : total}
            </span>
          </Chip>
        }
      >
        <div className="flex flex-col gap-3">
          <Input
            aria-label="Search marketplaces"
            placeholder="Search by name or use case"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            prefix={<Search aria-hidden className="size-4" />}
          />
          <div className="overflow-hidden rounded-lg border bg-card">
            {marketplaces.length === 0 ? (
              <p className="px-4 py-12 text-center text-sm text-muted-foreground">
                No marketplaces match "{search}".
              </p>
            ) : (
              <ul className="divide-y divide-divider">
                {marketplaces.map((item) => {
                  const owner = item.repo.split("/")[0];
                  return (
                    <li key={item.repo}>
                      <PlainButton
                        onClick={() => onImportMarketplace(item.repo)}
                        className="group flex w-full items-center gap-3 px-4 py-3 text-left outline-none transition-colors hover:bg-muted/50 focus-visible:bg-muted/50 focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:ring-inset"
                      >
                        <Avatar
                          src={`https://github.com/${owner}.png?size=64`}
                          alt=""
                          fallback={<Github aria-hidden />}
                        />
                        <span className="min-w-0 flex-1">
                          <span className="block truncate font-mono text-sm font-medium text-strong">
                            {item.repo}
                          </span>
                          <span className="block truncate text-xs text-muted-foreground">
                            {item.description}
                          </span>
                        </span>
                        <ArrowRight
                          aria-hidden
                          className="size-4 shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100 [@media(hover:none)]:opacity-100"
                        />
                      </PlainButton>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </div>
      </Section>
    </div>
  );
}
