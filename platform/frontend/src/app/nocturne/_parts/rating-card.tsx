"use client";

import type {
  NocturneLabelTarget,
  NocturneLabelValue,
} from "@archestra/shared/nocturne";
import { ThumbsDown, ThumbsUp } from "lucide-react";
import { useEffect, useId, useRef } from "react";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils/tailwind";
import { NocturneCard } from "./nocturne-ui";
import type { NocturneLabel } from "./nocturne.query";
import { useLabelForm } from "./use-label-form";

/**
 * The one rating of an insight or proposal, the last one set. Good and Bad
 * save on the click and open a field for feedback, which saves itself.
 */
export function RatingCard({
  targetType,
  targetId,
  label,
}: {
  targetType: NocturneLabelTarget;
  targetId: string;
  label: NocturneLabel | null;
}) {
  const feedbackId = useId();
  const feedbackRef = useRef<HTMLTextAreaElement>(null);
  const clicked = useRef(false);
  const { choice, choose, feedback, setFeedback, saveFeedback, status } =
    useLabelForm({ targetType, targetId, label });

  // The field opens with the first rating: put the cursor in it after a
  // click, not when the page opens on an item rated before.
  useEffect(() => {
    if (choice === null || !clicked.current) return;
    clicked.current = false;
    feedbackRef.current?.focus();
  }, [choice]);

  const choiceButton = (value: NocturneLabelValue) => {
    const selected = choice === value;
    const Icon = value === "good" ? ThumbsUp : ThumbsDown;
    return (
      <Button
        type="button"
        variant="outline"
        size="sm"
        aria-pressed={selected}
        className={cn(selected && "border-foreground bg-accent")}
        onClick={() => {
          clicked.current = true;
          choose(value);
        }}
      >
        <Icon className="size-4" />
        <span>{value === "good" ? "Good" : "Bad"}</span>
      </Button>
    );
  };

  return (
    <NocturneCard className="flex flex-col gap-3 p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-base font-semibold">
          Is this a good {targetType}?
        </h2>
        <div className="flex items-center gap-2">
          {choiceButton("good")}
          {choiceButton("bad")}
        </div>
      </div>
      {choice === null ? null : (
        <div className="flex flex-col gap-2">
          <Label htmlFor={feedbackId}>
            {choice === "bad"
              ? "What is wrong? (optional)"
              : "Comment (optional)"}
          </Label>
          <Textarea
            ref={feedbackRef}
            id={feedbackId}
            className="max-h-56 min-h-20 resize-none"
            value={feedback}
            onChange={(event) => setFeedback(event.target.value)}
            onBlur={saveFeedback}
          />
          <output className="min-h-4 text-xs text-muted-foreground">
            {status === null ? null : (
              <span>{status === "saving" ? "Saving…" : "Saved"}</span>
            )}
          </output>
        </div>
      )}
    </NocturneCard>
  );
}
