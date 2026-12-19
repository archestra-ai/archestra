"use client";

import type { archestraApiTypes } from "@archestra/shared";
import { useQueryClient } from "@tanstack/react-query";
import {
  ChevronDown,
  Clock,
  Copy,
  Eye,
  EyeOff,
  MoreHorizontal,
  Trash2,
  User,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { AdvancedLabelsSection } from "@/components/advanced-labels-section";
import type { ProfileLabel, ProfileLabelsRef } from "@/components/agent-labels";
import { useCanSetAutoRouters } from "@/components/credential-billing/auto-routers-field";
import {
  BudgetFields,
  type SpendCapValue,
} from "@/components/credential-billing/budget-fields";
import { ExpirySelect } from "@/components/credential-billing/expiry-select";
import { useCanSetModelPools } from "@/components/credential-billing/model-pools-field";
import { primaryKeyMappings } from "@/components/credential-billing/provider-key-data";
import { VirtualKeyAccessField } from "@/components/credential-billing/virtual-key-access-field";
import { DeleteConfirmDialog } from "@/components/delete-confirm-dialog";
import type { InitialPermissionGrant } from "@/components/initial-resource-permissions";
import { CHIP_BUTTON_CLASS, Chip } from "@/components/kit/chip";
import { PageHeader, TitleInput } from "@/components/kit/page-header";
import { CardRow, RowCard } from "@/components/kit/row-card";
import { SaveBar } from "@/components/kit/save-bar";
import { Section, SectionStack } from "@/components/kit/section";
import { UnsavedPageGuard } from "@/components/kit/unsaved-page-guard";
import Link from "@/components/link";
import type { ProviderApiKeyMappings } from "@/components/provider-key-mappings-field";
import { RemoteUserSelect } from "@/components/remote-user-select";
import { ResourceAccessSection } from "@/components/resource-access-section";
import { Button } from "@/components/ui/button";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { hasUnsavedChanges } from "@/components/unsaved-changes-guard-utils";
import { useConnectionBaseUrl } from "@/components/virtual-key-connection-base-url";
import { VirtualKeyConnectionGuide } from "@/components/virtual-key-connection-guide";
import {
  useHasPermissions,
  useScopedCapabilities,
  useSession,
} from "@/lib/auth/auth.query";
import { useAvailableAutoRouters } from "@/lib/auto-routing.query";
import { copyToClipboard } from "@/lib/clipboard";
import { useFeature } from "@/lib/config/config.query";
import { useLlmProviderApiKeys } from "@/lib/llm-provider-api-keys.query";
import { useModelPools } from "@/lib/model-pools.query";
import { useRouter } from "@/lib/navigation";
import { useManagedTeams } from "@/lib/teams/team.query";
import {
  formatRelativeTime,
  formatRelativeTimeFromNow,
} from "@/lib/utils/date-time";
import { cn } from "@/lib/utils/tailwind";
import {
  useCreateVirtualApiKey,
  useDeleteVirtualApiKey,
  useFetchVirtualApiKeyValue,
  useUpdateVirtualApiKey,
} from "@/lib/virtual-api-keys.query";

type VirtualKey = NonNullable<
  archestraApiTypes.GetVirtualApiKeyResponses["200"]
>;
type KeyType = "standard" | "passthrough";

/**
 * One page for a virtual key, the same while it is created and once it
 * exists. Every section is edited in place; on an existing key one bar at the
 * bottom saves all changes together.
 */
export function VirtualKeyPage({
  keyType,
  virtualKey,
}: {
  keyType: KeyType;
  /** The saved key; omitted on the New page. */
  virtualKey?: VirtualKey;
}) {
  const isNew = !virtualKey;
  const isPassthrough = keyType === "passthrough";
  const router = useRouter();
  const queryClient = useQueryClient();
  const { data: session } = useSession();
  const currentUserId = session?.user?.id;
  const currentUserName = session?.user?.name ?? session?.user?.email ?? null;

  const { data: providerApiKeys = [] } = useLlmProviderApiKeys();
  const { data: capabilities } = useScopedCapabilities();
  const canIncludeFutureProviders =
    capabilities?.some(
      (grant) =>
        grant.resource === "llmProviderApiKey" &&
        grant.action === "use" &&
        grant.scope === "*",
    ) ?? false;
  const isKeyAdmin =
    capabilities?.some(
      (grant) =>
        grant.resource === "llmVirtualKey" &&
        grant.scope === "*" &&
        grant.action === "update",
    ) ?? false;
  const canSetModelPools = useCanSetModelPools();
  const canSetAutoRouters = useCanSetAutoRouters();
  const defaultExpirationSeconds = useFeature(
    "virtualKeyDefaultExpirationSeconds",
  );

  // The pools and routers a saved key reaches are read from each pool and
  // router, so they show through once those load.
  const { data: canReadPools } = useHasPermissions({ llmModel: ["read"] });
  const { data: pools } = useModelPools({
    enabled: !isNew && (canSetModelPools || canReadPools === true),
    toastOnError: false,
  });
  const { data: canReadRouters } = useHasPermissions({
    llmProviderApiKey: ["read"],
  });
  const { data: autoRouters } = useAvailableAutoRouters({
    enabled: !isNew && (canSetAutoRouters || canReadRouters === true),
  });
  const grantedPoolIds = useMemo(
    () =>
      virtualKey
        ? (pools ?? [])
            .filter((pool) => pool.virtualApiKeyIds.includes(virtualKey.id))
            .map((pool) => pool.id)
        : [],
    [pools, virtualKey],
  );
  const grantedRouterIds = useMemo(
    () =>
      virtualKey
        ? (autoRouters ?? [])
            .filter((r) => r.virtualApiKeyIds.includes(virtualKey.id))
            .map((r) => r.id)
        : [],
    [autoRouters, virtualKey],
  );

  // ===== The draft =====
  const saved = useMemo(
    () => savedDraft({ virtualKey, defaultExpirationSeconds }),
    [virtualKey, defaultExpirationSeconds],
  );
  const [name, setName] = useState(saved.name);
  const [expiresAt, setExpiresAt] = useState(saved.expiresAt);
  const [includeFuture, setIncludeFuture] = useState(saved.includeFuture);
  const [mappings, setMappings] = useState(saved.mappings);
  // Undefined until edited, so the saved pools and routers show through.
  const [poolIds, setPoolIds] = useState<string[]>();
  const [routerIds, setRouterIds] = useState<string[]>();
  const [billingTeamId, setBillingTeamId] = useState(saved.billingTeamId);
  const [spendCap, setSpendCap] = useState(saved.spendCap);
  const [labels, setLabels] = useState(saved.labels);
  const [grants, setGrants] = useState<InitialPermissionGrant[]>([]);
  const [ownerId, setOwnerId] = useState<string>();
  const [permissionsDirty, setPermissionsDirty] = useState(false);
  // Set by the first Save or Create, so problems show only once asked.
  const [tried, setTried] = useState(false);
  // Bumped by Discard and Save, so the parts that keep their own edits
  // (access, labels) start over from what is saved.
  const [revision, setRevision] = useState(0);
  const labelsRef = useRef<ProfileLabelsRef>(null);
  const permissionsSave = useRef<(() => Promise<void>) | null>(null);

  const [openSections, setOpenSections] = useState<Set<SectionName>>(
    () => new Set(),
  );
  const openSection = (section: SectionName) =>
    setOpenSections((prev) => new Set(prev).add(section));

  const reset = useCallback(() => {
    setName(saved.name);
    setExpiresAt(saved.expiresAt);
    setIncludeFuture(saved.includeFuture);
    setMappings(saved.mappings);
    setPoolIds(undefined);
    setRouterIds(undefined);
    setBillingTeamId(saved.billingTeamId);
    setSpendCap(saved.spendCap);
    setLabels(saved.labels);
    setPermissionsDirty(false);
    setTried(false);
    setRevision((r) => r + 1);
  }, [saved]);

  // A saved key comes back from the server after Save: start over from it.
  const reseedAfterSave = useRef(false);
  useEffect(() => {
    if (!reseedAfterSave.current) return;
    reseedAfterSave.current = false;
    reset();
  }, [reset]);

  // A new standard key starts with each provider's primary key, once the
  // provider keys have loaded.
  const seeded = useRef(!isNew || isPassthrough);
  useEffect(() => {
    if (seeded.current || providerApiKeys.length === 0) return;
    seeded.current = true;
    setMappings(primaryKeyMappings(providerApiKeys));
  }, [providerApiKeys]);

  const effectivePools = poolIds ?? grantedPoolIds;
  const effectiveRouters = routerIds ?? grantedRouterIds;

  // ===== Owner (new keys) =====
  const { data: managedTeams = [] } = useManagedTeams({
    includeDescendants: true,
  });
  const canChooseOwner =
    isNew &&
    (isKeyAdmin ||
      (!!billingTeamId &&
        managedTeams.some(
          (team) =>
            team.id === billingTeamId ||
            team.descendantTeams?.some((child) => child.id === billingTeamId),
        )));
  const effectiveOwnerId = canChooseOwner
    ? (ownerId ?? currentUserId)
    : currentUserId;
  const ownerManagesAccess = effectiveOwnerId !== currentUserId && !isKeyAdmin;

  // ===== What changed =====
  const changes = isNew
    ? []
    : changedSections({
        saved,
        draft: {
          name,
          expiresAt,
          includeFuture,
          mappings,
          billingTeamId,
          spendCap,
          labels,
        },
        poolsChanged:
          poolIds !== undefined &&
          hasUnsavedChanges([...grantedPoolIds].sort(), [...poolIds].sort()),
        routersChanged:
          routerIds !== undefined &&
          hasUnsavedChanges(
            [...grantedRouterIds].sort(),
            [...routerIds].sort(),
          ),
        permissionsDirty,
      });

  const hasAccess =
    isPassthrough ||
    includeFuture ||
    mappings.length > 0 ||
    effectivePools.length > 0 ||
    effectiveRouters.length > 0;
  const generatedName = isPassthrough
    ? "My passthrough key"
    : `${possessive(currentUserName)} virtual key`;
  const problem = !hasAccess
    ? "Choose at least one provider key, model pool or auto router"
    : !isNew && !name.trim()
      ? "Add a name"
      : null;

  // ===== Save and create =====
  const createMutation = useCreateVirtualApiKey();
  const updateMutation = useUpdateVirtualApiKey();

  const handleCreate = async () => {
    setTried(true);
    if (problem) return;
    const finalLabels = labelsRef.current?.saveUnsavedLabel() ?? labels;
    const shared = {
      name: name.trim() || generatedName,
      expiresAt: expiresAt ?? undefined,
      labels: finalLabels,
      billingTeamId: billingTeamId ?? undefined,
      spendCap: spendCap ?? undefined,
      ...(effectiveOwnerId !== currentUserId && { ownerId: effectiveOwnerId }),
    };
    const created = await createMutation
      .mutateAsync({
        data: isPassthrough
          ? { ...shared, keyType: "passthrough" }
          : {
              ...shared,
              keyType: "standard",
              includeFutureProviders: includeFuture,
              providerApiKeys: mappings,
              initialGrants: (ownerManagesAccess ? [] : grants).map(
                ({ subject, actions }) => ({ subject, actions }),
              ),
              ...(canSetModelPools && { modelPoolIds: effectivePools }),
              ...(canSetAutoRouters &&
                effectiveRouters.length > 0 && {
                  autoRouterIds: effectiveRouters,
                }),
            },
      })
      .catch(() => null);
    if (!created) return;
    // The value is shown once, on the key's page, and never put in the URL.
    if (created.value) {
      queryClient.setQueryData(createdValueKey(created.id), created.value);
    }
    router.replace(`/v2/llm/proxy/virtual-keys/${created.id}`);
  };

  const handleSave = async () => {
    if (!virtualKey) return;
    setTried(true);
    if (problem) return;
    const finalLabels = labelsRef.current?.saveUnsavedLabel() ?? labels;
    await permissionsSave.current?.();
    // Unchanged billing is left out, so saving other edits never needs the
    // permission to manage limits.
    const billing = {
      ...(billingTeamId !== saved.billingTeamId && { billingTeamId }),
      ...(hasUnsavedChanges(saved.spendCap, spendCap) && { spendCap }),
    };
    const result = await updateMutation
      .mutateAsync({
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
              includeFutureProviders: includeFuture,
              providerApiKeys: mappings,
              labels: finalLabels,
              ...billing,
              ...(poolIds !== undefined && { modelPoolIds: poolIds }),
              ...(routerIds !== undefined && { autoRouterIds: routerIds }),
            },
      })
      .catch(() => null);
    if (result) reseedAfterSave.current = true;
  };

  // ===== Delete =====
  const deleteMutation = useDeleteVirtualApiKey();
  const [confirmDelete, setConfirmDelete] = useState(false);

  // ===== Render =====
  const expired = !!expiresAt && expiresAt.getTime() < Date.now();
  const modelsSummary = describeAccess({
    includeFuture,
    providers: mappings.length,
    pools: effectivePools.length,
    routers: effectiveRouters.length,
  });
  const modelsOpen = openSections.has("Models") || (tried && !hasAccess);
  const budgetOpen = openSections.has("Budget") || !!spendCap;
  const whoOpen =
    !isNew || openSections.has("Who can use it") || grants.length > 0;
  const labelsOpen = openSections.has("Labels") || labels.length > 0;

  return (
    <div className="mx-auto w-full max-w-2xl px-6 pb-10">
      <UnsavedPageGuard isDirty={changes.length > 0} />
      <PageHeader
        crumbs={[{ label: "LLM Proxy", href: "/llm/proxy" }]}
        current={
          virtualKey?.name ??
          (isPassthrough ? "New passthrough key" : "New virtual key")
        }
        title={
          <TitleInput
            value={name}
            onChange={setName}
            placeholder={isNew ? generatedName : "Name"}
            invalid={tried && !isNew && !name.trim()}
            autoFocus={isNew}
          />
        }
        chips={
          <>
            {isNew && canChooseOwner && (
              <RemoteUserSelect
                size="xs"
                className={CHIP_BUTTON_CLASS}
                value={effectiveOwnerId ?? ""}
                onValueChange={setOwnerId}
                ariaLabel="Owner"
                pinnedOption={
                  currentUserId
                    ? {
                        value: currentUserId,
                        label: `${currentUserName ?? "You"} (you)`,
                      }
                    : undefined
                }
              />
            )}
            {isNew && !canChooseOwner && (
              <Chip icon={<User aria-hidden />}>You</Chip>
            )}
            {virtualKey && (
              <>
                <Chip icon={<User aria-hidden />}>
                  {virtualKey.authorId === currentUserId
                    ? "You"
                    : (virtualKey.authorName ?? "Someone else")}
                </Chip>
                <Chip icon={<Clock aria-hidden />}>
                  {virtualKey.lastUsedAt
                    ? `Used ${formatRelativeTimeFromNow(virtualKey.lastUsedAt)}`
                    : "Never used"}
                </Chip>
              </>
            )}
            <ExpirySelect
              value={expiresAt}
              onChange={setExpiresAt}
              inlineLabel
              triggerSize="xs"
              triggerClassName={cn(
                CHIP_BUTTON_CLASS,
                expired &&
                  "border-destructive/40 font-medium text-destructive hover:text-destructive",
              )}
            />
          </>
        }
        actions={
          virtualKey && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  type="button"
                  variant="outline"
                  size="icon-sm"
                  aria-label="More actions"
                >
                  <MoreHorizontal />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem asChild>
                  <Link href={`/llm/proxy/virtual-keys?edit=${virtualKey.id}`}>
                    Open the current page
                  </Link>
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  variant="destructive"
                  onSelect={() => setConfirmDelete(true)}
                >
                  <Trash2 />
                  Delete
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          )
        }
      />

      <div className="mt-10">
        <SectionStack>
          {virtualKey && (
            <ConnectSection
              virtualKey={virtualKey}
              canReveal={virtualKey.authorId === currentUserId}
              grantedRoutes={
                grantedPoolIds.length > 0 || grantedRouterIds.length > 0
              }
            />
          )}

          {!isPassthrough && (
            <Section
              title="Models"
              summary={modelsOpen ? undefined : modelsSummary}
              action="Choose models"
              open={modelsOpen}
              onOpen={() => openSection("Models")}
            >
              <VirtualKeyAccessField
                providerApiKeys={providerApiKeys}
                value={mappings}
                onChange={setMappings}
                includeFutureProviders={includeFuture}
                onIncludeFutureProvidersChange={(value) => {
                  setIncludeFuture(value);
                  if (value) setMappings([]);
                }}
                canIncludeFutureProviders={
                  includeFuture || canIncludeFutureProviders
                }
                modelPoolIds={effectivePools}
                onModelPoolIdsChange={setPoolIds}
                canSetModelPools={canSetModelPools}
                autoRouterIds={effectiveRouters}
                onAutoRouterIdsChange={setRouterIds}
                canSetAutoRouters={canSetAutoRouters}
              />
            </Section>
          )}

          <Section
            title="Budget"
            summary={
              spendCap
                ? undefined
                : virtualKey?.billingTeam
                  ? `Billed to ${virtualKey.billingTeam.name}`
                  : undefined
            }
            action="Set spend cap"
            open={budgetOpen}
            onOpen={() => openSection("Budget")}
          >
            <BudgetFields
              key={`budget-${revision}`}
              subject="key"
              idPrefix="v2-virtual-key"
              layout="card"
              billingTeamId={billingTeamId}
              onBillingTeamIdChange={setBillingTeamId}
              spendCap={spendCap}
              onSpendCapChange={setSpendCap}
              currentUsage={virtualKey?.spendCap?.currentUsage ?? null}
              estimatedUsage={virtualKey?.spendCap?.estimatedUsage ?? false}
            />
          </Section>

          {!isPassthrough && !ownerManagesAccess && (
            <Section
              title="Who can use it"
              summary={whoOpen ? undefined : "Only you"}
              action="Add access"
              open={whoOpen}
              onOpen={() => openSection("Who can use it")}
            >
              {virtualKey ? (
                <ResourceAccessSection
                  key={`access-${revision}`}
                  resource="llmVirtualKey"
                  id={virtualKey.id}
                  labels={virtualKey.labels}
                  registerSave={(save) => {
                    permissionsSave.current = save;
                  }}
                  onDirtyChange={setPermissionsDirty}
                />
              ) : (
                <ResourceAccessSection
                  resource="llmVirtualKey"
                  grants={grants}
                  onGrantsChange={setGrants}
                />
              )}
            </Section>
          )}

          <Section
            title="Labels"
            action="Add label"
            open={labelsOpen}
            onOpen={() => openSection("Labels")}
          >
            <AdvancedLabelsSection
              key={`labels-${revision}`}
              attributionSource="credential"
              ref={labelsRef}
              labels={labels}
              onLabelsChange={setLabels}
            />
          </Section>
        </SectionStack>
      </div>

      {isNew ? (
        <div className="sticky bottom-0 z-10 mt-10 flex items-center justify-between gap-4 border-t bg-background py-4">
          <Button asChild variant="outline" size="sm">
            <Link href="/llm/proxy">Cancel</Link>
          </Button>
          <div className="flex items-center gap-3">
            {tried && problem && (
              <span role="alert" className="text-sm text-destructive">
                {problem}
              </span>
            )}
            <Button
              type="button"
              size="sm"
              disabled={createMutation.isPending}
              onClick={() => void handleCreate()}
            >
              Create key
            </Button>
          </div>
        </div>
      ) : (
        <SaveBar
          changes={changes}
          problem={tried ? problem : null}
          saving={updateMutation.isPending}
          onDiscard={reset}
          onSave={() => void handleSave()}
        />
      )}

      {virtualKey && (
        <DeleteConfirmDialog
          open={confirmDelete}
          onOpenChange={setConfirmDelete}
          title={`Delete ${virtualKey.name}?`}
          description="Apps using this key stop working right away. This cannot be undone."
          isPending={deleteMutation.isPending}
          onConfirm={async () => {
            await deleteMutation.mutateAsync({ id: virtualKey.id });
            router.push("/llm/proxy/virtual-keys");
          }}
        />
      )}
    </div>
  );
}

// ===== Connect =====

/**
 * How to use the key: the base URL, the key itself, and the full guide on
 * request. A key just created shows its value; later only its author can
 * reveal it again.
 */
function ConnectSection({
  virtualKey,
  canReveal,
  grantedRoutes,
}: {
  virtualKey: VirtualKey;
  canReveal: boolean;
  grantedRoutes: boolean;
}) {
  const queryClient = useQueryClient();
  const connectionBaseUrl = useConnectionBaseUrl();
  const fetchValue = useFetchVirtualApiKeyValue();
  const justCreated = queryClient.getQueryData<string>(
    createdValueKey(virtualKey.id),
  );
  const [value, setValue] = useState<string | null>(justCreated ?? null);
  const [shown, setShown] = useState(!!justCreated);
  const [guideOpen, setGuideOpen] = useState(false);
  const isPassthrough = virtualKey.keyType === "passthrough";

  const readValue = async () =>
    value ?? (await fetchValue.mutateAsync(virtualKey.id));

  return (
    <Section title="Connect">
      <RowCard>
        {!isPassthrough && (
          <CardRow
            label="Base URL"
            mono
            value={`${connectionBaseUrl}/unified-model`}
            actions={
              <CopyIconButton
                label="Copy base URL"
                read={async () => `${connectionBaseUrl}/unified-model`}
              />
            }
          />
        )}
        <CardRow
          label="Key"
          mono
          value={shown && value ? value : `${virtualKey.tokenStart}…`}
          actions={
            (canReveal || value) && (
              <>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label={shown ? "Hide key" : "Show key"}
                  disabled={fetchValue.isPending}
                  onClick={async () => {
                    if (shown) return setShown(false);
                    const v = await readValue();
                    if (!v) return;
                    setValue(v);
                    setShown(true);
                  }}
                >
                  {shown ? <EyeOff /> : <Eye />}
                </Button>
                <CopyIconButton label="Copy key" read={readValue} />
              </>
            )
          }
        />
        <Collapsible open={guideOpen} onOpenChange={setGuideOpen}>
          <CollapsibleTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              className="h-11 w-full justify-start gap-2 rounded-none px-4 font-medium"
            >
              <ChevronDown
                aria-hidden
                className={cn(
                  "transition-transform",
                  !guideOpen && "-rotate-90",
                )}
              />
              How to connect
            </Button>
          </CollapsibleTrigger>
          <CollapsibleContent className="border-t p-4">
            <VirtualKeyConnectionGuide
              keyValue={value ?? undefined}
              keyType={virtualKey.keyType}
              mappedProviderKeys={virtualKey.providerApiKeys}
              includeFutureProviders={virtualKey.includeFutureProviders}
              hasGrantedRoutes={grantedRoutes}
              connectionBaseUrl={connectionBaseUrl}
              name={virtualKey.name}
              expiration={formatRelativeTime(virtualKey.expiresAt)}
              visibleTo={null}
              virtualApiKeyId={virtualKey.id}
            />
          </CollapsibleContent>
        </Collapsible>
      </RowCard>
    </Section>
  );
}

function CopyIconButton({
  label,
  read,
}: {
  label: string;
  read: () => Promise<string | null>;
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-xs"
      aria-label={label}
      onClick={async () => {
        const v = await read();
        if (!v) return;
        await copyToClipboard(v);
        toast.success("Copied");
      }}
    >
      <Copy />
    </Button>
  );
}

// ===== Helpers =====

type SectionName = "Models" | "Budget" | "Who can use it" | "Labels";

type Draft = {
  name: string;
  expiresAt: Date | null;
  includeFuture: boolean;
  mappings: ProviderApiKeyMappings;
  billingTeamId: string | null;
  spendCap: SpendCapValue;
  labels: ProfileLabel[];
};

function savedDraft({
  virtualKey,
  defaultExpirationSeconds,
}: {
  virtualKey: VirtualKey | undefined;
  defaultExpirationSeconds: number | null | undefined;
}): Draft {
  if (!virtualKey) {
    const seconds =
      defaultExpirationSeconds === undefined
        ? 30 * 24 * 60 * 60
        : defaultExpirationSeconds;
    return {
      name: "",
      expiresAt:
        seconds === null ? null : new Date(Date.now() + seconds * 1000),
      includeFuture: false,
      mappings: [],
      billingTeamId: null,
      spendCap: null,
      labels: [],
    };
  }
  return {
    name: virtualKey.name,
    expiresAt: virtualKey.expiresAt ? new Date(virtualKey.expiresAt) : null,
    includeFuture: virtualKey.includeFutureProviders,
    mappings: virtualKey.providerApiKeys.map(
      ({ provider, providerApiKeyId }) => ({ provider, providerApiKeyId }),
    ),
    billingTeamId: virtualKey.billingTeamId,
    spendCap: virtualKey.spendCap
      ? {
          limitValue: virtualKey.spendCap.limitValue,
          cleanupInterval: virtualKey.spendCap.cleanupInterval,
        }
      : null,
    labels: virtualKey.labels,
  };
}

/** The names of the sections whose draft differs from the saved key. */
function changedSections({
  saved,
  draft,
  poolsChanged,
  routersChanged,
  permissionsDirty,
}: {
  saved: Draft;
  draft: Draft;
  poolsChanged: boolean;
  routersChanged: boolean;
  permissionsDirty: boolean;
}): string[] {
  const differs = (a: unknown, b: unknown) => hasUnsavedChanges(a, b);
  const sortMappings = (m: ProviderApiKeyMappings) =>
    [...m].sort((a, b) => a.provider.localeCompare(b.provider));
  const labelPairs = (l: ProfileLabel[]) =>
    l.map(({ key, value }) => [key, value]);
  return [
    differs(saved.name, draft.name.trim()) && "Name",
    differs(
      saved.expiresAt?.getTime() ?? null,
      draft.expiresAt?.getTime() ?? null,
    ) && "Expiry",
    (differs(
      [saved.includeFuture, sortMappings(saved.mappings)],
      [draft.includeFuture, sortMappings(draft.mappings)],
    ) ||
      poolsChanged ||
      routersChanged) &&
      "Models",
    differs(
      [saved.billingTeamId, saved.spendCap],
      [draft.billingTeamId, draft.spendCap],
    ) && "Budget",
    permissionsDirty && "Who can use it",
    differs(labelPairs(saved.labels), labelPairs(draft.labels)) && "Labels",
  ].filter((name): name is string => typeof name === "string");
}

function describeAccess({
  includeFuture,
  providers,
  pools,
  routers,
}: {
  includeFuture: boolean;
  providers: number;
  pools: number;
  routers: number;
}): string {
  if (includeFuture) return "All providers, including future ones";
  const parts = [
    providers > 0 && plural(providers, "provider"),
    pools > 0 && plural(pools, "model pool"),
    routers > 0 && plural(routers, "auto router"),
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(", ") : "None yet";
}

function plural(n: number, noun: string) {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}

function possessive(name: string | null) {
  const n = name?.trim();
  if (!n) return "My";
  return n.endsWith("s") ? `${n}'` : `${n}'s`;
}

function createdValueKey(id: string) {
  return ["v2", "created-virtual-key-value", id];
}
