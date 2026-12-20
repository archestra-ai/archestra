"use client";

import { useState } from "react";
import { useCleanDreamerData } from "@/app/dreamer/_parts/dreamer.query";
import { Button } from "@/components/kit/button";
import { Card } from "@/components/kit/card";
import { Checkbox } from "@/components/kit/checkbox";
import { Dialog } from "@/components/kit/dialog";
import { Field, Input } from "@/components/kit/field";
import { Section } from "@/components/kit/section";

/**
 * Admins only: delete all runs' data for everyone and, if ticked, the mined
 * records, once a phrase is typed.
 */
export function CleanDataSection() {
  const [open, setOpen] = useState(false);
  const [records, setRecords] = useState(false);
  const [typed, setTyped] = useState("");
  const clean = useCleanDreamerData();
  const confirmed = typed.trim() === PHRASE;
  const [error, setError] = useState<string | null>(null);
  const confirm = () => {
    if (clean.isPending) return;
    if (!confirmed) {
      setError(`Type "${PHRASE}" to delete.`);
      return;
    }
    clean.mutate({ records }, { onSuccess: () => setOpen(false) });
  };
  return (
    <Section title="Delete all runs data">
      <Card className="flex flex-wrap items-center justify-between gap-4">
        <p className="text-sm">Insights and proposals, for everyone.</p>
        <Button
          variant="destructive"
          onClick={() => {
            setRecords(false);
            setTyped("");
            setError(null);
            setOpen(true);
          }}
        >
          Delete
        </Button>
      </Card>
      <Dialog
        open={open}
        onOpenChange={setOpen}
        title="Delete all runs data?"
        description="Every run's insights and proposals go, for everyone. This can't be undone."
        size="md"
        onSubmit={(event) => {
          event.preventDefault();
          confirm();
        }}
        footer={
          <>
            <Button type="button" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button
              type="submit"
              variant="destructive"
              disabled={clean.isPending}
            >
              {clean.isPending ? "Deleting…" : "Delete all runs data"}
            </Button>
          </>
        }
      >
        <div className="space-y-4">
          <Checkbox
            label="Delete records too"
            checked={records}
            onCheckedChange={(next) => setRecords(next === true)}
          />
          <Field label={`Type "${PHRASE}" to confirm`} error={error}>
            <Input
              value={typed}
              autoComplete="off"
              onChange={(event) => {
                setTyped(event.target.value);
                setError(null);
              }}
            />
          </Field>
        </div>
      </Dialog>
    </Section>
  );
}

// === internal ===

const PHRASE = "I am AI Engineer";
