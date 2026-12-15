"use client";

import type { archestraApiTypes } from "@archestra/shared";
import { KeyRound, Loader2 } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AdvancedLabelsSection } from "@/components/advanced-labels-section";
import { AdvancedSection } from "@/components/advanced-section";
import type { ProfileLabel, ProfileLabelsRef } from "@/components/agent-labels";
import { formatExpiration } from "@/components/create-virtual-key-dialog";
import {
  AutoRoutersField,
  useCanSetAutoRouters,
} from "@/components/credential-billing/auto-routers-field";
import {
  BudgetFields,
  type SpendCapValue,
} from "@/components/credential-billing/budget-fields";
import { CreatedByHeader } from "@/components/credential-billing/created-by-header";
import {
  ModelPoolsField,
  useCanSetModelPools,
} from "@/components/credential-billing/model-pools-field";
import { ProviderKeyList } from "@/components/credential-billing/provider-key-list";
import { ExpirationDateTimeField } from "@/components/expiration-date-time-field";
import { ProviderAccessField } from "@/components/provider-access-field";
import type { ProviderApiKeyMappings } from "@/components/provider-key-mappings-field";
import { ResourceAccessSection } from "@/components/resource-access-section";
import { TabbedDialogShell } from "@/components/tabbed-dialog-shell";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { DialogCancelButton } from "@/components/unsaved-changes-guard";
import { hasUnsavedChanges } from "@/components/unsaved-changes-guard-utils";
import { useConnectionBaseUrl } from "@/components/virtual-key-connection-base-url";
import { VirtualKeyConnectionGuide } from "@/components/virtual-key-connection-guide";
import {
  useHasPermissions,
  useScopedCapabilities,
} from "@/lib/auth/auth.query";
import { useAvailableAutoRouters } from "@/lib/auto-routing.query";
import { useLlmProviderApiKeys } from "@/lib/llm-provider-api-keys.query";
import { useModelPools } from "@/lib/model-pools.query";
import { useTeamAccess } from "@/lib/teams/team-access";
import { useMyTeams } from "@/lib/teams/team.query";
import { useUpdateVirtualApiKey } from "@/lib/virtual-api-keys.query";

export type EditableVirtualKey =
  archestraApiTypes.GetAllVirtualApiKeysResponses["200"]["data"][number];

export function EditVirtualKeyDialog({
  virtualKey,
  onOpenChange,
}: {
  virtualKey: EditableVirtualKey | null;
  onOpenChange: (open: boolean) => void;
}) {
  const { data: capabilities } = useScopedCapabilities();
  const canIncludeFutureProviders =
    capabilities?.some(
      (grant) =>
        grant.resource === "llmProviderApiKey" &&
        grant.action === "use" &&
        grant.scope === "*",
    ) ?? false;
  const updateMutation = useUpdateVirtualApiKey();
  const connectionBaseUrl = useConnectionBaseUrl();
  const { data: providerApiKeys = [] } = useLlmProviderApiKeys();
  const [name, setName] = useState("");
  const [expiresAt, setExpiresAt] = useState<Date | null>(null);
  const [labels, setLabels] = useState<ProfileLabel[]>([]);
  const [includeFutureProviders, setIncludeFutureProviders] = useState(false);
  const [providerApiKeyIds, setProviderApiKeyIds] =
    useState<ProviderApiKeyMappings>([]);
  const [billingTeamId, setBillingTeamId] = useState<string | null>(null);
  const [spendCap, setSpendCap] = useState<SpendCapValue>(null);
  // Undefined until edited, so the pools this key already reaches show
  // through once they load.
  const [modelPoolIds, setModelPoolIds] = useState<string[]>();
  const canSetModelPools = useCanSetModelPools();
  const { data: canReadPools } = useHasPermissions({ llmModel: ["read"] });
  const { data: pools, isLoading: poolsLoading } = useModelPools({
    enabled: canSetModelPools || canReadPools === true,
    toastOnError: false,
  });
  const grantedPoolIds = useMemo(
    () =>
      (pools ?? [])
        .filter((pool) =>
          virtualKey ? pool.virtualApiKeyIds.includes(virtualKey.id) : false,
        )
        .map((pool) => pool.id),
    [pools, virtualKey],
  );
  const modelPoolsChanged =
    modelPoolIds !== undefined &&
    hasUnsavedChanges(
      { ids: [...grantedPoolIds].sort() },
      { ids: [...modelPoolIds].sort() },
    );
  // Undefined until edited, like the pools.
  const [autoRouterIds, setAutoRouterIds] = useState<string[]>();
  const canSetAutoRouters = useCanSetAutoRouters();
  const { data: canReadRouters } = useHasPermissions({
    llmProviderApiKey: ["read"],
  });
  const { data: autoRouters, isLoading: routersLoading } =
    useAvailableAutoRouters({
      enabled: canSetAutoRouters || canReadRouters === true,
    });
  const grantedRouterIds = useMemo(
    () =>
      (autoRouters ?? [])
        .filter((router) =>
          virtualKey ? router.virtualApiKeyIds.includes(virtualKey.id) : false,
        )
        .map((router) => router.id),
    [autoRouters, virtualKey],
  );
  const autoRoutersChanged =
    autoRouterIds !== undefined &&
    hasUnsavedChanges(
      { ids: [...grantedRouterIds].sort() },
      { ids: [...autoRouterIds].sort() },
    );
  const { data: myTeams = [] } = useMyTeams({ includeDescendants: true });
  const { holds: holdsOnTeam } = useTeamAccess();
  const canManageTeamCap =
    !!virtualKey?.billingTeamId &&
    myTeams.some(
      (team) =>
        holdsOnTeam(team.id, "update") &&
        (team.id === virtualKey.billingTeamId ||
          team.descendantTeams?.some(
            (child) => child.id === virtualKey.billingTeamId,
          )),
    );
  const { data: canManageLimits } = useHasPermissions({
    llmLimit: ["update", "delete"],
  });
  const initialSnapshotRef = useRef<Record<string, unknown> | null>(null);
  const labelsRef = useRef<ProfileLabelsRef>(null);
  // The permissions section keeps its edits in its own form. This dialog's
  // Save Changes is the only Save on screen, so it has to commit them too.
  const permissionsSave = useRef<(() => Promise<void>) | null>(null);
  const registerPermissionsSave = useCallback(
    (save: (() => Promise<void>) | null) => {
      permissionsSave.current = save;
    },
    [],
  );
  // Permission edits live outside this dialog's own snapshot, so the unsaved
  // guard and the Save button need to hear about them separately.
  const [permissionsDirty, setPermissionsDirty] = useState(false);
  const [activeSection, setActiveSection] = useState<EditSection>("general");

  useEffect(() => {
    if (!virtualKey) return;
    setActiveSection("general");
    const initialExpiresAt = virtualKey.expiresAt
      ? new Date(virtualKey.expiresAt)
      : null;
    const initialProviderApiKeyIds = virtualKey.providerApiKeys.map(
      ({ provider, providerApiKeyId }) => ({ provider, providerApiKeyId }),
    );
    setName(virtualKey.name);
    setIncludeFutureProviders(virtualKey.includeFutureProviders);
    setLabels(virtualKey.labels);
    setExpiresAt(initialExpiresAt);
    setProviderApiKeyIds(initialProviderApiKeyIds);
    const initialSpendCap = toSpendCapValue(virtualKey.spendCap);
    setBillingTeamId(virtualKey.billingTeamId);
    setSpendCap(initialSpendCap);
    setModelPoolIds(undefined);
    setAutoRouterIds(undefined);
    initialSnapshotRef.current = {
      name: virtualKey.name,
      includeFutureProviders: virtualKey.includeFutureProviders,
      expiresAt: initialExpiresAt,
      providerApiKeyIds: initialProviderApiKeyIds,
      labels: virtualKey.labels,
      billingTeamId: virtualKey.billingTeamId,
      spendCap: initialSpendCap,
    };
  }, [virtualKey]);

  const isPassthrough = virtualKey?.keyType === "passthrough";
  const handleUpdate = useCallback(async () => {
    if (!virtualKey || !name.trim()) return;
    const finalLabels = labelsRef.current?.saveUnsavedLabel() ?? labels;
    await permissionsSave.current?.();
    // Unchanged billing is left out, so saving other edits never needs the
    // permission to manage limits.
    const initial = initialSnapshotRef.current;
    const billing = {
      ...(billingTeamId !== initial?.billingTeamId && { billingTeamId }),
      ...(hasUnsavedChanges(
        { spendCap: initial?.spendCap ?? null },
        { spendCap },
      ) && { spendCap }),
    };
    const result = await updateMutation.mutateAsync({
      id: virtualKey.id,
      data: isPassthrough
        ? {
            name: name.trim(),
            keyType: "passthrough",
            expiresAt: expiresAt ?? undefined,
            labels: finalLabels,
            ...billing,
          }
        : {
            name: name.trim(),
            keyType: "standard",
            expiresAt: expiresAt ?? undefined,
            includeFutureProviders,
            providerApiKeys: providerApiKeyIds,
            labels: finalLabels,
            ...billing,
            ...(modelPoolsChanged && { modelPoolIds }),
            ...(autoRoutersChanged && { autoRouterIds }),
          },
    });
    if (result) onOpenChange(false);
  }, [
    expiresAt,
    isPassthrough,
    labels,
    name,
    onOpenChange,
    includeFutureProviders,
    providerApiKeyIds,
    updateMutation,
    virtualKey,
    billingTeamId,
    spendCap,
    modelPoolIds,
    modelPoolsChanged,
    autoRouterIds,
    autoRoutersChanged,
  ]);

  if (!virtualKey) return null;
  const hasModelPools =
    (modelPoolIds ?? grantedPoolIds).length > 0 ||
    // A key owner need not be a pool manager. Keep metadata edits possible
    // without fetching its pools; the server validates the retained grants.
    (!canSetModelPools &&
      modelPoolIds === undefined &&
      !virtualKey.includeFutureProviders &&
      virtualKey.providerApiKeys.length === 0);
  const hasAutoRouters =
    (autoRouterIds ?? grantedRouterIds).length > 0 ||
    // Same as the pools: an owner who cannot list routers keeps the key's own.
    (!canSetAutoRouters &&
      autoRouterIds === undefined &&
      modelPoolIds === undefined &&
      !virtualKey.includeFutureProviders &&
      virtualKey.providerApiKeys.length === 0);
  const standardReady =
    includeFutureProviders ||
    providerApiKeyIds.length > 0 ||
    hasModelPools ||
    hasAutoRouters;
  const canSubmit =
    name.trim().length > 0 &&
    (isPassthrough || standardReady) &&
    !updateMutation.isPending;
  const isDirty =
    permissionsDirty ||
    modelPoolsChanged ||
    autoRoutersChanged ||
    (initialSnapshotRef.current !== null &&
      hasUnsavedChanges(initialSnapshotRef.current, {
        name,
        expiresAt,
        includeFutureProviders,
        providerApiKeyIds,
        labels,
        billingTeamId,
        spendCap,
      }));
  const providerCount = providerApiKeyIds.length;

  return (
    <TabbedDialogShell
      open
      onOpenChange={onOpenChange}
      title={virtualKey.name}
      description={
        isPassthrough
          ? "Update the passthrough virtual key name, budget, and expiration."
          : "Update the standard virtual key's provider keys, budget, and who can reach it."
      }
      sidebarLabel={name || "Virtual key"}
      sidebarDescription={
        isPassthrough ? "Passthrough virtual key" : "Virtual key"
      }
      sidebarIcon={<KeyRound className="h-4 w-4 text-muted-foreground" />}
      isDirty={isDirty}
      activeSection={activeSection}
      navItems={[
        {
          id: "general",
          label: "General",
          status: expiresAt
            ? `Expires ${formatExpiration(expiresAt)}`
            : "Never expires",
        },
        ...(isPassthrough
          ? []
          : [
              {
                id: "keys" as const,
                label: "Provider keys",
                status: `${providerCount} ${providerCount === 1 ? "provider" : "providers"}`,
              },
            ]),
        { id: "connect", label: "Connect", status: "Code samples" },
      ]}
      onActiveSectionChange={setActiveSection}
      onSubmit={() => {
        if (canSubmit) void handleUpdate();
      }}
      headerExtra={
        <CreatedByHeader
          createdBy={virtualKey.createdBy}
          createdAt={virtualKey.createdAt}
        />
      }
      footer={
        activeSection === "connect" && !isDirty ? (
          <DialogCancelButton>Close</DialogCancelButton>
        ) : (
          <>
            <DialogCancelButton>Cancel</DialogCancelButton>
            <Button type="submit" disabled={!canSubmit}>
              {updateMutation.isPending && (
                <Loader2 className="h-4 w-4 animate-spin" />
              )}
              <span>Save Changes</span>
            </Button>
          </>
        )
      }
    >
      <div hidden={activeSection !== "general"} className="space-y-4">
        <div className="space-y-2">
          <Label htmlFor="edit-virtual-key-name">Name</Label>
          <Input
            id="edit-virtual-key-name"
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
        </div>
        <ExpirationDateTimeField
          value={expiresAt}
          onChange={setExpiresAt}
          noExpirationText="Key will never expire"
          formatExpiration={formatExpiration}
        />
        {!isPassthrough && (
          <ResourceAccessSection
            resource="llmVirtualKey"
            id={virtualKey.id}
            registerSave={registerPermissionsSave}
            onDirtyChange={setPermissionsDirty}
          />
        )}
        <AdvancedSection key={virtualKey.id} keepMounted>
          <BudgetFields
            subject="key"
            idPrefix="edit-virtual-key"
            billingTeamId={billingTeamId}
            onBillingTeamIdChange={setBillingTeamId}
            spendCap={spendCap}
            onSpendCapChange={setSpendCap}
            capLocked={
              !!virtualKey.spendCap && !canManageLimits && !canManageTeamCap
            }
            currentUsage={virtualKey.spendCap?.currentUsage ?? null}
            estimatedUsage={virtualKey.spendCap?.estimatedUsage ?? false}
          />
          <AdvancedLabelsSection
            attributionSource="credential"
            ref={labelsRef}
            labels={labels}
            onLabelsChange={setLabels}
          />
        </AdvancedSection>
      </div>
      {!isPassthrough && (
        <div hidden={activeSection !== "keys"} className="space-y-4">
          <p className="text-sm text-muted-foreground">
            <span>Choose which providers this virtual key can use.</span>
          </p>
          <ProviderAccessField
            surface="edit"
            canIncludeFutureProviders={
              includeFutureProviders || canIncludeFutureProviders
            }
            includeFutureProviders={includeFutureProviders}
            onIncludeFutureProvidersChange={(value) => {
              setIncludeFutureProviders(value);
              if (value) setProviderApiKeyIds([]);
            }}
            current={
              <ProviderKeyList
                alwaysOpen
                emptyLabel={
                  includeFutureProviders
                    ? "Uses primary API keys — add a provider to choose a different key"
                    : "No providers selected — add one below"
                }
                value={providerApiKeyIds}
                onChange={setProviderApiKeyIds}
                providerApiKeys={providerApiKeys}
              />
            }
          />
          {canSetModelPools && (
            <ModelPoolsField
              value={modelPoolIds ?? grantedPoolIds}
              onChange={setModelPoolIds}
            />
          )}
          {canSetAutoRouters && !isPassthrough && (
            <AutoRoutersField
              value={autoRouterIds ?? grantedRouterIds}
              onChange={setAutoRouterIds}
            />
          )}
        </div>
      )}
      {activeSection === "connect" && (
        <VirtualKeyConnectionGuide
          keyType={virtualKey.keyType}
          mappedProviderKeys={virtualKey.providerApiKeys}
          includeFutureProviders={virtualKey.includeFutureProviders}
          hasGrantedRoutes={
            grantedPoolIds.length > 0 ||
            grantedRouterIds.length > 0 ||
            // Preserve the guide for legacy pool/router-only keys when this
            // viewer cannot confirm the routes. If both lists have loaded,
            // don't infer a grant: the last pool, router or provider may have
            // been deleted after the key was saved.
            ((pools === undefined || autoRouters === undefined) &&
              virtualKey.keyType === "standard" &&
              !virtualKey.includeFutureProviders &&
              virtualKey.providerApiKeys.length === 0)
          }
          routesPending={poolsLoading || routersLoading}
          routesUnavailable={
            virtualKey.keyType === "standard" &&
            (pools === undefined || autoRouters === undefined)
          }
          connectionBaseUrl={connectionBaseUrl}
          name={virtualKey.name}
          expiration={formatExpiration(virtualKey.expiresAt)}
          visibleTo={null}
          virtualApiKeyId={virtualKey.id}
        />
      )}
    </TabbedDialogShell>
  );
}

type EditSection = "general" | "keys" | "connect";

function toSpendCapValue(cap: EditableVirtualKey["spendCap"]): SpendCapValue {
  return cap
    ? { limitValue: cap.limitValue, cleanupInterval: cap.cleanupInterval }
    : null;
}
