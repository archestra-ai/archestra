import { AlertCircle } from "lucide-react";
import { type ReactNode, useId, useState } from "react";
import { FormDialog } from "@/components/form-dialog";
import {
  type RuntimeTierFormField,
  type RuntimeTierFormValues,
  type RuntimeTierInput,
  runtimeTierFormMemory,
  suggestRuntimeTierName,
  validateRuntimeTierForm,
} from "@/components/runtime-tiers/runtime-tier-form";
import {
  RuntimeTierField as Field,
  RuntimeTierResourceFields,
} from "@/components/runtime-tiers/runtime-tier-resource-fields";
import { Button } from "@/components/ui/button";
import { DialogBody, DialogStickyFooter } from "@/components/ui/dialog";
import { InlineNotice, InlineNoticeText } from "@/components/ui/inline-notice";
import { Input } from "@/components/ui/input";

/** Shared tier editor; callers own their tier-specific fields and persistence. */
export function RuntimeTierEditor({
  open,
  onOpenChange,
  originalName,
  initialValues,
  existingNames,
  defaultCpuRequest,
  onSave,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  originalName: string | null;
  initialValues: RuntimeTierFormValues;
  existingNames: readonly string[];
  defaultCpuRequest: number;
  onSave: (
    tier: RuntimeTierInput,
    values: RuntimeTierFormValues,
  ) => Promise<void>;
  children?: (fields: {
    id: string;
    values: RuntimeTierFormValues;
    update: (patch: Partial<RuntimeTierFormValues>) => void;
    touch: (field: RuntimeTierFormField) => void;
    shown: (field: RuntimeTierFormField) => string | undefined;
  }) => ReactNode;
}) {
  const id = useId();
  const isEditing = originalName !== null;
  // A new tier opens with a suggested name in the field: its real, editable
  // value, so no tier is ever created under a name the person did not see.
  const openingForm = () => {
    const suggestedName = isEditing
      ? ""
      : suggestRuntimeTierName(existingNames);
    return {
      values: isEditing
        ? initialValues
        : { ...initialValues, name: suggestedName },
      suggestedName,
      // What the tier being edited stores, for the rules that leave a
      // stored amount alone.
      stored: isEditing ? initialValues : undefined,
    };
  };
  const [form, setForm] = useState(openingForm);
  const { values, suggestedName, stored } = form;
  const setValues = (
    next: (current: RuntimeTierFormValues) => RuntimeTierFormValues,
  ) => setForm((current) => ({ ...current, values: next(current.values) }));
  const [touched, setTouched] = useState<Set<RuntimeTierFormField>>(
    () => new Set(),
  );
  const [submitted, setSubmitted] = useState(false);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  // A fresh form each time the dialog opens, for whichever tier it is for.
  // Initial values and names are captured at that moment, so a refetch does
  // not discard edits. Done while rendering, not in an effect: the fields
  // then mount with their opening text, which is what "nothing typed yet"
  // is measured against when the dialog is closed.
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) {
      setForm(openingForm());
      setTouched(new Set());
      setSubmitted(false);
      setFailure(null);
    }
  }

  const otherNames = existingNames.filter((name) => name !== originalName);
  const effectiveValues = {
    ...values,
    cpuRequest: values.cpuRequest.trim() || String(defaultCpuRequest),
  };
  // Still the name the dialog suggested: typing replaces it in one go.
  const nameIsSuggestion = !isEditing && values.name === suggestedName;
  const { errors, tier: valid } = validateRuntimeTierForm(effectiveValues, {
    otherNames,
    stored,
  });
  const defaultMemory = runtimeTierFormMemory({
    cpuRequest: effectiveValues.cpuRequest,
    cpuLimit: values.cpuLimit,
    memoryRequestGiB: values.memoryRequestGiB,
  });
  const shown = (field: RuntimeTierFormField): string | undefined =>
    open && (submitted || touched.has(field)) ? errors[field] : undefined;

  const update = (patch: Partial<RuntimeTierFormValues>) => {
    setValues((current) => ({ ...current, ...patch }));
    setFailure(null);
  };
  const touch = (field: RuntimeTierFormField) =>
    setTouched((current) => new Set(current).add(field));

  const submit = async () => {
    setSubmitted(true);
    if (!valid) return;
    setSaving(true);
    try {
      await onSave(valid, values);
    } catch (error) {
      setFailure(
        error instanceof Error && error.message
          ? error.message
          : "The tier could not be saved",
      );
    } finally {
      setSaving(false);
    }
  };

  return (
    <FormDialog
      open={open}
      onOpenChange={onOpenChange}
      title={isEditing ? "Edit tier" : "Create tier"}
      size="small"
    >
      <form
        // The fields explain their own problems; the browser's bubbles and
        // step rules would block the save on amounts such as 8.
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <DialogBody className="space-y-4">
          <Field id={`${id}-name`} label="Name" error={shown("name")}>
            <Input
              id={`${id}-name`}
              value={values.name}
              onChange={(event) => update({ name: event.target.value })}
              onBlur={() => touch("name")}
              aria-invalid={shown("name") ? true : undefined}
              aria-describedby={
                shown("name")
                  ? `${id}-name-error`
                  : nameIsSuggestion
                    ? `${id}-name-hint`
                    : undefined
              }
              onFocus={(event) => {
                if (nameIsSuggestion) event.target.select();
              }}
              autoComplete="off"
              autoFocus
            />
            {nameIsSuggestion && !shown("name") && (
              <p
                id={`${id}-name-hint`}
                className="text-sm text-muted-foreground"
              >
                A suggested name. Type over it to choose your own.
              </p>
            )}
          </Field>
          <RuntimeTierResourceFields
            id={id}
            values={values}
            update={update}
            touch={touch}
            shown={shown}
            defaultCpuRequest={defaultCpuRequest}
            defaultMemory={defaultMemory}
          />
          {children?.({ id, values, update, touch, shown })}
          {failure && (
            <InlineNotice variant="error" role="alert">
              <AlertCircle />
              <span className="font-medium">Could not save tier</span>
              <InlineNoticeText>{failure}</InlineNoticeText>
            </InlineNotice>
          )}
        </DialogBody>
        <DialogStickyFooter>
          <Button
            type="button"
            variant="outline"
            onClick={() => onOpenChange(false)}
          >
            Cancel
          </Button>
          <Button type="submit" disabled={saving || (submitted && !valid)}>
            {saving ? "Saving…" : isEditing ? "Save changes" : "Create tier"}
          </Button>
        </DialogStickyFooter>
      </form>
    </FormDialog>
  );
}
