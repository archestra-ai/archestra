// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
"use client";

import type {
  archestraApiTypes,
  IacManagedLabel,
  ScopedPermission,
} from "@archestra/shared";
import { useMemo } from "react";
import { useScopedCapabilities } from "@/lib/auth/auth.query";
import { notYoursToChange } from "@/lib/design/resource-lexicon";
import {
  iacManagedLockReason,
  useIacManagedLabel,
} from "@/lib/hooks/use-iac-managed-lock";

type AppListItem = archestraApiTypes.GetAppsResponses["200"]["data"][number];
type OwnedApp = Extract<AppListItem, { source: "owned" }>;

export interface AppAccessContext {
  scopedGrants: readonly ScopedPermission[];
  isPending: boolean;
  /** The organization's IaC-managed label: an app carrying it is read-only. */
  iacManagedLabel?: IacManagedLabel | null;
}

/**
 * Resolve what the caller may do to one owned app. App update and delete are
 * granted per app (or `*`) by the backend's scoped grants, never by role.
 */
export function computeAppAccess(
  app:
    | {
        id?: string;
        labels?: ReadonlyArray<{ key: string; value: string }>;
      }
    | null
    | undefined,
  context: AppAccessContext,
) {
  const actions = context.scopedGrants
    .filter(
      (grant) =>
        grant.resource === "app" &&
        (grant.scope === "*" ||
          (app?.id !== undefined && grant.scope === app.id)),
    )
    .map((grant) => grant.action);
  // Managed as code: running the app stays open, changing it does not.
  const lockedReason = iacManagedLockReason(
    app?.labels,
    context.iacManagedLabel,
  );
  const canEdit = actions.includes("update") && !lockedReason;
  const canDeleteApp = actions.includes("delete") && !lockedReason;
  return { isPending: context.isPending, canEdit, canDeleteApp, lockedReason };
}

export function appActionDisabledReason({
  app,
  access,
  action,
}: {
  app: Pick<OwnedApp, "scope">;
  access: ReturnType<typeof computeAppAccess>;
  action: "update" | "delete";
}): string | undefined {
  if (access.isPending) return "Checking permissions…";
  if (access.lockedReason) return access.lockedReason;
  const allowed = action === "update" ? access.canEdit : access.canDeleteApp;
  return allowed
    ? undefined
    : notYoursToChange({ resource: "app", scope: app.scope });
}

/** Fetch the caller-level facts once for collections such as the Apps table. */
export function useAppAccessContext(): AppAccessContext {
  const { data, isPending } = useScopedCapabilities();
  const iacManagedLabel = useIacManagedLabel();
  return useMemo(
    () => ({ scopedGrants: data ?? EMPTY_GRANTS, isPending, iacManagedLabel }),
    [data, isPending, iacManagedLabel],
  );
}

export function useAppAccess(app: Parameters<typeof computeAppAccess>[0]) {
  return computeAppAccess(app, useAppAccessContext());
}

const EMPTY_GRANTS: readonly ScopedPermission[] = [];
