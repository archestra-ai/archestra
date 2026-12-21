"use client";

import type { archestraApiTypes } from "@archestra/shared";
import { useQueryClient } from "@tanstack/react-query";
import {
  Clock,
  Copy,
  Eye,
  EyeOff,
  MoreHorizontal,
  Pencil,
  Trash2,
  UserRound,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import {
  type ProfileLabel,
  ProfileLabels,
  type ProfileLabelsRef,
} from "@/components/agent-labels";
import { useCanSetAutoRouters } from "@/components/credential-billing/auto-routers-field";
import {
  BudgetFields,
  formatSpendCap,
  formatWholeDollars,
  type SpendCapValue,
} from "@/components/credential-billing/budget-fields";
import { ExpirySelect } from "@/components/credential-billing/expiry-select";
import { useCanSetModelPools } from "@/components/credential-billing/model-pools-field";
import { primaryKeyMappings } from "@/components/credential-billing/provider-key-data";
import { VirtualKeyAccessField } from "@/components/credential-billing/virtual-key-access-field";
import type { InitialPermissionGrant } from "@/components/initial-resource-permissions";
import { Button } from "@/components/kit/button";
import { Card, EditCard } from "@/components/kit/card";
import { CHIP_TRIGGER_CLASS, Chip } from "@/components/kit/chip";
import { ConfirmDialog } from "@/components/kit/dialog";
import { Disclosure } from "@/components/kit/disclosure";
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuSeparator,
  MenuTrigger,
} from "@/components/kit/menu";
import {
  PAGE_COLUMN_CLASS,
  PageBar,
  PageTitle,
  TitleInput,
} from "@/components/kit/page-header";
import { RecordStepper } from "@/components/kit/record-stepper";
import { CardRow, RowCard } from "@/components/kit/row-card";
import { SaveBar } from "@/components/kit/save-bar";
import { Section, SectionStack } from "@/components/kit/section";
import { UnsavedPageGuard } from "@/components/kit/unsaved-page-guard";
import Link from "@/components/link";
import type { ProviderApiKeyMappings } from "@/components/provider-key-mappings-field";
import { RemoteUserSelect } from "@/components/remote-user-select";
import { ResourceAccessSection } from "@/components/resource-access-section";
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
import { useAppName } from "@/lib/hooks/use-app-name";
import { useLlmProviderApiKeys } from "@/lib/llm-provider-api-keys.query";
import { useModelPools } from "@/lib/model-pools.query";
import { useRouter } from "@/lib/navigation";
import { useProxyCostStatistics } from "@/lib/statistics.query";
import { useManagedTeams } from "@/lib/teams/team.query";
import {
  formatRelativeTime,
  formatRelativeTimeFromNow,
} from "@/lib/utils/date-time";
import { formatCurrency } from "@/lib/utils/format-currency";
import { cn } from "@/lib/utils/tailwind";
import {
  useCreateVirtualApiKey,
  useDeleteVirtualApiKey,
  useFetchVirtualApiKeyValue,
  useUpdateVirtualApiKey,
} from "@/lib/virtual-api-keys.query";
import { useListNeighbours } from "../../_parts/list-order";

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
  const neighbours = useListNeighbours(virtualKey?.id);
  const nameInput = useRef<HTMLInputElement>(null);
  // Rename moves focus to the name once the menu has closed.
  const renameRequested = useRef(false);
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
  const closeSection = (section: SectionName) =>
    setOpenSections((prev) => {
      const next = new Set(prev);
      next.delete(section);
      return next;
    });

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
    setOpenSections(new Set());
    setRevision((r) => r + 1);
  }, [saved]);

  // A saved key comes back from the server after Save: start over from it.
  const reseedAfterSave = useRef(false);
  useEffect(() => {
    if (!reseedAfterSave.current) return;
    reseedAfterSave.current = false;
    reset();
  }, [reset]);

  // A new standard key starts with every model, including future ones. Someone
  // who cannot grant that starts with each provider's primary key instead.
  const seeded = useRef(!isNew || isPassthrough);
  useEffect(() => {
    if (seeded.current || capabilities === undefined) return;
    if (canIncludeFutureProviders) {
      seeded.current = true;
      setIncludeFuture(true);
      return;
    }
    if (providerApiKeys.length === 0) return;
    seeded.current = true;
    setMappings(primaryKeyMappings(providerApiKeys));
  }, [capabilities, canIncludeFutureProviders, providerApiKeys]);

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
  const nameProblem = !isNew && !name.trim() ? "Enter a name." : null;
  const modelsProblem = hasAccess
    ? null
    : "Choose at least one provider key, model pool or auto router.";
  const problem = nameProblem ?? modelsProblem;

  // On a failed Save or Create, show the first problem where it is.
  const showFirstProblem = () =>
    requestAnimationFrame(() =>
      document
        .querySelector("[data-field-error]")
        ?.scrollIntoView({ block: "center", behavior: "smooth" }),
    );

  // ===== Save and create =====
  const createMutation = useCreateVirtualApiKey();
  const updateMutation = useUpdateVirtualApiKey();

  const handleCreate = async () => {
    setTried(true);
    if (problem) return showFirstProblem();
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
    router.replace(`/next/llm/proxy/virtual-keys/${created.id}`);
  };

  const handleSave = async () => {
    if (!virtualKey) return;
    setTried(true);
    if (problem) return showFirstProblem();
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
  // This calendar month so far, fixed when the page opens.
  const [monthRange] = useState(() => {
    const now = new Date();
    const start = new Date(now.getFullYear(), now.getMonth(), 1);
    return `custom:${start.toISOString()}_${now.toISOString()}`;
  });
  const { data: spendStats, isError: spendUnavailable } =
    useProxyCostStatistics({
      timeframe: monthRange,
      credentialId: virtualKey?.id,
      limit: 1,
      enabled: !!virtualKey,
    });
  const monthSpend = spendUnavailable ? null : spendStats?.totals.billedCost;
  // With a cap, the spend shown is the cap's own count for its period
  // ("$4 / $500 spent this week"); without one, this calendar month's.
  const capUsage =
    virtualKey && saved.spendCap
      ? (virtualKey.spendCap?.currentUsage ?? null)
      : null;
  const cappedSpend =
    capUsage !== null && saved.spendCap ? saved.spendCap : null;
  const shownSpend = cappedSpend ? capUsage : monthSpend;
  const showSpend =
    !!virtualKey && shownSpend !== null && (cappedSpend || !saved.spendCap);
  const spendLabel = cappedSpend
    ? `spent ${SPEND_PERIOD_LABELS[cappedSpend.cleanupInterval]}`
    : "spent this month";
  const capLine =
    cappedSpend || showSpend
      ? null
      : saved.spendCap
        ? `${formatSpendCap(saved.spendCap)} spend cap`
        : "Unlimited budget";
  // Budget shows as facts with Edit; Edit opens the fields, Cancel closes
  // them again with the saved values back.
  const budgetOpen = openSections.has("Budget");
  const cancelBudget = () => {
    setBillingTeamId(saved.billingTeamId);
    setSpendCap(saved.spendCap);
    closeSection("Budget");
  };
  // A section with values starts open, as on the board.
  const labelsOpen = openSections.has("Labels") || labels.length > 0;
  // A standard key you own needs no owner chip: Who can use it lists you as
  // owner. A passthrough key has no such list, and someone else's key names
  // them, since a member may not see that list.
  const ownerChip = !virtualKey
    ? null
    : virtualKey.authorId !== currentUserId
      ? `Owned by ${virtualKey.authorName ?? "someone else"}`
      : isPassthrough
        ? "Owned by you"
        : null;

  return (
    <>
      <PageBar
        back={{ label: "LLM Proxy", href: "/next/llm/proxy" }}
        actions={
          virtualKey && (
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
                  <MenuItem
                    icon={<Pencil />}
                    onSelect={() => {
                      renameRequested.current = true;
                    }}
                  >
                    Rename
                  </MenuItem>
                  <MenuItem asChild>
                    <Link
                      href={`/llm/proxy/virtual-keys?edit=${virtualKey.id}`}
                    >
                      Open the current page
                    </Link>
                  </MenuItem>
                  <MenuSeparator />
                  <MenuItem
                    destructive
                    icon={<Trash2 />}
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
        <UnsavedPageGuard changes={changes} onSave={() => void handleSave()} />
        <PageTitle
          title={
            <TitleInput
              ref={nameInput}
              value={name}
              onChange={setName}
              placeholder={isNew ? generatedName : "Name"}
              invalid={tried && !!nameProblem}
            />
          }
          error={tried ? nameProblem : null}
          chips={
            <>
              {isNew && canChooseOwner ? (
                <RemoteUserSelect
                  size="xs"
                  // The outline button's input border is darker than a chip's, and
                  // the merge keeps both, so the chip's border must win.
                  className={cn(CHIP_TRIGGER_CLASS, "border-border!")}
                  value={effectiveOwnerId ?? ""}
                  onValueChange={setOwnerId}
                  ariaLabel="Owner"
                  // A phrase, not "Owner: Ann" (Refactoring UI: fold the label into the value).
                  icon={<UserRound aria-hidden />}
                  valuePrefix="Owned by"
                  searchPlaceholder="Choose who owns this key"
                  pinnedOption={
                    currentUserId
                      ? {
                          value: currentUserId,
                          label: `${currentUserName ?? "You"} (you)`,
                        }
                      : undefined
                  }
                />
              ) : (
                ownerChip && (
                  <Chip icon={<UserRound aria-hidden />}>{ownerChip}</Chip>
                )
              )}
              {virtualKey && (
                <Chip icon={<Clock aria-hidden />}>
                  {virtualKey.lastUsedAt
                    ? `Used ${formatRelativeTimeFromNow(virtualKey.lastUsedAt)}`
                    : "Never used"}
                </Chip>
              )}
              <ExpirySelect
                value={expiresAt}
                onChange={setExpiresAt}
                inlineLabel
                triggerSize="xs"
                triggerClassName={cn(
                  CHIP_TRIGGER_CLASS,
                  "hover:bg-accent hover:text-foreground [&_svg]:size-3.5",
                  expired &&
                    "border-destructive/40 font-medium text-destructive hover:text-destructive",
                )}
              />
            </>
          }
        />

        <div className="pt-12">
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
              <Section title="Models" error={tried ? modelsProblem : null}>
                <VirtualKeyAccessField
                  variant="card"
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
                <>
                  {/* One clean line: what's spent against the cap. Only
                      what is set shows; a missing team or cap says nothing.
                      Hidden when spend can't be read. */}
                  {showSpend && (
                    <p className="flex flex-wrap items-baseline gap-x-1">
                      <span className="font-medium tabular-nums text-strong">
                        {shownSpend === undefined
                          ? "…"
                          : formatCurrency(shownSpend)}
                        {cappedSpend && (
                          <span className="text-muted-foreground">
                            {" / "}
                            {formatWholeDollars(cappedSpend.limitValue)}
                          </span>
                        )}
                      </span>
                      <span>{spendLabel}</span>
                    </p>
                  )}
                  {(capLine || virtualKey?.billingTeam) && (
                    <p>
                      {capLine}
                      {capLine && virtualKey?.billingTeam && ", "}
                      {virtualKey?.billingTeam && (
                        <>
                          {capLine ? "billed to " : "Billed to "}
                          <span className="text-foreground">
                            {virtualKey.billingTeam.name}
                          </span>
                        </>
                      )}
                    </p>
                  )}
                </>
              }
              onEdit={() => openSection("Budget")}
              // While creating, Edit shows at once; on a saved key it waits
              // for hover.
              revealEdit={isNew}
              open={budgetOpen}
            >
              <EditCard onCancel={cancelBudget}>
                <BudgetFields
                  key={`budget-${revision}`}
                  subject="key"
                  idPrefix="next-virtual-key"
                  layout="plain"
                  billingTeamId={billingTeamId}
                  onBillingTeamIdChange={setBillingTeamId}
                  spendCap={spendCap}
                  onSpendCapChange={setSpendCap}
                  currentUsage={virtualKey?.spendCap?.currentUsage ?? null}
                  estimatedUsage={virtualKey?.spendCap?.estimatedUsage ?? false}
                />
              </EditCard>
            </Section>

            {!isPassthrough &&
              !ownerManagesAccess &&
              (virtualKey ? (
                // Draws its own kit Section, with the audience beside the
                // name.
                <div>
                  <ResourceAccessSection
                    key={`access-${revision}`}
                    resource="llmVirtualKey"
                    id={virtualKey.id}
                    labels={virtualKey.labels}
                    registerSave={(save) => {
                      permissionsSave.current = save;
                    }}
                    onDirtyChange={setPermissionsDirty}
                    variant="kit"
                  />
                </div>
              ) : (
                // Draws its own kit Section, with the audience beside the
                // name.
                <ResourceAccessSection
                  resource="llmVirtualKey"
                  grants={grants}
                  onGrantsChange={setGrants}
                  variant="kit"
                />
              ))}

            <Section
              title="Labels"
              action="Add label"
              open={labelsOpen}
              onOpen={() => openSection("Labels")}
            >
              <Card>
                <ProfileLabels
                  key={`labels-${revision}`}
                  ref={labelsRef}
                  showLabel={false}
                  description="Group LLM spend by these labels. They override billing-team labels and are captured at request start."
                  labels={labels}
                  onLabelsChange={setLabels}
                />
              </Card>
            </Section>
          </SectionStack>
        </div>

        {isNew ? (
          <SaveBar
            create={{ label: "Create key", cancelHref: "/next/llm/proxy" }}
            problem={tried ? problem : null}
            saving={createMutation.isPending}
            onSave={() => void handleCreate()}
          />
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
          <ConfirmDialog
            open={confirmDelete}
            onOpenChange={setConfirmDelete}
            title={`Delete ${virtualKey.name}?`}
            description="Apps using this key stop working right away. This cannot be undone."
            isPending={deleteMutation.isPending}
            onConfirm={async () => {
              await deleteMutation.mutateAsync({ id: virtualKey.id });
              router.push("/next/llm/proxy");
            }}
          />
        )}
      </div>
    </>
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
  // Shown once: drop the value from the cache as soon as it is read, so
  // coming back to the page later needs a reveal like any other key.
  useEffect(() => {
    queryClient.removeQueries({
      queryKey: createdValueKey(virtualKey.id),
      exact: true,
    });
  }, [queryClient, virtualKey.id]);
  const [guideOpen, setGuideOpen] = useState(false);
  const appName = useAppName();
  const isPassthrough = virtualKey.keyType === "passthrough";

  const readValue = async () =>
    value ?? (await fetchValue.mutateAsync(virtualKey.id));

  return (
    <Section
      title="Connect"
      description={
        isPassthrough
          ? `Use your own provider key through ${appName}. This key tracks the usage and spend. It works on each provider's native route.`
          : "Send requests to the base URL with this key. Works with any OpenAI-compatible client."
      }
    >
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
                  variant="ghost"
                  size="sm"
                  icon
                  type="button"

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
        <Disclosure
          title="How to connect"
          open={guideOpen}
          onOpenChange={setGuideOpen}
        >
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
        </Disclosure>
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
      variant="ghost"
      size="sm"
      icon
      type="button"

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

function possessive(name: string | null) {
  const n = name?.trim();
  if (!n) return "My";
  return n.endsWith("s") ? `${n}'` : `${n}'s`;
}

function createdValueKey(id: string) {
  return ["next", "created-virtual-key-value", id];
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
