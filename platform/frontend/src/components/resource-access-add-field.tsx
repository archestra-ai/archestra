// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
"use client";

import type { PermissionSubject, ScopedResource } from "@archestra/shared";
import { Plus, Search } from "lucide-react";
import { useEffect, useState } from "react";
import { RowListAdd } from "@/components/kit/row-list";
import { QueryLoadError } from "@/components/query-load-error";
import { Button } from "@/components/ui/button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { UnstyledButton } from "@/components/ui/unstyled-button";
import { useDebouncedValue } from "@/lib/hooks/use-debounced-value";
import { useListboxNavigation } from "@/lib/hooks/use-listbox-navigation";
import {
  groupPermissionRecipients,
  permissionRecipientLabel,
} from "@/lib/permission-recipients";
import {
  type PermissionRecipient,
  usePermissionRecipients,
} from "@/lib/resource-permissions.query";
import { cn } from "@/lib/utils/tailwind";

/**
 * The one way to give someone access: a searchable field at the foot of the
 * grant list. Picking a recipient adds a draft grant straight away, at a
 * default level the row's own select can change, so there is no second step
 * to confirm.
 */
export function ResourceAccessAddField({
  resource,
  scope,
  existingSubjects,
  disabled = false,
  onPick,
  variant = "default",
}: {
  resource: ScopedResource;
  /** Omit when the grants will be submitted with a new resource. */
  scope?: string;
  /** Recipients that already hold a direct grant, left out of the results. */
  existingSubjects: PermissionSubject[];
  disabled?: boolean;
  onPick: (recipient: PermissionRecipient) => void;
  /** `kit`: the kit's dashed add row, for a list drawn with RowList. */
  variant?: "default" | "kit";
}) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const query = useDebouncedValue(search, 250);
  const recipients = usePermissionRecipients({
    resource,
    scope,
    query,
    enabled: !disabled,
    exclude: existingSubjects,
  });
  const existing = new Set(existingSubjects.map(subjectKey));
  const available = (recipients.data ?? []).filter(
    (recipient) => !existing.has(subjectKey(recipient.subject)),
  );
  const exhausted =
    recipients.isSuccess &&
    !recipients.isFetching &&
    !search &&
    !query &&
    available.length === 0;
  useEffect(() => {
    if (exhausted) setOpen(false);
  }, [exhausted]);
  const groups = groupPermissionRecipients(available);
  const searching = recipients.isLoading || query !== search;
  const options = searching ? [] : groups.flatMap((group) => group.recipients);

  const changeOpen = (next: boolean) => {
    setOpen(next);
    if (!next) setSearch("");
  };
  const pick = (key: string) => {
    const recipient = options.find(
      (entry) => subjectKey(entry.subject) === key,
    );
    if (!recipient) return;
    onPick(recipient);
    changeOpen(false);
  };
  const navigation = useListboxNavigation({
    open,
    onOpenChange: changeOpen,
    values: options.map((recipient) => subjectKey(recipient.subject)),
    onSelect: pick,
  });

  return (
    <Popover open={open} onOpenChange={changeOpen}>
      <PopoverTrigger asChild>
        {variant === "kit" ? (
          <RowListAdd
            role="combobox"
            aria-expanded={open}
            aria-label={exhausted ? "No more recipients to add" : "Add access"}
            disabled={disabled || exhausted}
            onKeyDown={navigation.onTriggerKeyDown}
            icon={exhausted ? null : undefined}
          >
            {exhausted ? "No more recipients to add" : "Add access"}
          </RowListAdd>
        ) : (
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
        )}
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
                      <UnstyledButton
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
                      </UnstyledButton>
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

/**
 * The preset a picked recipient starts at: "use" when the viewer may grant
 * it, otherwise the broadest level they may grant short of handing over
 * permission management, which a new recipient never gets by default. A
 * shared chat session, which has no "use", starts at view, not at manage.
 */
export function defaultAddedPreset<
  T extends { value: string; actions: readonly string[]; disabled: boolean },
>(presets: T[]): T | undefined {
  const allowed = presets.filter((preset) => !preset.disabled);
  return (
    allowed.find((preset) => preset.value === "use") ??
    allowed
      .filter((preset) => !preset.actions.includes("manage-permissions"))
      .at(-1) ??
    allowed[0]
  );
}

/** One short muted note beside a recipient's name in the picker. */
function recipientNote(recipient: PermissionRecipient) {
  if (recipient.subject.type === "organization")
    return "current and future members";
  if (recipient.subject.type === "role") return "role";
  return recipient.email ?? "";
}

function subjectKey(subject: PermissionSubject) {
  return `${subject.type}:${subject.id}`;
}
