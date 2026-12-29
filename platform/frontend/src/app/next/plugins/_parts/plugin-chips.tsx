"use client";

import { ChevronDown, Monitor } from "lucide-react";
import { OsLogos } from "@/app/connection/os-logos";
import { PluginClientIcon } from "@/app/plugins/_parts/plugin-client-icon";
import type { PluginClientType } from "@/app/plugins/_parts/plugin-content-fields";
import type { PluginPlatform } from "@/app/plugins/_parts/plugin-platforms";
import { PlainButton } from "@/components/kit/button";
import { CHIP_TRIGGER_CLASS, Chip } from "@/components/kit/chip";
import {
  Menu,
  MenuCheckboxItem,
  MenuContent,
  MenuItem,
  MenuTrigger,
} from "@/components/kit/menu";
import { cn } from "@/lib/utils/tailwind";
import { platformsPhrase } from "./plugin-list-model";
import { clientLabel } from "./plugin-marks";

/**
 * The client a plugin is for, as a chip under its title ("For Claude
 * Code"). Where it can be changed the chip opens the list of clients.
 */
export function ClientChip({
  value,
  onChange,
}: {
  value: string;
  /** Leave out where the client can't be changed (a Git plugin, a viewer). */
  onChange?: (value: PluginClientType) => void;
}) {
  const text = `For ${clientLabel(value)}`;
  const icon = <PluginClientIcon clientType={value} size={14} />;
  if (!onChange) return <Chip icon={icon}>{text}</Chip>;
  return (
    <Menu>
      <MenuTrigger asChild>
        <PlainButton
          aria-label={`Client: ${clientLabel(value)}`}
          className={cn(CHIP_TRIGGER_CLASS, CHIP_PICKER_CLASS)}
        >
          {icon}
          <span className="truncate">{text}</span>
          <ChevronDown aria-hidden className="opacity-60" />
        </PlainButton>
      </MenuTrigger>
      <MenuContent align="start">
        {CLIENT_CHOICES.map((choice) => (
          <MenuItem
            key={choice.value}
            icon={<PluginClientIcon clientType={choice.value} />}
            description={choice.note}
            onSelect={() => onChange(choice.value)}
            className={cn(
              "whitespace-nowrap",
              choice.value === value && "font-medium",
            )}
          >
            {clientLabel(choice.value)}
          </MenuItem>
        ))}
      </MenuContent>
    </Menu>
  );
}

/**
 * The systems a plugin sets up on, as a chip ("Runs on macOS and Linux").
 * Where they can be changed the chip opens a checklist.
 */
export function PlatformsChip({
  value,
  onChange,
}: {
  value: PluginPlatform[];
  onChange?: (value: PluginPlatform[]) => void;
}) {
  const text = platformsPhrase(value);
  const icon = <Monitor aria-hidden />;
  if (!onChange) {
    return (
      <Chip icon={icon} tone={value.length === 0 ? "destructive" : "neutral"}>
        {text}
      </Chip>
    );
  }
  const toggle = (platform: PluginPlatform, on: boolean) =>
    onChange(
      (["posix", "windows"] as const).filter((each) =>
        each === platform ? on : value.includes(each),
      ),
    );
  return (
    <Menu>
      <MenuTrigger asChild>
        <PlainButton
          aria-label={`Platforms: ${text}`}
          className={cn(
            CHIP_TRIGGER_CLASS,
            CHIP_PICKER_CLASS,
            value.length === 0 && "border-destructive/40 text-destructive",
          )}
        >
          {icon}
          <span className="truncate">{text}</span>
          <ChevronDown aria-hidden className="opacity-60" />
        </PlainButton>
      </MenuTrigger>
      <MenuContent align="start">
        {(["posix", "windows"] as const).map((platform) => (
          <MenuCheckboxItem
            key={platform}
            checked={value.includes(platform)}
            onSelect={(event) => event.preventDefault()}
            onCheckedChange={(on) => toggle(platform, on === true)}
            className="whitespace-nowrap"
          >
            <span className="flex items-center gap-2 [&_svg]:size-3.5">
              <OsLogos platform={platform === "posix" ? "macos" : "windows"} />
              {platform === "posix" ? "macOS and Linux" : "Windows"}
            </span>
          </MenuCheckboxItem>
        ))}
      </MenuContent>
    </Menu>
  );
}

/** A chip that opens a picker: it lights up on hover like a button. */
const CHIP_PICKER_CLASS =
  "cursor-pointer outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50 data-[state=open]:bg-accent";

const CLIENT_CHOICES: { value: PluginClientType; note?: string }[] = [
  { value: "claude-code" },
  { value: "claude-desktop" },
  { value: "copilot-cli" },
  { value: "codex" },
  { value: "cursor", note: "Advertised only" },
  { value: "antigravity" },
];
