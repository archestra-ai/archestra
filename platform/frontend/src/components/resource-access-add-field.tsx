// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
"use client";

import type { PermissionSubject, ScopedResource } from "@archestra/shared";
import { Plus, Search } from "lucide-react";
import {
  recipientNote,
  subjectKey,
  useRecipientPicker,
} from "@/components/kit/access/use-recipient-picker";
import { PlainButton } from "@/components/kit/button";
import { QueryLoadError } from "@/components/query-load-error";
import { Button } from "@/components/ui/button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { permissionRecipientLabel } from "@/lib/permission-recipients";
import type { PermissionRecipient } from "@/lib/resource-permissions.query";
import { cn } from "@/lib/utils/tailwind";

/**
 * "Add access" on the old create form: a dashed button at the foot of its
 * grant list, opening a searchable list of recipients. Picking one adds a
 * draft grant straight away. Kit lists use the kit's
 * `ResourceAccessAddField` (`components/kit/access`).
 */
export function ResourceAccessAddField({
  resource,
  scope,
  existingSubjects,
  disabled = false,
  onPick,
}: {
  resource: ScopedResource;
  /** Omit when the grants will be submitted with a new resource. */
  scope?: string;
  /** Recipients that already hold a direct grant, left out of the results. */
  existingSubjects: PermissionSubject[];
  disabled?: boolean;
  onPick: (recipient: PermissionRecipient) => void;
}) {
  const {
    open,
    changeOpen,
    search,
    setSearch,
    recipients,
    exhausted,
    groups,
    searching,
    navigation,
    pick,
  } = useRecipientPicker({
    resource,
    scope,
    existingSubjects,
    disabled,
    onPick,
  });

  return (
    <Popover open={open} onOpenChange={changeOpen}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="outline"
          role="combobox"
          aria-expanded={open}
          aria-label={exhausted ? "No more recipients to add" : "Add access"}
          disabled={disabled || exhausted}
          onKeyDown={navigation.onTriggerKeyDown}
          // Dashed while it waits, solid while the picker is open.
          className={cn(
            "h-11 w-full justify-start gap-2 rounded-md bg-card sm:h-[34px] px-2.5 text-[13px] font-normal text-muted-foreground shadow-none hover:bg-muted dark:bg-card",
            open ? "border-primary" : "border-dashed",
          )}
        >
          {!exhausted && <Plus className="size-3.5" aria-hidden="true" />}
          <span className="min-w-0 flex-1 text-left">
            {exhausted ? "No more recipients to add" : "Add access"}
          </span>
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        className="max-h-[var(--radix-popover-content-available-height)] w-[var(--radix-popover-trigger-width)] max-w-[var(--radix-popover-content-available-width)] overflow-hidden p-0"
      >
        <div className="flex items-center border-b px-3 py-2">
          <Search
            className="mr-2 size-4 shrink-0 opacity-50"
            aria-hidden="true"
          />
          <input
            {...navigation.inputProps}
            aria-label="Search recipients"
            placeholder="Search by name or email…"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            className="flex w-full bg-transparent text-sm outline-none placeholder:text-muted-foreground"
          />
        </div>
        {recipients.isError ? (
          <QueryLoadError
            title="Could not load recipients"
            error={recipients.error}
            onRetry={() => void recipients.refetch()}
            className="min-h-40"
          />
        ) : (
          <div
            {...navigation.listboxProps}
            role="listbox"
            aria-label="Recipients"
            className="max-h-[min(320px,calc(var(--radix-popover-content-available-height)-3rem))] overflow-y-auto p-1"
            onWheelCapture={(event) => event.stopPropagation()}
          >
            {searching ? (
              <output className="block px-4 py-6 text-center text-sm text-muted-foreground">
                <span>Searching…</span>
              </output>
            ) : groups.length === 0 ? (
              <output className="block px-4 py-6 text-center text-sm text-muted-foreground">
                <span>
                  {search
                    ? "No matching recipients available to add."
                    : "No recipients available to add."}
                </span>
              </output>
            ) : (
              groups.map((group) => (
                <div
                  key={group.label}
                  // oxlint-disable-next-line archestra/use-semantic-elements -- a listbox groups options with role="group", not a fieldset
                  role="group"
                  aria-label={group.label}
                  className="py-1"
                >
                  <div
                    aria-hidden="true"
                    className="px-2 pt-2 pb-1 text-xs font-semibold tracking-wide text-muted-foreground uppercase"
                  >
                    {group.label}
                  </div>
                  {group.recipients.map((recipient) => {
                    const key = subjectKey(recipient.subject);
                    const label = permissionRecipientLabel(recipient);
                    return (
                      <PlainButton
                        key={key}
                        {...navigation.getOptionProps(key)}
                        role="option"
                        aria-selected={false}
                        aria-label={label}
                        onClick={() => pick(key)}
                        className={cn(
                          "flex w-full cursor-default select-none items-center rounded-sm px-2 py-1.5 text-left text-sm outline-none hover:bg-accent hover:text-accent-foreground",
                          navigation.activeValue === key &&
                            "bg-accent text-accent-foreground",
                        )}
                      >
                        <span className="flex min-w-0 items-baseline gap-2">
                          <span className="truncate font-medium">{label}</span>
                          <span className="truncate text-xs text-muted-foreground">
                            {recipientNote(recipient)}
                          </span>
                        </span>
                      </PlainButton>
                    );
                  })}
                </div>
              ))
            )}
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}
