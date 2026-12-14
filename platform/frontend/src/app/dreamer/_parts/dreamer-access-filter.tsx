"use client";

import { Check, ChevronDown, Users } from "lucide-react";
import { useState } from "react";
import { filterControlClass } from "@/components/filter-bar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { UnstyledButton } from "@/components/ui/unstyled-button";
import { cn } from "@/lib/utils/tailwind";
import {
  accessSummary,
  DEFAULT_ACCESS,
  type DreamerAccess,
  serializeAccess,
} from "./dreamer.utils";

/**
 * Whose items a Dreamer list shows, as the Agents page's access filter does:
 * "Mine" and "Team", and "Admin access" (everyone's) for a dreamer admin.
 * With `mineOnly` (records are only ever the person's own) it shows "Mine"
 * and nothing to change.
 */
export function DreamerAccessFilter({
  access,
  canAdmin,
  mineOnly = false,
  onChange,
}: {
  access: DreamerAccess;
  canAdmin: boolean;
  mineOnly?: boolean;
  onChange: (access: DreamerAccess) => void;
}) {
  const [open, setOpen] = useState(false);
  const shown = mineOnly ? { mine: true, team: false, admin: false } : access;
  const options = OPTIONS.filter(
    (option) =>
      (!mineOnly || option.id === "mine") &&
      (option.id !== "admin" || canAdmin),
  );
  const lastOn = (id: OptionId) =>
    id !== "admin" && shown[id] && !(id === "mine" ? shown.team : shown.mine);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          variant="outline"
          size="sm"
          aria-label="Filter by access"
          className={filterControlClass({
            active: !mineOnly && serializeAccess(access) !== null,
            className: "shrink-0 whitespace-nowrap max-w-none",
          })}
        >
          <Users className="size-4" />
          <span>{accessSummary(shown)}</span>
          <ChevronDown className="size-4 opacity-50" />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        className="w-[min(22rem,calc(100vw-2rem))] p-1"
      >
        {options.map((option) => {
          const locked = mineOnly || lastOn(option.id);
          return (
            <UnstyledButton
              key={option.id}
              role="checkbox"
              aria-checked={shown[option.id]}
              aria-disabled={locked}
              onClick={
                locked
                  ? undefined
                  : () =>
                      onChange({ ...access, [option.id]: !access[option.id] })
              }
              className={cn(
                "flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-sm hover:bg-accent hover:text-accent-foreground",
                locked && "cursor-default",
              )}
            >
              <span
                className={cn(
                  "flex size-4 shrink-0 items-center justify-center rounded-sm border",
                  shown[option.id] &&
                    "border-primary bg-primary text-primary-foreground",
                )}
              >
                {shown[option.id] && <Check className="size-3" />}
              </span>
              <span className="flex min-w-0 flex-1 items-baseline gap-1.5">
                <span className="shrink-0 font-medium">{option.label}</span>
                {option.id === "admin" && (
                  <Badge
                    variant="outline"
                    className="h-4 shrink-0 self-center px-1 text-[10px] font-normal"
                  >
                    Admin
                  </Badge>
                )}
                <span className="truncate text-xs text-muted-foreground">
                  {mineOnly ? "your own sessions" : option.note}
                </span>
              </span>
            </UnstyledButton>
          );
        })}
        {!mineOnly && serializeAccess(access) !== null && (
          <div className="flex justify-end border-t px-1 pt-1">
            <Button
              variant="ghost"
              size="xs"
              onClick={() => onChange(DEFAULT_ACCESS)}
            >
              Reset
            </Button>
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}

// === internal ===

type OptionId = keyof DreamerAccess;

const OPTIONS: { id: OptionId; label: string; note: string }[] = [
  { id: "mine", label: "Mine", note: "from your own sessions" },
  { id: "team", label: "Team", note: "from your teams' sessions" },
  { id: "admin", label: "Admin access", note: "everyone's" },
];
