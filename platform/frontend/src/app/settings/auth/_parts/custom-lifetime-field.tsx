"use client";

import { useState } from "react";
import type { UseFormReturn } from "react-hook-form";
import {
  FormControl,
  FormDescription,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  type AuthSettingsFormValues,
  formatLifetime,
  LIFETIME_UNITS,
  type LifetimeUnit,
  largestWholeUnit,
} from "./auth-settings-form";

/**
 * A lifetime of the admin's own choosing, entered as a number and a unit.
 * The form (and the API) keep it in seconds; an empty box is `null`, so the
 * number can be deleted and typed again.
 */
export function CustomLifetimeField({
  form,
  name,
  subject,
  description,
  minSeconds,
  maxSeconds,
}: {
  form: UseFormReturn<AuthSettingsFormValues>;
  name: "oauthCustomLifetimeSeconds" | "sessionCustomLifetimeSeconds";
  /** What the lifetime belongs to, as its messages name it: "Token lifetime". */
  subject: string;
  description: React.ReactNode;
  minSeconds: number;
  maxSeconds: number;
}) {
  return (
    <FormField
      control={form.control}
      name={name}
      rules={{
        validate: (seconds) => {
          if (seconds === null) return `${subject} is required`;
          if (seconds < minSeconds)
            return `${subject} must be at least ${formatLifetime(minSeconds)}`;
          if (seconds > maxSeconds)
            return `${subject} must be at most ${formatLifetime(maxSeconds)}`;
          return true;
        },
      }}
      render={({ field }) => (
        <FormItem>
          <FormLabel>Custom lifetime</FormLabel>
          <FormDescription>{description}</FormDescription>
          <LifetimeInput
            subject={subject}
            seconds={field.value}
            onChange={field.onChange}
            onBlur={field.onBlur}
          />
          <FormMessage />
        </FormItem>
      )}
    />
  );
}

function LifetimeInput({
  subject,
  seconds,
  onChange,
  onBlur,
}: {
  subject: string;
  seconds: number | null;
  onChange: (seconds: number | null) => void;
  onBlur: () => void;
}) {
  const [typed, setTyped] = useState(() => toEntry(seconds));
  // What was typed stands for as long as it still says the form's value.
  // After a reset or a preset choice it does not, and the value is shown.
  const entry = toSeconds(typed) === seconds ? typed : toEntry(seconds);
  const change = (next: Entry) => {
    setTyped(next);
    onChange(toSeconds(next));
  };
  return (
    <div className="flex gap-2">
      <FormControl>
        <Input
          inputMode="numeric"
          autoComplete="off"
          className="min-w-0 flex-1"
          value={entry.amount}
          maxLength={9}
          onChange={(event) =>
            // Digits only: a whole number of the chosen unit.
            change({
              ...entry,
              amount: event.target.value
                .replace(/\D/g, "")
                .replace(/^0+(?=\d)/, ""),
            })
          }
          onBlur={onBlur}
        />
      </FormControl>
      <Select
        value={entry.unit}
        onValueChange={(unit) =>
          change({ ...entry, unit: unit as LifetimeUnit })
        }
      >
        <SelectTrigger aria-label={`${subject} unit`} className="w-32">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {LIFETIME_UNITS.map((unit) => (
            <SelectItem key={unit.id} value={unit.id}>
              {entry.amount === "1" ? unit.label.slice(0, -1) : unit.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

type Entry = { amount: string; unit: LifetimeUnit };

function toEntry(seconds: number | null): Entry {
  if (seconds === null) return { amount: "", unit: "hours" };
  const unit = largestWholeUnit(seconds);
  return { amount: String(seconds / unit.seconds), unit: unit.id };
}

function toSeconds(entry: Entry): number | null {
  if (!entry.amount) return null;
  const unit = LIFETIME_UNITS.find((item) => item.id === entry.unit);
  return Number(entry.amount) * (unit?.seconds ?? 1);
}
