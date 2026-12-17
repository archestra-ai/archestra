"use client";

import { ChevronDown } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { cn } from "@/lib/utils/tailwind";
import { OsLogos } from "./os-logos";
import {
  CONNECT_PLATFORM_OPTIONS,
  type ConnectPlatformOption,
  platformLabels,
} from "./platform.utils";

/** The canonical OS selector shared by connection setup and Plugin import. */
export function ConnectionPlatformSelect({
  value,
  onValueChange,
  options = CONNECT_PLATFORM_OPTIONS,
  id,
  ariaLabel = "Select a platform",
  dataTestId,
  className,
  disabled,
}: {
  value: ConnectPlatformOption;
  onValueChange: (value: ConnectPlatformOption) => void;
  options?: readonly ConnectPlatformOption[];
  id?: string;
  ariaLabel?: string;
  dataTestId?: string;
  className?: string;
  disabled?: boolean;
}) {
  return (
    <Select
      value={value}
      onValueChange={(next) => onValueChange(next as ConnectPlatformOption)}
      disabled={disabled}
    >
      <SelectTrigger
        id={id}
        aria-label={ariaLabel}
        className={cn("w-full", className)}
        data-testid={dataTestId}
      >
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {options.map((platform) => (
          <SelectItem key={platform} value={platform}>
            <span className="flex items-center gap-2">
              <OsLogos platform={platform} />
              {platformLabels[platform]}
            </span>
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

/**
 * Segmented two-option OS toggle for inline review editors, matching the
 * segmented controls used elsewhere in the connect flow. The dropdown variant
 * above stays for surfaces that need a compact closed control.
 */
export function ConnectionPlatformToggle({
  value,
  onValueChange,
  options = CONNECT_PLATFORM_OPTIONS,
  ariaLabel = "Select a platform",
  dataTestId,
  size = "sm",
  logosOnly = false,
  fill = false,
}: {
  value: ConnectPlatformOption;
  onValueChange: (value: ConnectPlatformOption) => void;
  options?: readonly ConnectPlatformOption[];
  ariaLabel?: string;
  dataTestId?: string;
  /** The height of the controls it sits beside: 32px, or 36px by default size. */
  size?: "sm" | "default";
  /** Show the logos alone; the names stay in the text for a screen reader. */
  logosOnly?: boolean;
  /** Take the width of the box it is in, in equal parts. */
  fill?: boolean;
}) {
  return (
    <Tabs
      value={value}
      onValueChange={(next) => onValueChange(next as ConnectPlatformOption)}
      className={fill ? "w-full" : undefined}
    >
      <TabsList
        size={size}
        aria-label={ariaLabel}
        data-testid={dataTestId}
        className={fill ? "w-full" : undefined}
      >
        {options.map((platform) => (
          <TabsTrigger key={platform} value={platform}>
            <OsLogos platform={platform} />
            <span className={logosOnly ? "sr-only" : undefined}>
              {platformLabels[platform]}
            </span>
          </TabsTrigger>
        ))}
      </TabsList>
    </Tabs>
  );
}

/** Connection-styled multi-select for flows that can target multiple OSes. */
export function ConnectionPlatformMultiSelect({
  value,
  onValueChange,
  options = CONNECT_PLATFORM_OPTIONS,
  id,
  ariaLabel = "Select platforms",
  className,
  disabled,
}: {
  value: ConnectPlatformOption[];
  onValueChange: (value: ConnectPlatformOption[]) => void;
  options?: readonly ConnectPlatformOption[];
  id?: string;
  ariaLabel?: string;
  className?: string;
  disabled?: boolean;
}) {
  const selected = options.filter((platform) => value.includes(platform));
  const allSelected = options.length > 1 && selected.length === options.length;

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild disabled={disabled}>
        <Button
          id={id}
          type="button"
          variant="outline"
          role="combobox"
          aria-label={ariaLabel}
          className={cn("w-full justify-between px-3 font-normal", className)}
        >
          <span className="flex min-w-0 items-center gap-2 truncate">
            {selected.map((platform) => (
              <OsLogos key={platform} platform={platform} />
            ))}
            <span className="truncate">
              {allSelected
                ? "All platforms"
                : selected.length === 1
                  ? platformLabels[selected[0] as ConnectPlatformOption]
                  : "Select platforms"}
            </span>
          </span>
          <ChevronDown className="size-4 shrink-0 opacity-50" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        className="min-w-[var(--radix-dropdown-menu-trigger-width)]"
      >
        {options.map((platform) => {
          const checked = value.includes(platform);
          return (
            <DropdownMenuCheckboxItem
              key={platform}
              checked={checked}
              disabled={checked && selected.length === 1}
              onCheckedChange={(nextChecked) => {
                if (nextChecked) {
                  onValueChange([...selected, platform]);
                } else if (selected.length > 1) {
                  onValueChange(selected.filter((item) => item !== platform));
                }
              }}
              onSelect={(event) => event.preventDefault()}
            >
              <span className="flex items-center gap-2">
                <OsLogos platform={platform} />
                {platformLabels[platform]}
              </span>
            </DropdownMenuCheckboxItem>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
