"use client";

import type { ColumnDef } from "@tanstack/react-table";
import { ChevronRight } from "lucide-react";
import Link from "@/components/link";
import { DataTable } from "@/components/ui/data-table";
import { UnstyledButton } from "@/components/ui/unstyled-button";
import { cn } from "@/lib/utils/tailwind";
import { TEXT_LINK } from "../../connection/_parts/program-link";
import { SectionTitle } from "../../connection/_parts/ready-tiles";
import { HarnessIcons } from "./harness-icons";
import type { MyAiSkill } from "./my-ai.query";
import {
  allRows,
  groupSkills,
  harnessesOf,
  type SkillGroup,
} from "./my-ai.utils";

/**
 * The skills by where they come from. The reader's own come first and each
 * says whether it is in Skills; the ones a plugin or a project brought are a
 * row for each plugin and project, which opens to its skills.
 */
export function SkillsTab({ skills }: { skills: MyAiSkill[] }) {
  const { own, plugins, projects } = groupSkills(skills);
  return (
    <div className="space-y-10">
      <section aria-labelledby="my-ai-own-skills">
        <SectionTitle id="my-ai-own-skills">Your skills</SectionTitle>
        <div className="mt-3">
          <DataTable
            columns={OWN_COLUMNS}
            data={own}
            getRowId={(skill) => skill.id}
            pagination={allRows(own.length)}
            hidePaginationWhenSinglePage
            flexibleColumnIds={["skill"]}
            columnDropOrder={["foundIn"]}
            emptyMessage="No skills of your own"
          />
        </div>
      </section>
      <SkillGroups
        id="my-ai-plugin-skills"
        title="From plugins"
        note="They stay with their plugin and are not added to Skills."
        column="Plugin"
        groups={plugins}
      />
      <SkillGroups
        id="my-ai-project-skills"
        title="From projects"
        note="They stay with their project and are not added to Skills."
        column="Project"
        groups={projects}
      />
    </div>
  );
}

function SkillGroups({
  id,
  title,
  note,
  column,
  groups,
}: {
  id: string;
  title: string;
  /** What is the same for every skill of the section. */
  note: string;
  column: string;
  groups: SkillGroup[];
}) {
  if (groups.length === 0) return null;
  return (
    <section aria-labelledby={id}>
      <SectionTitle id={id}>{title}</SectionTitle>
      <p className="mt-1 text-sm text-muted-foreground">{note}</p>
      <div className="mt-3">
        <DataTable
          columns={groupColumns(column)}
          data={groups}
          getRowId={(group) => group.id}
          pagination={allRows(groups.length)}
          hidePaginationWhenSinglePage
          flexibleColumnIds={["group"]}
          columnDropOrder={["foundIn"]}
          expandOnRowClick
          renderSubComponent={({ row }) => (
            <ul className="space-y-2 py-3 pr-2 pl-6">
              {row.original.skills.map((skill) => (
                <li key={skill.id} className="flex min-w-0 gap-3">
                  <span className="shrink-0 font-medium">{skill.name}</span>
                  <span className="truncate text-muted-foreground">
                    {skill.description}
                  </span>
                </li>
              ))}
            </ul>
          )}
        />
      </div>
    </section>
  );
}

const OWN_COLUMNS: ColumnDef<MyAiSkill>[] = [
  {
    id: "skill",
    header: "Skill",
    size: 520,
    cell: ({ row }) => (
      <div className="min-w-0">
        <p className="font-medium">{row.original.name}</p>
        {row.original.description && (
          <p className="truncate text-muted-foreground">
            {row.original.description}
          </p>
        )}
      </div>
    ),
  },
  {
    id: "foundIn",
    header: "Found in",
    size: 120,
    cell: ({ row }) => <HarnessIcons ids={harnessesOf(row.original.sources)} />,
  },
  {
    id: "inSkills",
    header: "In Skills",
    size: 260,
    cell: ({ row }) => <MarketplaceStatus skill={row.original} />,
  },
];

function groupColumns(name: string): ColumnDef<SkillGroup>[] {
  return [
    {
      id: "group",
      header: name,
      size: 520,
      cell: ({ row }) => (
        <div className="flex min-w-0 items-center gap-2">
          <ChevronRight
            aria-hidden
            className={cn(
              "size-4 shrink-0 text-muted-foreground transition-transform",
              row.getIsExpanded() && "rotate-90",
            )}
          />
          <UnstyledButton
            className="shrink-0 font-medium"
            aria-expanded={row.getIsExpanded()}
            onClick={(event) => {
              // The row opens on a click too.
              event.stopPropagation();
              row.toggleExpanded();
            }}
          >
            {row.original.name}
          </UnstyledButton>
          <span className="truncate text-muted-foreground">
            {row.original.detail}
          </span>
        </div>
      ),
    },
    {
      id: "foundIn",
      header: "Found in",
      size: 120,
      cell: ({ row }) => <HarnessIcons ids={row.original.harnesses} />,
    },
    {
      id: "skills",
      header: "Skills",
      size: 260,
      cell: ({ row }) => (
        <span className="tabular-nums">{row.original.skills.length}</span>
      ),
    },
  ];
}

function MarketplaceStatus({ skill }: { skill: MyAiSkill }) {
  const { marketplace } = skill;
  if (marketplace.status === "uploaded") {
    return (
      <Link href={`/skills/${marketplace.skillId}`} className={TEXT_LINK}>
        Added
      </Link>
    );
  }
  return (
    <div>
      <p
        className={
          marketplace.status === "failed" ? "text-destructive" : undefined
        }
      >
        {marketplace.status === "failed" ? "Could not be added" : "Not added"}
      </p>
      <p className="text-muted-foreground">{marketplace.reason}</p>
    </div>
  );
}
