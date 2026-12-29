"use client";

import { useId, useState } from "react";
import { DeleteConfirmDialog } from "@/components/delete-confirm-dialog";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { useCleanNocturneData } from "./nocturne.query";

/**
 * The last part of the settings: delete all runs' data for everyone and, if
 * ticked, the mined records, once a phrase is typed.
 */
export function CleanDataSection() {
  const recordsId = useId();
  const [open, setOpen] = useState(false);
  const [records, setRecords] = useState(false);
  const clean = useCleanNocturneData();
  return (
    <section className="flex flex-wrap items-center justify-between gap-4">
      <div className="flex flex-col gap-1">
        <h2 className="text-base font-semibold">Delete all runs data</h2>
        <p className="text-sm text-muted-foreground">
          Insights and proposals, for everyone.
        </p>
      </div>
      <Button
        size="sm"
        variant="outline"
        className="border-destructive text-destructive hover:text-destructive"
        onClick={() => {
          setRecords(false);
          setOpen(true);
        }}
      >
        Delete
      </Button>
      <DeleteConfirmDialog
        open={open}
        onOpenChange={setOpen}
        title="Delete all runs data"
        confirmLabel="Delete all runs data"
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
          <Label htmlFor={recordsId}>Delete records too</Label>
        </div>
      </DeleteConfirmDialog>
    </section>
  );
}
