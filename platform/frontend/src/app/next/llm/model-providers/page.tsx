"use client";

import {
  DEFAULT_CREDENTIAL_GRANTS,
  E2eTestId,
  isSupportedProvider,
  type ResourceAccessRelation,
} from "@archestra/shared";
import { KeyRound, Plus, Trash2 } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { CopilotOrganizationConnectDialog } from "@/app/llm/model-providers/_parts/copilot-organization-connect-dialog";
import {
  MODEL_PROVIDERS_TITLE,
  useModelProvidersTabs,
} from "@/app/llm/model-providers/_parts/model-providers-tabs";
import { SubscriptionConnectDialog } from "@/app/llm/model-providers/_parts/subscription-connect-dialog";
import {
  buildSubscriptionOffers,
  type SubscriptionOffer,
} from "@/app/llm/model-providers/_parts/subscription-offers";
import { CreateLlmProviderApiKeyDialog } from "@/components/create-llm-provider-api-key-dialog";
import { Button } from "@/components/kit/button";
import { ConfirmDialog } from "@/components/kit/dialog";
import { EmptyCard } from "@/components/kit/empty-card";
import {
  FilterBar,
  type FilterCategory,
  FilterMultiChoice,
  FilterSingleChoice,
  summarizeSelection,
} from "@/components/kit/filter-bar";
import { LoadError } from "@/components/kit/load-error";
import { PAGE_COLUMN_CLASS, PageBar } from "@/components/kit/page-header";
import { Pagination } from "@/components/kit/pagination";
import { Section, SectionStack } from "@/components/kit/section";
import { SelectionAction, SelectionBar } from "@/components/kit/selection-bar";
import { Skeleton } from "@/components/kit/skeleton";
import { TableCard, TableEmpty } from "@/components/kit/table";
import { Tooltip } from "@/components/kit/tooltip";
import Link from "@/components/link";
import { useLabelsFilterCategory } from "@/components/list-filters/labels-filter";
import { useSubjectFilterCategory } from "@/components/list-filters/subject-filter";
import type {
  LlmProviderApiKeyFormValues,
  LlmProviderApiKeyResponse,
} from "@/components/llm-provider-api-key-form";
import { PROVIDER_KEY_CONFIRM_DELAY_MS } from "@/components/llm-provider-key-delete";
import { RESOURCE_ACCESS_FILTER_PARAMS } from "@/components/resource-access-filter";
import { serializeAccess } from "@/components/resource-access-params";
import { ResourceListActions } from "@/components/resource-list-actions";
import { useScopeFilterParams } from "@/components/resource-scope-filter";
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
import { iacManagedLockReason } from "@/lib/hooks/use-iac-managed-lock";
import { useModelProviderCatalog } from "@/lib/integration-overrides";
import {
  useBulkDeleteLlmProviderApiKeys,
  useLlmProviderApiKey,
  useLlmProviderApiKeys,
} from "@/lib/llm-provider-api-keys.query";
import { useRouter } from "@/lib/navigation";
import { useOrganization } from "@/lib/organization.query";
import { cn } from "@/lib/utils/tailwind";
import { ApiKeysTable, type KeyRowFacts } from "./_parts/api-keys-table";
import { ClaudeCodeRow } from "./_parts/claude-code-row";
import { EnterprisePlansSection } from "./_parts/enterprise-plans-section";
import {
  isKeyConfigured,
  isOwnSubscriptionCredential,
  knowledgeBaseUsage,
  removeBlockedReason,
} from "./_parts/key-rules";
import { keyHref, useRememberKeyOrder } from "./_parts/list-order";
import { RemoveKeyDialog } from "./_parts/remove-key-dialog";
import { SubscriptionsSection } from "./_parts/subscriptions-section";

const PAGE_PATH = "/next/llm/model-providers";
const PAGE_SIZES = [10, 20, 50, 100];

type CopilotTarget = {
  id: string;
  name: string;
  organization: string | null;
  organizationName: string | null;
  reconnect?: boolean;
} | null;

/**
 * Model Providers: the subscriptions people sign in to, the organization's
 * GitHub Copilot plans, and the provider API keys, each in its own section.
 */
export default function NextModelProvidersPage() {
  const router = useRouter();
  const docsUrl = getFrontendDocsUrl("llm-proxy/providers");
  const tabs = useModelProvidersTabs();
  const {
    searchParams,
    pageIndex,
    pageSize,
    updateQueryParams,
    setPagination,
  } = useDataTableQueryParams();
  const search = searchParams.get("search") || "";
  const providerParam = searchParams.get("provider");
  const providerFilter = isSupportedProvider(providerParam)
    ? providerParam
    : undefined;
  // Label filtering is server-side, so the value rides the list query.
  const labels = searchParams.get("labels") || undefined;
  const { hasActiveScopeFilters, access, sharedWith, owner } =
    useScopeFilterParams();
  const accessRelations = access ?? [];

  // ===== Permissions and data =====
  const { data: canRead, isPending: permissionsPending } = useHasPermissions({
    llmProviderApiKey: ["read"],
  });
  const { data: canCreate } = useHasPermissions({
    llmProviderApiKey: ["create"],
  });
  const { data: readsEveryKey } = useHasPermissions(
    { llmProviderApiKey: ["read"] },
    "*",
  );
  const keysEnabled = !permissionsPending && canRead === true;
  const allKeys = useLlmProviderApiKeys({ enabled: keysEnabled });
  const allApiKeys = useMemo(() => allKeys.data ?? [], [allKeys.data]);
  const queried = useLlmProviderApiKeys({
    search: search || undefined,
    labels,
    access,
    sharedWith,
    owner,
    provider: providerFilter,
    enabled: keysEnabled,
  });
  const { data: organization } = useOrganization();
  const providerCatalog = useModelProviderCatalog({ fresh: true });
  const currentUserId = useSession()?.data?.user?.id;
  const { data: scopedGrants } = useScopedCapabilities();
  const can = useCallback(
    (action: "update" | "delete", id: string) =>
      holdsItemGrant({
        grants: scopedGrants,
        resource: "llmProviderApiKey",
        action,
        id,
      }),
    [scopedGrants],
  );
  const keyUsage = useCallback(
    (keyId: string) => knowledgeBaseUsage(organization, keyId),
    [organization],
  );
  const lockedReason = (apiKey: LlmProviderApiKeyResponse) =>
    iacManagedLockReason(apiKey.labels, organization?.iacManagedLabel) ?? null;
  const manageReason = (apiKey: LlmProviderApiKeyResponse) =>
    lockedReason(apiKey) ??
    (can("update", apiKey.id)
      ? null
      : "You don't have permission to change this key");

  const azureEntraIdEnabled = useFeature("azureOpenAiEntraIdEnabled") === true;
  const anthropicKeylessAuthEnabled =
    useFeature("anthropicKeylessAuthEnabled") === true;
  const geminiVertexAiEnabled = useFeature("geminiVertexAiEnabled") === true;
  const agentRuntimeEnabled = useFeature("agentRuntime") === true;

  // ===== Subscriptions =====
  const canConnectClaudeCode =
    providerCatalog.canAddPersonalSubscription("anthropic");
  const myClaudeCodeAccount = useMyClaudeCodeAccount(
    agentRuntimeEnabled,
    false,
  );
  const showClaudeCode =
    agentRuntimeEnabled &&
    (canConnectClaudeCode ||
      myClaudeCodeAccount.data?.state === "connected" ||
      myClaudeCodeAccount.data?.state === "expired");
  const keysLoading = permissionsPending || (keysEnabled && allKeys.isPending);

  const subscriptionOffers = useMemo(
    () =>
      buildSubscriptionOffers(allApiKeys, {
        label: providerCatalog.personalSubscriptionLabel,
      }).filter(({ provider }) =>
        providerCatalog.canAddPersonalSubscription(provider),
      ),
    [allApiKeys, providerCatalog],
  );
  const [subscriptionToConnect, setSubscriptionToConnect] =
    useState<SubscriptionOffer | null>(null);

  // `?connect=<kind>` (from an agent's setup) opens that sign-in once the
  // viewer's keys are known, never for one already connected, then clears.
  const connectKind = searchParams.get("connect");
  useEffect(() => {
    if (!connectKind || subscriptionToConnect || keysLoading) return;
    const offer = subscriptionOffers.find(
      ({ kind, credential }) => kind === connectKind && credential === null,
    );
    updateQueryParams({ connect: null });
    if (offer) setSubscriptionToConnect(offer);
  }, [
    connectKind,
    keysLoading,
    subscriptionOffers,
    subscriptionToConnect,
    updateQueryParams,
  ]);

  // `?reconnect=<kind>` stays in the URL while its dialog is open, so Back
  // closes it and Forward brings it back; closing replaces the entry.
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
      keysLoading ||
      (keysEnabled && allKeys.isError)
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
    currentUserId,
    keysLoading,
    keysEnabled,
    allKeys.isError,
    allApiKeys,
    providerCatalog,
  ]);
  const activeSubscription = linkedReconnect ?? subscriptionToConnect;
  const clearParams = (names: string[]) => {
    const params = new URLSearchParams(searchParams.toString());
    for (const name of names) params.delete(name);
    router.replace(`${PAGE_PATH}${params.size ? `?${params}` : ""}`, {
      scroll: false,
    });
  };
  const closeSubscription = () => {
    setSubscriptionToConnect(null);
    if (reconnectKind) {
      setDismissedReconnect(reconnectKind);
      clearParams(["reconnect"]);
    }
  };

  // ===== Enterprise plans =====
  const plans = useMemo(
    () => allApiKeys.filter((key) => key.isGithubAppKey),
    [allApiKeys],
  );
  const plansHidden = providerCatalog.isCopilotPlanHidden("enterprise");
  const [copilot, setCopilot] = useState<{ manage: CopilotTarget } | null>(
    null,
  );
  const manageCopilot = useCallback(
    (plan: LlmProviderApiKeyResponse, reconnect = false) =>
      setCopilot({
        manage: {
          id: plan.id,
          name: plan.name,
          organization: plan.githubOrganization ?? null,
          organizationName: plan.githubOrganizationName ?? null,
          reconnect,
        },
      }),
    [],
  );

  // `?edit=<id>` opens the key's page, or the wizard for a GitHub Copilot
  // plan, which is managed where it was connected.
  const editId = searchParams.get("edit");
  const editQuery = useLlmProviderApiKey(editId ?? undefined);
  useEffect(() => {
    if (!editId || editQuery.isPending) return;
    const target = editQuery.data;
    if (target && !target.isGithubAppKey) {
      router.replace(keyHref(target.id));
      return;
    }
    if (target?.isGithubAppKey) manageCopilot(target);
    updateQueryParams({ edit: null });
  }, [
    editId,
    editQuery.isPending,
    editQuery.data,
    manageCopilot,
    router,
    updateQueryParams,
  ]);

  // ===== The table =====
  /** Keys the rows above stand for, so the table never repeats them. */
  const shownAbove = useMemo(
    () =>
      new Set([
        ...subscriptionOffers.flatMap(({ credential }) =>
          credential ? [credential.id] : [],
        ),
        // With enterprise plans off there are no plan rows, so existing
        // plans stay in the table, where an admin can still delete them.
        ...(plansHidden ? [] : plans.map((key) => key.id)),
      ]),
    [subscriptionOffers, plans, plansHidden],
  );
  const rows = useMemo(
    () => (queried.data ?? []).filter(({ id }) => !shownAbove.has(id)),
    [queried.data, shownAbove],
  );
  const filtered = Boolean(
    search || providerFilter || labels || hasActiveScopeFilters,
  );
  const clearFilters = () =>
    updateQueryParams({
      search: null,
      provider: null,
      labels: null,
      ...Object.fromEntries(
        RESOURCE_ACCESS_FILTER_PARAMS.map((param) => [param, null]),
      ),
      page: null,
    });

  useRememberKeyOrder({
    filters: {
      search,
      providerFilter,
      labels,
      access,
      sharedWith,
      owner,
    },
    ids: rows.filter((row) => !row.isGithubAppKey).map((row) => row.id),
    ready: queried.isSuccess,
  });

  const selectReason = (apiKey: LlmProviderApiKeyResponse) => {
    if (apiKey.isSystem) return "System keys cannot be deleted";
    const usage = keyUsage(apiKey.id);
    return usage
      ? `${usage}. Remove it from Settings > Knowledge before deleting.`
      : null;
  };
  const selection = useBulkSelection({
    rows,
    getId: (row) => row.id,
    canSelect: (row) => selectReason(row) === null,
    filterSignature: [
      search,
      providerFilter ?? "",
      labels ?? "",
      accessRelations.join(","),
      sharedWith?.join(",") ?? "",
      owner?.join(",") ?? "",
    ].join("\u0000"),
  });
  const pageCount = Math.max(1, Math.ceil(rows.length / pageSize));
  const shownPage = Math.min(pageIndex, pageCount - 1);
  const pageRows = rows.slice(
    shownPage * pageSize,
    shownPage * pageSize + pageSize,
  );
  const pageRowIds = pageRows.map((row) => row.id).join(",");
  const { onPageRowIdsChange } = selection;
  useEffect(() => {
    onPageRowIdsChange(pageRowIds ? pageRowIds.split(",") : []);
  }, [pageRowIds, onPageRowIdsChange]);
  const selectedKeys = selection.selected;
  const anySelected = selectedKeys.length > 0;
  const pageSelectable = pageRows.filter((row) => selectReason(row) === null);
  const pageAllSelected =
    pageSelectable.length > 0 &&
    pageSelectable.every((row) => selection.rowSelection[row.id]);
  const canDeleteSelected = selectedKeys.every(
    (apiKey) =>
      isOwnSubscriptionCredential(apiKey, currentUserId) ||
      can("delete", apiKey.id),
  );

  const [removing, setRemoving] = useState<LlmProviderApiKeyResponse | null>(
    null,
  );
  const [bulkDeleting, setBulkDeleting] = useState(false);
  const bulkDelete = useBulkDeleteLlmProviderApiKeys();

  const factsOf = (apiKey: LlmProviderApiKeyResponse): KeyRowFacts => {
    const locked = lockedReason(apiKey);
    const ownSubscription = isOwnSubscriptionCredential(apiKey, currentUserId);
    return {
      apiKey,
      providerLabel: providerCatalog.label(apiKey.provider),
      turnedOff: providerCatalog.isKeyHidden(apiKey),
      configured: isKeyConfigured(apiKey, {
        azureEntraIdEnabled,
        anthropicKeylessAuthEnabled,
        geminiVertexAiEnabled,
      }),
      editHref: apiKey.isGithubAppKey ? null : keyHref(apiKey.id),
      onEdit: () => manageCopilot(apiKey),
      editReason: manageReason(apiKey),
      deleteReason:
        removeBlockedReason({
          apiKey,
          lockedReason: locked,
          usage: keyUsage(apiKey.id),
          verb: "deleting",
        }) ??
        // Hidden providers keep their subscriptions in this table; their
        // owners can still disconnect them.
        (ownSubscription || can("delete", apiKey.id)
          ? null
          : "You don't have permission to delete this key"),
      selectReason: selectReason(apiKey),
      onDelete: () => setRemoving(apiKey),
    };
  };

  // ===== Filters =====
  const providerOptions = useMemo(() => {
    const seen = new Map<string, string>();
    for (const apiKey of allApiKeys) {
      if (shownAbove.has(apiKey.id) || seen.has(apiKey.provider)) continue;
      seen.set(apiKey.provider, providerCatalog.label(apiKey.provider));
    }
    return [...seen.entries()]
      .map(([value, label]) => ({ value, label }))
      .sort((a, b) => a.label.localeCompare(b.label));
  }, [allApiKeys, shownAbove, providerCatalog]);
  const accessOn = (id: AccessOptionId) =>
    ACCESS_OPTIONS[id].relations.some((relation) =>
      accessRelations.includes(relation),
    );
  const accessOptions = ACCESS_OPTION_IDS.filter(
    (id) => id !== "others" || readsEveryKey || accessOn("others"),
  );
  const sharedWithCategory = useSubjectFilterCategory({
    kind: "sharedWith",
    resource: "llmProviderApiKey",
    value: sharedWith ?? [],
    visible: true,
    onChange: (next) =>
      updateQueryParams({
        sharedWith: next.length > 0 ? next.join(",") : null,
        page: null,
      }),
  });
  const ownerCategory = useSubjectFilterCategory({
    kind: "owner",
    resource: "llmProviderApiKey",
    value: owner ?? [],
    visible: true,
    onChange: (next) =>
      updateQueryParams({
        owner: next.length > 0 ? next.join(",") : null,
        page: null,
      }),
  });
  const labelsCategory = useLabelsFilterCategory({
    labelsParam: labels,
    useLabelKeys: useLlmProviderApiKeyLabelKeys,
    useLabelValues: useLlmProviderApiKeyLabelValues,
    onChange: (next) => updateQueryParams({ labels: next, page: null }),
  });
  const filterCategories: FilterCategory[] = [
    {
      id: "provider",
      label: "Provider",
      summary: providerFilter
        ? providerCatalog.label(providerFilter)
        : "All providers",
      active: Boolean(providerFilter),
      onClear: () => updateQueryParams({ provider: null, page: null }),
      panel: (
        <FilterSingleChoice
          options={[
            { value: "all", label: "All providers" },
            ...providerOptions,
          ]}
          value={providerFilter ?? "all"}
          onChange={(value) =>
            updateQueryParams({
              provider: value === "all" ? null : value,
              page: null,
            })
          }
        />
      ),
    },
    {
      id: "access",
      label: "Access",
      summary: summarizeSelection(
        accessOptions.filter(accessOn).map((id) => ACCESS_OPTIONS[id].label),
      ),
      active: serializeAccess(accessRelations) !== null,
      onClear: () =>
        updateQueryParams({
          access: null,
          sharedWith: null,
          owner: null,
          page: null,
        }),
      panel: (
        <FilterMultiChoice
          options={accessOptions.map((id) => ({
            value: id,
            label: ACCESS_OPTIONS[id].label,
          }))}
          values={accessOptions.filter(accessOn)}
          onChange={(ids) => {
            const next = ids.flatMap(
              (id) => ACCESS_OPTIONS[id as AccessOptionId].relations,
            );
            // At least one kind of access stays on: none would list nothing.
            if (next.length === 0) return;
            updateQueryParams({ access: serializeAccess(next), page: null });
          }}
        />
      ),
    },
    sharedWithCategory,
    ownerCategory,
    labelsCategory,
  ];

  // ===== Create =====
  const [createOpen, setCreateOpen] = useState(false);
  // `?create=<provider>&access=organization` opens Add API key shared with
  // the organization, which background callers (the auto-routing scorer)
  // need. `?create=any` leaves the provider to the person.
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

  const addKeyButton = (compact: boolean) => (
    <Button
      variant="primary"
      type="button"
      data-testid={compact ? E2eTestId.AddChatApiKeyButton : undefined}
      onClick={() => setCreateOpen(true)}
    >
      <Plus aria-hidden />
      {/* In the top row on a phone the plus alone stands for it, so the
          title keeps its room. */}
      <span className={cn(compact && "max-sm:sr-only")}>Add API key</span>
    </Button>
  );

  // ===== Render =====
  const tableLoading = permissionsPending || (keysEnabled && queried.isPending);
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageBar
        title={MODEL_PROVIDERS_TITLE}
        actions={
          <>
            {tabs.length > 1 && (
              <Button variant="ghost" asChild>
                <Link href="/llm/models">Models</Link>
              </Button>
            )}
            {addKeyButton(true)}
            <ResourceListActions resource="llmProviderApiKey" />
          </>
        }
      />

      <div className={cn(PAGE_COLUMN_CLASS, "pt-8")}>
        <SectionStack>
          <SubscriptionsSection
            offers={subscriptionOffers}
            leadingRow={
              showClaudeCode ? (
                <ClaudeCodeRow
                  canConnect={canConnectClaudeCode}
                  name={providerCatalog.personalSubscriptionLabel("anthropic")}
                />
              ) : undefined
            }
            // Someone who can't read keys gets no list, so their rows state
            // the offer instead of waiting on a query that never runs.
            loading={keysLoading}
            loadError={
              keysEnabled && allKeys.isLoadingError
                ? { onRetry: () => void allKeys.refetch() }
                : null
            }
            currentUserId={currentUserId}
            manageReason={manageReason}
            manageHref={(credential) => keyHref(credential.id)}
            keyUsage={keyUsage}
            onConnect={setSubscriptionToConnect}
            onDisconnect={setRemoving}
          />

          {/* Turned off by an admin, alone or with GitHub Copilot itself. */}
          {keysEnabled && !plansHidden && (
            <EnterprisePlansSection
              planName={providerCatalog.enterprisePlanName}
              plans={plans}
              loading={keysLoading}
              canConnect={canCreate === true}
              manageReason={manageReason}
              disconnectReason={(plan) =>
                removeBlockedReason({
                  apiKey: plan,
                  lockedReason: lockedReason(plan),
                  usage: keyUsage(plan.id),
                  verb: "disconnecting",
                }) ??
                (can("delete", plan.id)
                  ? null
                  : "You don't have permission to disconnect this plan")
              }
              onConnect={() => setCopilot({ manage: null })}
              onManage={(plan) => manageCopilot(plan)}
              onReconnect={(plan) => manageCopilot(plan, true)}
              onDisconnect={setRemoving}
            />
          )}

          {(permissionsPending || keysEnabled) && (
            <Section title="API keys">
              <div className="space-y-3">
                <FilterBar
                  search={{
                    value: search,
                    onChange: (value) =>
                      updateQueryParams({ search: value || null, page: null }),
                    placeholder: "Search by name",
                    loading: queried.isFetching,
                  }}
                  categories={filterCategories}
                  trailing={
                    <SelectionBar
                      count={selectedKeys.length}
                      onClear={selection.clearSelection}
                      selectAllMatching={selection.selectAllMatching}
                    >
                      <Tooltip
                        content={
                          canDeleteSelected
                            ? null
                            : "You can't delete every selected API key"
                        }
                      >
                        <SelectionAction
                          destructive
                          aria-disabled={!canDeleteSelected || undefined}
                          disabled={bulkDelete.isPending}
                          onClick={() => {
                            if (canDeleteSelected) setBulkDeleting(true);
                          }}
                        >
                          <Trash2 aria-hidden />
                          <span>Delete</span>
                        </SelectionAction>
                      </Tooltip>
                    </SelectionBar>
                  }
                />

                {queried.isLoadingError ? (
                  <LoadError
                    title="Couldn't load API keys"
                    error={queried.error}
                    onRetry={() => void queried.refetch()}
                  />
                ) : !tableLoading && rows.length === 0 && !filtered ? (
                  <EmptyCard
                    icon={KeyRound}
                    title="Add your first API key"
                    description="A provider's API key brings its models to Chat and the LLM Proxy."
                    action={addKeyButton(false)}
                  />
                ) : (
                  <TableCard
                    data-testid={E2eTestId.ChatApiKeysTable}
                    aria-busy={tableLoading || undefined}
                  >
                    {tableLoading ? (
                      <div className="divide-y divide-divider">
                        {[0, 1, 2].map((index) => (
                          <div
                            key={index}
                            className="flex h-[52px] items-center gap-3 px-3"
                          >
                            <Skeleton className="size-7" />
                            <Skeleton className="h-4 w-40" />
                          </div>
                        ))}
                      </div>
                    ) : rows.length === 0 ? (
                      <TableEmpty
                        title="No API keys match your filters"
                        description="Try another search or filter."
                        action={
                          <Button type="button" onClick={clearFilters}>
                            Clear filters
                          </Button>
                        }
                      />
                    ) : (
                      <ApiKeysTable
                        rows={pageRows.map(factsOf)}
                        docsUrl={docsUrl}
                        isSelected={(id) => !!selection.rowSelection[id]}
                        anySelected={anySelected}
                        pageAllSelected={pageAllSelected}
                        onSelectPage={(on) =>
                          selection.setRowSelection((current) => {
                            const next = { ...current };
                            for (const row of pageSelectable) {
                              if (on) next[row.id] = true;
                              else delete next[row.id];
                            }
                            return next;
                          })
                        }
                        onSelect={(id, on) =>
                          selection.setRowSelection((current) => {
                            const next = { ...current };
                            if (on) next[id] = true;
                            else delete next[id];
                            return next;
                          })
                        }
                      />
                    )}
                    <Pagination
                      total={rows.length}
                      pageIndex={shownPage}
                      pageSize={pageSize}
                      pageSizes={PAGE_SIZES}
                      noun="keys"
                      onChange={setPagination}
                    />
                  </TableCard>
                )}
              </div>
            </Section>
          )}
        </SectionStack>
      </div>

      {/* The shared create and sign-in dialogs, in the app's look until they
          have kit variants. */}
      <CreateLlmProviderApiKeyDialog
        open={createOpen || linkedCreate !== undefined}
        onOpenChange={(open) => {
          setCreateOpen(open);
          if (!open && (createProvider || createShared))
            clearParams(["create", "access"]);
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
      {copilot !== null && (
        <CopilotOrganizationConnectDialog
          key={copilot.manage?.id ?? "new"}
          open
          onOpenChange={(open) => {
            if (!open) setCopilot(null);
          }}
          manage={copilot.manage}
        />
      )}

      <RemoveKeyDialog
        apiKey={removing}
        onOpenChange={(open) => {
          if (!open) setRemoving(null);
        }}
      />
      <ConfirmDialog
        open={bulkDeleting}
        onOpenChange={setBulkDeleting}
        title={`Delete ${selectedKeys.length} ${selectedKeys.length === 1 ? "API key" : "API keys"}?`}
        description="Virtual keys and OAuth clients that use only these keys are deleted too, and knowledge base jobs that use them stop until you choose another key. This cannot be undone."
        confirmDelayMs={PROVIDER_KEY_CONFIRM_DELAY_MS}
        isPending={bulkDelete.isPending}
        onConfirm={() =>
          bulkDelete.mutate(selectedKeys, {
            onSuccess: (outcome) => {
              reportBulkOutcome({
                outcome,
                verb: "Deleted",
                failureVerb: "delete",
                noun: "API key",
              });
              setBulkDeleting(false);
              if (outcome.failed.length === 0) selection.clearSelection();
            },
          })
        }
      />
    </div>
  );
}

type AccessOptionId = "mine" | "shared" | "others";

const ACCESS_OPTIONS: Record<
  AccessOptionId,
  { label: string; relations: ResourceAccessRelation[] }
> = {
  mine: { label: "Mine", relations: ["mine"] },
  shared: { label: "Shared with me", relations: ["shared", "org"] },
  others: { label: "Admin access", relations: ["others"] },
};

const ACCESS_OPTION_IDS: AccessOptionId[] = ["mine", "shared", "others"];
