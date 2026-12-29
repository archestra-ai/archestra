// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
"use client";

import type { Permissions } from "@archestra/shared";
import { Check } from "lucide-react";
import { Fragment, useId, useState } from "react";
import { Card } from "@/components/kit/card";
import { Checkbox } from "@/components/kit/checkbox";
import {
  FilterBar,
  type FilterCategory,
  FilterSingleChoice,
} from "@/components/kit/filter-bar";
import {
  allPermissionRows,
  canGrant,
  countGranted,
  filterPermissions,
  isGranted,
  type PermissionEntry,
  type PermissionRow,
  permissionAreas,
  setRows,
  toggleRow,
} from "@/components/roles/permission-list-model.ee";
import { cn } from "@/lib/utils/tailwind";

/**
 * Every permission a role can hold, a card per resource, under a search and
 * two filters (area, and whether to show only what is granted). With
 * `onChange` each row is a checkbox and `grantable` says which the author may
 * give; without it the list is read-only and opens on the granted rows.
 */
export function PermissionList({
  permissions,
  onChange,
  grantable = {},
}: {
  permissions: Permissions;
  onChange?: (permissions: Permissions) => void;
  grantable?: Permissions;
}) {
  const readOnly = !onChange;
  const [query, setQuery] = useState("");
  const [area, setArea] = useState(ALL);
  const [onlyGranted, setOnlyGranted] = useState(readOnly);
  const granted = countGranted(permissions, allPermissionRows);
  const entries = filterPermissions({
    permissions,
    query,
    filter: onlyGranted ? "granted" : area,
  }).filter((entry) => area === ALL || entry.area === area);
  const grantedWord = readOnly ? "Granted" : "Selected";

  const categories: FilterCategory[] = [
    {
      id: "area",
      label: "Area",
      summary: area === ALL ? "All areas" : area,
      active: area !== ALL,
      onClear: () => setArea(ALL),
      panel: (
        <FilterSingleChoice
          options={[
            { value: ALL, label: "All areas" },
            ...permissionAreas.map((group) => ({
              value: group.name,
              label: group.name,
            })),
          ]}
          value={area}
          onChange={setArea}
        />
      ),
    },
    {
      id: "show",
      label: "Show",
      summary: onlyGranted ? `${grantedWord} only` : "Everything",
      // The read-only list opens on what is granted; that is its default.
      active: onlyGranted !== readOnly,
      onClear: () => setOnlyGranted(readOnly),
      panel: (
        <FilterSingleChoice
          options={[
            { value: "all", label: "Everything" },
            {
              value: "granted",
              label: `${grantedWord} only`,
              hint: String(granted),
            },
          ]}
          value={onlyGranted ? "granted" : "all"}
          onChange={(value) => setOnlyGranted(value === "granted")}
        />
      ),
    },
  ];

  return (
    <div className="space-y-3">
      <FilterBar
        search={{
          value: query,
          onChange: setQuery,
          placeholder: "Search permissions",
        }}
        categories={categories}
      />
      {entries.map((entry, index) => (
        <Fragment key={entry.resource.resource}>
          {area === ALL && entries[index - 1]?.area !== entry.area && (
            <h3
              className={cn(
                "text-xs font-medium text-muted-foreground",
                index > 0 && "pt-3",
              )}
            >
              {entry.area}
            </h3>
          )}
          <ResourceCard
            entry={entry}
            permissions={permissions}
            grantable={grantable}
            onChange={onChange}
          />
        </Fragment>
      ))}
      {entries.length === 0 && (
        <Card className="text-center text-sm text-muted-foreground">
          {readOnly && onlyGranted && !query && area === ALL ? (
            <span>This role grants no permissions.</span>
          ) : (
            <span>No permissions match.</span>
          )}
        </Card>
      )}
    </div>
  );
}

// === Internal helpers

const ALL = "all";

/**
 * A resource: select-all, its name and what it is, how many of its
 * permissions are on, then one row per permission.
 */
function ResourceCard({
  entry,
  permissions,
  grantable,
  onChange,
}: {
  entry: PermissionEntry;
  permissions: Permissions;
  grantable: Permissions;
  onChange?: (permissions: Permissions) => void;
}) {
  const { resource } = entry;
  const selected = countGranted(permissions, resource.rows);
  const total = resource.rows.length;
  return (
    <Card
      role="group"
      aria-label={resource.label}
      className="overflow-hidden p-0"
    >
      <div className="flex items-start gap-3 border-b bg-muted px-4 py-2">
        {onChange && (
          <Checkbox
            aria-label={`${resource.label}: all`}
            className="mt-0.5"
            checked={
              selected === 0
                ? false
                : selected === total
                  ? true
                  : "indeterminate"
            }
            disabled={!resource.rows.some((row) => canGrant(grantable, row))}
            onCheckedChange={(checked) =>
              onChange(
                setRows({
                  permissions,
                  rows: resource.rows,
                  grantable,
                  granted: checked === true,
                }),
              )
            }
          />
        )}
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium text-strong">{resource.label}</p>
          <p className="text-xs text-muted-foreground">
            {resource.description}
          </p>
        </div>
        <span className="text-xs text-muted-foreground tabular-nums">
          {selected} / {total}
        </span>
      </div>
      <div className="divide-y divide-[color:var(--divider,var(--border))]">
        {entry.rows.map((row) => (
          <PermissionRowItem
            key={row.key}
            row={row}
            granted={isGranted(permissions, row)}
            // A grant the author can't give stays as it is: an existing one
            // can still be taken away, a missing one can't be added.
            disabled={
              !!onChange &&
              !canGrant(grantable, row) &&
              !isGranted(permissions, row)
            }
            onToggle={
              onChange ? () => onChange(toggleRow(permissions, row)) : undefined
            }
          />
        ))}
      </div>
    </Card>
  );
}

/** One permission: its control, its name and what it allows, and its key. */
function PermissionRowItem({
  row,
  granted,
  disabled,
  onToggle,
}: {
  row: PermissionRow;
  granted: boolean;
  disabled: boolean;
  onToggle?: () => void;
}) {
  const id = useId();
  const body = (
    <>
      <span className="flex min-w-0 flex-1 flex-col gap-1 @lg:flex-row @lg:items-baseline @lg:gap-2">
        <span className="shrink-0 font-medium">{row.label}</span>
        <span className="min-w-0 text-xs text-muted-foreground">
          {row.description}
        </span>
      </span>
      <code className="hidden shrink-0 font-mono text-xs text-muted-foreground @md:block">
        {row.key}
      </code>
    </>
  );
  if (!onToggle)
    return (
      <div className="@container flex min-h-10 items-center gap-3 px-4 py-2 text-sm">
        <span className="flex size-4 shrink-0 items-center justify-center">
          {granted ? (
            <Check aria-hidden className="size-4 text-success" />
          ) : (
            <span
              aria-hidden
              className="size-1.5 rounded-full bg-muted-foreground/40"
            />
          )}
          <span className="sr-only">{granted ? "Granted" : "Not granted"}</span>
        </span>
        {body}
      </div>
    );
  return (
    <label
      htmlFor={id}
      className={cn(
        "@container flex min-h-10 cursor-pointer items-center gap-3 px-4 py-2 text-sm transition-colors hover:bg-muted motion-reduce:transition-none",
        disabled && "cursor-not-allowed opacity-50 hover:bg-transparent",
      )}
    >
      <Checkbox
        id={id}
        aria-label={row.label}
        checked={granted}
        disabled={disabled}
        onCheckedChange={onToggle}
      />
      {body}
    </label>
  );
}
