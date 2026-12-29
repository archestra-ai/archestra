// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
"use client";

import { ChevronDown } from "lucide-react";
import { useId, useState } from "react";
import { PermissionsPanel } from "@/app/account/_parts/permissions-rows.ee";
import { Button } from "@/components/kit/button";
import { LoadError } from "@/components/kit/load-error";
import { CardRow } from "@/components/kit/row-card";
import { ROW_ACTION_CLASS } from "@/components/kit/row-list";
import { Skeleton } from "@/components/kit/skeleton";
import {
  allPermissionRows,
  countGranted,
} from "@/components/roles/permission-list-model.ee";
import { useAllPermissions } from "@/lib/auth/auth.query";
import { cn } from "@/lib/utils/tailwind";

/**
 * The Permissions row of Access: how many are granted, and Show, which
 * unfolds the read-only list the roles pages draw (with the role, and team,
 * each comes from) under the row, inside the same card.
 */
export function PermissionsRow() {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const {
    data: permissions,
    isLoading,
    isError,
    refetch,
  } = useAllPermissions();
  const granted = countGranted(permissions ?? {}, allPermissionRows);
  return (
    <>
      <CardRow
        label="Permissions"
        wrap
        value={
          isLoading ? (
            <Skeleton className="h-5 w-32" />
          ) : isError ? (
            <LoadError
              variant="inline"
              title="Couldn't load your permissions"
              onRetry={() => void refetch()}
            />
          ) : granted === 0 ? (
            <span>None</span>
          ) : (
            <span className="text-foreground">
              <span className="tabular-nums">{granted}</span> granted
            </span>
          )
        }
        actions={
          granted > 0 && (
            <Button
              type="button"
              variant="ghost"
              className={cn(!open && ROW_ACTION_CLASS)}
              aria-expanded={open}
              aria-controls={panelId}
              onClick={() => setOpen((value) => !value)}
            >
              {open ? "Hide" : "Show"}
              <ChevronDown
                aria-hidden
                className={cn(
                  "transition-transform motion-reduce:transition-none",
                  open && "rotate-180",
                )}
              />
            </Button>
          )
        }
      />
      {open && (
        <div id={panelId} className="bg-muted/40 p-4">
          {/* The roles pages' list, in the app's look until it has a kit
              version. */}
          <PermissionsPanel permissions={permissions ?? {}} />
        </div>
      )}
    </>
  );
}
