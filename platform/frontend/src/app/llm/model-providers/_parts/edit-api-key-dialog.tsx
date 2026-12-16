"use client";

import { SUBSCRIPTION_CREDENTIALS } from "@archestra/shared";
import { Info, Loader2 } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useForm } from "react-hook-form";
import type { ProfileLabel, ProfileLabelsRef } from "@/components/agent-labels";
import { CreatedByHeader } from "@/components/credential-billing/created-by-header";
import {
  deserializeAzureIdentity,
  deserializeExtraHeaders,
  deserializeVertexAiSettings,
  LLM_PROVIDER_API_KEY_PLACEHOLDER,
  LlmProviderApiKeyForm,
  type LlmProviderApiKeyFormValues,
  type LlmProviderApiKeyResponse,
  serializeAzureIdentity,
  serializeExtraHeaders,
  serializeVertexAiSettings,
} from "@/components/llm-provider-api-key-form";
import { ResourceAccessSection } from "@/components/resource-access-section";
import { StandardFormDialog } from "@/components/standard-dialog";
import { Button } from "@/components/ui/button";
import {
  InlineNotice,
  InlineNoticeBody,
  InlineNoticeText,
} from "@/components/ui/inline-notice";
import { DialogCancelButton } from "@/components/unsaved-changes-guard";
import { useFeature } from "@/lib/config/config.query";
import { useModelProviderCatalog } from "@/lib/integration-overrides";
import { useUpdateLlmProviderApiKey } from "@/lib/llm-provider-api-keys.query";
import {
  isEditApiKeyFormValid,
  subscriptionSignInRequired,
} from "../edit-key-form.utils";
import { subscriptionKindOfCredential } from "./subscription-offers";

/**
 * Edits a provider key: its name, its value or sign-in, its labels and who can
 * reach it. A personal subscription (ChatGPT, GitHub Copilot, SuperGrok,
 * Microsoft 365 Copilot) opens as "Manage <subscription>" in the sign-in flow
 * its Connect uses: its name, a fresh sign-in and who can use it, with no API
 * key tab or provider picker. Its Manage opens it wherever its card is shown.
 * An organization's GitHub Copilot plan is managed in the wizard that
 * connected it instead.
 */
export function EditApiKeyDialog({
  apiKey,
  existingKeys,
  onClose,
}: {
  /** The key being edited; null while the dialog is closed. */
  apiKey: LlmProviderApiKeyResponse | null;
  /** The keys it is told apart from. */
  existingKeys?: LlmProviderApiKeyResponse[];
  onClose: () => void;
}) {
  const updateMutation = useUpdateLlmProviderApiKey();
  const providerCatalog = useModelProviderCatalog();
  const geminiVertexAiEnabled = useFeature("geminiVertexAiEnabled");
  // A personal subscription is managed like it was connected: signed in to,
  // not typed in, and never turned into an API key from here.
  const subscriptionKind = apiKey ? subscriptionKindOfCredential(apiKey) : null;
  const subscriptionName = subscriptionKind
    ? providerCatalog.personalSubscriptionLabel(
        SUBSCRIPTION_CREDENTIALS[subscriptionKind].provider,
      )
    : null;

  // Forms
  const editForm = useForm<LlmProviderApiKeyFormValues>({
    defaultValues: DEFAULT_FORM_VALUES,
  });
  const [editLabels, setEditLabels] = useState<ProfileLabel[]>([]);
  // The permissions section keeps its edits in its own form. This dialog's
  // Test & Save is the only Save on screen, so it commits them too.
  const permissionsSave = useRef<(() => Promise<void>) | null>(null);
  const registerPermissionsSave = useCallback(
    (save: (() => Promise<void>) | null) => {
      permissionsSave.current = save;
    },
    [],
  );
  const [permissionsDirty, setPermissionsDirty] = useState(false);
  const editLabelsRef = useRef<ProfileLabelsRef>(null);

  // Reset edit form with selected key values when dialog opens
  useEffect(() => {
    if (apiKey) {
      editForm.reset({
        name: apiKey.name,
        provider: apiKey.provider,
        apiKey: apiKey.secretId ? LLM_PROVIDER_API_KEY_PLACEHOLDER : "",
        baseUrl: apiKey.baseUrl ?? null,
        inferenceBaseUrl: apiKey.inferenceBaseUrl ?? null,
        extraHeaders: deserializeExtraHeaders(apiKey.extraHeaders),
        azureIdentity: deserializeAzureIdentity(apiKey.azureIdentity),
        vertexAiSettings: deserializeVertexAiSettings(apiKey.vertexAiSettings),
        shared: apiKey.userId === null,

        isPrimary: apiKey.isPrimary ?? false,
        bedrockAuthMethod: "api-key",
        awsAccessKeyId: null,
        awsSecretAccessKey: null,
        awsSessionToken: null,
        // Open on the auth-mode tab that matches the stored credential:
        // subscription keys land on the subscription tab, plain keys on API Key.
        authMethod: apiKey.subscriptionKind ? "subscription" : "api-key",
      });
      setEditLabels(apiKey.labels ?? []);
    }
  }, [apiKey, editForm]);

  const handleEdit = editForm.handleSubmit(async (values) => {
    if (!apiKey) return;
    const finalLabels = editLabelsRef.current?.saveUnsavedLabel() ?? editLabels;
    // Defense in depth behind the disabled Save button: a subscription tab on a
    // key that doesn't hold that subscription must not submit without a
    // completed sign-in — the update would privatize a shared key while
    // keeping its old shared secret.
    if (subscriptionSignInRequired(values, apiKey)) return;

    // A system key's credentials come from environment variables, so only who
    // can reach it is edited here.
    if (apiKey.isSystem) {
      try {
        await permissionsSave.current?.();
        onClose();
      } catch {
        // Error already handled by the permissions section's mutation
      }
      return;
    }

    const apiKeyChanged =
      values.apiKey !== LLM_PROVIDER_API_KEY_PLACEHOLDER &&
      values.apiKey !== "";

    const isBedrockSigV4 =
      values.provider === "bedrock" && values.bedrockAuthMethod === "sigv4";
    const sigV4Provided = Boolean(
      isBedrockSigV4 && values.awsAccessKeyId && values.awsSecretAccessKey,
    );

    try {
      await permissionsSave.current?.();
      await updateMutation.mutateAsync({
        id: apiKey.id,
        data: {
          name: values.name.trim() || undefined,
          apiKey:
            !isBedrockSigV4 && apiKeyChanged
              ? (values.apiKey ?? undefined)
              : undefined,
          baseUrl: values.baseUrl || null,
          inferenceBaseUrl: values.inferenceBaseUrl || null,
          extraHeaders: serializeExtraHeaders(values.extraHeaders),
          // Sent for Azure only, so other providers' updates stay unchanged.
          azureIdentity:
            values.provider === "azure"
              ? serializeAzureIdentity({
                  ...values,
                  apiKey: apiKey.secretId || apiKeyChanged ? "set" : null,
                })
              : undefined,
          // Sent for a keyless Gemini connection on Vertex AI only.
          vertexAiSettings:
            values.provider === "gemini" && geminiVertexAiEnabled
              ? serializeVertexAiSettings({
                  ...values,
                  apiKey: apiKey.secretId || apiKeyChanged ? "set" : null,
                })
              : undefined,
          // The update route no longer accepts the retired `scope`/`teamId`
          // fields; sharing is edited in the key's permissions section.
          isPrimary: values.isPrimary,

          awsAccessKeyId: sigV4Provided
            ? (values.awsAccessKeyId ?? undefined)
            : undefined,
          awsSecretAccessKey: sigV4Provided
            ? (values.awsSecretAccessKey ?? undefined)
            : undefined,
          awsSessionToken: sigV4Provided
            ? (values.awsSessionToken ?? undefined)
            : undefined,
          labels: finalLabels,
        },
      });

      onClose();
    } catch {
      // Error already handled by mutation's handleApiError
    }
  });

  // Validation for edit form
  const editFormValues = editForm.watch();
  const isEditValid =
    apiKey?.isSystem === true ||
    isEditApiKeyFormValid(editFormValues, apiKey ?? undefined);

  const accessSection = apiKey && (
    <ResourceAccessSection
      resource="llmProviderApiKey"
      id={apiKey.id}
      labels={apiKey.labels}
      registerSave={registerPermissionsSave}
      onDirtyChange={setPermissionsDirty}
    />
  );

  return (
    <StandardFormDialog
      open={!!apiKey && !apiKey.isGithubAppKey}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={subscriptionName ? `Manage ${subscriptionName}` : "Edit API Key"}
      description={
        subscriptionName
          ? "Rename it, sign in again, or choose who can use it"
          : apiKey?.isSystem
            ? "Update who can reach this key"
            : "Update the name, the API key value, or who can reach it"
      }
      onSubmit={handleEdit}
      headerExtra={
        apiKey?.createdBy ? (
          <CreatedByHeader
            createdBy={apiKey.createdBy}
            createdAt={apiKey.createdAt}
          />
        ) : undefined
      }
      footer={
        <>
          <DialogCancelButton>Cancel</DialogCancelButton>
          <Button
            type="submit"
            disabled={!isEditValid || updateMutation.isPending}
          >
            {updateMutation.isPending && (
              <Loader2 className="h-4 w-4 mr-2 animate-spin" />
            )}
            <span>
              {apiKey?.isSystem || subscriptionName ? "Save" : "Test & Save"}
            </span>
          </Button>
        </>
      }
      isDirty={
        editForm.formState.isDirty ||
        permissionsDirty ||
        JSON.stringify(editLabels) !== JSON.stringify(apiKey?.labels ?? [])
      }
    >
      {apiKey && !apiKey.isGithubAppKey && (
        <div className="space-y-4">
          {apiKey.isSystem ? (
            <>
              <InlineNotice variant="neutral">
                <Info />
                <InlineNoticeBody>
                  <span className="font-medium">
                    Configured through environment variables
                  </span>
                  <InlineNoticeText>
                    Change this key's credentials in the deployment's
                    environment. Here you choose who can reach it.
                  </InlineNoticeText>
                </InlineNoticeBody>
              </InlineNotice>
              {accessSection}
            </>
          ) : (
            <LlmProviderApiKeyForm
              mode="full"
              showConsoleLink={false}
              existingKey={apiKey}
              existingKeys={existingKeys}
              form={editForm}
              isPending={updateMutation.isPending}
              geminiVertexAiEnabled={geminiVertexAiEnabled === true}
              progressive
              hidePermissions
              // Above Advanced, so the disclosure closes the dialog's content.
              beforeAdvanced={accessSection}
              labels={editLabels}
              onLabelsChange={setEditLabels}
              labelsRef={editLabelsRef}
              // Its own provider only, so no picker shows.
              {...(subscriptionName
                ? {
                    credentialMode: "subscription" as const,
                    allowedProviders: [apiKey.provider],
                  }
                : {})}
            />
          )}
        </div>
      )}
    </StandardFormDialog>
  );
}

const DEFAULT_FORM_VALUES: LlmProviderApiKeyFormValues = {
  name: "",
  provider: "anthropic",
  apiKey: null,
  baseUrl: null,
  inferenceBaseUrl: null,
  extraHeaders: [],
  shared: false,

  isPrimary: false,
  bedrockAuthMethod: "api-key",
  awsAccessKeyId: null,
  awsSecretAccessKey: null,
  awsSessionToken: null,
  authMethod: "api-key",
};
