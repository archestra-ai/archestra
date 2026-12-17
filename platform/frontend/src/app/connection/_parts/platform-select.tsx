"use client";

// The system the app is for: one dropdown, grouped by operating system, that
// names the picked system and its processor.

import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
} from "@/components/ui/select";
import { PROGRAM_TARGETS, type ProgramTarget } from "../connect-program.utils";
import { OsLogo } from "../os-logos";

const SYSTEMS = [
  { os: "macos", label: "macOS" },
  { os: "linux", label: "Linux" },
  { os: "windows", label: "Windows" },
] as const;

export function PlatformSelect({
  target,
  onTargetChange,
}: {
  target: ProgramTarget;
  onTargetChange: (target: ProgramTarget) => void;
}) {
  const picked =
    PROGRAM_TARGETS.find((option) => option.id === target) ??
    PROGRAM_TARGETS[0];
  return (
    <Select
      value={target}
      onValueChange={(value) => onTargetChange(value as ProgramTarget)}
    >
      <SelectTrigger aria-label="Platform" className="bg-background">
        <span className="flex items-center gap-2">
          <OsLogo os={picked.os} className="size-4" />
          <span>{`${picked.system}, ${picked.processor}`}</span>
        </span>
      </SelectTrigger>
      <SelectContent position="popper" align="start">
        {SYSTEMS.map((system) => (
          <SelectGroup key={system.os}>
            <SelectLabel className="flex items-center gap-2">
              <OsLogo os={system.os} className="size-3.5" />
              <span>{system.label}</span>
            </SelectLabel>
            {PROGRAM_TARGETS.filter((option) => option.os === system.os).map(
              (option) => (
                <SelectItem key={option.id} value={option.id} className="pl-8">
                  {/* The system stays in the option's name for a screen
                      reader: the group's label is not part of it. */}
                  <span>
                    <span className="sr-only">{option.system},</span>{" "}
                    {option.processor}
                  </span>
                </SelectItem>
              ),
            )}
          </SelectGroup>
        ))}
      </SelectContent>
    </Select>
  );
}
