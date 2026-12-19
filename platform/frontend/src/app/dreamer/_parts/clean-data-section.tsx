"use client";

import { useId, useState } from "react";
import { DeleteConfirmDialog } from "@/components/delete-confirm-dialog";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { useCleanDreamerData } from "./dreamer.query";

/**
 * The danger zone of the settings: delete all runs' data for everyone and, if
 * ticked, the mined records, once a phrase is typed.
 */
export function CleanDataSection() {
  const recordsId = useId();
  const [open, setOpen] = useState(false);
  const [records, setRecords] = useState(false);
  const clean = useCleanDreamerData();
  return (
    <section className="flex max-w-2xl flex-col gap-4">
      <h2 className="text-base font-semibold text-destructive">Danger zone</h2>
      <div className="flex flex-wrap items-center justify-between gap-4 rounded-lg border border-destructive/40 p-4">
        <p className="text-sm text-muted-foreground">
          Delete all runs data (insights and proposals).
        </p>
        <Button
          size="sm"
          variant="destructive"
          onClick={() => {
            setRecords(false);
            setOpen(true);
          }}
        >
          Clean data
        </Button>
      </div>
      <DeleteConfirmDialog
        open={open}
        onOpenChange={setOpen}
        title="Delete all runs data?"
        description="Insights and proposals are deleted for everyone. This can't be undone."
        confirmationPhrase="I am AI Engineer"
        isPending={clean.isPending}
        onConfirm={() =>
          clean.mutate({ records }, { onSuccess: () => setOpen(false) })
        }
      >
        <div className="flex items-center gap-2">
          <Checkbox
            id={recordsId}
            checked={records}
            onCheckedChange={(next) => setRecords(next === true)}
          />
          <Label htmlFor={recordsId}>Delete mined records too</Label>
        </div>
      </DeleteConfirmDialog>
    </section>
  );
}
