"use client";

import type {
  DreamerLabelTarget,
  DreamerLabelValue,
} from "@archestra/shared/dreamer";
import { ThumbsDown, ThumbsUp } from "lucide-react";
import { useEffect, useId } from "react";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils/tailwind";
import { DreamerCard } from "./dreamer-ui";
import type { DreamerLabel } from "./dreamer.query";
import { type LabelFormValues, useLabelForm } from "./use-label-form";

/**
 * The one rating of an insight or proposal, the last one set: Good or Bad,
 * with feedback. Bad is not saved without feedback that says what is wrong.
 */
export function RatingCard({
  targetType,
  targetId,
  label,
}: {
  targetType: DreamerLabelTarget;
  targetId: string;
  label: DreamerLabel | null;
}) {
  const feedbackId = useId();
  const { form, choice, canSave, submit, isPending } = useLabelForm({
    targetType,
    targetId,
    initial: valuesOf(label),
  });
  const { reset } = form;
  useEffect(() => {
    reset(valuesOf(label));
  }, [label, reset]);

  const choiceButton = (value: DreamerLabelValue) => {
    const selected = choice === value;
    const Icon = value === "good" ? ThumbsUp : ThumbsDown;
    return (
      <Button
        type="button"
        variant="outline"
        size="sm"
        aria-pressed={selected}
        className={cn(selected && "border-foreground bg-accent")}
        onClick={() => form.setValue("label", value, { shouldDirty: true })}
      >
        <Icon className="size-4" />
        <span>{value === "good" ? "Good" : "Bad"}</span>
      </Button>
    );
  };

  return (
    <DreamerCard className="p-4">
      <form className="flex flex-col gap-3" onSubmit={submit}>
        <div className="flex items-center gap-2">
          {choiceButton("good")}
          {choiceButton("bad")}
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor={feedbackId}>Feedback</Label>
          <Textarea
            id={feedbackId}
            rows={3}
            placeholder={`Why is this ${targetType} bad? Needed for Bad.`}
            {...form.register("feedback")}
          />
        </div>
        <div className="flex justify-end">
          <Button type="submit" size="sm" disabled={!canSave}>
            {isPending ? "Saving…" : "Save"}
          </Button>
        </div>
      </form>
    </DreamerCard>
  );
}

// === internal ===

function valuesOf(label: DreamerLabel | null): LabelFormValues {
  return { label: label?.label ?? null, feedback: label?.feedback ?? "" };
}
