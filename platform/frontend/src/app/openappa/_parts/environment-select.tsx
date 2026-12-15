"use client";

import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { cn } from "@/lib/utils/tailwind";

/** One choice: an environment, or a choice that stands for all of them. */
export type EnvironmentOption = {
  id: string;
  name: string;
  /** What choosing it shows, said under its name. */
  status?: string;
};

/**
 * Which environment a Guardrails page is read for. The policy and the
 * validations choose an environment with this one control. Its value names
 * an environment, so no caption stands before it on any page.
 */
export function EnvironmentSelect({
  options,
  value,
  onChange,
  disabled = false,
  compact = false,
  className,
}: {
  /** In the order they are offered. */
  options: EnvironmentOption[];
  /** The selected option's id. */
  value: string;
  onChange: (id: string) => void;
  /** Shown, and locked to its value: there is one environment to read for. */
  disabled?: boolean;
  /** Sized for the file workspace's bar instead of a page header. */
  compact?: boolean;
  className?: string;
}) {
  const selected = options.find((option) => option.id === value);
  return (
    <div className={cn("flex min-w-0 items-center", className)}>
      <Select value={value} onValueChange={onChange} disabled={disabled}>
        <SelectTrigger
          aria-label="Environment"
          size="sm"
          className={cn(
            "min-w-0 bg-background",
            compact
              ? "max-w-40 gap-1 px-2 py-0 text-xs data-[size=sm]:h-6"
              : "max-w-48",
          )}
        >
          <SelectValue>
            {selected ? (
              <span className="truncate">{selected.name}</span>
            ) : null}
          </SelectValue>
        </SelectTrigger>
        <SelectContent position="popper" align="start" className="max-w-72">
          {options.map((option) => (
            <SelectItem
              key={option.id}
              value={option.id}
              // An option is named by its text alone: read aloud, the name
              // and its status are two sentences.
              {...(option.status
                ? {
                    "aria-labelledby": undefined,
                    "aria-label": `${option.name}. ${option.status}`,
                    description: option.status,
                  }
                : {})}
              className="items-start [&>div]:min-w-0 [&>div]:break-words"
            >
              {option.name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}
