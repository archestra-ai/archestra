import type {
  DreamerLabelTarget,
  DreamerLabelValue,
} from "@archestra/shared/dreamer";
import { useForm } from "react-hook-form";
import { useSetDreamerLabel } from "./dreamer.query";

export type LabelFormValues = {
  label: DreamerLabelValue | null;
  feedback: string;
};

/**
 * The one label of an insight or proposal, Good or Bad, with feedback. Bad is
 * not saved without feedback that says what is wrong.
 */
export function useLabelForm({
  targetType,
  targetId,
  initial,
  onSaved,
}: {
  targetType: DreamerLabelTarget;
  targetId: string;
  initial: LabelFormValues;
  onSaved?: () => void;
}) {
  const setLabel = useSetDreamerLabel();
  const form = useForm<LabelFormValues>({ defaultValues: initial });
  const choice = form.watch("label");
  const feedback = form.watch("feedback");
  // Read on every render: the form tracks only the state a render reads.
  const { isDirty } = form.formState;
  const canSave =
    choice !== null &&
    !(choice === "bad" && feedback.trim() === "") &&
    isDirty &&
    !setLabel.isPending;

  const submit = form.handleSubmit((values) => {
    if (values.label === null) return;
    setLabel.mutate(
      {
        targetType,
        targetId,
        label: values.label,
        feedback: values.feedback.trim(),
      },
      { onSuccess: onSaved },
    );
  });

  return { form, choice, canSave, submit, isPending: setLabel.isPending };
}
