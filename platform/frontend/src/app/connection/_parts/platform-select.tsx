"use client";

// The system the app is for: one dropdown of the systems, each as the logo
// of its operating system and its processor in words. The system's name
// stays in the text for a screen reader.

import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
} from "@/components/ui/select";
import { PROGRAM_TARGETS, type ProgramTarget } from "../connect-program.utils";
import { OsLogo } from "../os-logos";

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
        <TargetName option={picked} />
      </SelectTrigger>
      <SelectContent position="popper" align="start">
        {PROGRAM_TARGETS.map((option) => (
          <SelectItem key={option.id} value={option.id}>
            <TargetName option={option} />
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

function TargetName({ option }: { option: (typeof PROGRAM_TARGETS)[number] }) {
  return (
    <span className="flex items-center gap-2">
      <OsLogo os={option.os} className="size-4" />
      <span>
        <span className="sr-only">{option.system},</span> {option.processor}
      </span>
    </span>
  );
}
