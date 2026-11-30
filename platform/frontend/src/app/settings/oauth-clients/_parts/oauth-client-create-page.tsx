"use client";

import { ArrowLeft, ArrowRight } from "lucide-react";
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { useForm, useWatch } from "react-hook-form";
import {
  useSetSettingsAction,
  useSetSettingsPageHeader,
} from "@/app/settings/layout";
import type { ProfileLabelsRef } from "@/components/agent-labels";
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
  oauthClientFormResolver,
  resolveOauthClientFormBody,
  useFocusFirstOauthClientProblem,
  useOauthClientScopeChange,
} from "@/components/oauth-client/configuration-fields";
import { PageBackLink } from "@/components/page-back-link";
import {
  SettingsSection,
  SettingsSectionGroup,
} from "@/components/settings-section";
import { Button } from "@/components/ui/button";
import { Form } from "@/components/ui/form";
import {
  UnsavedChangesDialog,
  usePageUnsavedChangesGuard,
} from "@/components/unsaved-changes-guard";
import { WizardFooter } from "@/components/wizard-footer";
import { WizardStepper } from "@/components/wizard-stepper";
import { useAgentOptionsByIds } from "@/lib/agent-options.query";
import { useSubmitLock } from "@/lib/hooks/use-submit-lock";
import { useWizardStepFocus } from "@/lib/hooks/use-wizard-step-focus";
import { useLlmProviderApiKeys } from "@/lib/llm-provider-api-keys.query";
import { useRouter } from "@/lib/navigation";
import {
  OAuthClientNameTakenError,
  useCachedOauthClients,
  useCreateOauthClient,
} from "@/lib/oauth-clients.query";

type StepId = "details" | "access";
const steps = [
  { id: "details" as const, title: "Details" },
  { id: "access" as const, title: "Access" },
];

const LIST_HREF = "/settings/oauth-clients";

/**
 * Creating an OAuth client, as a page: what it is and how it signs in, then
 * what it may reach. The secret is shown once, on creation; the
 * client's page then holds everything else, including the federated
 * credentials a client that signs in as itself can use instead of it.
 */
export function OAuthClientCreatePage() {
  const router = useRouter();
  const setPageHeader = useSetSettingsPageHeader();
  const setActionButton = useSetSettingsAction();
  const { data: providerApiKeys = [] } = useLlmProviderApiKeys();
  const existingClients = useCachedOauthClients();
  const create = useCreateOauthClient({ inlineNameConflict: true });
  const [step, setStep] = useState<StepId>("details");
  const [created, setCreated] = useState<{
    id: string;
    credentials: CreatedCredentials;
  } | null>(null);
  const labelsRef = useRef<ProfileLabelsRef>(null);
  const formRef = useRef<HTMLFormElement>(null);
  useWizardStepFocus(step, formRef);
  // One rule for the whole form: the step bar and the next button check the
  // Details fields with it, Create checks everything.
  const form = useForm<OAuthClientFormValues, OAuthClientFormContext>({
    defaultValues: newOauthClientFormValues(),
    resolver: oauthClientFormResolver,
    context: { existingClients },
  });
  const focusProblem = useFocusFirstOauthClientProblem(form, formRef);
  const values = useWatch({
    control: form.control,
    compute: (current) => current,
  }) as OAuthClientFormValues;
  const selectedTargets = useAgentOptionsByIds({
    ids: (values.allowedGatewayIds ?? []).slice(0, 20),
  });
  const gateways = selectedTargets.data ?? [];
  const scopeChange = useOauthClientScopeChange(form);
  const runCreate = useSubmitLock(
    scopeChange.isPending || create.isPending || !!created,
  );
  const guard = usePageUnsavedChangesGuard(form.formState.isDirty);

  useLayoutEffect(() => {
    setPageHeader({
      title: "New OAuth client",
      documentTitle: "New OAuth client",
      description: "One client ID for every API it needs.",
      backLink: (
        <PageBackLink href={LIST_HREF}>Back to OAuth clients</PageBackLink>
      ),
    });
    return () => setPageHeader(null);
  }, [setPageHeader]);

  // Access opens only once the details are filled in. The way there is never
  // greyed out: a click says which field is missing, under that field.
  const goToStep = useCallback(
    async (id: StepId) => {
      if (
        id === "access" &&
        !(await form.trigger(["name", "scopes"], { shouldFocus: true }))
      ) {
        focusProblem();
        return;
      }
      setStep(id);
    },
    [form, focusProblem],
  );

  useLayoutEffect(() => {
    setActionButton(
      <WizardStepper
        variant="progress"
        steps={steps}
        activeStep={step}
        onStepClick={goToStep}
      />,
    );
    return () => setActionButton(null);
  }, [setActionButton, step, goToStep]);

  const index = steps.findIndex((entry) => entry.id === step);
  const prev = steps[index - 1];
  const next = steps[index + 1];

  // Create is never greyed out for a missing field either: the form's rule
  // refuses the save and each field says what it still needs.
  const createClient = form.handleSubmit(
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
      // The saved values are the baseline, so nothing asks before leaving.
      form.reset({ ...values, labels });
      setCreated({
        id: client.id,
        credentials: { ...client, oauthScope: client.scopes.join(" ") },
      });
    },
    (errors) => {
      // A problem with a Details field is shown where that field is.
      if (errors.name || errors.scopes) setStep("details");
    },
  );
  // Submitting the form (the footer's main button, or Enter in a field)
  // moves to the next step; only the last step creates the client.
  const submit = (event: React.FormEvent<HTMLFormElement>) => {
    if (next) {
      event.preventDefault();
      void goToStep(next.id);
      return;
    }
    event.preventDefault();
    runCreate(() => createClient());
  };

  return (
    <Form {...form}>
      <form ref={formRef} onSubmit={submit} className="space-y-4">
        {step === "details" && (
          <SettingsSectionGroup>
            <SettingsSection
              title="Details"
              description="Name the application, pick the APIs it reaches, and say whether it acts as itself or for signed-in users. How it signs in cannot change later."
            >
              <OAuthClientBasicsFields form={form} scopeChange={scopeChange} />
            </SettingsSection>
          </SettingsSectionGroup>
        )}
        {step === "access" && (
          <SettingsSectionGroup>
            <SettingsSection
              title="Access"
              description="What the client's tokens can reach."
            >
              <OAuthClientAccessFields
                form={form}
                gateways={gateways}
                remoteGateways
                providerApiKeys={providerApiKeys}
                showServiceAccount={false}
                providerAccessSurface="create"
              />
            </SettingsSection>
            <SettingsSection {...describeOauthClientAdvancedSection(values)}>
              <OAuthClientAdvancedFields form={form} labelsRef={labelsRef} />
            </SettingsSection>
          </SettingsSectionGroup>
        )}
        <WizardFooter>
          <div className="flex min-w-0 items-center gap-3">
            {prev && (
              <Button
                size="sm"
                type="button"
                variant="outline"
                onClick={() => setStep(prev.id)}
              >
                <ArrowLeft className="size-4" />
                <span>{prev.title}</span>
              </Button>
            )}
          </div>
          <div className="flex items-center gap-2">
            <Button
              size="sm"
              type="button"
              variant="outline"
              onClick={() => guard.requestNavigate(LIST_HREF)}
            >
              Cancel
            </Button>
            {next ? (
              // The step's main button is the form's submit button, so Enter
              // in a field and a click do the same thing. Keyed apart from
              // Create, so the two are never one element that changes role
              // under a click.
              <Button key={`next-${next.id}`} size="sm" type="submit">
                <span>{next.title}</span>
                <ArrowRight className="size-4" />
              </Button>
            ) : (
              <Button
                key="create"
                size="sm"
                type="submit"
                disabled={scopeChange.isPending || create.isPending}
              >
                <span>
                  {create.isPending ? "Creating..." : "Create OAuth client"}
                </span>
              </Button>
            )}
          </div>
        </WizardFooter>
      </form>
      <UnsavedChangesDialog
        open={guard.confirmOpen}
        onDiscard={guard.discardChanges}
        onKeepEditing={guard.keepEditing}
      />
      <OAuthClientCreatedDialog
        open={!!created}
        onOpenChange={(open) => {
          if (!open && created)
            router.push(`/settings/oauth-clients/${created.id}`);
        }}
        title="OAuth client created"
        credentials={created?.credentials ?? null}
      />
    </Form>
  );
}
