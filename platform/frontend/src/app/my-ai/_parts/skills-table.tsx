"use client";

import type { ColumnDef } from "@tanstack/react-table";
import { useState } from "react";
import Link from "@/components/link";
import { Button } from "@/components/ui/button";
import { DataTable } from "@/components/ui/data-table";
import { TEXT_LINK } from "../../connection/_parts/program-link";
import { SectionTitle } from "../../connection/_parts/ready-tiles";
import type { MyAiSkill } from "./my-ai.query";
import { allRows, skillFoundIn } from "./my-ai.utils";

/** The rows shown before "Show all". */
const FIRST_ROWS = 8;

/** The skills, one row each however many harnesses have it. */
export function SkillsTable({ skills }: { skills: MyAiSkill[] }) {
  const [showAll, setShowAll] = useState(false);
  const rows = showAll ? skills : skills.slice(0, FIRST_ROWS);
  return (
    <section aria-labelledby="my-ai-skills-title">
      <SectionTitle id="my-ai-skills-title">
        {`Skills (${skills.length})`}
      </SectionTitle>
      <div className="mt-3">
        <DataTable
          columns={COLUMNS}
          data={rows}
          getRowId={(skill) => skill.id}
          pagination={allRows(rows.length)}
          hidePaginationWhenSinglePage
          emptyMessage="No skills found"
        />
      </div>
      {!showAll && skills.length > FIRST_ROWS && (
        <Button
          variant="ghost"
          size="sm"
          className="mt-2"
          onClick={() => setShowAll(true)}
        >
          {`Show all ${skills.length}`}
        </Button>
      )}
    </section>
  );
}

const COLUMNS: ColumnDef<MyAiSkill>[] = [
  {
    id: "skill",
    header: "Skill",
    cell: ({ row }) => <span className="font-medium">{row.original.name}</span>,
  },
  {
    id: "foundIn",
    header: "Found in",
    cell: ({ row }) => skillFoundIn(row.original),
  },
  {
    id: "inSkills",
    header: "In Skills",
    cell: ({ row }) => <MarketplaceStatus skill={row.original} />,
  },
];

function MarketplaceStatus({ skill }: { skill: MyAiSkill }) {
  const { marketplace } = skill;
  if (marketplace.status === "uploaded") {
    return (
      <Link href={`/skills/${marketplace.skillId}`} className={TEXT_LINK}>
        Uploaded
      </Link>
    );
  }
  return (
    <span>
      <span
        className={
          marketplace.status === "failed" ? "text-destructive" : undefined
        }
      >
        {marketplace.status === "failed" ? "Failed" : "Not uploaded"}
      </span>
      <span className="text-muted-foreground">{` · ${marketplace.reason}`}</span>
    </span>
  );
}
