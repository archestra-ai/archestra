"use client";

import { RESOURCE_NAME_RULES } from "@archestra/shared";
import { AlertCircle, ArrowLeft, ArrowRight, Check, Plus } from "lucide-react";
import {
  type FormEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useForm, useWatch } from "react-hook-form";
import { AdvancedLabelsSection } from "@/components/advanced-labels-section";
import type { ProfileLabelsRef } from "@/components/agent-labels";
import {
  BudgetFields,
  UsersPayNotice,
} from "@/components/credential-billing/budget-fields";
import { CreatedByHeader } from "@/components/credential-billing/created-by-header";
import { DeleteConfirmDialog } from "@/components/delete-confirm-dialog";
// SPDX-SnippetBegin
// SPDX-SnippetCopyrightText: 2026 Archestra Inc.
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import { FederatedCredentialsTab } from "@/components/federated-credentials-section";
// SPDX-SnippetEnd
import { IdentityFields } from "@/components/identity-fields";
import {
  type CreatedCredentials,
  OAuthClientCreatedDialog,
} from "@/components/oauth-client-created-dialog";
import { OAuthClientBasicsFields } from "@/components/oauth-client/basics-fields";
import {
  describeOauthClientAdvancedSection,
  newOauthClientFormValues,
  OAuthClientAccessFields,
  OAuthClientAdvancedFields,
  type OAuthClientFormContext,
  type OAuthClientFormValues,
  OAuthClientScopePicker,
  oauthClientFormResolver,
  oauthClientFormValuesFrom,
  oauthClientUpdateBody,
  resolveOauthClientFormBody,
  useFocusFirstOauthClientProblem,
  useOauthClientScopeChange,
} from "@/components/oauth-client/configuration-fields";
import { OAuthClientIdentityFields } from "@/components/oauth-client/identity-fields";
import { OAuthServiceAccountField } from "@/components/oauth-client/service-account-field";
// SPDX-SnippetBegin
// SPDX-SnippetCopyrightText: 2026 Archestra Inc.
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import { ResourceAccessSection } from "@/components/resource-access-section";
// SPDX-SnippetEnd
import { StandardFormDialog } from "@/components/standard-dialog";
import { Button } from "@/components/ui/button";
import { Form } from "@/components/ui/form";
import {
  InlineNotice,
  InlineNoticeBody,
  InlineNoticeText,
} from "@/components/ui/inline-notice";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { PermissionButton } from "@/components/ui/permission-button";
import { UnstyledButton } from "@/components/ui/unstyled-button";
import { DialogCancelButton } from "@/components/unsaved-changes-guard";
import { useAgentOptionsByIds } from "@/lib/agent-options.query";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { useEnterpriseFeature } from "@/lib/config/config.query";
import { useSubmitLock } from "@/lib/hooks/use-submit-lock";
import { useWizardStepFocus } from "@/lib/hooks/use-wizard-step-focus";
import { useLlmProviderApiKeys } from "@/lib/llm-provider-api-keys.query";
import {
  OAuthClientNameTakenError,
  useCachedOauthClients,
  useCreateOauthClient,
  useOauthClient,
  useRotateOauthClientSecret,
  useUpdateOauthClient,
} from "@/lib/oauth-clients.query";
import { cn } from "@/lib/utils/tailwind";

type StepId = "details" | "access" | "federated-credentials" | "permissions";

interface OAuthWizardStep {
  id: StepId;
  label: string;
  invalid?: boolean;
  status?: string;
}

/**
 * Create, inspect, or edit an OAuth client in a multi-step wizard dialog:
 * - Create mode: `1 Details` -> `2 Access`, then shows the one-time secret.
 * - Edit/manage mode: `1 Details` (including Client ID & secret rotation) ->
 *   `2 Access` -> `3 Federated credentials` (for `client_credentials` clients)
 *   -> `Permissions`.
 */
export function OAuthClientWizardDialog({
  open,
  onOpenChange,
  oauthClientId = null,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** ID of the OAuth client being viewed/edited; null creates a new client. */
  oauthClientId?: string | null;
}) {
  const isEdit = oauthClientId !== null;
  const { data: providerApiKeys = [] } = useLlmProviderApiKeys();
  const existingClients = useCachedOauthClients();
  const { data: fetchedClient, isPending: isLoadingClient } = useOauthClient(
    isEdit ? oauthClientId : null,
  );
  const heldClientRef = useRef<typeof fetchedClient>(null);
  if (heldClientRef.current && heldClientRef.current.id !== oauthClientId) {
    heldClientRef.current = null;
  }
  if (fetchedClient) heldClientRef.current = fetchedClient;
  const heldClient = isEdit ? (fetchedClient ?? heldClientRef.current) : null;
  const isGone =
    isEdit && !isLoadingClient && !fetchedClient && !!heldClientRef.current;

  const { data: canUpdate, isPending: isCheckingUpdate } = useHasPermissions(
    { oauthClient: ["update"] },
    oauthClientId ?? undefined,
  );
  const { data: canManageLimits } = useHasPermissions({
    llmLimit: ["update", "delete"],
  });
  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  const federationAvailable = useEnterpriseFeature("core");
  // SPDX-SnippetEnd

  const create = useCreateOauthClient({ inlineNameConflict: true });
  const update = useUpdateOauthClient({ inlineNameConflict: true });
  const rotate = useRotateOauthClientSecret();

  const [step, setStep] = useState<StepId>("details");
  const [revealed, setRevealed] = useState<{
    title: string;
    credentials: CreatedCredentials;
    closeWizardAfter: boolean;
  } | null>(null);
  const [rotateConfirmOpen, setRotateConfirmOpen] = useState(false);
  const [addCredentialOpen, setAddCredentialOpen] = useState(false);
  const [permissionsDirty, setPermissionsDirty] = useState(false);

  const permissionSaveRef = useRef<(() => Promise<void>) | null>(null);
  const registerPermissionSave = useCallback(
    (save: (() => Promise<void>) | null) => {
      permissionSaveRef.current = save;
    },
    [],
  );

  const labelsRef = useRef<ProfileLabelsRef>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const stepContentRef = useRef<HTMLDivElement>(null);
  useWizardStepFocus(step, stepContentRef);

  const form = useForm<OAuthClientFormValues, OAuthClientFormContext>({
    defaultValues: newOauthClientFormValues(),
    values:
      isEdit && heldClient ? oauthClientFormValuesFrom(heldClient) : undefined,
    resetOptions: { keepDirtyValues: true },
    resolver: oauthClientFormResolver,
    context: isEdit
      ? {
          storedRedirectUris: heldClient?.redirectUris,
          storedName: heldClient?.name,
          existingClients,
          editingId: heldClient?.id,
        }
      : { existingClients },
  });

  const focusProblem = useFocusFirstOauthClientProblem(form, stepContentRef);
  const values = useWatch({
    control: form.control,
    compute: (current) => current,
  }) as OAuthClientFormValues;

  // Reset wizard state cleanly whenever opened on a new target.
  const openTargetKey = open
    ? isEdit
      ? `edit:${oauthClientId}`
      : "create"
    : null;
  const prevTargetKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (openTargetKey === prevTargetKeyRef.current) return;
    prevTargetKeyRef.current = openTargetKey;
    if (!openTargetKey) return;
    setStep("details");
    setRevealed(null);
    setRotateConfirmOpen(false);
    setAddCredentialOpen(false);
    setPermissionsDirty(false);
    if (!isEdit) {
      form.reset(newOauthClientFormValues(), { keepDirtyValues: false });
    }
  }, [openTargetKey, isEdit, form]);

  const selectedTargets = useAgentOptionsByIds({
    ids: (values.allowedGatewayIds ?? []).slice(0, 20),
    enabled: open && (!isEdit || !!heldClient),
  });
  const gateways = selectedTargets.data ?? [];
  const scopeChange = useOauthClientScopeChange(form);
  const isBusy =
    scopeChange.isPending ||
    create.isPending ||
    update.isPending ||
    Boolean(revealed?.closeWizardAfter);
  const runSubmit = useSubmitLock(isBusy);

  const isReadOnly = isEdit && !isCheckingUpdate && canUpdate === false;
  const formDirty = form.formState.isDirty;
  const effectiveDirty = !isReadOnly && (formDirty || permissionsDirty);
  const errors = form.formState.errors;
  const detailsIssueCount = (errors.name ? 1 : 0) + (errors.scopes ? 1 : 0);
  const accessIssueCount =
    (errors.redirectUrisText ? 1 : 0) +
    (errors.allowedGatewayIds ? 1 : 0) +
    (errors.providerApiKeys ? 1 : 0);

  const userMode =
    (isEdit ? heldClient?.grantType : values.grantType) ===
    "authorization_code";
  const hasFederatedStep = isEdit && !userMode;

  const wizardSteps = useMemo<OAuthWizardStep[]>(
    () => [
      {
        id: "details",
        label: "Details",
        invalid: detailsIssueCount > 0,
        status:
          detailsIssueCount > 0
            ? `${detailsIssueCount} ${detailsIssueCount === 1 ? "field" : "fields"} to fix`
            : undefined,
      },
      {
        id: "access",
        label: "Access",
        invalid: accessIssueCount > 0,
        status:
          accessIssueCount > 0
            ? `${accessIssueCount} ${accessIssueCount === 1 ? "field" : "fields"} to fix`
            : undefined,
      },
      ...(hasFederatedStep
        ? [
            {
              id: "federated-credentials" as const,
              label: "Federated credentials",
            },
          ]
        : []),
      ...(isEdit
        ? [
            {
              id: "permissions" as const,
              label: "Permissions",
            },
          ]
        : []),
    ],
    [accessIssueCount, detailsIssueCount, hasFederatedStep, isEdit],
  );

  const validActiveStep = wizardSteps.some((entry) => entry.id === step)
    ? step
    : "details";
  const activeStepIndex = wizardSteps.findIndex(
    (entry) => entry.id === validActiveStep,
  );
  const prevStep =
    activeStepIndex > 0 ? wizardSteps[activeStepIndex - 1] : null;
  const nextStep =
    activeStepIndex >= 0 && activeStepIndex < wizardSteps.length - 1
      ? wizardSteps[activeStepIndex + 1]
      : null;

  const closeWizard = useCallback(
    (nextOpen: boolean) => {
      if (!nextOpen) {
        setStep("details");
        setRevealed(null);
        setRotateConfirmOpen(false);
        setAddCredentialOpen(false);
        setPermissionsDirty(false);
        if (isEdit && heldClient) {
          form.reset(oauthClientFormValuesFrom(heldClient), {
            keepDirtyValues: false,
          });
        } else {
          form.reset(newOauthClientFormValues(), { keepDirtyValues: false });
        }
      }
      onOpenChange(nextOpen);
    },
    [form, heldClient, isEdit, onOpenChange],
  );

  const goToStep = useCallback(
    async (target: StepId) => {
      if (target === validActiveStep) return;
      if (
        !isEdit &&
        target === "access" &&
        !(await form.trigger(["name", "scopes"], { shouldFocus: true }))
      ) {
        focusProblem();
        return;
      }
      setStep(target);
      bodyRef.current?.scrollTo({ top: 0 });
    },
    [focusProblem, form, isEdit, validActiveStep],
  );

  const submitCreate = form.handleSubmit(
    async () => {
      const labels = labelsRef.current?.saveUnsavedLabel() ?? values.labels;
      const client = await create
        .mutateAsync(await resolveOauthClientFormBody({ ...values, labels }))
        .catch((mutationError: unknown) => {
          if (mutationError instanceof OAuthClientNameTakenError) {
            setStep("details");
            requestAnimationFrame(() =>
              form.setError(
                "name",
                { type: "server", message: mutationError.message },
                { shouldFocus: true },
              ),
            );
          }
          return null;
        });
      if (!client) return;
      form.reset({ ...values, labels }, { keepDirtyValues: false });
      setRevealed({
        title: "OAuth client created",
        credentials: { ...client, oauthScope: client.scopes.join(" ") },
        closeWizardAfter: true,
      });
    },
    (submitErrors) => {
      if (submitErrors.name || submitErrors.scopes) {
        setStep("details");
      } else {
        setStep("access");
      }
      requestAnimationFrame(() => focusProblem());
    },
  );

  const submitEdit = form.handleSubmit(
    async () => {
      if (!heldClient || isGone) return;
      const labels = labelsRef.current?.saveUnsavedLabel() ?? values.labels;
      const hasFieldEdits =
        formDirty || (labels ?? []).length !== heldClient.labels.length;

      if (hasFieldEdits && canUpdate !== false) {
        const body = await oauthClientUpdateBody({
          values: { ...values, labels },
          dirtyFields: form.formState.dirtyFields,
        });
        const saved = await update
          .mutateAsync({ id: heldClient.id, body })
          .catch((mutationError: unknown) => {
            if (mutationError instanceof OAuthClientNameTakenError) {
              setStep("details");
              requestAnimationFrame(() =>
                form.setError(
                  "name",
                  { type: "server", message: mutationError.message },
                  { shouldFocus: true },
                ),
              );
            }
            return null;
          });
        if (!saved) return;
      }

      if (permissionsDirty && permissionSaveRef.current) {
        await permissionSaveRef.current();
        setPermissionsDirty(false);
      }

      form.reset({ ...values, labels }, { keepDirtyValues: false });
      onOpenChange(false);
    },
    (submitErrors) => {
      if (submitErrors.name || submitErrors.scopes) {
        setStep("details");
      } else {
        setStep("access");
      }
      requestAnimationFrame(() => focusProblem());
    },
  );

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!isEdit && validActiveStep === "details") {
      void goToStep("access");
      return;
    }
    if (isEdit) {
      runSubmit(() => submitEdit());
      return;
    }
    runSubmit(() => submitCreate());
  };

  if (isEdit && (!heldClient || !values.scopes)) {
    return null;
  }

  const llm = (values.scopes ?? []).includes("llm:proxy");
  const nameError = errors.name?.message;
  const isUnnamed =
    isEdit &&
    !!heldClient &&
    !heldClient.name.trim() &&
    !(values.name ?? "").trim();
  const advancedHeader = describeOauthClientAdvancedSection(values);

  const dialogTitle = isEdit
    ? heldClient?.name.trim()
      ? isReadOnly
        ? heldClient.name
        : `Edit ${heldClient.name}`
      : "Edit OAuth client"
    : "Create OAuth client";

  const dialogDescription = isEdit
    ? "Manage this application's credentials, API capabilities, allowed targets, and access permissions."
    : "Name the application, pick the APIs it reaches, and choose what its tokens can access.";

  const wizardHiddenForSecret = Boolean(revealed?.closeWizardAfter);

  return (
    <>
      <Form {...form}>
        <StandardFormDialog
          open={open && !wizardHiddenForSecret}
          onOpenChange={closeWizard}
          isDirty={!wizardHiddenForSecret && effectiveDirty}
          title={dialogTitle}
          description={dialogDescription}
          headerExtra={
            isEdit && heldClient ? (
              <CreatedByHeader
                createdBy={heldClient.createdBy}
                createdAt={heldClient.createdAt}
              />
            ) : undefined
          }
          size="large"
          className="h-[min(48rem,88dvh)] max-w-4xl"
          bodyRef={bodyRef}
          onSubmit={handleSubmit}
          beforeBody={
            <div className="shrink-0 border-b px-4 py-3">
              <OAuthClientWizardStepper
                steps={wizardSteps}
                activeStep={validActiveStep}
                allUnlocked={isEdit}
                onSelect={(target) => void goToStep(target)}
              />
            </div>
          }
          footer={
            <>
              <div className="mr-auto flex items-center gap-2">
                {prevStep ? (
                  <Button
                    key="back"
                    type="button"
                    variant="ghost"
                    onClick={() => void goToStep(prevStep.id)}
                  >
                    <ArrowLeft />
                    <span>Back</span>
                  </Button>
                ) : null}
                {isEdit && !isReadOnly && (
                  <span className="text-xs text-muted-foreground">
                    {effectiveDirty ? (
                      <span>Unsaved changes</span>
                    ) : (
                      <span>No changes yet</span>
                    )}
                  </span>
                )}
              </div>
              {isReadOnly && !permissionsDirty ? (
                <>
                  {nextStep && (
                    <Button
                      key="next-readonly"
                      type="button"
                      variant="outline"
                      onClick={() => void goToStep(nextStep.id)}
                    >
                      <span>Next</span>
                      <ArrowRight />
                    </Button>
                  )}
                  <DialogCancelButton key="close" variant="default">
                    <span>Close</span>
                  </DialogCancelButton>
                </>
              ) : (
                <>
                  <DialogCancelButton key="cancel" variant="outline" />
                  {!isEdit && nextStep ? (
                    <Button key="next-create" type="submit">
                      <span>Next</span>
                      <ArrowRight />
                    </Button>
                  ) : isEdit ? (
                    <>
                      {nextStep && (
                        <Button
                          key="next-edit"
                          type="button"
                          variant="outline"
                          onClick={() => void goToStep(nextStep.id)}
                        >
                          <span>Next</span>
                          <ArrowRight />
                        </Button>
                      )}
                      <Button
                        key="save"
                        type="submit"
                        disabled={
                          !effectiveDirty ||
                          isGone ||
                          update.isPending ||
                          scopeChange.isPending
                        }
                      >
                        <span>
                          {update.isPending ? "Saving..." : "Save changes"}
                        </span>
                      </Button>
                    </>
                  ) : (
                    <Button
                      key="create"
                      type="submit"
                      disabled={scopeChange.isPending || create.isPending}
                    >
                      <span>
                        {create.isPending
                          ? "Creating..."
                          : "Create OAuth client"}
                      </span>
                    </Button>
                  )}
                </>
              )}
            </>
          }
        >
          <div ref={stepContentRef} className="space-y-4">
            {isGone && (
              <InlineNotice variant="error">
                <AlertCircle />
                <InlineNoticeBody>
                  <span className="font-medium">
                    This OAuth client is no longer available
                  </span>
                  <InlineNoticeText>
                    It was deleted while you were editing it. Your unsaved
                    changes cannot be saved; copy anything you need before
                    closing.
                  </InlineNoticeText>
                </InlineNoticeBody>
              </InlineNotice>
            )}

            <div
              hidden={validActiveStep !== "details"}
              inert={validActiveStep !== "details"}
              className="space-y-5"
            >
              {isEdit && heldClient ? (
                <>
                  <fieldset
                    disabled={isReadOnly || isGone}
                    className="min-w-0 space-y-5"
                  >
                    <IdentityFields
                      icon={values.icon ?? null}
                      onIconChange={(icon) =>
                        form.setValue("icon", icon, { shouldDirty: true })
                      }
                      fallbackType="app"
                      label={<Label htmlFor="edit-oauth-name">Name</Label>}
                    >
                      <Input
                        id="edit-oauth-name"
                        autoComplete="off"
                        data-1p-ignore
                        maxLength={RESOURCE_NAME_RULES.oauthClient.maxLength}
                        aria-invalid={nameError ? true : undefined}
                        aria-describedby={
                          nameError
                            ? "edit-oauth-name-error"
                            : isUnnamed
                              ? "edit-oauth-name-hint"
                              : undefined
                        }
                        {...form.register("name", {
                          onChange: () => {
                            if (form.formState.errors.name)
                              form.clearErrors("name");
                          },
                        })}
                      />
                      {nameError && (
                        <p
                          id="edit-oauth-name-error"
                          className="text-xs text-destructive"
                        >
                          {nameError}
                        </p>
                      )}
                      {!nameError && isUnnamed && (
                        <p
                          id="edit-oauth-name-hint"
                          className="text-xs text-muted-foreground"
                        >
                          This client has no name. Enter one to tell it apart in
                          lists.
                        </p>
                      )}
                    </IdentityFields>

                    <OAuthClientScopePicker
                      value={values.scopes}
                      error={errors.scopes?.message}
                      onChange={scopeChange.change}
                      disabled={
                        isReadOnly ||
                        isGone ||
                        scopeChange.isPending ||
                        form.formState.isSubmitting
                      }
                    />
                  </fieldset>

                  <div className="space-y-2">
                    <div className="space-y-0.5">
                      <h3 className="text-sm font-medium">Credentials</h3>
                      <p className="text-xs text-muted-foreground">
                        {userMode
                          ? "Client ID and secret used when trading a user's sign-in for tokens."
                          : "Client ID and secret used by this application (or configure workload OIDC under Federated credentials)."}
                      </p>
                    </div>
                    <OAuthClientIdentityFields
                      kindLabel={userMode ? "For its users" : "As itself"}
                      clientId={heldClient.clientId}
                      onRotateSecret={
                        !isReadOnly && !isGone
                          ? () => setRotateConfirmOpen(true)
                          : undefined
                      }
                    />
                  </div>
                </>
              ) : (
                <OAuthClientBasicsFields
                  form={form}
                  scopeChange={scopeChange}
                />
              )}
            </div>

            <div
              hidden={validActiveStep !== "access"}
              inert={validActiveStep !== "access"}
              className="space-y-6"
            >
              <fieldset
                disabled={isReadOnly || isGone}
                className="min-w-0 space-y-6"
              >
                <div className="space-y-4">
                  <div className="space-y-1">
                    <h2 className="text-sm font-medium">Access</h2>
                    <p className="text-xs text-muted-foreground">
                      What the client&apos;s tokens can reach.
                    </p>
                  </div>
                  <OAuthClientAccessFields
                    form={form}
                    gateways={gateways}
                    remoteGateways
                    providerApiKeys={providerApiKeys}
                    showServiceAccount={false}
                    providerAccessSurface={isEdit ? "edit" : "create"}
                    storedRedirectUris={heldClient?.redirectUris}
                  />
                </div>

                <div className="space-y-4 border-t pt-5">
                  <div className="space-y-1">
                    <h2 className="text-sm font-medium">
                      {advancedHeader.title}
                    </h2>
                    <p className="text-xs text-muted-foreground">
                      {advancedHeader.description}
                    </p>
                  </div>

                  {isEdit && heldClient ? (
                    <div className="space-y-5">
                      {!userMode && (
                        <OAuthServiceAccountField
                          clientType={
                            values.scopes.includes("mcp") ||
                            values.scopes.includes("a2a")
                              ? "mcp"
                              : "llm"
                          }
                          value={values.serviceAccountId ?? null}
                          onChange={(serviceAccountId) =>
                            form.setValue(
                              "serviceAccountId",
                              serviceAccountId,
                              {
                                shouldDirty: true,
                              },
                            )
                          }
                        />
                      )}
                      {llm && (
                        <section aria-label="Budget" className="space-y-4">
                          <h3 className="text-sm font-medium">Budget</h3>
                          {userMode && <UsersPayNotice />}
                          <BudgetFields
                            layout="plain"
                            subject="client"
                            idPrefix="edit-oauth-budget"
                            showBillingTeam={!userMode}
                            billingTeamId={values.billingTeamId ?? null}
                            onBillingTeamIdChange={(value) =>
                              form.setValue("billingTeamId", value, {
                                shouldDirty: true,
                              })
                            }
                            spendCap={values.spendCap ?? null}
                            onSpendCapChange={(value) =>
                              form.setValue("spendCap", value, {
                                shouldDirty: true,
                              })
                            }
                            capLocked={
                              !!heldClient.spendCap && !canManageLimits
                            }
                            currentUsage={
                              heldClient.spendCap?.currentUsage ?? null
                            }
                            estimatedUsage={
                              heldClient.spendCap?.estimatedUsage ?? false
                            }
                          />
                        </section>
                      )}
                      <AdvancedLabelsSection
                        collapsible
                        defaultOpen={(values.labels ?? []).length > 0}
                        attributionSource={
                          llm && !userMode ? "credential" : undefined
                        }
                        ref={labelsRef}
                        labels={values.labels ?? []}
                        onLabelsChange={(labels) =>
                          form.setValue("labels", labels, { shouldDirty: true })
                        }
                      />
                    </div>
                  ) : (
                    <OAuthClientAdvancedFields
                      form={form}
                      labelsRef={labelsRef}
                    />
                  )}
                </div>
              </fieldset>
            </div>

            {/* SPDX-SnippetBegin
                SPDX-SnippetCopyrightText: 2026 Archestra Inc.
                SPDX-License-Identifier: LicenseRef-Archestra-Enterprise */}
            {hasFederatedStep && heldClient && (
              <div
                hidden={validActiveStep !== "federated-credentials"}
                inert={validActiveStep !== "federated-credentials"}
                className="space-y-4"
              >
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <h2 className="text-sm font-medium">Federated credentials</h2>
                  {federationAvailable && !isReadOnly && !isGone && (
                    <PermissionButton
                      type="button"
                      size="sm"
                      permissions={{ oauthClient: ["update"] }}
                      permissionScope={heldClient.id}
                      onClick={() => setAddCredentialOpen(true)}
                    >
                      <Plus className="size-4" />
                      <span>Add credential</span>
                    </PermissionButton>
                  )}
                </div>
                <FederatedCredentialsTab
                  owner={{
                    kind: "oauthClient",
                    id: heldClient.id,
                    clientId: heldClient.clientId,
                  }}
                  canUpdate={!isReadOnly && !isGone}
                  createOpen={addCredentialOpen}
                  onCreateOpenChange={setAddCredentialOpen}
                />
              </div>
            )}

            {isEdit && heldClient && (
              <div
                hidden={validActiveStep !== "permissions"}
                inert={validActiveStep !== "permissions"}
                className="space-y-4"
              >
                <div className="space-y-1">
                  <h2 className="text-sm font-medium">Permissions</h2>
                  <p className="text-xs text-muted-foreground">
                    Who can see, edit, or use this OAuth client.
                  </p>
                </div>
                <ResourceAccessSection
                  resource="oauthClient"
                  id={heldClient.id}
                  hideAudience
                  registerSave={registerPermissionSave}
                  onDirtyChange={setPermissionsDirty}
                />
              </div>
            )}
            {/* SPDX-SnippetEnd */}
          </div>
        </StandardFormDialog>
      </Form>

      {isEdit && heldClient && (
        <DeleteConfirmDialog
          open={rotateConfirmOpen}
          onOpenChange={setRotateConfirmOpen}
          title="Rotate client secret"
          description={`Rotate the secret for "${heldClient.name}"? The current secret stops working immediately; the new one is shown once.`}
          confirmLabel="Rotate"
          isPending={rotate.isPending}
          onConfirm={async () => {
            const rotated = await rotate.mutateAsync({ id: heldClient.id });
            setRotateConfirmOpen(false);
            if (rotated) {
              setRevealed({
                title: "Client secret rotated",
                credentials: {
                  ...rotated,
                  oauthScope: rotated.scopes.join(" "),
                },
                closeWizardAfter: false,
              });
            }
          }}
        />
      )}

      <OAuthClientCreatedDialog
        open={open && !!revealed}
        onOpenChange={(nextOpen) => {
          if (!nextOpen && revealed) {
            const shouldCloseWizard = revealed.closeWizardAfter;
            setRevealed(null);
            if (shouldCloseWizard) {
              closeWizard(false);
            }
          }
        }}
        title={revealed?.title ?? "OAuth client created"}
        credentials={revealed?.credentials ?? null}
      />
    </>
  );
}

function OAuthClientWizardStepper({
  steps,
  activeStep,
  allUnlocked,
  onSelect,
}: {
  steps: ReadonlyArray<OAuthWizardStep>;
  activeStep: StepId;
  allUnlocked: boolean;
  onSelect: (step: StepId) => void;
}) {
  const activeIndex = steps.findIndex((step) => step.id === activeStep);

  return (
    <nav aria-label="Progress">
      <ol
        className={cn(
          "grid grid-cols-2 gap-3",
          steps.length === 4
            ? "sm:grid-cols-4"
            : steps.length === 3
              ? "sm:grid-cols-3"
              : "sm:grid-cols-2",
        )}
      >
        {steps.map((step, index) => {
          const isActive = index === activeIndex;
          const isComplete = !step.invalid && index < activeIndex;
          const isReachable = allUnlocked || index > activeIndex;

          return (
            <li key={step.id} className="min-w-0">
              <UnstyledButton
                type="button"
                aria-current={isActive ? "step" : undefined}
                aria-description={step.status}
                onClick={() => onSelect(step.id)}
                className="group block w-full min-w-0 space-y-1.5 rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <span
                  aria-hidden="true"
                  className={cn(
                    "block h-1 w-full rounded-full transition-colors duration-300",
                    step.invalid
                      ? isActive
                        ? "bg-destructive"
                        : "bg-destructive/75 group-hover:bg-destructive"
                      : isActive
                        ? "bg-primary"
                        : isComplete
                          ? "bg-primary/65"
                          : isReachable
                            ? "bg-primary/25 group-hover:bg-primary/45"
                            : "bg-border",
                  )}
                />
                <span
                  className={cn(
                    "flex items-center gap-1.5 text-xs transition-colors",
                    isActive
                      ? "font-medium text-foreground"
                      : "text-muted-foreground group-hover:text-foreground",
                  )}
                >
                  <span
                    aria-hidden="true"
                    className="inline-flex size-3.5 shrink-0 items-center justify-center"
                  >
                    {step.invalid ? (
                      <AlertCircle className="size-3 text-destructive" />
                    ) : isComplete ? (
                      <Check className="size-3 text-primary" />
                    ) : (
                      <span className="tabular-nums">{index + 1}</span>
                    )}
                  </span>
                  <span className="truncate">{step.label}</span>
                  {step.status && (
                    <span
                      aria-hidden="true"
                      className={cn(
                        "ml-auto shrink-0 truncate text-[11px] font-normal tabular-nums",
                        step.invalid
                          ? "text-destructive"
                          : "text-muted-foreground",
                      )}
                    >
                      {step.status}
                    </span>
                  )}
                </span>
              </UnstyledButton>
            </li>
          );
        })}
      </ol>
    </nav>
  );
}
