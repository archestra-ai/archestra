"use client";

import { useId } from "react";
import { RadioCard } from "@/components/radio-card";
import { RadioGroup } from "@/components/ui/radio-group";
import { DialogSection } from "./dialog-section";

/**
 * Whose credentials a battery reads for a named environment's servers: the
 * organization's, which the environment follows, or the environment's own.
 */
export type BatteryConnectionMode = "follow" | "own";

/**
 * The choice between the two for one named environment, in a battery's
 * dialog. The chosen card is the connection the environment has; choosing
 * the other one says how the next server is attached and which credentials
 * are set below.
 */
export function BatteryConnectionSection({
  environment,
  builtInName,
  value,
  onChange,
  organizationKeys,
  followUnavailable,
  readOnly,
  disabled,
}: {
  /** The named environment's name. */
  environment: string;
  /** The built-in environment's name, which stands for the organization. */
  builtInName: string;
  /** The connection shown as chosen; null while the environment has neither. */
  value: BatteryConnectionMode | null;
  onChange: (mode: BatteryConnectionMode) => void;
  /** The keys the organization's connection reads. */
  organizationKeys: readonly string[];
  /** Why the environment cannot follow the organization, said on that card. */
  followUnavailable: string | null;
  /** The reader may not change this environment's connection. */
  readOnly: boolean;
  /** A write is under way. */
  disabled: boolean;
}) {
  const baseId = useId();
  const keys =
    organizationKeys.length > 0 ? `, ${organizationKeys.join(", ")}` : "";
  return (
    <DialogSection
      title="Connection"
      description={
        readOnly
          ? `Changing ${environment}'s connection takes permission to update its Guardrails policy.`
          : undefined
      }
    >
      <RadioGroup
        aria-label={`Connection in ${environment}`}
        value={value ?? ""}
        onValueChange={(next) => onChange(next === "own" ? "own" : "follow")}
        disabled={readOnly || disabled}
        className="grid gap-2"
      >
        <RadioCard
          id={`${baseId}-follow`}
          value="follow"
          title={`Follow ${builtInName}`}
          detail={
            followUnavailable ??
            `Lookups use the organization's credential${keys}. Nothing to set up.`
          }
          disabled={readOnly || disabled || followUnavailable !== null}
        />
        <RadioCard
          id={`${baseId}-own`}
          value="own"
          title={`${environment}'s own`}
          detail={`Lookups use a credential you choose. Only servers in ${environment} use it.`}
          disabled={readOnly || disabled}
        />
      </RadioGroup>
    </DialogSection>
  );
}
