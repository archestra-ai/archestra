"use client";

import { Check, ChevronDown, Tag } from "lucide-react";
import { useState } from "react";
import { filterControlClass } from "@/components/filter-bar";
import { Button } from "@/components/ui/button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { UnstyledButton } from "@/components/ui/unstyled-button";
import { cn } from "@/lib/utils/tailwind";
import type { DreamerScope } from "./dreamer.query";
import {
  DEFAULT_SCOPE_FILTER,
  type DreamerScopeFilter,
  SCOPE_LABELS,
  SCOPES,
  scopeFilterSummary,
  serializeScopeFilter,
} from "./dreamer.utils";

/** Which items a Dreamer list shows by their scope: "Personal" and "Shared". */
export function DreamerScopeFilterButton({
  filter,
  onChange,
}: {
  filter: DreamerScopeFilter;
  onChange: (filter: DreamerScopeFilter) => void;
}) {
  const [open, setOpen] = useState(false);
  const active = serializeScopeFilter(filter) !== null;
  const lastOn = (scope: DreamerScope) =>
    filter[scope] && SCOPES.every((other) => other === scope || !filter[other]);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          variant="outline"
          size="sm"
          aria-label="Filter by scope"
          className={filterControlClass({
            active,
            className: "shrink-0 whitespace-nowrap max-w-none",
          })}
        >
          <Tag className="size-4" />
          <span>{scopeFilterSummary(filter)}</span>
          <ChevronDown className="size-4 opacity-50" />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        className="w-[min(22rem,calc(100vw-2rem))] p-1"
      >
        {SCOPES.map((scope) => {
          const locked = lastOn(scope);
          return (
            <UnstyledButton
              key={scope}
              role="checkbox"
              aria-checked={filter[scope]}
              aria-disabled={locked}
              onClick={
                locked
                  ? undefined
                  : () => onChange({ ...filter, [scope]: !filter[scope] })
              }
              className={cn(
                "flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-sm hover:bg-accent hover:text-accent-foreground",
                locked && "cursor-default",
              )}
            >
              <span
                className={cn(
                  "flex size-4 shrink-0 items-center justify-center rounded-sm border",
                  filter[scope] &&
                    "border-primary bg-primary text-primary-foreground",
                )}
              >
                {filter[scope] && <Check className="size-3" />}
              </span>
              <span className="font-medium">{SCOPE_LABELS[scope]}</span>
            </UnstyledButton>
          );
        })}
        {active && (
          <div className="flex justify-end border-t px-1 pt-1">
            <Button
              variant="ghost"
              size="xs"
              onClick={() => onChange(DEFAULT_SCOPE_FILTER)}
            >
              Reset
            </Button>
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}
