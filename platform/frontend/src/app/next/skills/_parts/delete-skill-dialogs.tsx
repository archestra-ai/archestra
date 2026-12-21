"use client";

import { useSingleFlight } from "@/app/skills/_parts/use-single-flight";
import { DeletedItemsHint } from "@/components/deleted-items-hint";
import { ItemNames } from "@/components/item-names";
import { ConfirmDialog } from "@/components/kit/dialog";
import { PERMANENT_DELETE_LABEL } from "@/components/permanent-delete";
import { useHasPermissions } from "@/lib/auth/auth.query";
import {
  useBulkDeleteSkills,
  useDeleteSkill,
  usePermanentlyDeleteSkills,
} from "@/lib/skills/skill.query";
import { SKILLS_LIST_HREF } from "./skill-list-model";

type NamedSkill = { id: string; name: string };

/**
 * Deleting one skill or several: the one confirm shape, a title and what
 * happens (agents lose it, and where deleted skills come back from).
 */
export function DeleteSkillsDialog({
  skills,
  open,
  onOpenChange,
  onDeleted,
}: {
  skills: NamedSkill[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Fires once at least one skill is deleted, before the dialog closes. */
  onDeleted?: () => void;
}) {
  const deleteOne = useDeleteSkill();
  const deleteMany = useBulkDeleteSkills();
  const { data: canOpenDeletedView } = useHasPermissions(
    { skill: ["update"] },
    "*",
  );
  const single = skills.length === 1;
  // One request per confirmation: a second click before the button shows
  // as busy would repeat the delete, and the repeat reports "not found".
  const confirm = useSingleFlight(async () => {
    if (single) {
      const result = await deleteOne.mutateAsync(skills[0].id);
      if (!result) return;
    } else {
      const result = await deleteMany
        .mutateAsync(skills.map((skill) => skill.id))
        .catch(() => null);
      if (!result || result.succeeded.length === 0) return;
    }
    onDeleted?.();
    onOpenChange(false);
  });
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={onOpenChange}
      title={single ? "Delete skill" : `Delete ${skills.length} skills`}
      description={
        <>
          <span className="block">
            <span>Agents will no longer be able to use </span>
            <ItemNames items={skills} />
            <span>{single ? " skill." : " skills."}</span>
          </span>
          <span className="mt-3 block">
            <DeletedItemsHint
              nounPlural="skills"
              listPath={SKILLS_LIST_HREF}
              listName="Skills"
              canOpenDeletedView={canOpenDeletedView === true}
              onNavigate={() => onOpenChange(false)}
            />
          </span>
        </>
      }
      isPending={deleteOne.isPending || deleteMany.isPending}
      confirmLabel={single ? "Delete skill" : "Delete skills"}
      pendingLabel="Deleting..."
      onConfirm={confirm}
    />
  );
}

/** Destroying deleted skills for good, from a row or the selection. */
export function PermanentlyDeleteSkillsDialog({
  skills,
  open,
  onOpenChange,
  onDeleted,
}: {
  skills: NamedSkill[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onDeleted?: () => void;
}) {
  const purge = usePermanentlyDeleteSkills();
  const confirm = useSingleFlight(async () => {
    const result = await purge
      .mutateAsync(skills.map((skill) => skill.id))
      .catch(() => null);
    if (!result || result.succeeded.length === 0) return;
    onDeleted?.();
    onOpenChange(false);
  });
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={onOpenChange}
      title={
        skills.length === 1
          ? "Delete skill permanently"
          : `Delete ${skills.length} skills permanently`
      }
      description="Permanent deletion can not be undone."
      isPending={purge.isPending}
      confirmLabel={PERMANENT_DELETE_LABEL}
      onConfirm={confirm}
    />
  );
}
