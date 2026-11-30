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
import { AgentIcon } from "@/components/agent-icon";
import type { ProfileLabelsRef } from "@/components/agent-labels";
import { ClientRedirect } from "@/components/client-redirect";
import { PageBackLink } from "@/components/page-back-link";
import { QueryLoadError } from "@/components/query-load-error";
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
import { useHasPermissions } from "@/lib/auth/auth.query";
import {
  ServiceAccountNameTakenError,
  useServiceAccount,
  useServiceAccounts,
  useUpdateServiceAccount,
} from "@/lib/service-account.query";
import {
  DEFAULT_SERVICE_ACCOUNT_FORM_VALUES,
  ServiceAccountFormSections,
  type ServiceAccountFormValues,
} from "./service-account-form";

/**
 * The create page's form, filled in with the account. Its credentials and
 * permissions are managed on its own page, so someone without update access
 * lands there instead.
 */
export function ServiceAccountEditPage({
  serviceAccountId,
}: {
  serviceAccountId: string;
}) {
  const setPageHeader = useSetSettingsPageHeader();
  const setActionButton = useSetSettingsAction();
  const {
    data: account,
    isPending,
    isLoadingError,
    error,
    refetch,
  } = useServiceAccount(serviceAccountId);
  const { data: existingAccounts } = useServiceAccounts();
  const { data: canUpdate, isPending: isCheckingUpdate } = useHasPermissions(
    { serviceAccount: ["update"] },
    serviceAccountId,
  );
  const updateMutation = useUpdateServiceAccount();
  const labelsRef = useRef<ProfileLabelsRef>(null);
  const heldAccountRef = useRef<typeof account>(null);
  if (account) heldAccountRef.current = account;
  const heldAccount = account ?? heldAccountRef.current;
  const isGone = !isPending && !account && !!heldAccountRef.current;
  const detailHref = `/settings/service-accounts/${serviceAccountId}`;
  const form = useForm<ServiceAccountFormValues>({
    mode: "onTouched",
    defaultValues: DEFAULT_SERVICE_ACCOUNT_FORM_VALUES,
    values: heldAccount
      ? {
          name: heldAccount.name,
          description: heldAccount.description ?? "",
          icon: heldAccount.icon ?? null,
          role: heldAccount.role,
          teamId: heldAccount.teamId,
          labels: heldAccount.labels,
        }
      : undefined,
    // A background refetch must not wipe edits in progress.
    resetOptions: { keepDirtyValues: true },
  });
  const isDirty = form.formState.isDirty;
  const currentName = form.watch("name");
  const currentRole = form.watch("role");
  const nameProblem = heldAccount
    ? getResourceNameFieldProblem(currentName, {
        ...RESOURCE_NAME_RULES.serviceAccount,
        storedName: heldAccount.name,
        rows: existingAccounts,
        editingId: heldAccount.id,
      })
    : null;
  const draftGap =
    nameProblem ?? (!currentRole ? "Select at least one role." : null);

  useLayoutEffect(() => {
    setPageHeader({
      title: heldAccount ? (
        <span className="block min-w-0 truncate">Edit {heldAccount.name}</span>
      ) : (
        "Edit service account"
      ),
      documentTitle: heldAccount
        ? `Edit ${heldAccount.name}`
        : "Edit service account",
      icon: heldAccount ? (
        <AgentIcon icon={heldAccount.icon} size={24} />
      ) : undefined,
      backLink: (
        <PageBackLink href={detailHref}>Back to service account</PageBackLink>
      ),
    });
    return () => setPageHeader(null);
  }, [setPageHeader, heldAccount, detailHref]);

  // The list page's Create button would otherwise stay in the header.
  useLayoutEffect(() => {
    setActionButton(null);
  }, [setActionButton]);

  // Leaving with unsaved edits asks first: the back link, the sidebar, browser
  // Back, and the Cancel button all go through the same confirmation.
  const guard = usePageUnsavedChangesGuard(isDirty);

  const submit = form.handleSubmit(async (values) => {
    if (!heldAccount || isGone) return;
    const labels = labelsRef.current?.saveUnsavedLabel() ?? values.labels;
    const saved = await updateMutation
      .mutateAsync({
        id: heldAccount.id,
        body: {
          name: values.name.trim(),
          description: values.description.trim() || null,
          icon: values.icon,
          role: values.role,
          // Only when changed: linking is checked against team admin rights,
          // which someone editing just the name may not hold.
          ...(values.teamId !== heldAccount.teamId
            ? { teamId: values.teamId }
            : {}),
          labels,
        },
      })
      .catch((mutationError: unknown) => {
        if (mutationError instanceof ServiceAccountNameTakenError) {
          form.setError(
            "name",
            { type: "server", message: mutationError.message },
            { shouldFocus: true },
          );
        }
        return null;
      });
    if (!saved) return;
    // The saved values are the new baseline, so leaving no longer asks.
    form.reset({ ...values, labels });
    guard.leaveWithoutAsking(detailHref);
  });

  if (isLoadingError) {
    return (
      <QueryLoadError
        title="Couldn't load this service account"
        error={error}
        onRetry={() => refetch()}
      />
    );
  }
  if ((isPending && !heldAccount) || isCheckingUpdate) {
    return <Skeleton className="h-64 w-full" />;
  }
  if (!heldAccount) {
    return (
      <Empty className="border">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <FileX />
          </EmptyMedia>
          <EmptyTitle>Service account not found</EmptyTitle>
          <EmptyDescription>
            This service account doesn&apos;t exist, or was deleted.
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  }
  if (!canUpdate) {
    return <ClientRedirect to={detailHref} />;
  }
  return (
    <Form {...form}>
      <form onSubmit={submit} className="space-y-4">
        {isGone && (
          <Alert variant="destructive">
            <AlertDescription>
              This service account is no longer available — it was deleted while
              you were editing it. Your unsaved changes cannot be saved; copy
              anything you need before leaving.
            </AlertDescription>
          </Alert>
        )}
        <ServiceAccountFormSections
          form={form}
          labelsRef={labelsRef}
          error={updateMutation.error}
          onRoleChange={() => updateMutation.reset()}
          storedName={heldAccount.name}
          existingAccounts={existingAccounts}
          editingId={heldAccount.id}
        />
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
              onClick={() => guard.requestNavigate(detailHref)}
            >
              Cancel
            </Button>
            <PermissionButton
              permissions={{ serviceAccount: ["update"] }}
              permissionScope={heldAccount.id}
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
