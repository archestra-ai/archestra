"use client";

import { useEffect, useRef, useState } from "react";
import { useForm, useWatch } from "react-hook-form";
import {
  useSetSettingsAction,
  useSetSettingsPageHeader,
} from "@/app/settings/layout";
import { AdvancedLabelsSection } from "@/components/advanced-labels-section";
import type { ProfileLabelsRef } from "@/components/agent-labels";
import {
  BudgetFields,
  UsersPayNotice,
} from "@/components/credential-billing/budget-fields";
import {
  type CreatedCredentials,
  OAuthClientCreatedDialog,
} from "@/components/oauth-client-created-dialog";
import {
  OAuthClientNameField,
  OAuthClientSignInField,
} from "@/components/oauth-client/basics-fields";
import {
  newOauthClientFormValues,
  OAuthClientAccessFields,
  type OAuthClientFormValues,
  OAuthClientScopePicker,
  oauthClientFormReady,
  resolveOauthClientFormBody,
  useOauthClientScopeChange,
} from "@/components/oauth-client/configuration-fields";
import { PageBackLink } from "@/components/page-back-link";
import {
  SettingsSection,
  SettingsSectionGroup,
} from "@/components/settings-section";
import { Button } from "@/components/ui/button";
import { Form } from "@/components/ui/form";
import { WizardFooter } from "@/components/wizard-footer";
import { useAgentOptionsByIds } from "@/lib/agent-options.query";
import { useLlmProviderApiKeys } from "@/lib/llm-provider-api-keys.query";
import { useRouter } from "@/lib/navigation";
import { useCreateOauthClient } from "@/lib/oauth-clients.query";

const LIST_HREF = "/settings/oauth-clients";

/**
 * Creating an OAuth client, on one page with the sections its edit page has:
 * what it is and how it signs in, what it may reach, and its budget. The
 * secret is shown once, on creation; the client's page then holds everything
 * else, including the federated credentials a client that signs in as itself
 * can use instead of it.
 */
export function OAuthClientCreatePage() {
  const router = useRouter();
  const setPageHeader = useSetSettingsPageHeader();
  const setActionButton = useSetSettingsAction();
  const { data: providerApiKeys = [] } = useLlmProviderApiKeys();
  const create = useCreateOauthClient();
  const [created, setCreated] = useState<{
    id: string;
    credentials: CreatedCredentials;
  } | null>(null);
  const labelsRef = useRef<ProfileLabelsRef>(null);
  const form = useForm<OAuthClientFormValues>({
    defaultValues: newOauthClientFormValues(),
  });
  const values = useWatch({
    control: form.control,
    compute: (current) => current,
  }) as OAuthClientFormValues;
  const selectedTargets = useAgentOptionsByIds({
    ids: (values.allowedGatewayIds ?? []).slice(0, 20),
  });
  const scopeChange = useOauthClientScopeChange(form);

  useEffect(() => {
    setPageHeader({
      title: "New OAuth client",
      documentTitle: "New OAuth client",
      description: "One client ID for every API it needs.",
      backLink: (
        <PageBackLink href={LIST_HREF}>Back to OAuth clients</PageBackLink>
      ),
      breadcrumb: [{ label: "New OAuth client" }],
    });
    return () => setPageHeader(null);
  }, [setPageHeader]);

  // The list page's Create button would otherwise stay in the header.
  useEffect(() => {
    setActionButton(null);
  }, [setActionButton]);

  const submit = form.handleSubmit(async () => {
    const labels = labelsRef.current?.saveUnsavedLabel() ?? values.labels;
    const client = await create
      .mutateAsync(await resolveOauthClientFormBody({ ...values, labels }))
      // Errors were toasted; stay on the form to fix them.
      .catch(() => null);
    if (!client) return;
    // The saved values are the baseline, so nothing asks before leaving.
    form.reset({ ...values, labels });
    setCreated({
      id: client.id,
      credentials: { ...client, oauthScope: client.scopes.join(" ") },
    });
  });

  const userMode = values.grantType === "authorization_code";
  const llm = values.scopes.includes("llm:proxy");
  return (
    <Form {...form}>
      <form onSubmit={submit} className="space-y-4">
        <SettingsSectionGroup>
          <SettingsSection
            title="General"
            description="Name the application and say whether it acts as itself or for signed-in users. How it signs in cannot change later."
          >
            <div className="space-y-5">
              <OAuthClientNameField form={form} />
              <OAuthClientSignInField form={form} />
              {/* Labels only organize the list, so they wait under Advanced,
                  as on the edit page. */}
              <AdvancedLabelsSection
                collapsible
                attributionSource={llm && !userMode ? "credential" : undefined}
                ref={labelsRef}
                labels={values.labels ?? []}
                onLabelsChange={(labels) =>
                  form.setValue("labels", labels, { shouldDirty: true })
                }
              />
            </div>
          </SettingsSection>
          <SettingsSection
            title="Access"
            description="The APIs the client's tokens reach, and what they reach in each."
          >
            <div className="space-y-5">
              <OAuthClientScopePicker
                value={values.scopes}
                onChange={scopeChange.change}
                disabled={scopeChange.isPending || form.formState.isSubmitting}
              />
              <OAuthClientAccessFields
                form={form}
                gateways={selectedTargets.data ?? []}
                remoteGateways
                providerApiKeys={providerApiKeys}
                providerAccessSurface="create"
              />
            </div>
          </SettingsSection>
          {llm && (
            <SettingsSection
              title="Budget"
              description="What the client's LLM spend is charged to, and a cap on it."
            >
              <div className="space-y-4">
                {userMode && <UsersPayNotice />}
                <BudgetFields
                  layout="plain"
                  subject="client"
                  idPrefix="oauth-client-budget"
                  showBillingTeam={!userMode}
                  billingTeamId={values.billingTeamId ?? null}
                  onBillingTeamIdChange={(value) =>
                    form.setValue("billingTeamId", value, {
                      shouldDirty: true,
                    })
                  }
                  spendCap={values.spendCap ?? null}
                  onSpendCapChange={(value) =>
                    form.setValue("spendCap", value, { shouldDirty: true })
                  }
                />
              </div>
            </SettingsSection>
          )}
        </SettingsSectionGroup>
        <WizardFooter>
          {/* Holds the left of the row, so the buttons sit at its right end
              as they do on the edit page. */}
          <div />
          <div className="flex items-center gap-2">
            <Button
              size="sm"
              type="button"
              variant="outline"
              onClick={() => router.push(LIST_HREF)}
            >
              Cancel
            </Button>
            <Button
              size="sm"
              type="submit"
              disabled={
                !oauthClientFormReady(values) ||
                scopeChange.isPending ||
                create.isPending
              }
            >
              <span>
                {create.isPending ? "Creating..." : "Create OAuth client"}
              </span>
            </Button>
          </div>
        </WizardFooter>
      </form>
      <OAuthClientCreatedDialog
        open={!!created}
        onOpenChange={(open) => {
          if (!open && created)
            router.push(`/settings/oauth-clients/${created.id}`);
        }}
        title="OAuth Client Created"
        credentials={created?.credentials ?? null}
      />
    </Form>
  );
}
