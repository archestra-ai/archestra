"use client";

import * as LabelPrimitive from "@radix-ui/react-label";
import * as React from "react";

import { cn } from "@/lib/utils/tailwind";

/**
 * A form field as one component: label, hint, control, error.
 *
 * The hint sits under the label and above the control, so the field reads
 * label -> explanation -> input; the error goes under the control. Field
 * gives `Input` and `Textarea` their id, `aria-describedby` (hint, then
 * error) and `aria-invalid` through context, so the control takes only its
 * own props (`{...register("name")}` included). Put the id on Field, not on
 * the control: inside a Field the control always takes Field's id.
 *
 * The look is the app's current form for now. Spacing stays on the scale:
 * 8px between label, hint, control and error.
 */
type FieldProps = Omit<React.ComponentProps<"div">, "children"> & {
  label: React.ReactNode;
  /** One sentence under the label, before the control. */
  hint?: React.ReactNode;
  /** Shown under the control; also marks the control invalid. */
  error?: React.ReactNode;
  /** Adds "(optional)" after the label. */
  optional?: boolean;
  /** The control's id; generated when left out. */
  id?: string;
  children: React.ReactNode;
};

type FieldContextValue = {
  id: string;
  describedBy: string | undefined;
  invalid: boolean;
};

const FieldContext = React.createContext<FieldContextValue | null>(null);

function Field({
  label,
  hint,
  error,
  optional = false,
  id: idProp,
  className,
  children,
  ...props
}: FieldProps) {
  const generatedId = React.useId();
  const id = idProp ?? generatedId;
  const hintId = `${id}-hint`;
  const errorId = `${id}-error`;
  const hasHint = hint != null && hint !== false && hint !== "";
  const invalid = error != null && error !== false && error !== "";
  const describedBy =
    [hasHint && hintId, invalid && errorId].filter(Boolean).join(" ") ||
    undefined;

  return (
    <FieldContext.Provider value={{ id, describedBy, invalid }}>
      <div
        data-slot="field"
        data-invalid={invalid || undefined}
        className={cn("group/field grid gap-2", className)}
        {...props}
      >
        <Label
          htmlFor={id}
          className="group-has-[:disabled]/field:opacity-50 group-data-[invalid]/field:text-destructive"
        >
          {label}
          {optional && (
            <span className="font-normal text-muted-foreground">
              (optional)
            </span>
          )}
        </Label>
        {hasHint && (
          <p
            id={hintId}
            data-slot="field-hint"
            className="text-xs text-muted-foreground"
          >
            {hint}
          </p>
        )}
        {children}
        {invalid && (
          <p
            id={errorId}
            data-slot="field-error"
            className="text-xs text-destructive"
          >
            {error}
          </p>
        )}
      </div>
    </FieldContext.Provider>
  );
}

/**
 * The id and aria wiring a control inside a Field takes. Outside a Field it
 * returns the control's own props unchanged.
 */
function useFieldControl({
  id,
  "aria-describedby": describedBy,
  "aria-invalid": invalid,
}: {
  id?: string;
  "aria-describedby"?: string;
  "aria-invalid"?: React.AriaAttributes["aria-invalid"];
}) {
  const field = React.useContext(FieldContext);
  if (!field) {
    return {
      id,
      "aria-describedby": describedBy,
      "aria-invalid": invalid,
    };
  }
  return {
    id: field.id,
    "aria-describedby":
      [field.describedBy, describedBy].filter(Boolean).join(" ") || undefined,
    "aria-invalid": field.invalid || invalid || undefined,
  };
}

function Label({
  className,
  ...props
}: React.ComponentProps<typeof LabelPrimitive.Root>) {
  return (
    <LabelPrimitive.Root
      data-slot="label"
      className={cn(
        "flex items-center gap-2 text-sm leading-none font-medium peer-disabled:cursor-not-allowed peer-disabled:opacity-50",
        className,
      )}
      {...props}
    />
  );
}

const controlBase =
  "w-full min-w-0 rounded-md border border-input bg-transparent px-3 text-sm transition-[color,box-shadow] outline-none  placeholder:text-placeholder disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50 dark:bg-input/30 focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 aria-invalid:border-destructive aria-invalid:ring-destructive/20 dark:aria-invalid:ring-destructive/40";

/** A single-line text input, 32px tall. */
function Input({
  className,
  id,
  "aria-describedby": describedBy,
  "aria-invalid": invalid,
  ...props
}: React.ComponentProps<"input">) {
  const wiring = useFieldControl({
    id,
    "aria-describedby": describedBy,
    "aria-invalid": invalid,
  });
  return (
    <input
      data-slot="input"
      className={cn(
        controlBase,
        "h-8 py-1 file:inline-flex file:h-7 file:border-0 file:bg-transparent file:text-sm file:font-medium file:text-foreground",
        className,
      )}
      {...props}
      {...wiring}
    />
  );
}

/** A multi-line text input that grows with its content. */
function Textarea({
  className,
  id,
  "aria-describedby": describedBy,
  "aria-invalid": invalid,
  ...props
}: React.ComponentProps<"textarea">) {
  const wiring = useFieldControl({
    id,
    "aria-describedby": describedBy,
    "aria-invalid": invalid,
  });
  return (
    <textarea
      data-slot="textarea"
      className={cn(
        controlBase,
        "flex field-sizing-content min-h-16 py-2 shadow-xs",
        className,
      )}
      {...props}
      {...wiring}
    />
  );
}

export { Field, Input, Label, Textarea, useFieldControl, type FieldProps };
