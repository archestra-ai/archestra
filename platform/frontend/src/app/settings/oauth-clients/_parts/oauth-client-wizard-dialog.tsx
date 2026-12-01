"use client";

import { RESOURCE_NAME_RULES } from "@archestra/shared";
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  Check,
  Server,
  Users,
} from "lucide-react";
import {
  type FormEvent,
  useCallback,
  useEffect,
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
import { OAuthServiceAccountField } from "@/components/oauth-client/service-account-field";
import { StandardFormDialog } from "@/components/standard-dialog";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Form } from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { UnstyledButton } from "@/components/ui/unstyled-button";
import { DialogCancelButton } from "@/components/unsaved-changes-guard";
import { useAgentOptionsByIds } from "@/lib/agent-options.query";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { useSubmitLock } from "@/lib/hooks/use-submit-lock";
import { useWizardStepFocus } from "@/lib/hooks/use-wizard-step-focus";
import { useLlmProviderApiKeys } from "@/lib/llm-provider-api-keys.query";
import { useRouter } from "@/lib/navigation";
import {
  OAuthClientNameTakenError,
  useCachedOauthClients,
  useCreateOauthClient,
  useOauthClient,
  useUpdateOauthClient,
} from "@/lib/oauth-clients.query";
import { cn } from "@/lib/utils/tailwind";

type StepId = "details" | "access";

interface OAuthWizardStep {
  id: StepId;
  label: string;
  invalid?: boolean;
  status?: string;
}

/**
 * Create or edit an OAuth client in a 2-step wizard dialog (`Details` ->
 * `Access`). Creating a client shows its one-time client secret in
 * `OAuthClientCreatedDialog` afterwards and navigates to the new client's
 * detail page on close; editing updates the client in place.
 */
export function OAuthClientWizardDialog({
  open,
  onOpenChange,
  oauthClientId = null,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** ID of the OAuth client being edited; null creates a new OAuth client. */
  oauthClientId?: string | null;
}) {
  const router = useRouter();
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

  const { data: canManageLimits } = useHasPermissions({
    llmLimit: ["update", "delete"],
  });

  const create = useCreateOauthClient({ inlineNameConflict: true });
  const update = useUpdateOauthClient({ inlineNameConflict: true });

  const [step, setStep] = useState<StepId>("details");
  const [created, setCreated] = useState<{
    id: string;
    credentials: CreatedCredentials;
  } | null>(null);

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
    setCreated(null);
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
    scopeChange.isPending || create.isPending || update.isPending || !!created;
  const runSubmit = useSubmitLock(isBusy);

  const isDirty = form.formState.isDirty;
  const errors = form.formState.errors;
  const detailsIssueCount = (errors.name ? 1 : 0) + (errors.scopes ? 1 : 0);
  const accessIssueCount =
    (errors.redirectUrisText ? 1 : 0) +
    (errors.allowedGatewayIds ? 1 : 0) +
    (errors.providerApiKeys ? 1 : 0);

  const wizardSteps: OAuthWizardStep[] = [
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
  ];

  const closeWizard = useCallback(
    (nextOpen: boolean) => {
      if (!nextOpen) {
        setStep("details");
        setCreated(null);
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
      if (target === step) return;
      if (
        target === "access" &&
        !(await form.trigger(["name", "scopes"], { shouldFocus: true }))
      ) {
        focusProblem();
        return;
      }
      setStep(target);
      bodyRef.current?.scrollTo({ top: 0 });
    },
    [focusProblem, form, step],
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
      setCreated({
        id: client.id,
        credentials: { ...client, oauthScope: client.scopes.join(" ") },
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
    if (!isEdit && step === "details") {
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

  const userMode =
    (isEdit ? heldClient?.grantType : values.grantType) ===
    "authorization_code";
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
      ? `Edit ${heldClient.name}`
      : "Edit OAuth client"
    : "Create OAuth client";

  const dialogDescription = isEdit
    ? "Update this application's name, API capabilities, allowed targets, and limits."
    : "Name the application, pick the APIs it reaches, and choose what its tokens can access.";

  return (
    <>
      <Form {...form}>
        <StandardFormDialog
          open={open && !created}
          onOpenChange={closeWizard}
          isDirty={!created && isDirty}
          title={dialogTitle}
          description={dialogDescription}
          size="large"
          className="h-[min(46rem,88dvh)] max-w-3xl"
          bodyRef={bodyRef}
          onSubmit={handleSubmit}
          beforeBody={
            <div className="shrink-0 border-b px-4 py-3">
              <OAuthClientWizardStepper
                steps={wizardSteps}
                activeStep={step}
                allUnlocked={isEdit}
                onSelect={(target) => void goToStep(target)}
              />
            </div>
          }
          footer={
            <>
              <div className="mr-auto flex items-center gap-2">
                {step === "access" ? (
                  <Button
                    key="back"
                    type="button"
                    variant="ghost"
                    onClick={() => void goToStep("details")}
                  >
                    <ArrowLeft />
                    <span>Back</span>
                  </Button>
                ) : null}
                {isEdit && (
                  <span className="text-xs text-muted-foreground">
                    {isDirty ? (
                      <span>Unsaved changes</span>
                    ) : (
                      <span>No changes yet</span>
                    )}
                  </span>
                )}
              </div>
              <DialogCancelButton key="cancel" variant="outline" />
              {step === "details" ? (
                isEdit ? (
                  <>
                    <Button
                      key="next-edit"
                      type="button"
                      variant="outline"
                      onClick={() => void goToStep("access")}
                    >
                      <span>Next</span>
                      <ArrowRight />
                    </Button>
                    <Button
                      key="save"
                      type="submit"
                      disabled={
                        !isDirty ||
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
                  <Button key="next-create" type="submit">
                    <span>Next</span>
                    <ArrowRight />
                  </Button>
                )
              ) : isEdit ? (
                <Button
                  key="save"
                  type="submit"
                  disabled={
                    !isDirty ||
                    isGone ||
                    update.isPending ||
                    scopeChange.isPending
                  }
                >
                  <span>{update.isPending ? "Saving..." : "Save changes"}</span>
                </Button>
              ) : (
                <Button
                  key="create"
                  type="submit"
                  disabled={scopeChange.isPending || create.isPending}
                >
                  <span>
                    {create.isPending ? "Creating..." : "Create OAuth client"}
                  </span>
                </Button>
              )}
            </>
          }
        >
          <div ref={stepContentRef} className="space-y-4">
            {isGone && (
              <Alert variant="destructive">
                <AlertDescription>
                  This OAuth client is no longer available — it was deleted
                  while you were editing it. Your unsaved changes cannot be
                  saved; copy anything you need before closing.
                </AlertDescription>
              </Alert>
            )}

            <div
              hidden={step !== "details"}
              inert={step !== "details"}
              className="space-y-5"
            >
              {isEdit && heldClient ? (
                <>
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
                      scopeChange.isPending || form.formState.isSubmitting
                    }
                  />

                  <div className="space-y-1.5">
                    <span className="text-sm font-medium">
                      How does it sign in?
                    </span>
                    <div className="flex items-start gap-2.5 rounded-lg border bg-muted/30 p-3 text-sm">
                      {userMode ? (
                        <Users className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                      ) : (
                        <Server className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                      )}
                      <div className="space-y-0.5">
                        <div className="font-medium">
                          {userMode ? "For its users" : "As itself"}
                        </div>
                        <p className="text-xs text-muted-foreground">
                          Sign-in mode is fixed when the OAuth client is
                          created.
                        </p>
                      </div>
                    </div>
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
              hidden={step !== "access"}
              inert={step !== "access"}
              className="space-y-6"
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
                          form.setValue("serviceAccountId", serviceAccountId, {
                            shouldDirty: true,
                          })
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
                          capLocked={!!heldClient.spendCap && !canManageLimits}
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
            </div>
          </div>
        </StandardFormDialog>
      </Form>

      <OAuthClientCreatedDialog
        open={open && !!created}
        onOpenChange={(nextOpen) => {
          if (!nextOpen && created) {
            const createdId = created.id;
            closeWizard(false);
            router.push(`/settings/oauth-clients/${createdId}`);
          }
        }}
        title="OAuth client created"
        credentials={created?.credentials ?? null}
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
      <ol className="grid grid-cols-2 gap-3">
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
