"use client";

import * as LabelPrimitive from "@radix-ui/react-label";
import * as React from "react";

import { HelpTip } from "@/components/kit/help-tip";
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
  /**
   * A "?" after the label that explains it on hover or keyboard focus, for
   * what a hint would spell out at too much length.
   */
  help?: React.ReactNode;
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
  help,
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

  const fieldLabel = (
    <Label
      htmlFor={id}
      className="group-has-[:disabled]/field:opacity-50 group-data-[invalid]/field:text-destructive"
    >
      {label}
      {optional && (
        <span className="font-normal text-muted-foreground">(optional)</span>
      )}
    </Label>
  );

  return (
    <FieldContext.Provider value={{ id, describedBy, invalid }}>
      <div
        data-kit
        data-slot="field"
        data-invalid={invalid || undefined}
        className={cn("group/field grid gap-2", className)}
        {...props}
      >
        {help ? (
          // The tip sits beside the label, not in it, so the control's name
          // stays the label's words.
          <div className="flex min-w-0 items-center gap-1">
            {fieldLabel}
            <HelpTip topic={typeof label === "string" ? label : "this field"}>
              {help}
            </HelpTip>
          </div>
        ) : (
          fieldLabel
        )}
        {hasHint && (
          <p
            id={hintId}
            data-kit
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
            data-kit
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
      data-kit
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

/**
 * Keeps browser and extension password managers away from a field that holds
 * an app secret (an API key, a token, a client secret). The field stays
 * `type="text"`: browsers attach their save-password prompts to password
 * fields, and iCloud Passwords pops one over dialogs.
 */
const SECRET_FIELD_PROPS = {
  autoComplete: "off",
  autoCapitalize: "off",
  autoCorrect: "off",
  spellCheck: false,
  "data-1p-ignore": true,
  "data-lpignore": "true",
  "data-bwignore": "true",
  "data-form-type": "other",
} as const;

/** A masked value can't be copied or cut out of the field, as in a password field. */
function refuseClipboard(event: React.ClipboardEvent) {
  event.preventDefault();
}

/**
 * A single-line text input, 32px tall.
 *
 * `prefix` and `suffix` put fixed text inside the field's border, muted, on
 * either side of what is typed: "$" before a budget, "/ day" or "s" after
 * it. The field still reads as one control: one border, one focus ring.
 *
 * `secret` is for an app secret (an API key, a client secret): what is typed
 * shows as dots, can't be copied out, and password managers leave it alone.
 * A person's own password keeps `type="password"`.
 */
function Input({
  className,
  id,
  prefix,
  suffix,
  secret = false,
  "aria-describedby": describedBy,
  "aria-invalid": invalid,
  ...props
}: Omit<React.ComponentProps<"input">, "prefix"> & {
  prefix?: React.ReactNode;
  suffix?: React.ReactNode;
  secret?: boolean;
}) {
  const wiring = useFieldControl({
    id,
    "aria-describedby": describedBy,
    "aria-invalid": invalid,
  });
  const secretProps = secret
    ? {
        type: "text",
        onCopy: refuseClipboard,
        onCut: refuseClipboard,
        ...SECRET_FIELD_PROPS,
      }
    : {};
  if (prefix == null && suffix == null) {
    return (
      <input
        data-kit
        data-slot="input"
        className={cn(
          controlBase,
          "h-8 py-1 file:inline-flex file:h-7 file:border-0 file:bg-transparent file:text-sm file:font-medium file:text-foreground",
          secret && "secret-masked",
          className,
        )}
        {...props}
        {...secretProps}
        {...wiring}
      />
    );
  }
  return (
    <div
      data-kit
      data-slot="input-group"
      className={cn(
        "flex h-8 w-full min-w-0 items-center rounded-md border border-input bg-transparent text-sm transition-[color,box-shadow] dark:bg-input/30",
        "focus-within:border-ring focus-within:ring-[3px] focus-within:ring-ring/50",
        "has-[input[aria-invalid=true]]:border-destructive has-[input[aria-invalid=true]]:ring-destructive/20",
        "has-[input:disabled]:cursor-not-allowed has-[input:disabled]:opacity-50",
        className,
      )}
    >
      {prefix != null && (
        <span
          data-kit
          data-slot="input-prefix"
          className="shrink-0 pl-3 whitespace-nowrap text-muted-foreground select-none"
        >
          {prefix}
        </span>
      )}
      <input
        data-kit
        data-slot="input"
        className={cn(
          "h-full w-full min-w-0 bg-transparent py-1 outline-none placeholder:text-placeholder disabled:pointer-events-none",
          prefix != null ? "pl-1" : "pl-3",
          suffix != null ? "pr-1" : "pr-3",
          secret && "secret-masked",
        )}
        {...props}
        {...secretProps}
        {...wiring}
      />
      {suffix != null && (
        <span
          data-kit
          data-slot="input-suffix"
          className="shrink-0 pr-3 whitespace-nowrap text-muted-foreground select-none"
        >
          {suffix}
        </span>
      )}
    </div>
  );
}

/**
 * A multi-line text input that grows with its content. `secret` keeps
 * password managers away from a pasted key (a PEM or JSON key file); its
 * text stays readable, so the paste can be checked.
 */
function Textarea({
  className,
  id,
  secret = false,
  "aria-describedby": describedBy,
  "aria-invalid": invalid,
  ...props
}: React.ComponentProps<"textarea"> & { secret?: boolean }) {
  const wiring = useFieldControl({
    id,
    "aria-describedby": describedBy,
    "aria-invalid": invalid,
  });
  return (
    <textarea
      data-kit
      data-slot="textarea"
      className={cn(
        controlBase,
        "flex field-sizing-content min-h-16 py-2 shadow-xs",
        className,
      )}
      {...props}
      {...(secret ? SECRET_FIELD_PROPS : {})}
      {...wiring}
    />
  );
}

export { Field, Input, Label, Textarea, useFieldControl, type FieldProps };
