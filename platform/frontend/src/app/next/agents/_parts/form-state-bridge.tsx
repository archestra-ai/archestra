import { useEffect, useRef } from "react";
import type { AgentFormFooterState } from "@/components/agent-form";

export type FormState = Pick<
  AgentFormFooterState,
  "formId" | "isSaving" | "isDirty" | "canSubmit"
>;

/**
 * Renders nothing; hands the agent form's save state to the page, whose one
 * bar saves the form along with the rest of the page.
 */
export function FormStateBridge({
  state,
  onChange,
}: {
  state: AgentFormFooterState;
  onChange: (state: FormState) => void;
}) {
  const { formId, isSaving, isDirty, canSubmit } = state;
  const latest = useRef(onChange);
  latest.current = onChange;
  useEffect(() => {
    latest.current({ formId, isSaving, isDirty, canSubmit });
  }, [formId, isSaving, isDirty, canSubmit]);
  return null;
}
