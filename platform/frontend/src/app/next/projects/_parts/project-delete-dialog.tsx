"use client";

import { buildProjectDeleteDescription } from "@/app/projects/project-delete-description";
import { ConfirmDialog } from "@/components/kit/dialog";
import { useScheduleTriggers } from "@/lib/schedule-trigger.query";

/**
 * "Delete <project>?", saying how many scheduled tasks go with it (they
 * cascade). Mount it only while a delete is being confirmed, so the
 * schedules are counted only then.
 */
export function ProjectDeleteDialog({
  project,
  onOpenChange,
  onConfirm,
  isPending,
}: {
  project: { id: string; name: string };
  onOpenChange: (open: boolean) => void;
  onConfirm: () => unknown;
  isPending: boolean;
}) {
  const { data } = useScheduleTriggers({ projectId: project.id });
  return (
    <ConfirmDialog
      open
      onOpenChange={onOpenChange}
      title={`Delete ${project.name}?`}
      description={buildProjectDeleteDescription(data?.pagination.total ?? 0)}
      confirmLabel="Delete"
      pendingLabel="Deleting…"
      isPending={isPending}
      onConfirm={onConfirm}
    />
  );
}
