"use client";

import type { archestraApiTypes } from "@archestra/shared";
import type { OAuthClientScope } from "@archestra/shared/oauth";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  MoreHorizontal,
  Pencil,
  Plus,
  RotateCw,
  Server,
  Trash2,
  Users,
} from "lucide-react";
import { useRef, useState } from "react";
import { AgentIconPicker } from "@/components/agent-icon-picker";
import {
  ProfileLabels,
  type ProfileLabelsRef,
} from "@/components/agent-labels";
import { AgentSelector } from "@/components/agent-selector";
import { useCanSetAutoRouters } from "@/components/credential-billing/auto-routers-field";
import {
  BudgetFields,
  formatSpendCap,
  formatWholeDollars,
  type SpendCapValue,
} from "@/components/credential-billing/budget-fields";
import { useCanSetModelPools } from "@/components/credential-billing/model-pools-field";
import { primaryKeyMappings } from "@/components/credential-billing/provider-key-data";
import { VirtualKeyAccessField } from "@/components/credential-billing/virtual-key-access-field";
// SPDX-SnippetBegin
// SPDX-SnippetCopyrightText: 2026 Archestra Inc.
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import { FederatedCredentialsTab } from "@/components/federated-credentials-section";
// SPDX-SnippetEnd
import type { InitialPermissionGrant } from "@/components/initial-resource-permissions";
import { Button } from "@/components/kit/button";
import { Card, EditCard } from "@/components/kit/card";
import { Chip } from "@/components/kit/chip";
import { ChoiceCards } from "@/components/kit/choice-card";
import { CopyButton } from "@/components/kit/copy-button";
import { ConfirmDialog } from "@/components/kit/dialog";
import { Field, Textarea } from "@/components/kit/field";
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
import { CardRow, RowCard } from "@/components/kit/row-card";
import { SaveBar } from "@/components/kit/save-bar";
import { Section, SectionStack } from "@/components/kit/section";
import { Select } from "@/components/kit/select";
import { UnsavedPageGuard } from "@/components/kit/unsaved-page-guard";
import type { LlmProviderApiKeyResponse } from "@/components/llm-provider-api-key-form";
import {
  newOauthClientFormValues,
  type OAuthClientFormValues,
  oauthCapabilities,
  oauthClientFormValuesFrom,
  oauthClientUpdateBody,
  resolveOauthClientFormBody,
} from "@/components/oauth-client/configuration-fields";
import { ResourceAccessSection } from "@/components/resource-access-section";
import { hasUnsavedChanges } from "@/components/unsaved-changes-guard-utils";
import { useAgentOptionsByIds } from "@/lib/agent-options.query";
import {
  useHasPermissions,
  useScopedCapabilities,
} from "@/lib/auth/auth.query";
import { useEnterpriseFeature } from "@/lib/config/config.query";
import { useIacManagedLockReason } from "@/lib/hooks/use-iac-managed-lock";
import { useLlmProviderApiKeys } from "@/lib/llm-provider-api-keys.query";
import { useRouter, useSearchParams } from "@/lib/navigation";
import {
  useCreateOauthClient,
  useDeleteOauthClient,
  useRotateOauthClientSecret,
  useUpdateOauthClient,
} from "@/lib/oauth-clients.query";
import { useServiceAccounts } from "@/lib/service-account.query";
import { useTeam } from "@/lib/teams/team.query";
import { formatRelativeTimeFromNow } from "@/lib/utils/date-time";
import { formatCurrency } from "@/lib/utils/format-currency";
import { cn } from "@/lib/utils/tailwind";
import { OAUTH_CLIENTS_HREF, oauthClientHref } from "./links";
import { oauthEndpoint, SecretDialog, type ShownSecret } from "./secret-dialog";

type Client = archestraApiTypes.GetOauthClientResponses["200"];
type Tab = "overview" | "federated-credentials";

/**
 * One page for an OAuth client, the same while it is created and once it
 * exists. Every section is edited in place, and one bar at the bottom saves
 * them together. How it signs in is chosen once, on the New page. A saved
 * client also has its credentials, and, when it signs in as itself, the
 * federated credentials a workload can use instead of the secret.
 */
export function OAuthClientPage({
  client,
}: {
  /** The saved client; omitted on the New page. */
  client?: Client;
}) {
  const isNew = !client;
  const router = useRouter();
  const queryClient = useQueryClient();
  const searchParams = useSearchParams();
  const forUsersSaved = client?.grantType === "authorization_code";
  const tab: Tab =
    client &&
    !forUsersSaved &&
    searchParams.get("tab") === "federated-credentials"
      ? "federated-credentials"
      : "overview";
  const { data: canUpdate } = useHasPermissions(
    { oauthClient: ["update"] },
    client?.id,
  );
  const { data: canDelete } = useHasPermissions(
    { oauthClient: ["delete"] },
    client?.id,
  );
  const { data: canManageLimits } = useHasPermissions({
    llmLimit: ["update", "delete"],
  });
  // A client managed as code changes only through that code.
  const lockedReason = useIacManagedLockReason(client?.labels);
  const editable = isNew || (canUpdate === true && !lockedReason);
  const refusal =
    lockedReason ??
    (canUpdate === false ? "Your role can't change this OAuth client" : null);
  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  const federationAvailable = useEnterpriseFeature("core");
  // SPDX-SnippetEnd

  const { data: providerApiKeys = [] } = useLlmProviderApiKeys();
  const { data: capabilities } = useScopedCapabilities();
  const canIncludeFutureProviders =
    capabilities?.some(
      (grant) =>
        grant.resource === "llmProviderApiKey" &&
        grant.action === "use" &&
        grant.scope === "*",
    ) ?? false;
  const canSetModelPools = useCanSetModelPools();
  const canSetAutoRouters = useCanSetAutoRouters();

  // ===== The draft: only what was changed, over what is saved =====
  const saved = client
    ? oauthClientFormValuesFrom(client)
    : newOauthClientFormValues();
  const [edits, setEdits] = useState<Partial<OAuthClientFormValues>>({});
  const draft: OAuthClientFormValues = { ...saved, ...edits };
  const patch = (next: Partial<OAuthClientFormValues>) => {
    if (editable) setEdits((current) => ({ ...current, ...next }));
  };
  const [grants, setGrants] = useState<InitialPermissionGrant[]>([]);
  const [permissionsDirty, setPermissionsDirty] = useState(false);
  const permissionsSave = useRef<(() => Promise<void>) | null>(null);
  const labelsRef = useRef<ProfileLabelsRef>(null);
  const [opened, setOpened] = useState<Set<OptionalSection>>(() => new Set());
  const open = (section: OptionalSection) =>
    setOpened((current) => new Set(current).add(section));
  const close = (section: OptionalSection) =>
    setOpened((current) => {
      const next = new Set(current);
      next.delete(section);
      return next;
    });
  // Bumped by Discard and Save, so the parts that keep their own edits
  // (access, labels, budget) start over from what is saved.
  const [revision, setRevision] = useState(0);
  const [tried, setTried] = useState(false);
  const nameInput = useRef<HTMLInputElement>(null);
  const renameRequested = useRef(false);

  const forUsers = draft.grantType === "authorization_code";
  const reachesTargets = draft.scopes.some(
    (scope) => scope === "mcp" || scope === "a2a",
  );
  const llm = draft.scopes.includes("llm:proxy");
  const poolIds = draft.modelPoolIds ?? [];
  const routerIds = draft.autoRouterIds ?? [];
  const mappings = draft.providerApiKeys ?? [];
  const includeFuture = draft.includeFutureProviders ?? false;

  // The scopes take effect at once; the gateways an A2A-only client can no
  // longer reach are dropped once the server says which those are.
  const scopeChange = useMutation({
    mutationFn: (scopes: OAuthClientScope[]) =>
      resolveOauthClientFormBody({ ...draft, scopes }),
    onSuccess: (body) =>
      patch({ allowedGatewayIds: body.allowedGatewayIds ?? [] }),
  });
  const changeScopes = (scopes: OAuthClientScope[]) => {
    const addsLlm = scopes.includes("llm:proxy") && !llm;
    // A new client that starts using the LLM Proxy starts with every model,
    // as a new virtual key does; someone who can't grant that starts with
    // each provider's primary key.
    const seed =
      isNew &&
      addsLlm &&
      !includeFuture &&
      mappings.length === 0 &&
      poolIds.length === 0 &&
      routerIds.length === 0
        ? canIncludeFutureProviders
          ? { includeFutureProviders: true }
          : {
              providerApiKeys: primaryKeyMappings(
                providerApiKeys as LlmProviderApiKeyResponse[],
              ),
            }
        : {};
    patch({ scopes, ...seed });
    scopeChange.mutate(scopes);
  };

  const differs = (field: keyof OAuthClientFormValues) =>
    fieldChanged({ field, saved, draft });
  const changes = isNew
    ? []
    : [
        ...(differs("name") || differs("icon") ? ["Name"] : []),
        ...(differs("scopes") ? ["APIs"] : []),
        ...(differs("redirectUrisText") ? ["Redirect URIs"] : []),
        ...(differs("allowedGatewayIds") ? ["Gateways and agents"] : []),
        ...(differs("includeFutureProviders") ||
        differs("providerApiKeys") ||
        differs("modelPoolIds") ||
        differs("autoRouterIds")
          ? ["Models"]
          : []),
        ...(differs("serviceAccountId") ? ["Service account"] : []),
        ...(differs("billingTeamId") || differs("spendCap") ? ["Budget"] : []),
        ...(differs("labels") ? ["Labels"] : []),
        ...(permissionsDirty ? ["Permissions"] : []),
      ];

  const nameProblem = draft.name.trim() ? null : "Enter a name.";
  const apisProblem =
    draft.scopes.length > 0 ? null : "Choose at least one API.";
  const redirectProblem =
    forUsers && !draft.redirectUrisText.trim()
      ? "Enter at least one redirect URI."
      : null;
  const targetsProblem =
    !forUsers && reachesTargets && (draft.allowedGatewayIds ?? []).length === 0
      ? "Choose at least one gateway or agent."
      : null;
  const modelsProblem =
    !forUsers &&
    llm &&
    !includeFuture &&
    mappings.length === 0 &&
    poolIds.length === 0 &&
    routerIds.length === 0
      ? "Choose at least one provider key, model pool or auto router."
      : null;
  const problem =
    nameProblem ??
    apisProblem ??
    redirectProblem ??
    targetsProblem ??
    modelsProblem;
  // On a failed Save or Create, show the first problem where it is.
  const showFirstProblem = () =>
    requestAnimationFrame(() =>
      document
        .querySelector("[data-field-error]")
        ?.scrollIntoView({ block: "center", behavior: "smooth" }),
    );

  const create = useCreateOauthClient();
  const update = useUpdateOauthClient();
  const remove = useDeleteOauthClient();
  const rotate = useRotateOauthClientSecret();
  const [saving, setSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmRotate, setConfirmRotate] = useState(false);
  // A secret just made: on Create it comes through the cache, so it is not
  // in the URL and a later visit doesn't show it again.
  const [shown, setShown] = useState<{
    title: string;
    secret: ShownSecret;
  } | null>(() => {
    if (!client) return null;
    const secret = queryClient.getQueryData<ShownSecret>(
      createdSecretKey(client.id),
    );
    if (!secret) return null;
    queryClient.removeQueries({
      queryKey: createdSecretKey(client.id),
      exact: true,
    });
    return { title: "OAuth client created", secret };
  });

  const handleCreate = async () => {
    setTried(true);
    if (problem) return showFirstProblem();
    if (create.isPending) return;
    const labels = labelsRef.current?.saveUnsavedLabel() ?? draft.labels;
    const body = await resolveOauthClientFormBody({
      ...draft,
      labels,
      initialGrants: grants.map(({ subject, actions }) => ({
        subject,
        actions,
      })),
    }).catch(() => null);
    if (!body) return;
    const created = await create.mutateAsync(body).catch(() => null);
    if (!created) return;
    queryClient.setQueryData<ShownSecret>(createdSecretKey(created.id), {
      clientId: created.clientId,
      clientSecret: created.clientSecret,
      grantType: draft.grantType ?? "client_credentials",
      scopes: created.scopes,
    });
    router.replace(oauthClientHref(created.id));
  };

  const handleSave = async () => {
    setTried(true);
    if (!client || saving || changes.length === 0) return;
    if (problem) return showFirstProblem();
    setSaving(true);
    try {
      if (changes.some((change) => change !== "Permissions")) {
        const labels = labelsRef.current?.saveUnsavedLabel() ?? draft.labels;
        const values = { ...draft, labels };
        // Fields that need a permission of their own (the service account,
        // billing, pools and routers) go only when changed.
        const dirtyFields = Object.fromEntries(
          (Object.keys(values) as (keyof OAuthClientFormValues)[]).map(
            (field) => [field, fieldChanged({ field, saved, draft: values })],
          ),
        );
        const body = await oauthClientUpdateBody({ values, dirtyFields });
        const updated = await update
          .mutateAsync({ id: client.id, body })
          .catch(() => null);
        if (!updated) return;
      }
      if (permissionsDirty) await permissionsSave.current?.();
      setEdits({});
      setOpened(new Set());
      setRevision((current) => current + 1);
      setPermissionsDirty(false);
      setTried(false);
    } catch {
      // The request's own toast says what failed; the edits stay.
    } finally {
      setSaving(false);
    }
  };
  const discard = () => {
    setEdits({});
    setOpened(new Set());
    setRevision((current) => current + 1);
    setPermissionsDirty(false);
    setTried(false);
  };

  const signInChoice = (
    <ChoiceCards
      aria-label="How it signs in"
      value={draft.grantType}
      onValueChange={(grantType) => patch({ grantType })}
      options={[
        {
          value: "client_credentials",
          title: "As itself",
          description:
            "A service or bot uses its own credentials: a client secret, or a workload's OIDC token.",
          icon: <Server />,
        },
        {
          value: "authorization_code",
          title: "For its users",
          description: "An app signs users in and acts with their identity.",
          icon: <Users />,
        },
      ]}
    />
  );

  const tabs =
    client && !forUsersSaved
      ? {
          "aria-label": client.name,
          value: tab,
          items: [
            {
              value: "overview",
              label: "Overview",
              href: oauthClientHref(client.id),
            },
            {
              value: "federated-credentials",
              label: "Federated credentials",
              href: oauthClientHref(client.id, "federated-credentials"),
            },
          ],
        }
      : undefined;
  const [addCredentialOpen, setAddCredentialOpen] = useState(false);

  return (
    <>
      <PageBar
        back={{ label: "OAuth clients", href: OAUTH_CLIENTS_HREF }}
        tabs={tabs}
        actions={
          client && (
            <>
              {tab === "federated-credentials" && federationAvailable && (
                <Button
                  type="button"
                  variant="primary"
                  aria-disabled={!!refusal || undefined}
                  onClick={() => {
                    if (!refusal) setAddCredentialOpen(true);
                  }}
                >
                  <Plus aria-hidden />
                  Add credential
                </Button>
              )}
              <Menu>
                <MenuTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    icon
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
                  {tab === "overview" && (
                    <MenuItem
                      icon={<Pencil />}
                      reason={refusal}
                      onSelect={() => {
                        renameRequested.current = true;
                      }}
                    >
                      Rename
                    </MenuItem>
                  )}
                  <MenuItem
                    icon={<RotateCw />}
                    reason={refusal}
                    onSelect={() => setConfirmRotate(true)}
                  >
                    Rotate secret
                  </MenuItem>
                  <MenuSeparator />
                  <MenuItem
                    destructive
                    icon={<Trash2 />}
                    reason={
                      lockedReason ??
                      (canDelete === false
                        ? "Your role can't delete this OAuth client"
                        : null)
                    }
                    onSelect={() => setConfirmDelete(true)}
                  >
                    Delete
                  </MenuItem>
                </MenuContent>
              </Menu>
            </>
          )
        }
      />
      <div className={cn(PAGE_COLUMN_CLASS, "pt-8")}>
        <UnsavedPageGuard
          changes={changes}
          onSave={() => void (isNew ? handleCreate() : handleSave())}
        />
        <PageTitle
          title={
            <div className="flex min-w-0 items-center gap-3">
              <AgentIconPicker
                value={draft.icon ?? null}
                onChange={(icon) => patch({ icon })}
                fallbackType="app"
                showLogos
                disabled={!editable || tab !== "overview"}
                className="size-10 shrink-0 rounded-md"
              />
              <div className="min-w-0 flex-1">
                {editable && tab === "overview" ? (
                  <TitleInput
                    ref={nameInput}
                    value={draft.name}
                    onChange={(name) => patch({ name })}
                    placeholder="OAuth client name"
                    invalid={tried && !!nameProblem}
                  />
                ) : (
                  <h1 className="truncate text-2xl leading-8 font-medium text-strong">
                    {client?.name}
                  </h1>
                )}
              </div>
            </div>
          }
          error={tried ? nameProblem : null}
          chips={
            client && (
              <>
                <Chip icon={forUsersSaved ? <Users /> : <Server />}>
                  {forUsersSaved
                    ? "Signs in for its users"
                    : "Signs in as itself"}
                </Chip>
                {client.disabled && <Chip dot="hollow">Disabled</Chip>}
                <Chip>
                  {`Created ${formatRelativeTimeFromNow(client.createdAt)}${
                    client.createdBy?.name || client.createdBy?.email
                      ? ` by ${client.createdBy.name || client.createdBy.email}`
                      : ""
                  }`}
                </Chip>
              </>
            )
          }
        />

        {tab === "overview" && (
          <>
            {client && refusal && (
              <div className="pt-8">
                <Notice tone="info" title="You can view this OAuth client">
                  {refusal}.
                </Notice>
              </div>
            )}
            <div className="pt-12 pb-16">
              <SectionStack>
                {isNew && (
                  <Section title="How it signs in">{signInChoice}</Section>
                )}

                {client && (
                  <CredentialsSection
                    client={client}
                    onRotate={
                      refusal ? undefined : () => setConfirmRotate(true)
                    }
                  />
                )}

                <Section title="APIs" error={tried ? apisProblem : null}>
                  <ChoiceCards
                    multiple
                    aria-label="APIs"
                    value={draft.scopes}
                    onValueChange={changeScopes}
                    disabled={!editable}
                    options={oauthCapabilities.map(
                      ({ scope, label, description, icon: Icon }) => ({
                        value: scope,
                        title: label,
                        description,
                        icon: <Icon />,
                      }),
                    )}
                  />
                </Section>

                {forUsers && (
                  <Section
                    title="Redirect URIs"
                    error={tried ? redirectProblem : null}
                  >
                    <Card className="space-y-2">
                      <Textarea
                        aria-label="Redirect URIs"
                        value={draft.redirectUrisText}
                        onChange={(event) =>
                          patch({ redirectUrisText: event.target.value })
                        }
                        readOnly={!editable}
                        rows={3}
                        placeholder={
                          "https://your-app.example.com/oauth/callback\nhttp://localhost:8080/oauth/callback"
                        }
                      />
                      <p className="text-xs text-muted-foreground">
                        One per line. Each must match the redirect_uri the
                        application sends.
                      </p>
                    </Card>
                  </Section>
                )}

                {reachesTargets && (
                  <TargetsSection
                    forUsers={forUsers}
                    value={draft.allowedGatewayIds ?? []}
                    onChange={(allowedGatewayIds) =>
                      patch({ allowedGatewayIds })
                    }
                    scopes={draft.scopes}
                    editable={editable && !scopeChange.isPending}
                    error={tried ? targetsProblem : null}
                    open={opened.has("Gateways")}
                    onOpen={() => open("Gateways")}
                  />
                )}

                {llm &&
                  (forUsers ? (
                    <Section title="Models">
                      <Card>
                        <p className="text-sm">
                          Each signed-in user's own provider keys and limits
                          apply.
                        </p>
                      </Card>
                    </Section>
                  ) : (
                    <Section
                      title="Models"
                      error={tried ? modelsProblem : null}
                    >
                      <fieldset disabled={!editable} className="min-w-0">
                        <VirtualKeyAccessField
                          variant="card"
                          providerApiKeys={
                            providerApiKeys as LlmProviderApiKeyResponse[]
                          }
                          value={mappings}
                          onChange={(providerApiKeys) =>
                            patch({ providerApiKeys })
                          }
                          includeFutureProviders={includeFuture}
                          onIncludeFutureProvidersChange={(value) =>
                            patch({
                              includeFutureProviders: value,
                              ...(value ? { providerApiKeys: [] } : {}),
                            })
                          }
                          canIncludeFutureProviders={
                            includeFuture || canIncludeFutureProviders
                          }
                          modelPoolIds={poolIds}
                          onModelPoolIdsChange={(modelPoolIds) =>
                            patch({ modelPoolIds })
                          }
                          canSetModelPools={canSetModelPools}
                          autoRouterIds={routerIds}
                          onAutoRouterIdsChange={(autoRouterIds) =>
                            patch({ autoRouterIds })
                          }
                          canSetAutoRouters={canSetAutoRouters}
                        />
                      </fieldset>
                    </Section>
                  ))}

                {!forUsers && (
                  <ServiceAccountSection
                    value={draft.serviceAccountId ?? null}
                    onChange={(serviceAccountId) => patch({ serviceAccountId })}
                    reachesTargets={reachesTargets}
                    editable={editable}
                    open={opened.has("Service account")}
                    onOpen={() => open("Service account")}
                  />
                )}

                {llm && (
                  <BudgetSection
                    key={`budget-${revision}`}
                    client={client}
                    forUsers={forUsers}
                    billingTeamId={draft.billingTeamId ?? null}
                    spendCap={draft.spendCap ?? null}
                    onChange={(next) => patch(next)}
                    capLocked={!!client?.spendCap && canManageLimits === false}
                    editable={editable}
                    revealEdit={isNew}
                    open={opened.has("Budget")}
                    onOpen={() => open("Budget")}
                    onCancel={() => {
                      patch({
                        billingTeamId: saved.billingTeamId,
                        spendCap: saved.spendCap,
                      });
                      close("Budget");
                    }}
                  />
                )}

                {/* SPDX-SnippetBegin
                    SPDX-SnippetCopyrightText: 2026 Archestra Inc.
                    SPDX-License-Identifier: LicenseRef-Archestra-Enterprise */}
                {client ? (
                  <ResourceAccessSection
                    key={`access-${revision}`}
                    resource="oauthClient"
                    id={client.id}
                    labels={client.labels}
                    registerSave={(save) => {
                      permissionsSave.current = save;
                    }}
                    onDirtyChange={setPermissionsDirty}
                    variant="kit"
                  />
                ) : (
                  <ResourceAccessSection
                    resource="oauthClient"
                    grants={grants}
                    onGrantsChange={setGrants}
                    variant="kit"
                  />
                )}
                {/* SPDX-SnippetEnd */}

                <Section
                  title="Labels"
                  action="Add label"
                  open={opened.has("Labels") || (draft.labels ?? []).length > 0}
                  onOpen={() => {
                    if (editable) open("Labels");
                  }}
                >
                  <Card>
                    <ProfileLabels
                      key={`labels-${revision}`}
                      ref={labelsRef}
                      showLabel={false}
                      description={
                        llm && !forUsers
                          ? "Group LLM spend by these labels. They override billing-team labels and are captured at request start."
                          : undefined
                      }
                      labels={draft.labels ?? []}
                      onLabelsChange={(labels) => patch({ labels })}
                    />
                  </Card>
                </Section>
              </SectionStack>
            </div>

            {isNew ? (
              <SaveBar
                create={{
                  label: "Create OAuth client",
                  cancelHref: OAUTH_CLIENTS_HREF,
                }}
                problem={tried ? problem : null}
                saving={create.isPending}
                onSave={() => void handleCreate()}
              />
            ) : (
              <SaveBar
                changes={changes}
                problem={tried ? problem : null}
                saving={saving}
                onDiscard={discard}
                onSave={() => void handleSave()}
              />
            )}
          </>
        )}

        {/* SPDX-SnippetBegin
            SPDX-SnippetCopyrightText: 2026 Archestra Inc.
            SPDX-License-Identifier: LicenseRef-Archestra-Enterprise */}
        {client && tab === "federated-credentials" && (
          <div className="pt-12 pb-16">
            <FederatedCredentialsTab
              owner={{
                kind: "oauthClient",
                id: client.id,
                clientId: client.clientId,
              }}
              canUpdate={!refusal}
              createOpen={addCredentialOpen}
              onCreateOpenChange={setAddCredentialOpen}
            />
          </div>
        )}
        {/* SPDX-SnippetEnd */}
      </div>

      {client && (
        <>
          <ConfirmDialog
            open={confirmRotate}
            onOpenChange={setConfirmRotate}
            title={`Rotate the secret for ${client.name}?`}
            description="The current secret stops working at once. The new one is shown once."
            confirmLabel="Rotate secret"
            pendingLabel="Rotating…"
            isPending={rotate.isPending}
            onConfirm={async () => {
              const rotated = await rotate
                .mutateAsync({ id: client.id })
                .catch(() => null);
              setConfirmRotate(false);
              if (rotated)
                setShown({
                  title: "Client secret rotated",
                  secret: {
                    clientId: rotated.clientId,
                    clientSecret: rotated.clientSecret,
                    grantType: client.grantType,
                    scopes: rotated.scopes,
                  },
                });
            }}
          />
          <ConfirmDialog
            open={confirmDelete}
            onOpenChange={setConfirmDelete}
            title={`Delete ${client.name}?`}
            description="Applications using it stop signing in at once. This can't be undone."
            confirmLabel="Delete"
            pendingLabel="Deleting…"
            isPending={remove.isPending}
            onConfirm={async () => {
              const deleted = await remove
                .mutateAsync({ id: client.id })
                .catch(() => null);
              if (deleted) router.push(OAUTH_CLIENTS_HREF);
            }}
          />
        </>
      )}
      {shown && (
        <SecretDialog
          title={shown.title}
          secret={shown.secret}
          onClose={() => setShown(null)}
        />
      )}
    </>
  );
}

// === Internal helpers

type OptionalSection = "Gateways" | "Service account" | "Budget" | "Labels";

/**
 * Whether a field differs from what is saved, by what it means: label ids
 * and the order of scopes, gateways or keys don't count.
 */
function fieldChanged({
  field,
  saved,
  draft,
}: {
  field: keyof OAuthClientFormValues;
  saved: OAuthClientFormValues;
  draft: OAuthClientFormValues;
}) {
  const normal = (values: OAuthClientFormValues) => {
    const value = values[field];
    if (field === "labels")
      return (values.labels ?? [])
        .map(({ key, value }) => `${key}=${value}`)
        .sort();
    if (field === "providerApiKeys")
      return (values.providerApiKeys ?? [])
        .map(
          ({ provider, providerApiKeyId }) => `${provider}:${providerApiKeyId}`,
        )
        .sort();
    if (field === "name") return values.name.trim();
    if (Array.isArray(value)) return [...value].sort();
    return value ?? null;
  };
  return hasUnsavedChanges(normal(saved), normal(draft));
}

function createdSecretKey(id: string) {
  return ["next", "created-oauth-client-secret", id];
}

/**
 * How an application signs in as this client: its ID, its secret (only ever
 * replaced, never shown again) and the endpoints it calls.
 */
function CredentialsSection({
  client,
  onRotate,
}: {
  client: Client;
  onRotate?: () => void;
}) {
  const forUsers = client.grantType === "authorization_code";
  return (
    <Section title="Credentials">
      <RowCard>
        <CardRow
          label="Client ID"
          mono
          value={client.clientId}
          actions={<CopyButton read={client.clientId} label="Copy client ID" />}
        />
        <CardRow
          label="Client secret"
          mono
          value="••••••••••••"
          actions={
            onRotate && (
              <Button type="button" size="sm" onClick={onRotate}>
                <RotateCw aria-hidden />
                Rotate
              </Button>
            )
          }
        />
        {forUsers && (
          <CardRow
            label="Authorization endpoint"
            mono
            value={oauthEndpoint("authorize")}
            actions={
              <CopyButton
                read={oauthEndpoint("authorize")}
                label="Copy authorization endpoint"
              />
            }
          />
        )}
        <CardRow
          label="Token endpoint"
          mono
          value={oauthEndpoint("token")}
          actions={
            <CopyButton
              read={oauthEndpoint("token")}
              label="Copy token endpoint"
            />
          }
        />
      </RowCard>
    </Section>
  );
}

/**
 * The MCP gateways and agents the client's tokens reach. A client that signs
 * in for its users keeps each user's own access, so these are optional extras
 * there, and the section stays one line until used.
 */
function TargetsSection({
  forUsers,
  value,
  onChange,
  scopes,
  editable,
  error,
  open,
  onOpen,
}: {
  forUsers: boolean;
  value: string[];
  onChange: (value: string[]) => void;
  scopes: OAuthClientScope[];
  editable: boolean;
  error: string | null;
  open: boolean;
  onOpen: () => void;
}) {
  const { data: chosen = [] } = useAgentOptionsByIds({
    ids: value.slice(0, 20),
    enabled: value.length > 0,
  });
  const mcp = scopes.includes("mcp");
  return (
    <Section
      title={
        forUsers ? "Additional gateways and agents" : "Gateways and agents"
      }
      error={error}
      action={forUsers ? "Add gateways and agents" : undefined}
      open={!forUsers || open || value.length > 0}
      onOpen={() => {
        if (editable) onOpen();
      }}
    >
      <Card className="space-y-2">
        <AgentSelector
          mode="multiple"
          agents={chosen}
          remote={{
            filters: {
              agentTypes: mcp ? ["mcp_gateway", "agent"] : ["agent"],
            },
          }}
          value={value}
          onValueChange={onChange}
          disabled={!editable}
          placeholder={mcp ? "Choose agents and MCP gateways" : "Choose agents"}
          searchPlaceholder={
            mcp ? "Search agents and MCP gateways" : "Search agents"
          }
          className="w-full"
        />
        {forUsers && (
          <p className="text-xs text-muted-foreground">
            Users keep their own access. These are added for every user.
          </p>
        )}
      </Card>
    </Section>
  );
}

/**
 * The service account whose permissions the client uses. Optional, so one
 * line until chosen; only for a client that signs in as itself, and only for
 * someone who can see service accounts.
 */
function ServiceAccountSection({
  value,
  onChange,
  reachesTargets,
  editable,
  open,
  onOpen,
}: {
  value: string | null;
  onChange: (value: string | null) => void;
  reachesTargets: boolean;
  editable: boolean;
  open: boolean;
  onOpen: () => void;
}) {
  const { data: canRead } = useHasPermissions({ serviceAccount: ["read"] });
  const { data: accounts = [], isPending } = useServiceAccounts({
    enabled: canRead === true,
  });
  if (canRead !== true) return null;
  const options = [
    { value: NO_ACCOUNT, label: "No service account" },
    ...accounts
      .filter((account) => !account.disabled || account.id === value)
      .map((account) => ({ value: account.id, label: account.name })),
  ];
  return (
    <Section
      title="Service account"
      action="Choose service account"
      open={open || value !== null}
      onOpen={() => {
        if (editable) onOpen();
      }}
    >
      <Card>
        <Field
          label="Service account"
          hint={
            reachesTargets
              ? "The client calls agents and MCP gateways with its permissions, and A2A sessions belong to it."
              : "The client uses its permissions, and LLM spend is attributed to it."
          }
        >
          <Select
            options={options}
            value={value ?? NO_ACCOUNT}
            onValueChange={(next) =>
              onChange(next === NO_ACCOUNT ? null : next)
            }
            loading={isPending}
            searchPlaceholder="Search service accounts"
            disabled={!editable}
          />
        </Field>
      </Card>
    </Section>
  );
}

const NO_ACCOUNT = "\u0000none";

/**
 * Who pays for the client's LLM spend and a cap on it: the facts in one line,
 * with Edit opening the fields. Signed-in users of a client that acts for
 * them pay for themselves; a cap still limits them all together.
 */
function BudgetSection({
  client,
  forUsers,
  billingTeamId,
  spendCap,
  onChange,
  capLocked,
  editable,
  revealEdit,
  open,
  onOpen,
  onCancel,
}: {
  client: Client | undefined;
  forUsers: boolean;
  billingTeamId: string | null;
  spendCap: SpendCapValue;
  onChange: (next: {
    billingTeamId?: string | null;
    spendCap?: SpendCapValue;
  }) => void;
  capLocked: boolean;
  editable: boolean;
  revealEdit: boolean;
  open: boolean;
  onOpen: () => void;
  onCancel: () => void;
}) {
  const savedCap = client?.spendCap ?? null;
  // The saved cap's own count for its period: "$4 / $500 spent this month".
  const spent =
    savedCap && !open
      ? {
          usage: savedCap.currentUsage,
          cap: savedCap.limitValue,
          period: SPEND_PERIOD_LABELS[savedCap.cleanupInterval],
        }
      : null;
  const capLine = spent
    ? null
    : spendCap
      ? `${formatSpendCap(spendCap)} spend cap`
      : "Unlimited budget";
  const savedTeam =
    client?.billingTeam?.id === billingTeamId ? client.billingTeam : null;
  const { data: chosenTeam } = useTeam(
    !forUsers && billingTeamId && !savedTeam ? billingTeamId : undefined,
  );
  const teamName =
    forUsers || !billingTeamId
      ? null
      : (savedTeam?.name ?? chosenTeam?.name ?? null);
  return (
    <Section
      title="Budget"
      summary={
        <>
          {spent && (
            <p className="flex flex-wrap items-baseline gap-x-1">
              <span className="font-medium tabular-nums text-strong">
                {formatCurrency(spent.usage)}
                <span className="text-muted-foreground">
                  {" / "}
                  {formatWholeDollars(spent.cap)}
                </span>
              </span>
              <span>{`spent ${spent.period}`}</span>
            </p>
          )}
          {(capLine || teamName) && (
            <p>
              {capLine}
              {capLine && teamName && ", "}
              {teamName && (
                <>
                  {capLine ? "billed to " : "Billed to "}
                  <span className="text-foreground">{teamName}</span>
                </>
              )}
            </p>
          )}
          {forUsers && (
            <p className="text-muted-foreground">
              Each signed-in user pays; a cap limits them all together.
            </p>
          )}
        </>
      }
      onEdit={editable ? onOpen : undefined}
      revealEdit={revealEdit}
      open={open}
    >
      <EditCard onCancel={onCancel}>
        <div className="space-y-4">
          {forUsers && (
            <Notice tone="info" title="Each signed-in user pays">
              Usage counts toward each user's own limits and the LLM Proxy's
              teams. A cap here limits all users of this client together.
            </Notice>
          )}
          <BudgetFields
            subject="client"
            idPrefix="next-oauth-client-budget"
            layout="plain"
            showBillingTeam={!forUsers}
            billingTeamId={billingTeamId}
            onBillingTeamIdChange={(value) =>
              onChange({ billingTeamId: value })
            }
            spendCap={spendCap}
            onSpendCapChange={(value) => onChange({ spendCap: value })}
            capLocked={capLocked}
            currentUsage={savedCap?.currentUsage ?? null}
            estimatedUsage={savedCap?.estimatedUsage ?? false}
          />
        </div>
      </EditCard>
    </Section>
  );
}

/** How the spend line names each cap period: "spent this week". */
const SPEND_PERIOD_LABELS: Record<
  NonNullable<SpendCapValue>["cleanupInterval"],
  string
> = {
  calendar_month: "this month",
  calendar_week_monday: "this week",
  calendar_week_sunday: "this week",
  calendar_day: "today",
  "1m": "in the last 30 days",
  "1w": "in the last 7 days",
  "24h": "in the last 24 hours",
  "12h": "in the last 12 hours",
  "1h": "in the last hour",
};
