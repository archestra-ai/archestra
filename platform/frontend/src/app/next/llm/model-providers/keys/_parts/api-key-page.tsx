"use client";

import {
  formatSecretStorageType,
  SUBSCRIPTION_CREDENTIALS,
} from "@archestra/shared";
import {
  Database,
  Lock,
  MoreHorizontal,
  Pencil,
  Trash2,
  Unplug,
  UserRound,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useForm, useWatch } from "react-hook-form";
import { subscriptionKindOfCredential } from "@/app/llm/model-providers/_parts/subscription-offers";
import {
  isEditApiKeyFormValid,
  subscriptionSignInRequired,
} from "@/app/llm/model-providers/edit-key-form.utils";
import {
  type ProfileLabel,
  ProfileLabels,
  type ProfileLabelsRef,
} from "@/components/agent-labels";
import { creatorLabel } from "@/components/created-by-cell";
import Image from "@/components/image";
import { Button } from "@/components/kit/button";
import { Card } from "@/components/kit/card";
import { Chip } from "@/components/kit/chip";
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuSeparator,
  MenuTrigger,
} from "@/components/kit/menu";
import { Notice } from "@/components/kit/notice";
import {
  PAGE_COLUMN_CLASS,
  PageBar,
  PageTitle,
  TitleInput,
} from "@/components/kit/page-header";
import { RecordStepper } from "@/components/kit/record-stepper";
import { SaveBar } from "@/components/kit/save-bar";
import { Section, SectionStack } from "@/components/kit/section";
import { UnsavedPageGuard } from "@/components/kit/unsaved-page-guard";
import Link from "@/components/link";
import {
  LlmProviderApiKeyForm,
  type LlmProviderApiKeyFormValues,
  type LlmProviderApiKeyResponse,
  PROVIDER_CONFIG,
} from "@/components/llm-provider-api-key-form";
import { ResourceAccessSection } from "@/components/resource-access-section";
import { useScopedCapabilities, useSession } from "@/lib/auth/auth.query";
import { holdsItemGrant } from "@/lib/auth/auth.utils";
import { useFeature } from "@/lib/config/config.query";
import { getFrontendDocsUrl } from "@/lib/docs/docs";
import { iacManagedLockReason } from "@/lib/hooks/use-iac-managed-lock";
import { useModelProviderCatalog } from "@/lib/integration-overrides";
import {
  useLlmProviderApiKeys,
  useUpdateLlmProviderApiKey,
} from "@/lib/llm-provider-api-keys.query";
import { useRouter } from "@/lib/navigation";
import { useOrganization } from "@/lib/organization.query";
import { cn } from "@/lib/utils/tailwind";
import {
  isOwnSubscriptionCredential,
  knowledgeBaseUsage,
  removeBlockedReason,
} from "../../_parts/key-rules";
import { buildKeyUpdate, savedFormValues } from "../../_parts/key-update";
import { useKeyNeighbours } from "../../_parts/list-order";
import { RemoveKeyDialog } from "../../_parts/remove-key-dialog";

const LIST_PATH = "/next/llm/model-providers";

/**
 * One page for a provider key: its name in the title, its credential and
 * connection, who can use it and its labels, each edited in place. One bar
 * at the bottom saves every change; Save tests the credential first. A key
 * set by environment variables only has who can use it. A personal
 * subscription keeps its own sign-in in place of an API key.
 */
export function ApiKeyPage({ apiKey }: { apiKey: LlmProviderApiKeyResponse }) {
  const router = useRouter();
  const neighbours = useKeyNeighbours(apiKey.id);
  const nameInput = useRef<HTMLInputElement>(null);
  // Rename moves focus to the name once the menu has closed.
  const renameRequested = useRef(false);
  const providerCatalog = useModelProviderCatalog();
  const geminiVertexAiEnabled = useFeature("geminiVertexAiEnabled") === true;
  const { data: existingKeys } = useLlmProviderApiKeys();
  const { data: organization } = useOrganization();
  const { data: scopedGrants } = useScopedCapabilities();
  const currentUserId = useSession()?.data?.user?.id;
  const docsUrl = getFrontendDocsUrl("llm-proxy/providers");

  const subscriptionKind = subscriptionKindOfCredential(apiKey);
  const subscriptionName = subscriptionKind
    ? providerCatalog.personalSubscriptionLabel(
        SUBSCRIPTION_CREDENTIALS[subscriptionKind].provider,
      )
    : null;
  const isSystem = apiKey.isSystem === true;
  const lockedReason =
    iacManagedLockReason(apiKey.labels, organization?.iacManagedLabel) ?? null;
  const canUpdate = holdsItemGrant({
    grants: scopedGrants,
    resource: "llmProviderApiKey",
    action: "update",
    id: apiKey.id,
  });
  const canDelete =
    isOwnSubscriptionCredential(apiKey, currentUserId) ||
    holdsItemGrant({
      grants: scopedGrants,
      resource: "llmProviderApiKey",
      action: "delete",
      id: apiKey.id,
    });
  const editable = canUpdate && !lockedReason;

  // ===== The draft =====
  const saved = useMemo(() => savedFormValues(apiKey), [apiKey]);
  const savedLabels = useMemo(() => apiKey.labels ?? [], [apiKey]);
  const form = useForm<LlmProviderApiKeyFormValues>({ defaultValues: saved });
  const values = useWatch({ control: form.control }) as
    | LlmProviderApiKeyFormValues
    | undefined;
  const name = values?.name ?? saved.name;
  const [labels, setLabels] = useState<ProfileLabel[]>(savedLabels);
  const [permissionsDirty, setPermissionsDirty] = useState(false);
  // Bumped by Discard and Save, so the parts that keep their own edits
  // (access, labels) start over from what is saved.
  const [revision, setRevision] = useState(0);
  const [tried, setTried] = useState(false);
  const labelsRef = useRef<ProfileLabelsRef>(null);
  const permissionsSave = useRef<(() => Promise<void>) | null>(null);
  const registerPermissionsSave = useCallback(
    (save: (() => Promise<void>) | null) => {
      permissionsSave.current = save;
    },
    [],
  );

  const reset = useCallback(() => {
    form.reset(saved);
    setLabels(savedLabels);
    setPermissionsDirty(false);
    setTried(false);
    setRevision((r) => r + 1);
  }, [form, saved, savedLabels]);

  // The key comes back from the server after Save: start over from it.
  const reseedAfterSave = useRef(false);
  useEffect(() => {
    if (!reseedAfterSave.current) return;
    reseedAfterSave.current = false;
    reset();
  }, [reset]);

  // ===== What changed =====
  const { dirtyFields } = form.formState;
  const credentialDirty = Object.keys(dirtyFields).some(
    (field) => field !== "name",
  );
  const changes = [
    !isSystem && name.trim() !== apiKey.name && "Name",
    !isSystem && credentialDirty && "Credential",
    permissionsDirty && "Who can use it",
    !isSystem &&
      JSON.stringify(labels.map(({ key, value }) => [key, value])) !==
        JSON.stringify(savedLabels.map(({ key, value }) => [key, value])) &&
      "Labels",
  ].filter((change): change is string => typeof change === "string");

  const nameProblem = !isSystem && !name.trim() ? "Enter a name." : null;
  const signInProblem =
    !isSystem && values && subscriptionSignInRequired(values, apiKey)
      ? "Sign in before saving."
      : null;
  const credentialProblem =
    !isSystem && values && !isEditApiKeyFormValid(values, apiKey)
      ? "Enter the AWS access key ID and secret access key."
      : null;
  const problem =
    (!canUpdate ? "You don't have permission to change this key." : null) ??
    nameProblem ??
    signInProblem ??
    credentialProblem;

  // ===== Save =====
  const updateMutation = useUpdateLlmProviderApiKey();
  const [saving, setSaving] = useState(false);
  const handleSave = async () => {
    setTried(true);
    if (problem || saving) return;
    setSaving(true);
    try {
      // A system key's credentials come from environment variables, so
      // only who can reach it is saved.
      await permissionsSave.current?.();
      if (!isSystem) {
        const finalLabels = labelsRef.current?.saveUnsavedLabel() ?? labels;
        await updateMutation.mutateAsync({
          id: apiKey.id,
          data: buildKeyUpdate({
            values: form.getValues(),
            apiKey,
            labels: finalLabels,
            geminiVertexAiEnabled,
          }),
        });
      }
      reseedAfterSave.current = true;
    } catch {
      // The mutation and the access section show their own errors.
    } finally {
      setSaving(false);
    }
  };

  // ===== Remove =====
  const [removing, setRemoving] = useState(false);
  const removeReason =
    removeBlockedReason({
      apiKey,
      lockedReason,
      usage: knowledgeBaseUsage(organization, apiKey.id),
      verb: subscriptionKind ? "disconnecting" : "deleting",
    }) ?? (canDelete ? null : "You don't have permission to delete this key");

  // ===== Render =====
  const logo = PROVIDER_CONFIG[apiKey.provider]?.icon;
  const storage = formatSecretStorageType(apiKey.secretStorageType);
  return (
    <>
      <PageBar
        back={{ label: "Model Providers", href: LIST_PATH }}
        actions={
          <>
            {neighbours && <RecordStepper {...neighbours} />}
            <Menu>
              <MenuTrigger asChild>
                <Button
                  variant="ghost"
                  icon
                  type="button"
                  aria-label="More actions"
                >
                  <MoreHorizontal />
                </Button>
              </MenuTrigger>
              <MenuContent
                align="end"
                onCloseAutoFocus={(event) => {
                  if (!renameRequested.current) return;
                  renameRequested.current = false;
                  event.preventDefault();
                  nameInput.current?.focus();
                  nameInput.current?.select();
                }}
              >
                {!isSystem && (
                  <MenuItem
                    icon={<Pencil />}
                    reason={
                      editable
                        ? undefined
                        : (lockedReason ??
                          "You don't have permission to change this key")
                    }
                    onSelect={() => {
                      renameRequested.current = true;
                    }}
                  >
                    Rename
                  </MenuItem>
                )}
                <MenuItem asChild>
                  <Link href={`/llm/model-providers?edit=${apiKey.id}`}>
                    Open the current page
                  </Link>
                </MenuItem>
                <MenuSeparator />
                <MenuItem
                  destructive
                  icon={subscriptionKind ? <Unplug /> : <Trash2 />}
                  reason={removeReason ?? undefined}
                  onSelect={() => setRemoving(true)}
                >
                  {subscriptionKind ? "Disconnect" : "Delete"}
                </MenuItem>
              </MenuContent>
            </Menu>
          </>
        }
      />
      <div className={cn(PAGE_COLUMN_CLASS, "pt-8")}>
        <UnsavedPageGuard changes={changes} onSave={() => void handleSave()} />
        <PageTitle
          title={
            isSystem || !editable ? (
              apiKey.name
            ) : (
              <TitleInput
                ref={nameInput}
                value={name}
                onChange={(next) =>
                  form.setValue("name", next, { shouldDirty: true })
                }
                placeholder="Name"
                invalid={tried && !!nameProblem}
              />
            )
          }
          error={tried ? nameProblem : null}
          chips={
            <>
              <Chip
                icon={
                  logo ? (
                    <Image
                      src={logo}
                      alt=""
                      width={14}
                      height={14}
                      className="rounded-sm dark:invert"
                    />
                  ) : undefined
                }
              >
                {subscriptionName ?? providerCatalog.label(apiKey.provider)}
              </Chip>
              {subscriptionName && <Chip>Personal subscription</Chip>}
              {apiKey.isPrimary && <Chip>Primary</Chip>}
              {apiKey.requiresReauthentication && (
                <Chip tone="warning" dot>
                  Reconnect required
                </Chip>
              )}
              {providerCatalog.isKeyHidden(apiKey) && <Chip>Turned off</Chip>}
              {apiKey.createdBy && (
                <Chip icon={<UserRound aria-hidden />}>
                  Created by {creatorLabel(apiKey.createdBy)}
                </Chip>
              )}
              {isSystem ? (
                <Chip icon={<Database aria-hidden />}>
                  Set by environment variables
                </Chip>
              ) : (
                storage !== "None" && (
                  <Chip icon={<Database aria-hidden />}>
                    Stored in {storage === "Vault" ? "Vault" : "the database"}
                  </Chip>
                )
              )}
              {lockedReason && (
                <Chip icon={<Lock aria-hidden />} title={lockedReason}>
                  Managed by IaC
                </Chip>
              )}
            </>
          }
        />

        <div className="pt-12">
          <SectionStack>
            {isSystem ? (
              <Notice
                tone="info"
                title="Configured through environment variables"
              >
                Change this key's credentials in the deployment's environment.
                {docsUrl && (
                  <>
                    {" "}
                    <a
                      href={`${docsUrl}#using-vertex-ai`}
                      target="_blank"
                      rel="noreferrer"
                      className="text-link underline-offset-4 hover:underline"
                    >
                      Read how
                    </a>
                  </>
                )}
              </Notice>
            ) : (
              <Section title="Credential">
                <Card>
                  {/* The shared key form, in the app's look until it has a
                      kit variant. A key that can't be changed here shows
                      its fields read-only. */}
                  <fieldset
                    key={`credential-${revision}`}
                    disabled={!editable}
                    className="min-w-0"
                  >
                    <LlmProviderApiKeyForm
                      mode="compact"
                      showConsoleLink={false}
                      existingKey={apiKey}
                      existingKeys={existingKeys}
                      form={form}
                      isPending={saving}
                      geminiVertexAiEnabled={geminiVertexAiEnabled}
                      progressive
                      hidePermissions
                      // Its own provider only, so no picker shows.
                      {...(subscriptionName
                        ? {
                            credentialMode: "subscription" as const,
                            allowedProviders: [apiKey.provider],
                          }
                        : {})}
                    />
                  </fieldset>
                </Card>
              </Section>
            )}

            {/* Draws its own kit Section. */}
            <div>
              <ResourceAccessSection
                key={`access-${revision}`}
                resource="llmProviderApiKey"
                id={apiKey.id}
                labels={apiKey.labels}
                registerSave={registerPermissionsSave}
                onDirtyChange={setPermissionsDirty}
                variant="kit"
              />
            </div>

            {!isSystem && (
              <Section title="Labels">
                <Card>
                  <fieldset disabled={!editable} className="min-w-0">
                    <ProfileLabels
                      key={`labels-${revision}`}
                      ref={labelsRef}
                      showLabel={false}
                      showDescription={false}
                      labels={labels}
                      onLabelsChange={setLabels}
                    />
                  </fieldset>
                </Card>
              </Section>
            )}
          </SectionStack>
        </div>

        <SaveBar
          changes={changes}
          problem={tried || changes.length > 0 ? problem : null}
          saving={saving}
          onDiscard={reset}
          onSave={() => void handleSave()}
        />
      </div>

      <RemoveKeyDialog
        apiKey={removing ? apiKey : null}
        onOpenChange={setRemoving}
        onRemoved={() => router.push(LIST_PATH)}
      />
    </>
  );
}
