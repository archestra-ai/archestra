"use client";

import {
  DEFAULT_CREDENTIAL_GRANTS,
  E2eTestId,
  formatSecretStorageType,
  isProviderApiKeyOptional,
  isSupportedProvider,
} from "@archestra/shared";
import type { ColumnDef } from "@tanstack/react-table";
import { Boxes, CheckCircle2, Pencil, Plus, Trash2 } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { CreateLlmProviderApiKeyDialog } from "@/components/create-llm-provider-api-key-dialog";
import { DeleteConfirmDialog } from "@/components/delete-confirm-dialog";
import { EntityLabelFilter } from "@/components/entity-label-filter";
import { ExternalDocsLink } from "@/components/external-docs-link";
import {
  CollectionFilters,
  FilterBar,
  filterControlClass,
  filterSearchClass,
} from "@/components/filter-bar";
import Image from "@/components/image";
import { ResourceListActions } from "@/components/kit/access/resource-list-actions";
import { LabelTags } from "@/components/label-tags";
import {
  type LlmProviderApiKeyFormValues,
  type LlmProviderApiKeyResponse,
  PROVIDER_CONFIG,
} from "@/components/llm-provider-api-key-form";
import {
  DeleteApiKeyDescription,
  knowledgeBaseUsagesOf,
  PROVIDER_KEY_CONFIRM_DELAY_MS,
} from "@/components/llm-provider-key-delete";
import { LlmProviderSelectItems } from "@/components/llm-provider-select-items";
import { PageLayout } from "@/components/page-layout";
import {
  RESOURCE_ACCESS_FILTER_PARAMS,
  ResourceAccessFilter,
} from "@/components/resource-access-filter";
import { useScopeFilterParams } from "@/components/resource-scope-filter";
import { SearchInput } from "@/components/search-input";
import { TableRowActions } from "@/components/table-row-actions";
import { Badge } from "@/components/ui/badge";
import { BulkActions } from "@/components/ui/bulk-actions-bar";
import { BulkActionsScope } from "@/components/ui/bulk-actions-context";
import { createSelectColumn } from "@/components/ui/bulk-select-column";
import { Button } from "@/components/ui/button";
import { DataTable } from "@/components/ui/data-table";
import { PermissionButton } from "@/components/ui/permission-button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  useHasPermissions,
  useScopedCapabilities,
  useSession,
} from "@/lib/auth/auth.query";
import { holdsItemGrant } from "@/lib/auth/auth.utils";
import { reportBulkOutcome } from "@/lib/bulk-action";
import { useMyClaudeCodeAccount } from "@/lib/claude-code-account.query";
import { useFeature } from "@/lib/config/config.query";
import { getFrontendDocsUrl } from "@/lib/docs/docs";
import {
  useLlmProviderApiKeyLabelKeys,
  useLlmProviderApiKeyLabelValues,
} from "@/lib/entity-labels.query";
import { useBulkSelection } from "@/lib/hooks/use-bulk-selection";
import { useDataTableQueryParams } from "@/lib/hooks/use-data-table-query-params";
import { useDialogUrlParam } from "@/lib/hooks/use-dialog-url-param";
import { iacManagedLockReason } from "@/lib/hooks/use-iac-managed-lock";
import { useModelProviderCatalog } from "@/lib/integration-overrides";
import {
  useBulkDeleteLlmProviderApiKeys,
  useDeleteLlmProviderApiKey,
  useLlmProviderApiKey,
  useLlmProviderApiKeys,
} from "@/lib/llm-provider-api-keys.query";
import { useRouter } from "@/lib/navigation";
import { useOauthClients } from "@/lib/oauth-clients.query";
import { githubOrganizationLabel } from "@/lib/organization-subscription";
import { useOrganization } from "@/lib/organization.query";
import { useAllVirtualApiKeys } from "@/lib/virtual-api-keys.query";
import { ClaudeCodeSubscriptionCard } from "./_parts/claude-code-subscription-card";
import { CopilotOrganizationConnectDialog } from "./_parts/copilot-organization-connect-dialog";
import { EditApiKeyDialog } from "./_parts/edit-api-key-dialog";
import {
  MODEL_PROVIDERS_TITLE,
  useModelProvidersTabs,
} from "./_parts/model-providers-tabs";
import { OrganizationSubscriptionCards } from "./_parts/organization-subscription-cards";
import { SubscriptionConnectDialog } from "./_parts/subscription-connect-dialog";
import {
  buildSubscriptionOffers,
  type SubscriptionOffer,
  subscriptionKindOfCredential,
} from "./_parts/subscription-offers";
import { SubscriptionProviderCards } from "./_parts/subscription-provider-cards";

export default function ApiKeysPage() {
  const router = useRouter();
  const docsUrl = getFrontendDocsUrl("llm-proxy/providers");
  const tabs = useModelProvidersTabs();
  const { searchParams, updateQueryParams, setFilters } =
    useDataTableQueryParams();
  const search = searchParams.get("search") || "";
  const providerFilter = searchParams.get("provider") || "all";
  // Label filtering is server-side, so the value rides the list query.
  const labelsFilter = searchParams.get("labels") || undefined;
  const { data: canReadLlmProviderApiKeys, isPending: permissionsPending } =
    useHasPermissions({ llmProviderApiKey: ["read"] });
  const apiKeyQueriesEnabled =
    !permissionsPending && canReadLlmProviderApiKeys === true;
  const {
    data: allApiKeys = [],
    isPending: allApiKeysPending,
    isError: allApiKeysError,
    isLoadingError: allApiKeysLoadError,
    refetch: refetchAllApiKeys,
  } = useLlmProviderApiKeys({
    enabled: apiKeyQueriesEnabled,
  });
  const { hasActiveScopeFilters, access, sharedWith, owner } =
    useScopeFilterParams();
  const hasActiveFilters = Boolean(
    search || providerFilter !== "all" || labelsFilter || hasActiveScopeFilters,
  );
  const clearFilters = () =>
    setFilters({
      search: null,
      provider: null,
      labels: null,
      ...Object.fromEntries(
        RESOURCE_ACCESS_FILTER_PARAMS.map((param) => [param, null]),
      ),
    });
  const { data: queriedApiKeys = [], isFetching } = useLlmProviderApiKeys({
    search: search || undefined,
    labels: labelsFilter,
    access,
    sharedWith,
    owner,
    provider:
      providerFilter === "all"
        ? undefined
        : (providerFilter as LlmProviderApiKeyResponse["provider"]),
    enabled: apiKeyQueriesEnabled,
  });
  const { data: organization } = useOrganization();
  const providerCatalog = useModelProviderCatalog({ fresh: true });
  // Read defensively: suites that render this page mock the auth query module
  // wholesale, and the Access column should fall back to the scope label
  // rather than crash the table (same convention as `user-share-field.tsx`).
  const currentUserId = useSession()?.data?.user?.id;
  const { data: scopedGrants } = useScopedCapabilities();
  const isOwnSubscriptionCredential = useCallback(
    (credential: LlmProviderApiKeyResponse) =>
      credential.scope === "personal" &&
      credential.userId === currentUserId &&
      subscriptionKindOfCredential(credential) !== null,
    [currentUserId],
  );
  const deleteMutation = useDeleteLlmProviderApiKey();
  const bulkDeleteMutation = useBulkDeleteLlmProviderApiKeys();

  const azureOpenAiEntraIdEnabled = useFeature("azureOpenAiEntraIdEnabled");
  const anthropicKeylessAuthEnabled = useFeature("anthropicKeylessAuthEnabled");
  const geminiVertexAiEnabled = useFeature("geminiVertexAiEnabled");
  const agentRuntimeEnabled = useFeature("agentRuntime") === true;
  const canConnectClaudeCode =
    providerCatalog.canAddPersonalSubscription("anthropic");
  const myClaudeCodeAccount = useMyClaudeCodeAccount(
    agentRuntimeEnabled,
    false,
  );
  const showClaudeCodeCard =
    agentRuntimeEnabled &&
    (canConnectClaudeCode ||
      myClaudeCodeAccount.data?.state === "connected" ||
      myClaudeCodeAccount.data?.state === "expired");

  // Dialog states
  const [isCreateDialogOpen, setIsCreateDialogOpen] = useState(false);
  // `?create=<provider>&access=organization` opens the create dialog shared org-wide, which background callers (the auto-routing scorer) and auto router tiers need. `?create=any` leaves the provider to the person.
  const createProvider = searchParams.get("create");
  const createShared = searchParams.get("access") === "organization";
  const linkedCreate = useMemo(():
    | Partial<LlmProviderApiKeyFormValues>
    | undefined => {
    const initialGrants = createShared
      ? DEFAULT_CREDENTIAL_GRANTS.map((grant) => ({
          ...grant,
          name: "Everyone in the organization",
        }))
      : [];
    if (createProvider === "any") return { initialGrants };
    return isSupportedProvider(createProvider) &&
      providerCatalog.canAddApiKey(createProvider)
      ? { provider: createProvider, initialGrants }
      : undefined;
  }, [createProvider, createShared, providerCatalog]);
  const [subscriptionToConnect, setSubscriptionToConnect] =
    useState<SubscriptionOffer | null>(null);
  const [isDeleteDialogOpen, setIsDeleteDialogOpen] = useState(false);
  const [isBulkDeleteDialogOpen, setIsBulkDeleteDialogOpen] = useState(false);
  const [selectedApiKey, setSelectedApiKey] =
    useState<LlmProviderApiKeyResponse | null>(null);

  const editId = searchParams.get("edit");
  const { data: editingApiKeyFromUrl } = useLlmProviderApiKey(
    editId ?? undefined,
  );
  const {
    entity: editingApiKey,
    open: openEditDialog,
    close: closeEditDialog,
  } = useDialogUrlParam<LlmProviderApiKeyResponse>({
    paramName: "edit",
    entityFromUrl: editingApiKeyFromUrl ?? null,
  });

  const selectedApiKeyId = selectedApiKey?.id ?? null;
  const { data: blockingVirtualKeys, isPending: isLoadingVirtualKeys } =
    useAllVirtualApiKeys({
      providerApiKeyId: selectedApiKeyId ?? undefined,
      everyPage: true,
      enabled: !!selectedApiKeyId && isDeleteDialogOpen,
    });
  const { data: blockingOauthClientsData, isPending: isLoadingOauthClients } =
    useOauthClients({
      capability: "llm:proxy",
      providerApiKeyId: selectedApiKeyId ?? undefined,
      everyPage: true,
      enabled: !!selectedApiKeyId && isDeleteDialogOpen,
    });
  const blockingOauthClients = blockingOauthClientsData?.data ?? [];
  // A subscription is connected, not configured, so the dialog that removes it
  // says "disconnect" rather than talking about deleting an API key.
  const deletingSubscription =
    selectedApiKey !== null &&
    (subscriptionKindOfCredential(selectedApiKey) !== null ||
      selectedApiKey.isGithubAppKey === true);

  const getKeyUsage = useCallback(
    (keyId: string): string | null => {
      const usages = knowledgeBaseUsagesOf(organization, keyId);
      return usages.length > 0
        ? `Used for knowledge base ${usages.join(" and ")}`
        : null;
    },
    [organization],
  );

  // Nothing that maps the key blocks deletion: the dialog lists what goes with
  // it, and the confirm waits only for those lists to load.
  const deleteBlocked = isLoadingVirtualKeys || isLoadingOauthClients;

  const handleDelete = useCallback(async () => {
    if (!selectedApiKey || deleteBlocked) return;
    try {
      await deleteMutation.mutateAsync({
        id: selectedApiKey.id,
        kind: selectedApiKey.isGithubAppKey
          ? "plan"
          : deletingSubscription
            ? "subscription"
            : "key",
      });
      setIsDeleteDialogOpen(false);
      setSelectedApiKey(null);
    } catch {
      // Error already handled by mutation's handleApiError
    }
  }, [selectedApiKey, deleteBlocked, deletingSubscription, deleteMutation]);

  const openDeleteDialog = useCallback((apiKey: LlmProviderApiKeyResponse) => {
    setSelectedApiKey(apiKey);
    setIsDeleteDialogOpen(true);
  }, []);

  const addApiKeyButton = (
    <div className="flex items-center gap-2">
      <Button
        size="sm"
        onClick={() => setIsCreateDialogOpen(true)}
        data-testid={E2eTestId.AddChatApiKeyButton}
      >
        <Plus className="h-4 w-4" />
        <span>Add API Key</span>
      </Button>
      <ResourceListActions resource="llmProviderApiKey" />
    </div>
  );

  const apiKeys = queriedApiKeys;

  /**
   * Subscription offers shown as cards above the table, under the names the
   * organization gave them. A personal subscription the admins turned off,
   * alone or with its provider, is not offered at all. A key that already
   * connects it keeps its table row instead, so an admin can still see and
   * delete it.
   */
  const subscriptionOffers = useMemo(
    () =>
      buildSubscriptionOffers(allApiKeys, {
        label: providerCatalog.personalSubscriptionLabel,
      }).filter(({ provider }) =>
        providerCatalog.canAddPersonalSubscription(provider),
      ),
    [allApiKeys, providerCatalog],
  );

  // Catalog flows can land here with a specific missing subscription. Open
  // that exact self-service sign-in once the current user's credentials have
  // resolved, then consume the query parameter so closing the dialog stays
  // closed. A connected subscription never opens a duplicate create flow.
  const subscriptionKindToConnect = searchParams.get("connect");
  useEffect(() => {
    if (
      !subscriptionKindToConnect ||
      subscriptionToConnect ||
      permissionsPending ||
      (apiKeyQueriesEnabled && allApiKeysPending)
    ) {
      return;
    }
    const offer = subscriptionOffers.find(
      ({ kind, credential }) =>
        kind === subscriptionKindToConnect && credential === null,
    );
    updateQueryParams({ connect: null });
    if (offer) setSubscriptionToConnect(offer);
  }, [
    allApiKeysPending,
    apiKeyQueriesEnabled,
    permissionsPending,
    subscriptionKindToConnect,
    subscriptionOffers,
    subscriptionToConnect,
    updateQueryParams,
  ]);

  // Recovery links stay URL-driven, so Back closes the dialog and Forward
  // restores it. Dismiss with replace to keep a closed dialog out of history.
  const reconnectKind = searchParams.get("reconnect");
  const [dismissedReconnect, setDismissedReconnect] = useState<string | null>(
    null,
  );
  useEffect(() => {
    if (!reconnectKind) setDismissedReconnect(null);
  }, [reconnectKind]);
  const linkedReconnect = useMemo(() => {
    if (
      !reconnectKind ||
      !currentUserId ||
      reconnectKind === dismissedReconnect ||
      permissionsPending ||
      (apiKeyQueriesEnabled && (allApiKeysPending || allApiKeysError))
    )
      return null;
    return (
      buildSubscriptionOffers(
        allApiKeys.filter((key) => key.userId === currentUserId),
        { label: providerCatalog.personalSubscriptionLabel },
      ).find(
        ({ kind, provider }) =>
          kind === reconnectKind &&
          providerCatalog.canAddPersonalSubscription(provider),
      ) ?? null
    );
  }, [
    reconnectKind,
    dismissedReconnect,
    permissionsPending,
    apiKeyQueriesEnabled,
    allApiKeysPending,
    allApiKeysError,
    allApiKeys,
    currentUserId,
    providerCatalog,
  ]);
  const activeSubscription = linkedReconnect ?? subscriptionToConnect;
  const clearSetupParams = (names: string[]) => {
    const params = new URLSearchParams(searchParams.toString());
    for (const name of names) params.delete(name);
    router.replace(`/llm/model-providers${params.size ? `?${params}` : ""}`, {
      scroll: false,
    });
  };
  const closeSubscription = () => {
    setSubscriptionToConnect(null);
    if (reconnectKind) {
      setDismissedReconnect(reconnectKind);
      clearSetupParams(["reconnect"]);
    }
  };

  /** The organization's GitHub Copilot subscriptions (GitHub App keys). */
  const organizationSubscriptions = useMemo(
    () => allApiKeys.filter((key) => key.isGithubAppKey),
    [allApiKeys],
  );
  const enterprisePlansHidden =
    providerCatalog.isCopilotPlanHidden("enterprise");
  const [copilotConnect, setCopilotConnect] = useState<{
    manage: {
      id: string;
      name: string;
      organization: string | null;
      organizationName: string | null;
      reconnect: boolean;
    } | null;
  } | null>(null);

  /** Keys the cards already stand for, so the table never repeats them. */
  const connectedSubscriptionIds = useMemo(
    () =>
      new Set([
        ...subscriptionOffers.flatMap(({ credential }) =>
          credential ? [credential.id] : [],
        ),
        // With enterprise plans off there are no cards, so the plans that
        // exist stay in the table, where an admin can still delete them.
        ...(enterprisePlansHidden
          ? []
          : organizationSubscriptions.map((key) => key.id)),
      ]),
    [subscriptionOffers, organizationSubscriptions, enterprisePlansHidden],
  );

  const rows = useMemo(
    () => queriedApiKeys.filter(({ id }) => !connectedSubscriptionIds.has(id)),
    [queriedApiKeys, connectedSubscriptionIds],
  );

  // The filter narrows the table, so it offers the providers the table can
  // actually show — a connected subscription lives on a card, not a row.
  const providerOptions = useMemo(() => {
    const seen = new Set<string>();
    return allApiKeys
      .filter((apiKey) => {
        if (connectedSubscriptionIds.has(apiKey.id)) return false;
        if (seen.has(apiKey.provider)) return false;
        seen.add(apiKey.provider);
        return true;
      })
      .map((apiKey) => ({
        value: apiKey.provider,
        icon: PROVIDER_CONFIG[apiKey.provider].icon,
        name: providerCatalog.label(apiKey.provider),
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [allApiKeys, connectedSubscriptionIds, providerCatalog]);

  const {
    rowSelection,
    setRowSelection,
    onPageRowIdsChange,
    clearSelection,
    selected,
    selectAllMatching,
  } = useBulkSelection({
    rows,
    getId: (row) => row.id,
    canSelect: (row) => !row.isSystem && getKeyUsage(row.id) === null,
    filterSignature: [
      search,
      providerFilter,
      labelsFilter ?? "",
      access.join(","),
      sharedWith?.join(",") ?? "",
      owner?.join(",") ?? "",
    ].join("\u0000"),
    matchDescription:
      search || providerFilter !== "all"
        ? "match the current filters"
        : "are configured",
  });
  const selectedApiKeys = selected;
  const canDeleteSelected = selectedApiKeys.every(
    (credential) =>
      isOwnSubscriptionCredential(credential) ||
      holdsItemGrant({
        grants: scopedGrants,
        resource: "llmProviderApiKey",
        action: "delete",
        id: credential.id,
      }),
  );

  const columns: ColumnDef<LlmProviderApiKeyResponse>[] = useMemo(
    () => [
      createSelectColumn<LlmProviderApiKeyResponse>({
        rowLabel: (row) => `Select ${row.name}`,
        allLabel: "Select all deletable credentials on this page",
        canSelect: (row) => !row.isSystem && getKeyUsage(row.id) === null,
        disabledReason: (row) => {
          if (row.isSystem) return "System keys cannot be deleted";
          const usage = getKeyUsage(row.id);
          return usage
            ? `${usage}. Remove it from Settings > Knowledge before deleting.`
            : "Unavailable for bulk actions";
        },
      }),
      {
        accessorKey: "name",
        header: "Name",
        size: 230,
        minSize: 180,
        cell: ({ row }) => (
          <div
            className="flex min-w-0 flex-wrap items-center gap-2"
            data-testid={`${E2eTestId.ChatApiKeyRow}-${row.original.name}`}
          >
            <span className="min-w-0 truncate font-medium">
              {row.original.name}
            </span>
            {row.original.isPrimary && (
              <Badge
                variant="ghost"
                size="xs"
                className="shrink-0 text-amber-500 bg-amber-500/15 border border-amber-500/20"
              >
                Primary
              </Badge>
            )}
            <LabelTags labels={row.original.labels ?? []} />
          </div>
        ),
      },
      {
        accessorKey: "provider",
        header: "Provider",
        size: 220,
        minSize: 180,
        cell: ({ row }) => {
          const provider = row.original.provider;
          const label = providerCatalog.label(provider);
          return (
            <div className="flex min-w-0 items-center gap-2">
              <Image
                src={PROVIDER_CONFIG[provider].icon}
                alt={label}
                width={20}
                height={20}
                className="rounded dark:invert"
              />
              <span className="truncate">{label}</span>
              {providerCatalog.isKeyHidden(row.original) && (
                <Badge variant="ghost" size="xs" className="shrink-0">
                  Turned off
                </Badge>
              )}
            </div>
          );
        },
      },

      {
        accessorKey: "secretStorageType",
        header: "Storage",
        size: 120,
        minSize: 100,
        cell: ({ row }) =>
          row.original.isSystem ? (
            <span className="text-sm text-muted-foreground">
              Env Vars{" "}
              {docsUrl && (
                <ExternalDocsLink href={`${docsUrl}#using-vertex-ai`}>
                  Docs
                </ExternalDocsLink>
              )}
            </span>
          ) : (
            <span className="text-sm text-muted-foreground">
              {formatSecretStorageType(row.original.secretStorageType)}
            </span>
          ),
      },
      {
        accessorKey: "secretId",
        header: "Status",
        size: 150,
        minSize: 130,
        cell: ({ row }) => (
          <div className="flex items-center gap-2 whitespace-nowrap">
            {row.original.isSystem ||
            row.original.secretId ||
            row.original.secretStorageType === "vault" ||
            row.original.secretStorageType === "database" ||
            isProviderApiKeyOptional({
              provider: row.original.provider,
              azureEntraIdEnabled: azureOpenAiEntraIdEnabled === true,
              anthropicKeylessAuthEnabled: anthropicKeylessAuthEnabled === true,
              geminiVertexAiEnabled: geminiVertexAiEnabled === true,
            }) ? (
              <>
                <CheckCircle2 className="h-4 w-4 text-green-500" />
                <span className="text-sm text-muted-foreground">
                  Configured
                </span>
              </>
            ) : (
              <span className="text-sm text-muted-foreground">
                Not configured
              </span>
            )}
          </div>
        ),
      },
      {
        id: "actions",
        header: "Actions",
        size: 110,
        minSize: 110,
        cell: ({ row }) => {
          const credential = row.original;
          const isSystem = credential.isSystem;
          const keyUsage = getKeyUsage(credential.id);
          const isInUse = !!keyUsage;
          const lockedReason = iacManagedLockReason(
            credential.labels,
            organization?.iacManagedLabel,
          );
          return (
            <TableRowActions
              itemName={credential.name}
              permissionScope={credential.id}
              actions={[
                {
                  icon: <Pencil className="h-4 w-4" />,
                  label: "Edit",
                  permissions: {
                    llmProviderApiKey: ["update"],
                  },
                  disabled: !!lockedReason,
                  disabledTooltip: lockedReason,
                  onClick: () => openEditDialog(credential),
                  testId: `${E2eTestId.EditChatApiKeyButton}-${credential.name}`,
                },
                {
                  icon: <Trash2 className="h-4 w-4" />,
                  label: "Delete",
                  variant: "destructive",
                  // Hidden providers keep their subscriptions in this table.
                  // Owners must still be able to disconnect those credentials.
                  permissions: isOwnSubscriptionCredential(credential)
                    ? {}
                    : { llmProviderApiKey: ["delete"] },
                  disabled: isSystem || isInUse || !!lockedReason,
                  disabledTooltip:
                    lockedReason ??
                    (isInUse
                      ? `${keyUsage}. Remove it from Settings > Knowledge before deleting.`
                      : "System keys cannot be deleted"),
                  onClick: () => openDeleteDialog(credential),
                  testId: `${E2eTestId.DeleteChatApiKeyButton}-${credential.name}`,
                },
              ]}
            />
          );
        },
      },
    ],
    [
      docsUrl,
      openEditDialog,
      openDeleteDialog,
      getKeyUsage,
      azureOpenAiEntraIdEnabled,
      anthropicKeylessAuthEnabled,
      geminiVertexAiEnabled,
      providerCatalog,
      isOwnSubscriptionCredential,
      organization?.iacManagedLabel,
    ],
  );

  return (
    <PageLayout
      title={MODEL_PROVIDERS_TITLE}
      tabs={tabs}
      description="Connect credentials for the LLM providers used in Chat and the LLM Proxy."
      actionButton={addApiKeyButton}
    >
      <div className="space-y-4">
        <SubscriptionProviderCards
          offers={subscriptionOffers}
          leadingCards={
            showClaudeCodeCard ? (
              <ClaudeCodeSubscriptionCard
                canConnect={canConnectClaudeCode}
                name={providerCatalog.personalSubscriptionLabel("anthropic")}
              />
            ) : undefined
          }
          currentUserId={currentUserId}
          // A viewer without key-read permission never gets a list, so their
          // cards state the offer rather than waiting forever on a query that
          // is disabled — connecting a personal subscription is self-service.
          isLoading={
            permissionsPending || (apiKeyQueriesEnabled && allApiKeysPending)
          }
          loadError={
            apiKeyQueriesEnabled && allApiKeysLoadError
              ? { onRetry: () => void refetchAllApiKeys() }
              : null
          }
          onConnect={setSubscriptionToConnect}
          onManage={openEditDialog}
          onDisconnect={openDeleteDialog}
          disconnectBlockedReason={(credential) => {
            const usage = getKeyUsage(credential.id);
            return usage
              ? `${usage}. Remove it from Settings > Knowledge before disconnecting.`
              : null;
          }}
        />

        {/* Turned off by an admin, alone or with GitHub Copilot itself. */}
        {!apiKeyQueriesEnabled || enterprisePlansHidden ? null : (
          <OrganizationSubscriptionCards
            name={providerCatalog.enterprisePlanName}
            credentials={organizationSubscriptions}
            isLoading={
              permissionsPending || (apiKeyQueriesEnabled && allApiKeysPending)
            }
            onConnect={() => setCopilotConnect({ manage: null })}
            onReconnect={(credential) =>
              setCopilotConnect({
                manage: {
                  id: credential.id,
                  name: credential.name,
                  organization: credential.githubOrganization ?? null,
                  organizationName: credential.githubOrganizationName ?? null,
                  reconnect: true,
                },
              })
            }
            onManage={openEditDialog}
            onDisconnect={openDeleteDialog}
            disconnectBlockedReason={(credential) => {
              const usage = getKeyUsage(credential.id);
              return usage
                ? `${usage}. Remove it from Settings > Knowledge before disconnecting.`
                : null;
            }}
          />
        )}
        {copilotConnect !== null && (
          <CopilotOrganizationConnectDialog
            open
            onOpenChange={(open) => {
              if (!open) setCopilotConnect(null);
            }}
            manage={copilotConnect.manage}
          />
        )}

        {apiKeyQueriesEnabled ? (
          <>
            <div className="space-y-1 pt-1">
              <h2 className="text-sm font-medium">Provider API keys</h2>
              <p className="text-sm text-muted-foreground">
                Keys for the providers that authenticate with an API key, shared
                across the organization or kept to a team or person.
              </p>
            </div>

            <BulkActionsScope>
              <CollectionFilters>
                <FilterBar
                  onClearFilters={
                    hasActiveFilters ? () => clearFilters() : undefined
                  }
                  search={
                    <SearchInput
                      isLoading={isFetching}
                      objectNamePlural="credentials"
                      searchFields={["name"]}
                      paramName="search"
                      className={filterSearchClass}
                    />
                  }
                >
                  <ResourceAccessFilter
                    resource="llmProviderApiKey"
                    noun="credentials"
                  />
                  <Select
                    value={providerFilter}
                    onValueChange={(value) =>
                      setFilters({
                        provider: value === "all" ? null : value,
                      })
                    }
                  >
                    <SelectTrigger
                      size="sm"
                      aria-label="Filter by provider"
                      className={filterControlClass({
                        active: providerFilter !== "all",
                      })}
                    >
                      <SelectValue placeholder="All providers" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="all">All providers</SelectItem>
                      <LlmProviderSelectItems options={providerOptions} />
                    </SelectContent>
                  </Select>
                  <EntityLabelFilter
                    useLabelKeys={useLlmProviderApiKeyLabelKeys}
                    useLabelValues={useLlmProviderApiKeyLabelValues}
                    className={filterControlClass({
                      active: Boolean(labelsFilter),
                    })}
                  />
                </FilterBar>
              </CollectionFilters>

              <div data-testid={E2eTestId.ChatApiKeysTable}>
                <BulkActions
                  count={selectedApiKeys.length}
                  noun="API key"
                  onClear={clearSelection}
                  busy={bulkDeleteMutation.isPending}
                  selectAllMatching={selectAllMatching}
                >
                  <PermissionButton
                    permissions={{}}
                    disabled={!canDeleteSelected}
                    tooltip={
                      canDeleteSelected
                        ? undefined
                        : "You can't delete every selected API key"
                    }
                    variant="destructive"
                    size="sm"
                    onClick={() => setIsBulkDeleteDialogOpen(true)}
                  >
                    <Trash2 className="h-4 w-4" />
                    <span>Delete</span>
                  </PermissionButton>
                </BulkActions>
                <DataTable
                  urlPagination
                  columns={columns}
                  data={rows}
                  getRowId={(row) => row.id}
                  rowSelection={rowSelection}
                  onRowSelectionChange={setRowSelection}
                  onPageRowIdsChange={onPageRowIdsChange}
                  hideSelectedCount
                  isLoading={permissionsPending || isFetching}
                  emptyIcon={Boxes}
                  emptyMessage="No credentials configured"
                  hasActiveFilters={hasActiveFilters}
                  filteredEmptyMessage="No LLM provider credentials match your filters"
                  onClearFilters={clearFilters}
                />
              </div>
            </BulkActionsScope>
          </>
        ) : null}

        {/* Create Dialog */}
        <CreateLlmProviderApiKeyDialog
          open={isCreateDialogOpen || linkedCreate !== undefined}
          onOpenChange={(open) => {
            setIsCreateDialogOpen(open);
            if (!open) clearSetupParams(["create", "access"]);
          }}
          defaultValues={linkedCreate}
          title="Add API Key"
          description="Add a new LLM provider API key for use in Chat and LLM Proxy"
        />
        {activeSubscription && (
          <SubscriptionConnectDialog
            key={activeSubscription.kind}
            offer={activeSubscription}
            onOpenChange={(open) => {
              if (!open) closeSubscription();
            }}
          />
        )}

        {/* Edit Dialog */}
        {/* An organization's GitHub Copilot plan is managed in the wizard
            that connected it. */}
        {editingApiKey?.isGithubAppKey ? (
          <CopilotOrganizationConnectDialog
            key={editingApiKey.id}
            open
            onOpenChange={(open) => {
              if (!open) closeEditDialog();
            }}
            manage={{
              id: editingApiKey.id,
              name: editingApiKey.name,
              organization: editingApiKey.githubOrganization ?? null,
              organizationName: editingApiKey.githubOrganizationName ?? null,
            }}
          />
        ) : null}
        <EditApiKeyDialog
          apiKey={editingApiKey}
          existingKeys={apiKeys}
          onClose={closeEditDialog}
        />

        {/* Delete Confirmation Dialog */}
        <DeleteConfirmDialog
          open={isDeleteDialogOpen}
          onOpenChange={setIsDeleteDialogOpen}
          title={
            deletingSubscription ? "Disconnect subscription" : "Delete API Key"
          }
          description={
            <DeleteApiKeyDescription
              apiKey={selectedApiKey}
              isSubscription={deletingSubscription}
              githubAppOrganization={
                selectedApiKey?.isGithubAppKey
                  ? (githubOrganizationLabel(selectedApiKey) ??
                    "the organization")
                  : null
              }
              knowledgeBaseUsages={
                selectedApiKey
                  ? knowledgeBaseUsagesOf(organization, selectedApiKey.id)
                  : []
              }
              virtualKeys={blockingVirtualKeys?.data ?? []}
              oauthClients={blockingOauthClients}
              isLoading={isLoadingVirtualKeys || isLoadingOauthClients}
            />
          }
          isPending={deleteMutation.isPending}
          onConfirm={handleDelete}
          confirmDisabled={deleteBlocked}
          confirmDelayMs={PROVIDER_KEY_CONFIRM_DELAY_MS}
          confirmLabel={deletingSubscription ? "Disconnect" : "Delete API Key"}
          pendingLabel={
            deletingSubscription ? "Disconnecting..." : "Deleting..."
          }
        />
        <DeleteConfirmDialog
          open={isBulkDeleteDialogOpen}
          onOpenChange={setIsBulkDeleteDialogOpen}
          title="Delete API keys"
          description={`Delete ${selectedApiKeys.length} ${
            selectedApiKeys.length === 1 ? "API key" : "API keys"
          }? This cannot be undone. Virtual keys and OAuth clients that use only these keys will be deleted too. Knowledge base jobs that use them stop until you choose another key.`}
          isPending={bulkDeleteMutation.isPending}
          confirmDelayMs={PROVIDER_KEY_CONFIRM_DELAY_MS}
          onConfirm={() => {
            bulkDeleteMutation.mutate(selectedApiKeys, {
              onSuccess: (outcome) => {
                reportBulkOutcome({
                  outcome,
                  verb: "Deleted",
                  failureVerb: "delete",
                  noun: "API key",
                });
                setIsBulkDeleteDialogOpen(false);
                if (outcome.failed.length === 0) clearSelection();
              },
            });
          }}
          confirmLabel="Delete API keys"
          pendingLabel="Deleting..."
        />
      </div>
    </PageLayout>
  );
}
