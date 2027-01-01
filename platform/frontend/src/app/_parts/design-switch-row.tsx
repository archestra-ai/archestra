"use client";

import { MoreHorizontal, PanelsTopLeft } from "lucide-react";
import { useEffect } from "react";
import { Button } from "@/components/kit/button";
import {
  Menu,
  MenuCheckboxItem,
  MenuContent,
  MenuLabel,
  MenuTrigger,
} from "@/components/kit/menu";
import { Switch } from "@/components/kit/switch";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { type DesignMode, nextPages } from "@/lib/next-pages";
import {
  useOrganization,
  useUpdateAppearanceSettings,
} from "@/lib/organization.query";

/**
 * New design, on or off, at the foot of both sidebars. Its menu lets an
 * administrator set one design for everyone; the others then have nothing to
 * switch and see no row. Temporary: it goes away with the old design.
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
  const mode = organization?.designMode;
  useEffect(() => {
    if (mode && nextPages.needsReloadFor(mode)) loadOtherDesign();
  }, [mode]);

  if (!mode || (mode !== "choice" && !canManage)) return null;
  return (
    <div className="group/design flex h-8 items-center gap-2 px-2 text-sm text-sidebar-foreground group-data-[collapsible=icon]:hidden">
      <PanelsTopLeft aria-hidden className="size-4 shrink-0" />
      <label htmlFor={SWITCH_ID} className="min-w-0 flex-1 truncate">
        New design
      </label>
      {canManage && (
        <Menu>
          <MenuTrigger asChild>
            <Button
              variant="ghost"
              size="sm"
              icon
              aria-label="New design for everyone"
              className="opacity-0 group-focus-within/design:opacity-100 group-hover/design:opacity-100 data-[state=open]:opacity-100 pointer-coarse:opacity-100"
            >
              <MoreHorizontal />
            </Button>
          </MenuTrigger>
          <MenuContent align="end" side="top">
            <MenuLabel>For everyone</MenuLabel>
            {MODES.map(({ value, label }) => (
              <MenuCheckboxItem
                key={value}
                checked={mode === value}
                disabled={update.isPending}
                onSelect={() => {
                  if (mode !== value) update.mutate({ designMode: value });
                }}
              >
                {label}
              </MenuCheckboxItem>
            ))}
          </MenuContent>
        </Menu>
      )}
      <Switch
        id={SWITCH_ID}
        checked={!nextPages.isOldDesign}
        disabled={mode !== "choice"}
        onCheckedChange={loadOtherDesign}
      />
    </div>
  );
}

// === Internal helpers

const SWITCH_ID = "new-design";

const MODES: { value: DesignMode; label: string }[] = [
  { value: "choice", label: "Let people choose" },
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
