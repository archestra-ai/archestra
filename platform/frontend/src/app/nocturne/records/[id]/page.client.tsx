"use client";

import type { ColumnDef } from "@tanstack/react-table";
import { Trash2 } from "lucide-react";
import { useState } from "react";
import Link from "@/components/link";
import { LoadingState } from "@/components/loading";
import { PageBackLink } from "@/components/page-back-link";
import { PageLayout } from "@/components/page-layout";
import { QueryLoadError } from "@/components/query-load-error";
import { Button } from "@/components/ui/button";
import { DataTable } from "@/components/ui/data-table";
import { notFound, useRouter } from "@/lib/navigation";
import { cn } from "@/lib/utils/tailwind";
import { DeleteRecordDialog } from "../../_parts/delete-record-dialog";
import { NocturneSection, MonoChip } from "../../_parts/nocturne-ui";
import {
  type NocturneRecord,
  useNocturneRecord,
} from "../../_parts/nocturne.query";
import { formatDay, shortSha } from "../../_parts/nocturne.utils";

export function RecordPage({ id }: { id: string }) {
  const router = useRouter();
  const record = useNocturneRecord(id);
  const [deleting, setDeleting] = useState(false);

  if (record.isPending) return <LoadingState />;
  if (record.isLoadingError) {
    return (
      <QueryLoadError
        title="Couldn't load the record"
        onRetry={() => record.refetch()}
      />
    );
  }
  if (!record.data) notFound();

  const data = record.data;
  const meta = [
    data.sessionId,
    data.repo,
    formatDay(data.day),
    `${data.promptsReviewed} prompts reviewed`,
    `Miner ${shortSha(data.minerVersion)}`,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <PageLayout
      title={data.title || data.sessionId}
      description={meta}
      backLink={<PageBackLink href="/nocturne">Back to Nocturne</PageBackLink>}
      stackHeaderOnMobile
      actionButton={
        <Button
          variant="outline"
          size="sm"
          className="text-destructive hover:text-destructive"
          onClick={() => setDeleting(true)}
        >
          <Trash2 className="size-4" />
          <span>Delete record</span>
        </Button>
      }
    >
      <div className="flex flex-col gap-6">
        <NocturneSection label="Tasks">
          <DataTable
            columns={taskColumns}
            data={data.tasks}
            flexibleColumnIds={["did", "steps"]}
            hideSelectedCount
            hidePaginationWhenSinglePage
            resetPageKey={data.id}
            emptyMessage="No tasks"
          />
        </NocturneSection>
        <NocturneSection label="Problems">
          <DataTable
            columns={problemColumns}
            data={data.problems}
            flexibleColumnIds={["what", "quote", "needed"]}
            hideSelectedCount
            hidePaginationWhenSinglePage
            resetPageKey={data.id}
            emptyMessage="No problems"
          />
        </NocturneSection>
      </div>
      <DeleteRecordDialog
        recordId={deleting ? data.id : null}
        onOpenChange={setDeleting}
        onDeleted={() => router.push("/nocturne?tab=records")}
      />
    </PageLayout>
  );
}

// === internal ===

type RecordTask = NocturneRecord["tasks"][number];
type RecordProblem = NocturneRecord["problems"][number];

const taskColumns: ColumnDef<RecordTask>[] = [
  {
    id: "did",
    header: "Did",
    cell: ({ row }) => <Wrapped text={row.original.did} />,
  },
  {
    id: "skill",
    header: "Skill",
    size: 160,
    cell: ({ row }) => <SkillCell skill={row.original.skill} />,
  },
  {
    id: "steps",
    header: "Steps",
    cell: ({ row }) => <Wrapped text={row.original.steps} muted />,
  },
  {
    id: "insight",
    header: "Insight",
    size: 220,
    cell: ({ row }) => <InsightCell insight={row.original.insight} />,
  },
];

const problemColumns: ColumnDef<RecordProblem>[] = [
  {
    id: "what",
    header: "What happened",
    cell: ({ row }) => <Wrapped text={row.original.what} />,
  },
  {
    id: "quote",
    header: "Quote",
    cell: ({ row }) => <Wrapped text={row.original.quote} muted />,
  },
  {
    id: "skill",
    header: "Skill",
    size: 160,
    cell: ({ row }) => <SkillCell skill={row.original.skill} />,
  },
  {
    id: "needed",
    header: "Needed",
    cell: ({ row }) => <Wrapped text={row.original.needed} />,
  },
  {
    id: "insight",
    header: "Insight",
    size: 220,
    cell: ({ row }) => <InsightCell insight={row.original.insight} />,
  },
];

function Wrapped({ text, muted }: { text: string | null; muted?: boolean }) {
  if (!text) return null;
  return (
    <span
      className={cn("whitespace-pre-line", muted && "text-muted-foreground")}
    >
      {text}
    </span>
  );
}

function SkillCell({ skill }: { skill: string | null }) {
  return skill ? <MonoChip>{skill}</MonoChip> : null;
}

/** The insight the task or problem is in, or a muted "None". */
function InsightCell({ insight }: { insight: RecordTask["insight"] }) {
  if (!insight) return <span className="text-muted-foreground">None</span>;
  return (
    <Link
      href={`/nocturne/insights/${insight.id}`}
      className="block truncate underline-offset-4 hover:underline"
    >
      {insight.what}
    </Link>
  );
}
