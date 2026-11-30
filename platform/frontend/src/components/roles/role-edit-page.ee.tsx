// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
"use client";

import {
  getResourceNameFieldProblem,
  RESOURCE_NAME_RULES,
} from "@archestra/shared";
import { FileX } from "lucide-react";
import { useLayoutEffect, useRef } from "react";
import { useForm } from "react-hook-form";
import {
  useSetSettingsAction,
  useSetSettingsPageHeader,
} from "@/app/settings/layout";
import { ClientRedirect } from "@/components/client-redirect";
import { PageBackLink } from "@/components/page-back-link";
import { QueryLoadError } from "@/components/query-load-error";
import { RoleTypeIcon } from "@/components/role-type-icon";
import { SettingsSectionGroup } from "@/components/settings-section";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import { Form } from "@/components/ui/form";
import { PermissionButton } from "@/components/ui/permission-button";
import { Skeleton } from "@/components/ui/skeleton";
import {
  UnsavedChangesDialog,
  usePageUnsavedChangesGuard,
} from "@/components/unsaved-changes-guard";
import { WizardFooter } from "@/components/wizard-footer";
import { useAllPermissions } from "@/lib/auth/auth.query";
import { useSubmitLock } from "@/lib/hooks/use-submit-lock";
import { useSearchParams } from "@/lib/navigation";
import {
  RoleNameTakenError,
  useRole,
  useRoles,
  useUpdateRole,
} from "@/lib/role.query";
import { allPermissionRows, countGranted } from "./permission-list-model.ee";
import {
  type RoleFormValues,
  RoleIdentitySection,
  RolePermissionsSection,
} from "./role-form.ee";

/**
 * A custom role's name, description and permissions on one page. A built-in
 * role cannot be edited, so its edit URL lands on its detail page.
 */
export function RoleEditPage({ roleId }: { roleId: string }) {
  const setPageHeader = useSetSettingsPageHeader();
  const setActionButton = useSetSettingsAction();
  const {
    data: role,
    isPending,
    isLoadingError,
    error,
    refetch,
  } = useRole(roleId);
  const { data: roles } = useRoles();
  const { data: grantable } = useAllPermissions();
  const updateMutation = useUpdateRole();
  const runSubmit = useSubmitLock(updateMutation.isPending);
  // Hold the last loaded role across background refetches so deleting it in
  // another tab warns instead of discarding unsaved edits on the spot.
  const heldRoleRef = useRef<typeof role>(null);
  if (role) heldRoleRef.current = role;
  const heldRole = role ?? heldRoleRef.current;
  const isGone = !isPending && !role && !!heldRoleRef.current;
  // Back, Cancel and Save all return to where the edit was opened from: the
  // roles table (its pencil adds `?from=list`) or the role's own page.
  const fromList = useSearchParams().get("from") === "list";
  const returnHref = fromList ? "/settings/roles" : `/settings/roles/${roleId}`;
  const form = useForm<RoleFormValues>({
    mode: "onTouched",
    defaultValues: { name: "", description: "", permission: {} },
    values: heldRole
      ? {
          name: heldRole.name,
          description: heldRole.description ?? "",
          permission: heldRole.permission,
        }
      : undefined,
  });
  const isDirty = form.formState.isDirty;
  const currentName = form.watch("name");
  const selected = countGranted(form.watch("permission"), allPermissionRows);
  const nameProblem = heldRole
    ? getResourceNameFieldProblem(currentName, {
        ...RESOURCE_NAME_RULES.role,
        storedName: heldRole.name,
        rows: roles,
        editingId: heldRole.id,
      })
    : null;
  const draftGap =
    nameProblem ?? (selected === 0 ? "Select at least one permission." : null);

  useLayoutEffect(() => {
    setPageHeader({
      title: heldRole ? (
        <span className="block min-w-0 truncate">
          Edit <span>{heldRole.name}</span>
        </span>
      ) : (
        "Edit role"
      ),
      documentTitle: heldRole ? `Edit ${heldRole.name}` : "Edit role",
      icon: heldRole ? (
        <RoleTypeIcon predefined={heldRole.predefined} />
      ) : undefined,
      backLink: (
        <PageBackLink href={returnHref}>
          {fromList ? "Back to roles" : "Back to role"}
        </PageBackLink>
      ),
    });
    return () => setPageHeader(null);
  }, [setPageHeader, heldRole, returnHref, fromList]);

  // The list page's Create button would otherwise stay in the header.
  useLayoutEffect(() => {
    setActionButton(null);
  }, [setActionButton]);

  // Leaving with unsaved edits asks first: the back link, the sidebar, browser
  // Back, and the Cancel button all go through the same confirmation.
  const guard = usePageUnsavedChangesGuard(isDirty);

  const submit = form.handleSubmit((values) => {
    if (!heldRole || isGone) return;
    runSubmit(() =>
      updateMutation.mutate(
        {
          roleId: heldRole.id,
          data: {
            name: values.name.trim(),
            description: values.description.trim(),
            permission: values.permission,
          },
        } as Parameters<typeof updateMutation.mutate>[0],
        {
          onSuccess: () => {
            // The saved values are the new baseline, so leaving no longer asks.
            form.reset(values);
            guard.leaveWithoutAsking(returnHref);
          },
          onError: (mutationError) => {
            if (mutationError instanceof RoleNameTakenError) {
              form.setError(
                "name",
                { type: "server", message: mutationError.message },
                { shouldFocus: true },
              );
            }
          },
        },
      ),
    );
  });

  if (isLoadingError) {
    return (
      <QueryLoadError
        title="Couldn't load the role"
        error={error}
        onRetry={() => refetch()}
      />
    );
  }
  if (isPending && !heldRole) {
    return <Skeleton className="h-64 w-full" />;
  }
  if (!heldRole) {
    return (
      <Empty className="border">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <FileX />
          </EmptyMedia>
          <EmptyTitle>Role not found</EmptyTitle>
          <EmptyDescription>
            This role doesn&apos;t exist, or was deleted.
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  }
  if (heldRole.predefined) {
    return <ClientRedirect to={returnHref} />;
  }
  return (
    <Form {...form}>
      <form onSubmit={submit} className="space-y-4">
        {isGone && (
          <Alert variant="destructive">
            <AlertDescription>
              This role is no longer available — it was deleted while you were
              editing it. Your unsaved changes cannot be saved; copy anything
              you need before leaving.
            </AlertDescription>
          </Alert>
        )}
        <SettingsSectionGroup>
          <RoleIdentitySection
            form={form}
            storedName={heldRole.name}
            existingRoles={roles}
            editingId={heldRole.id}
          />
          <RolePermissionsSection form={form} grantable={grantable ?? {}} />
        </SettingsSectionGroup>
        <WizardFooter>
          <span className="text-xs text-muted-foreground">
            {isDirty ? (
              <span>Unsaved changes</span>
            ) : (
              <span>No changes yet</span>
            )}
          </span>
          <div className="flex items-center gap-2">
            <Button
              size="sm"
              type="button"
              variant="outline"
              onClick={() => guard.requestNavigate(returnHref)}
            >
              Cancel
            </Button>
            <PermissionButton
              permissions={{ ac: ["update"] }}
              size="sm"
              type="submit"
              disabled={
                !isDirty ||
                draftGap !== null ||
                isGone ||
                updateMutation.isPending
              }
              tooltip={
                isDirty && !updateMutation.isPending
                  ? (draftGap ?? undefined)
                  : undefined
              }
            >
              <span>
                {updateMutation.isPending ? "Saving..." : "Save changes"}
              </span>
            </PermissionButton>
          </div>
        </WizardFooter>
      </form>
      <UnsavedChangesDialog
        open={guard.confirmOpen}
        onKeepEditing={guard.keepEditing}
        onDiscard={guard.discardChanges}
      />
    </Form>
  );
}
