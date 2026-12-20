"use client";

import { ArrowRight, FileText, GitBranch, Github, Search } from "lucide-react";
import { useMemo, useState } from "react";
import { POPULAR_REPOS } from "@/app/skills/_parts/popular-repos";
import { Avatar } from "@/components/kit/avatar";
import { PlainButton } from "@/components/kit/button";
import { Chip } from "@/components/kit/chip";
import { ChoiceCard, ChoiceGrid } from "@/components/kit/choice-card";
import { Input } from "@/components/kit/field";
import { Section } from "@/components/kit/section";
import { Spinner } from "@/components/kit/skeleton";
import { useDebouncedValue } from "@/lib/hooks/use-debounced-value";
import {
  type SkillCatalogResult,
  useSearchSkillCatalog,
} from "@/lib/skills/skill.query";

/**
 * Where a new skill starts: a Git repository (the import dialog), a blank
 * template (the form below), or a popular repository or skill-index result,
 * each of which opens the import dialog on it.
 */
export function StartFromSection({
  onImport,
  onImportRepo,
  onImportIndexed,
  onBlank,
}: {
  onImport: () => void;
  onImportRepo: (repo: string) => void;
  onImportIndexed: (skill: SkillCatalogResult) => void;
  onBlank: () => void;
}) {
  const [typed, setTyped] = useState("");
  const search = useDebouncedValue(typed, 300);
  const catalog = useSearchSkillCatalog(search);
  const results = catalog.data?.results ?? [];
  const totalCount = catalog.data?.totalCount ?? null;
  const searching = search.trim().length > 0;
  const repos = useMemo(() => {
    const needle = typed.trim().toLowerCase();
    if (!needle) return POPULAR_REPOS;
    return POPULAR_REPOS.filter(
      (item) =>
        item.repo.toLowerCase().includes(needle) ||
        item.description.toLowerCase().includes(needle),
    );
  }, [typed]);

  return (
    <>
      <Section title="Start from">
        <ChoiceGrid>
          <ChoiceCard
            icon={<GitBranch />}
            title="Git repository"
            description="GitHub or GitLab, public or private."
            onClick={onImport}
          />
          <ChoiceCard
            icon={<FileText />}
            title="Blank template"
            description="Write a SKILL.md manifest from scratch."
            onClick={onBlank}
          />
        </ChoiceGrid>
      </Section>

      <Section
        title={searching ? "Skill index" : "Popular repositories"}
        aside={
          <Chip tone="muted" className="tabular-nums">
            {searching
              ? `${results.length} of ${totalCount ?? "…"}`
              : String(POPULAR_REPOS.length)}
          </Chip>
        }
      >
        <div className="overflow-hidden rounded-lg border bg-card">
          <div className="border-b p-3">
            <Input
              type="search"
              aria-label="Search skills by name, repository or use case"
              placeholder="Search skills by name, repository or use case"
              prefix={<Search aria-hidden className="size-4" />}
              value={typed}
              onChange={(event) => setTyped(event.target.value)}
            />
          </div>
          {searching ? (
            catalog.isLoading ? (
              <Message>
                <Spinner label="Searching the skill index" />
              </Message>
            ) : catalog.isError ? (
              <Message>Could not search the skill index. Try again.</Message>
            ) : results.length === 0 ? (
              <Message>No indexed skills match "{search.trim()}".</Message>
            ) : (
              <ul className="divide-y divide-divider">
                {results.map((skill) => (
                  <li key={`${skill.repo}:${skill.skillPath}`}>
                    <Row
                      owner={skill.repo.split("/")[0]}
                      label={`Import ${skill.name} from ${skill.repo}`}
                      onClick={() => onImportIndexed(skill)}
                    >
                      <div className="flex min-w-0 items-center gap-2">
                        <span className="truncate font-medium text-strong">
                          {skill.name}
                        </span>
                        <span className="shrink-0 truncate font-mono text-xs text-muted-foreground">
                          {skill.repo}
                        </span>
                      </div>
                      {skill.description && (
                        <div className="truncate text-xs text-muted-foreground">
                          {skill.description}
                        </div>
                      )}
                      <div className="truncate text-xs text-muted-foreground">
                        <span className="font-mono">
                          {skill.skillPath || "repo root"}
                        </span>
                        <span>
                          , {skill.fileCount}{" "}
                          {skill.fileCount === 1 ? "file" : "files"}
                        </span>
                      </div>
                    </Row>
                  </li>
                ))}
              </ul>
            )
          ) : repos.length === 0 ? (
            <Message>No repositories match "{typed.trim()}".</Message>
          ) : (
            <ul className="divide-y divide-divider">
              {repos.map((item) => (
                <li key={item.repo}>
                  <Row
                    owner={item.repo.split("/")[0]}
                    label={`Import from ${item.repo}`}
                    onClick={() => onImportRepo(item.repo)}
                  >
                    <div className="truncate font-mono text-sm text-strong">
                      {item.repo}
                    </div>
                    <div className="truncate text-xs text-muted-foreground">
                      {item.description}
                    </div>
                  </Row>
                </li>
              ))}
            </ul>
          )}
        </div>
      </Section>
    </>
  );
}

function Row({
  owner,
  label,
  onClick,
  children,
}: {
  owner: string;
  label: string;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <PlainButton
      aria-label={label}
      onClick={onClick}
      className="group/repo flex min-h-12 w-full items-center gap-3 px-4 py-3 text-left text-sm transition-colors outline-none hover:bg-muted focus-visible:bg-muted focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:ring-inset"
    >
      <Avatar
        src={`https://github.com/${owner}.png?size=64`}
        alt=""
        fallback={<Github aria-hidden />}
      />
      <div className="min-w-0 flex-1 space-y-1">{children}</div>
      <ArrowRight
        aria-hidden
        className="size-4 shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover/repo:opacity-100 group-focus-visible/repo:opacity-100 [@media(hover:none)]:opacity-100"
      />
    </PlainButton>
  );
}

function Message({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex min-h-24 items-center justify-center px-4 py-8 text-center text-sm text-muted-foreground">
      {children}
    </div>
  );
}
