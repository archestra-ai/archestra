import type {
  DreamerLabelTarget,
  DreamerLabelValue,
} from "@archestra/shared/dreamer";
import { useEffect, useRef, useState } from "react";
import { type DreamerLabel, useSetDreamerLabel } from "./dreamer.query";

/**
 * The rating of an insight or proposal, saved as it is given: Good or Bad on
 * the click, the feedback once typing pauses or the field is left. Keep it
 * mounted per item (`key`): a draft belongs to the item it was typed on.
 */
export function useLabelForm({
  targetType,
  targetId,
  label,
}: {
  targetType: DreamerLabelTarget;
  targetId: string;
  /** The label as the server has it. */
  label: DreamerLabel | null;
}) {
  const setLabel = useSetDreamerLabel();
  // What was sent last counts as saved until it fails: the item read again
  // after a save comes later, and must not undo it on screen meanwhile.
  const sent = setLabel.isError ? undefined : setLabel.variables;
  const choice = sent?.label ?? label?.label ?? null;
  const saved = sent?.feedback ?? label?.feedback ?? "";
  const [draft, setDraft] = useState<string | null>(null);
  const feedback = draft ?? saved;
  const changed = feedback.trim() !== saved;

  const save = (value: DreamerLabelValue) =>
    setLabel.mutate({
      targetType,
      targetId,
      label: value,
      feedback: feedback.trim(),
    });
  const saveFeedback = () => {
    if (choice !== null && changed) save(choice);
  };

  const latestSave = useRef(saveFeedback);
  latestSave.current = saveFeedback;
  useEffect(() => {
    if (draft === null) return;
    const timer = setTimeout(() => latestSave.current(), SAVE_AFTER_MS);
    return () => clearTimeout(timer);
  }, [draft]);
  // Leaving the page while typing saves what was typed.
  useEffect(() => () => latestSave.current(), []);

  return {
    choice,
    feedback,
    setFeedback: setDraft,
    saveFeedback,
    choose: (value: DreamerLabelValue) => {
      if (value !== choice) save(value);
    },
    status: changed
      ? null
      : setLabel.isPending
        ? ("saving" as const)
        : setLabel.isSuccess
          ? ("saved" as const)
          : null,
  };
}

// === internal ===

/** How long typing pauses before the feedback is saved. */
const SAVE_AFTER_MS = 800;
