"use client";

import { MoreHorizontal } from "lucide-react";
import { useEffect } from "react";
import { Button } from "@/components/kit/button";
import { Chip } from "@/components/kit/chip";
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuLabel,
  MenuTrigger,
} from "@/components/kit/menu";
import { Switch } from "@/components/kit/switch";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { type Design, nextPages } from "@/lib/next-pages";
import {
  useOrganization,
  useUpdateAppearanceSettings,
} from "@/lib/organization.query";
import { cn } from "@/lib/utils/tailwind";

/**
 * New design, on or off, at the foot of both sidebars. Its menu lets an
 * administrator move everyone to one design, once: each person can switch
 * again after that. Temporary: it goes away with the old design.
 */
export function DesignSwitchRow() {
  const { data: organization } = useOrganization();
  const { data: canManage } = useHasPermissions({
    organizationSettings: ["update"],
  });
  const update = useUpdateAppearanceSettings(
    "Design updated",
    "Failed to update the design",
  );
  const reset = organization?.designReset;
  useEffect(() => {
    if (reset && nextPages.followReset(reset)) loadOtherDesign();
  }, [reset]);

  return (
    <div className="group/design flex h-8 items-center gap-1 px-2 text-sm text-sidebar-foreground group-data-[collapsible=icon]:hidden">
      <label htmlFor={SWITCH_ID} className="min-w-0 truncate">
        New design
      </label>
      {/* The menu takes the badge's place, so the name is never cut. Touch
          screens, where nothing hovers, show both. */}
      <div className="relative mr-auto flex shrink-0 items-center gap-1">
        <Chip
          aria-hidden
          className={cn(
            canManage &&
              "group-focus-within/design:invisible group-hover/design:invisible group-has-data-[state=open]/design:invisible pointer-coarse:visible!",
          )}
        >
          Alpha
        </Chip>
        {canManage && (
          <Menu>
            <MenuTrigger asChild>
              <Button
                variant="ghost"
                size="sm"
                icon
                aria-label="New design for everyone"
                className="absolute inset-y-0 left-1/2 my-auto -translate-x-1/2 opacity-0 group-focus-within/design:opacity-100 group-hover/design:opacity-100 data-[state=open]:opacity-100 pointer-coarse:static pointer-coarse:translate-x-0 pointer-coarse:opacity-100"
              >
                <MoreHorizontal />
              </Button>
            </MenuTrigger>
            <MenuContent align="start" side="top">
              <MenuLabel>For everyone</MenuLabel>
              {ACTIONS.map(({ value, label }) => (
                <MenuItem
                  key={value}
                  disabled={update.isPending}
                  onSelect={() => update.mutate({ designForEveryone: value })}
                >
                  {label}
                </MenuItem>
              ))}
            </MenuContent>
          </Menu>
        )}
      </div>
      <Switch
        id={SWITCH_ID}
        checked={!nextPages.isOldDesign}
        onCheckedChange={loadOtherDesign}
      />
    </div>
  );
}

// === Internal helpers

const SWITCH_ID = "new-design";

const ACTIONS: { value: Design; label: string }[] = [
  { value: "new", label: "Force on for all" },
  { value: "old", label: "Force off for all" },
];

/**
 * A full page load: the browser asks first when a page has unsaved changes,
 * and the sidebar and pages change together.
 */
function loadOtherDesign() {
  window.location.assign(nextPages.otherDesignHref(window.location));
}
