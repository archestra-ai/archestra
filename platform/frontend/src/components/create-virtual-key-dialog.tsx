"use client";

import { type archestraApiTypes, E2eTestId } from "@archestra/shared";
import { Check, Loader2 } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AdvancedLabelsSection } from "@/components/advanced-labels-section";
import { AdvancedSection } from "@/components/advanced-section";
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
import { FormDialog } from "@/components/form-dialog";
import type { InitialPermissionGrant } from "@/components/initial-resource-permissions";
import type { LlmProviderApiKeyResponse } from "@/components/llm-provider-api-key-form";
import type { ProviderApiKeyMappings } from "@/components/provider-key-mappings-field";
import { RemoteUserSelect } from "@/components/remote-user-select";
import { ResourceAccessSection } from "@/components/resource-access-section";
import { Button } from "@/components/ui/button";
import { DialogBody, DialogStickyFooter } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { DialogCancelButton } from "@/components/unsaved-changes-guard";
import { hasUnsavedChanges } from "@/components/unsaved-changes-guard-utils";
import { useConnectionBaseUrl } from "@/components/virtual-key-connection-base-url";
import { VirtualKeyConnectionGuide } from "@/components/virtual-key-connection-guide";
import { useScopedCapabilities, useSession } from "@/lib/auth/auth.query";
import { copyToClipboard } from "@/lib/clipboard";
import { useFeature } from "@/lib/config/config.query";
import { useLlmProviderApiKeys } from "@/lib/llm-provider-api-keys.query";
import { useTeamAccess } from "@/lib/teams/team-access";
import { useTeams } from "@/lib/teams/team.query";
import { formatRelativeTime } from "@/lib/utils/date-time";
import {
  useAllVirtualApiKeys,
  useCreateVirtualApiKey,
} from "@/lib/virtual-api-keys.query";

export type VirtualKeyType = NonNullable<
  archestraApiTypes.CreateVirtualApiKeyData["body"]["keyType"]
>;
type VirtualKeySummary =
  archestraApiTypes.GetAllVirtualApiKeysResponses["200"]["data"][number];
export type CreatedVirtualKey =
  archestraApiTypes.CreateVirtualApiKeyResponses["200"];

/**
 * Self-contained variant for resource connection surfaces: gathers the option
 * data the form needs.
 */
export function CreateVirtualKeyDialogWithData({
  open,
  onOpenChange,
  keyType,
  initialProviderApiKeys,
  onCreated,
  targetLabel,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  keyType: VirtualKeyType;
  /** What the key is for, named in the title (e.g. "Unified Model API"). */
  targetLabel?: string;
  /**
   * Provider keys the new key starts mapped to (standard keys only). Omitted,
   * it starts with the primary key of every provider.
   */
  initialProviderApiKeys?: ProviderApiKeyMappings;
  /**
   * Hands the created key to the caller, which shows its value itself; the
   * dialog then closes instead of switching to its own reveal view.
   */
  onCreated?: (key: CreatedVirtualKey) => void;
}) {
  const { data: apiKeys = [] } = useLlmProviderApiKeys({ enabled: open });
  const { data: session } = useSession();
  const connectionBaseUrl = useConnectionBaseUrl();
  const { data: existingKeys } = useAllVirtualApiKeys({
    keyType,
    everyPage: true,
    enabled: open && keyType === "standard",
    toastOnError: false,
  });
  const defaultExpirationSeconds = useFeature(
    "virtualKeyDefaultExpirationSeconds",
  );

  return (
    <CreateVirtualKeyDialog
      open={open}
      onOpenChange={onOpenChange}
      keyType={keyType}
      parentableKeys={apiKeys}
      connectionBaseUrl={connectionBaseUrl}
      defaultExpirationSeconds={
        defaultExpirationSeconds === undefined
          ? 30 * 24 * 60 * 60
          : defaultExpirationSeconds
      }
      currentUser={
        session?.user
          ? {
              id: session.user.id,
              name: session.user.name ?? session.user.email ?? null,
            }
          : null
      }
      existingKeys={existingKeys?.data ?? []}
      initialProviderApiKeys={initialProviderApiKeys}
      onCreated={onCreated}
      targetLabel={targetLabel}
    />
  );
}

export function CreateVirtualKeyDialog({
  open,
  onOpenChange,
  keyType,
  parentableKeys,
  connectionBaseUrl,
  defaultExpirationSeconds,
  currentUser,
  existingKeys,
  initialProviderApiKeys,
  onCreated,
  targetLabel,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  keyType: VirtualKeyType;
  parentableKeys: LlmProviderApiKeyResponse[];
  connectionBaseUrl: string;
  defaultExpirationSeconds: number | null;
  currentUser: { id: string; name: string | null } | null;
  existingKeys: VirtualKeySummary[];
  initialProviderApiKeys?: ProviderApiKeyMappings;
  onCreated?: (key: CreatedVirtualKey) => void;
  targetLabel?: string;
}) {
  const createMutation = useCreateVirtualApiKey();

  const { data: capabilities } = useScopedCapabilities();
  const canIncludeFutureProviders =
    capabilities?.some(
      (grant) =>
        grant.resource === "llmProviderApiKey" &&
        grant.action === "use" &&
        grant.scope === "*",
    ) ?? false;
  const [newKeyName, setNewKeyName] = useState("");
  const [expiresAt, setExpiresAt] = useState<Date | null>(null);
  const [billingTeamId, setBillingTeamId] = useState<string | null>(null);
  const [spendCap, setSpendCap] = useState<SpendCapValue>(null);
  const [includeFutureProviders, setIncludeFutureProviders] = useState(false);
  const [providerApiKeyIds, setProviderApiKeyIds] =
    useState<ProviderApiKeyMappings>([]);
  const [grants, setGrants] = useState<InitialPermissionGrant[]>([]);
  const [modelPoolIds, setModelPoolIds] = useState<string[]>([]);
  const canSetModelPools = useCanSetModelPools();
  const [autoRouterIds, setAutoRouterIds] = useState<string[]>([]);
  const canSetAutoRouters = useCanSetAutoRouters();
  const [labels, setLabels] = useState<ProfileLabel[]>([]);
  const labelsRef = useRef<ProfileLabelsRef>(null);
  const [createdKey, setCreatedKey] = useState<{
    key: CreatedVirtualKey;
    hasGrantedRoutes: boolean;
    /** Someone else owns it, so only they can copy it again later. */
    ownedByOther: boolean;
  } | null>(null);
  // After creating: the key and Copy first, the connection guide on request.
  const [showGuide, setShowGuide] = useState(false);
  const revealedKey = createdKey?.key;
  const createdKeyValue = revealedKey?.value ?? null;

  // False so a dialog mounted already open is seeded too.
  const prevOpenRef = useRef(false);
  // Read when the dialog opens, not tracked: the form is seeded once per
  // opening, and a re-render with a new array must not wipe the user's edits.
  const initialProviderApiKeysRef = useRef(initialProviderApiKeys);
  initialProviderApiKeysRef.current = initialProviderApiKeys;
  const parentableKeysRef = useRef(parentableKeys);
  parentableKeysRef.current = parentableKeys;
  // Whether the provider keys are seeded for this opening. Without an initial
  // mapping they start as every provider's primary key, which can only be
  // done once the caller's keys have loaded.
  const providerKeysSeededRef = useRef(false);
  const initialSnapshotRef = useRef<Record<string, unknown> | null>(null);
  const generatedNameRef = useRef("");

  const isPassthrough = keyType === "passthrough";
  const [ownerId, setOwnerId] = useState<string | undefined>();
  const { data: readableTeams = [] } = useTeams({ includeMembers: false });
  const { holds: holdsOnTeam } = useTeamAccess();
  const isKeyAdmin = capabilities?.some(
    (grant) =>
      grant.resource === "llmVirtualKey" &&
      grant.scope === "*" &&
      grant.action === "update",
  );
  const canChooseOwner =
    isKeyAdmin ||
    (!!billingTeamId &&
      readableTeams.some(
        (team) =>
          holdsOnTeam(team.id, "update") &&
          (team.id === billingTeamId ||
            team.descendantTeams?.some((child) => child.id === billingTeamId)),
      ));
  const effectiveOwnerId = canChooseOwner
    ? (ownerId ?? currentUser?.id)
    : currentUser?.id;
  const ownerManagesAccess =
    effectiveOwnerId !== currentUser?.id && !isKeyAdmin;
  const effectiveOwnerName =
    effectiveOwnerId === currentUser?.id ? currentUser?.name : undefined;
  const generatedName = useMemo(
    () =>
      isPassthrough
        ? ""
        : getGeneratedVirtualKeyName({
            ownerId: effectiveOwnerId,
            ownerName: effectiveOwnerName,
            existingKeys,
          }),
    [effectiveOwnerId, effectiveOwnerName, existingKeys, isPassthrough],
  );

  useEffect(() => {
    const wasOpen = prevOpenRef.current;
    prevOpenRef.current = open;
    if (open && !wasOpen) {
      setCreatedKey(null);
      setShowGuide(false);
      setOwnerId(undefined);
      setIncludeFutureProviders(false);
      const initialExpiresAt = computeDefaultExpiresAt(
        defaultExpirationSeconds,
      );
      setNewKeyName(generatedName);
      generatedNameRef.current = generatedName;
      setExpiresAt(initialExpiresAt);

      const given = initialProviderApiKeysRef.current;
      const initialMappings = isPassthrough
        ? []
        : (given ?? primaryKeyMappings(parentableKeysRef.current));
      providerKeysSeededRef.current =
        isPassthrough ||
        given !== undefined ||
        parentableKeysRef.current.length > 0;
      setProviderApiKeyIds(initialMappings);
      setBillingTeamId(null);
      setSpendCap(null);
      setGrants([]);
      setModelPoolIds([]);
      setAutoRouterIds([]);
      setLabels([]);
      initialSnapshotRef.current = {
        keyType,
        includeFutureProviders: false,
        newKeyName: generatedName,
        expiresAt: initialExpiresAt,
        providerApiKeyIds: initialMappings,
        billingTeamId: null,
        spendCap: null,
        grants: [],
        modelPoolIds: [],
        autoRouterIds: [],
        labels: [],
        ownerId: undefined,
      };
    }
  }, [open, defaultExpirationSeconds, keyType, generatedName, isPassthrough]);

  // The caller's provider keys arrive after the dialog opened: start with
  // every provider's primary key, unless an initial mapping was given.
  useEffect(() => {
    if (!open || providerKeysSeededRef.current || !parentableKeys.length) {
      return;
    }
    providerKeysSeededRef.current = true;
    const mappings = primaryKeyMappings(parentableKeys);
    setProviderApiKeyIds(mappings);
    if (initialSnapshotRef.current) {
      initialSnapshotRef.current = {
        ...initialSnapshotRef.current,
        providerApiKeyIds: mappings,
      };
    }
  }, [open, parentableKeys]);

  useEffect(() => {
    if (!open || createdKeyValue) return;
    setNewKeyName((currentName) => {
      const shouldUpdate =
        currentName.length === 0 || currentName === generatedNameRef.current;
      generatedNameRef.current = generatedName;
      if (!shouldUpdate) return currentName;
      if (initialSnapshotRef.current) {
        initialSnapshotRef.current = {
          ...initialSnapshotRef.current,
          newKeyName: generatedName,
        };
      }
      return generatedName;
    });
  }, [createdKeyValue, generatedName, open]);

  const hasAccess =
    isPassthrough ||
    includeFutureProviders ||
    providerApiKeyIds.length > 0 ||
    (canSetModelPools && modelPoolIds.length > 0) ||
    (canSetAutoRouters && autoRouterIds.length > 0);
  const canSubmit =
    newKeyName.trim().length > 0 && hasAccess && !createMutation.isPending;

  // Once the key is created the form is replaced by the reveal view, so there
  // is nothing left to lose — only guard the editable form.
  const isDirty =
    !createdKeyValue &&
    initialSnapshotRef.current !== null &&
    hasUnsavedChanges(initialSnapshotRef.current, {
      keyType,
      newKeyName,
      expiresAt,
      includeFutureProviders,
      providerApiKeyIds,
      billingTeamId,
      spendCap,
      grants,
      modelPoolIds,
      autoRouterIds,
      labels,
      ownerId,
    });

  const handleCreate = useCallback(async () => {
    if (!newKeyName.trim()) return;
    const finalLabels = labelsRef.current?.saveUnsavedLabel() ?? labels;
    const shared = {
      name: newKeyName.trim(),
      expiresAt: expiresAt ?? undefined,
      labels: finalLabels,
      billingTeamId: billingTeamId ?? undefined,
      spendCap: spendCap ?? undefined,
      ...(effectiveOwnerId !== currentUser?.id && {
        ownerId: effectiveOwnerId,
      }),
    };
    try {
      const result = await createMutation.mutateAsync({
        data: isPassthrough
          ? { ...shared, keyType: "passthrough" }
          : {
              ...shared,
              keyType: "standard",
              includeFutureProviders,
              providerApiKeys: providerApiKeyIds,
              initialGrants: (ownerManagesAccess ? [] : grants).map(
                ({ subject, actions }) => ({
                  subject,
                  actions,
                }),
              ),
              ...(canSetModelPools && { modelPoolIds }),
              ...(canSetAutoRouters &&
                autoRouterIds.length > 0 && { autoRouterIds }),
            },
      });
      setNewKeyName("");
      if (result && !result.value) {
        onOpenChange(false);
      } else if (result?.value) {
        if (onCreated) {
          onCreated(result);
          onOpenChange(false);
        } else {
          setCreatedKey({
            key: result,
            hasGrantedRoutes:
              !isPassthrough &&
              ((canSetModelPools && modelPoolIds.length > 0) ||
                (canSetAutoRouters && autoRouterIds.length > 0)),
            ownedByOther: effectiveOwnerId !== currentUser?.id,
          });
        }
      }
    } catch {
      // handled by mutation
    }
  }, [
    effectiveOwnerId,
    ownerManagesAccess,
    currentUser?.id,
    canSetModelPools,
    createMutation,
    expiresAt,
    grants,
    modelPoolIds,
    canSetAutoRouters,
    autoRouterIds,
    isPassthrough,
    labels,
    includeFutureProviders,
    providerApiKeyIds,
    newKeyName,
    onCreated,
    onOpenChange,
    billingTeamId,
    spendCap,
  ]);

  const nameInputRef = useRef<HTMLInputElement>(null);
  const noProviderKeys = !hasAccess && parentableKeys.length === 0;

  return (
    <FormDialog
      open={open}
      onOpenChange={onOpenChange}
      initialFocusRef={nameInputRef}
      title={
        revealedKey ? (
          <span className="flex items-center gap-2">
            <Check
              className="size-5 shrink-0 text-green-600 dark:text-green-500"
              aria-hidden
            />
            <span>{createdKeyTitle(revealedKey.name)}</span>
          </span>
        ) : (
          `New ${isPassthrough ? "passthrough key" : "virtual key"}${
            targetLabel ? ` for ${targetLabel}` : ""
          }`
        )
      }
      description={
        revealedKey && createdKey
          ? showGuide
            ? undefined
            : createdKeyDescription({
                isPassthrough: revealedKey.keyType === "passthrough",
                ownedByOther: createdKey.ownedByOther,
              })
          : isPassthrough
            ? "It links requests that carry your own provider key to you."
            : "Requests with this key use the provider keys, model pools and auto routers selected below."
      }
      size={showGuide ? "large" : "small"}
      className={
        showGuide
          ? "h-auto max-w-4xl"
          : createdKeyValue
            ? "sm:max-w-[600px]"
            : "sm:max-w-[720px]"
      }
      headerClassName={createdKeyValue && !showGuide ? "border-b-0" : undefined}
      hideCloseButton={!!createdKeyValue && !showGuide}
      isDirty={isDirty}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (createdKeyValue) return;
          if (canSubmit) void handleCreate();
        }}
        className="flex min-h-0 flex-col"
      >
        <DialogBody
          className="space-y-6"
          data-testid={E2eTestId.VirtualKeyCreateDialog}
        >
          {createdKeyValue && !showGuide ? (
            <CreatedKeyValue value={createdKeyValue} />
          ) : revealedKey && createdKey ? (
            <VirtualKeyConnectionGuide
              keyValue={revealedKey.value}
              keyType={revealedKey.keyType}
              virtualApiKeyId={revealedKey.id}
              mappedProviderKeys={revealedKey.providerApiKeys}
              includeFutureProviders={revealedKey.includeFutureProviders}
              hasGrantedRoutes={createdKey.hasGrantedRoutes}
              editKeyHref={`/llm/proxy/virtual-keys?edit=${revealedKey.id}`}
              onEditKeyNavigate={() => onOpenChange(false)}
              connectionBaseUrl={connectionBaseUrl}
              name={revealedKey.name}
              expiration={formatExpiration(revealedKey.expiresAt)}
              visibleTo={
                revealedKey.keyType === "passthrough" ? null : "Only you"
              }
            />
          ) : (
            <>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
                <div>
                  <Input
                    id="virtual-key-name"
                    aria-label="Name"
                    ref={nameInputRef}
                    value={newKeyName}
                    onChange={(event) => setNewKeyName(event.target.value)}
                    placeholder={
                      isPassthrough ? "My passthrough key" : "My virtual key"
                    }
                  />
                </div>
                <div>
                  <ExpirySelect
                    id="virtual-key-expires"
                    value={expiresAt}
                    onChange={setExpiresAt}
                    inlineLabel
                  />
                </div>
              </div>
              {!isPassthrough && (
                <VirtualKeyAccessField
                  providerApiKeys={parentableKeys}
                  value={providerApiKeyIds}
                  onChange={setProviderApiKeyIds}
                  includeFutureProviders={includeFutureProviders}
                  onIncludeFutureProvidersChange={(value) => {
                    setIncludeFutureProviders(value);
                    if (value) setProviderApiKeyIds([]);
                  }}
                  canIncludeFutureProviders={canIncludeFutureProviders}
                  modelPoolIds={modelPoolIds}
                  onModelPoolIdsChange={setModelPoolIds}
                  canSetModelPools={canSetModelPools}
                  autoRouterIds={autoRouterIds}
                  onAutoRouterIdsChange={setAutoRouterIds}
                  canSetAutoRouters={canSetAutoRouters}
                />
              )}
              {canChooseOwner && (
                <div className="space-y-2">
                  <RemoteUserSelect
                    valuePrefix="Owned by"
                    value={effectiveOwnerId ?? ""}
                    onValueChange={setOwnerId}
                    ariaLabel="Key owner"
                    className="w-full"
                    pinnedOption={
                      currentUser
                        ? {
                            value: currentUser.id,
                            label: currentUser.name ?? "You",
                          }
                        : undefined
                    }
                  />
                  <p className="text-xs text-muted-foreground">
                    The owner must belong to the billing team or one of its
                    child teams.
                  </p>
                </div>
              )}
              <AdvancedSection keepMounted>
                <BudgetFields
                  subject="key"
                  idPrefix="virtual-key"
                  layout="inline"
                  billingTeamId={billingTeamId}
                  onBillingTeamIdChange={setBillingTeamId}
                  spendCap={spendCap}
                  onSpendCapChange={setSpendCap}
                />
                {!isPassthrough && !ownerManagesAccess && (
                  <ResourceAccessSection
                    resource="llmVirtualKey"
                    grants={grants}
                    onGrantsChange={setGrants}
                  />
                )}
                {!isPassthrough && ownerManagesAccess && (
                  <p className="text-sm text-muted-foreground">
                    The selected owner controls who can use this key and can
                    copy it from Virtual Keys after creation.
                  </p>
                )}
                <AdvancedLabelsSection
                  attributionSource="credential"
                  ref={labelsRef}
                  labels={labels}
                  onLabelsChange={setLabels}
                />
              </AdvancedSection>
            </>
          )}
        </DialogBody>
        <DialogStickyFooter className="mt-0">
          {noProviderKeys && !createdKeyValue && (
            <p className="mr-auto text-xs text-muted-foreground">
              <span>
                {canSetModelPools
                  ? "Add a provider key or select a model pool."
                  : "Add a provider key first."}
              </span>
            </p>
          )}
          <DialogCancelButton>
            {showGuide ? "Close" : createdKeyValue ? "Done" : "Cancel"}
          </DialogCancelButton>
          {createdKeyValue && !showGuide && (
            <Button type="button" onClick={() => setShowGuide(true)}>
              See how to use it
            </Button>
          )}
          {!createdKeyValue && (
            <Button type="submit" disabled={!canSubmit}>
              {createMutation.isPending && (
                <Loader2 className="h-4 w-4 animate-spin" />
              )}
              <span>Create key</span>
            </Button>
          )}
        </DialogStickyFooter>
      </form>
    </FormDialog>
  );
}

/** "Support bot key created"; a name that already says "key" keeps it once. */
function createdKeyTitle(name: string): string {
  return /\bkey(\s*\(\d+\))?$/i.test(name.trim())
    ? `${name} created`
    : `${name} key created`;
}

function createdKeyDescription({
  isPassthrough,
  ownedByOther,
}: {
  isPassthrough: boolean;
  ownedByOther: boolean;
}): string {
  const use = isPassthrough
    ? "Send it alongside your own provider key so requests are attributed to you."
    : "Use it in your app in place of a provider key.";
  const again = ownedByOther
    ? "Its owner can copy it again later from Virtual Keys."
    : "You can copy it again later from Virtual Keys.";
  return `${use} ${again}`;
}

/** The new key's value and Copy, right after it's created. */
function CreatedKeyValue({ value }: { value: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    await copyToClipboard(value);
    setCopied(true);
    setTimeout(() => setCopied(false), 1600);
  };
  return (
    <div className="flex items-center gap-2">
      <code
        className="min-w-0 flex-1 truncate rounded-md border bg-muted/50 px-3 py-2 font-mono text-sm"
        data-testid={E2eTestId.VirtualKeyValue}
      >
        {value}
      </code>
      <Button
        type="button"
        variant="outline"
        aria-label="Copy key"
        onClick={copy}
      >
        {copied && <Check />}
        <span>{copied ? "Copied" : "Copy key"}</span>
      </Button>
    </div>
  );
}

export function formatExpiration(date: Date | string | null): string {
  return formatRelativeTime(date);
}

function getGeneratedVirtualKeyName({
  ownerId,
  ownerName,
  existingKeys,
}: {
  ownerId: string | undefined;
  ownerName: string | null | undefined;
  existingKeys: VirtualKeySummary[];
}): string {
  const ownerLabel = ownerName?.trim();
  const baseName = ownerLabel
    ? `${ownerLabel.endsWith("s") ? `${ownerLabel}'` : `${ownerLabel}'s`} virtual key`
    : "My virtual key";
  const sequence =
    existingKeys.filter(
      (key) => key.authorId === ownerId && key.keyType === "standard",
    ).length + 1;
  return `${baseName} (${sequence})`;
}

function computeDefaultExpiresAt(defaultSeconds: number | null): Date | null {
  if (defaultSeconds === null) return null;
  return new Date(Date.now() + defaultSeconds * 1000);
}
