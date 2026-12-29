"use client";

import {
  Activity,
  ArrowRightLeft,
  Boxes,
  Building2,
  CircleDollarSign,
  Coins,
  Info,
  Key,
  KeyRound,
  ShieldCheck,
  User,
  Users,
  UsersRound,
} from "lucide-react";
import { type RefObject, useMemo, useRef, useState } from "react";
import { AdvancedLabelsSection } from "@/components/advanced-labels-section";
import { AdvancedSection } from "@/components/advanced-section";
import { AgentIcon } from "@/components/agent-icon";
import type { ProfileLabel, ProfileLabelsRef } from "@/components/agent-labels";
import { AgentSelector } from "@/components/agent-selector";
import { EnvironmentSelector } from "@/components/environment-selector";
import { FormDialog } from "@/components/form-dialog";
import {
  DEFAULT_LIMIT_CLEANUP_INTERVAL,
  LimitCleanupIntervalSelect,
} from "@/components/limit-cleanup-interval-select";
import Link from "@/components/link";
import { LlmModelPicker } from "@/components/llm-model-picker";
import { RemoteUserSelect } from "@/components/remote-user-select";
import { TeamSelect } from "@/components/team-select";
import { Button } from "@/components/ui/button";
import {
  DialogBody,
  DialogForm,
  DialogStickyFooter,
} from "@/components/ui/dialog";
import { FieldDescription } from "@/components/ui/field-description";
import { InlineNotice, InlineNoticeText } from "@/components/ui/inline-notice";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SearchableSelect } from "@/components/ui/searchable-select";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { VirtualKeySearchableSelect } from "@/components/virtual-key-searchable-select";
import {
  type DefaultUserLimit,
  useCreateDefaultUserLimit,
  useDefaultUserLimits,
  useUpdateDefaultUserLimit,
} from "@/lib/default-user-limit.query";
import { useEnvironments } from "@/lib/environment.query";
import { useTeamLimitAccess } from "@/lib/limits-access";
import { useCreateLimit, useUpdateLimit } from "@/lib/limits.query";
import { useLlmModelOptions } from "@/lib/llm-models.query";
import { useOauthClients } from "@/lib/oauth-clients.query";
import { useOrganization } from "@/lib/organization.query";
import { useTeams } from "@/lib/teams/team.query";
import { useAllVirtualApiKeys } from "@/lib/virtual-api-keys.query";
import {
  ALL_ENVIRONMENTS_SCOPE,
  availableDefaultLimitScopes,
  DEFAULT_USER_LIMIT_SCOPE,
  defaultLimitEnvironmentId,
  defaultLimitNotice,
  defaultLimitScope,
  defaultLimitScopeName,
} from "./default-limit-rows.utils";
import {
  getLimitInterval,
  getLimitModels,
  type LimitCleanupInterval,
  type LimitData,
} from "./limit-rules.utils";
import { formatLimit } from "./user-limits-shared";

/**
 * What the limit dialog opens on: a new limit (`session` changes with every
 * Add, so the form starts over), a saved limit, or a default user limit.
 */
export type LimitFormTarget =
  | { kind: "create"; session: number }
  | { kind: "limit"; limit: LimitData }
  | { kind: "default"; limit: DefaultUserLimit };

/**
 * The create and edit dialog for a limit, default user limits included:
 * who it applies to, models, kind, amount, interval, reason, behaviour and
 * labels. It loads what its pickers need itself, so the Limits page and its
 * /next version open the same dialog. `target` null closes it; the form
 * keeps the last one open while the dialog animates out.
 */
export function LimitFormDialog({
  target,
  onClose,
}: {
  target: LimitFormTarget | null;
  onClose: () => void;
}) {
  const [shown, setShown] = useState(target);
  if (target && targetKey(target) !== targetKey(shown)) setShown(target);
  const isEditing = target !== null && target.kind !== "create";
  const limitValueRef = useRef<HTMLInputElement>(null);
  return (
    <FormDialog
      open={target !== null}
      onOpenChange={(open) => !open && onClose()}
      title={isEditing ? "Edit limit" : "Create limit"}
      initialFocusRef={isEditing ? limitValueRef : undefined}
      description={
        isEditing
          ? "Adjust the amount, models or interval."
          : "Choose who this limit applies to and how much they can use."
      }
      size="medium"
    >
      <LimitForm
        key={targetKey(shown)}
        target={target ? shown : null}
        seed={shown}
        limitValueRef={limitValueRef}
        onClose={onClose}
      />
    </FormDialog>
  );
}

/** A limit's units as a word with its icon: Spend, Tokens or Requests. */
export function LimitKindLabel({
  limitType,
}: {
  limitType: LimitData["limitType"];
}) {
  const isRequests =
    limitType === "requests" || limitType === "requests_per_minute";
  const Icon =
    limitType === "token_cost"
      ? CircleDollarSign
      : isRequests
        ? ArrowRightLeft
        : Coins;
  const label =
    limitType === "token_cost" ? "Spend" : isRequests ? "Requests" : "Tokens";
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
      <Icon
        aria-hidden="true"
        className="size-3.5 shrink-0 text-muted-foreground"
      />
      <span>{label}</span>
    </span>
  );
}

// ===
// Internal

type LimitEntityType = LimitData["entityType"];
/** What "Apply to" offers: every limit target, plus the default user limit. */
type FormEntityType = LimitEntityType | typeof DEFAULT_USER_LIMIT_SCOPE;

type LimitFormState = {
  behavior: "hard" | "soft";
  limitType: "token_cost" | "requests" | "tokens";
  entityType: FormEntityType;
  entityId: string;
  limitValue: string;
  cleanupInterval: LimitCleanupInterval;
  hasExplicitInterval: boolean;
  models: string[];
  isAllModels: boolean;
  labels: ProfileLabel[];
  reason: string;
};

const DEFAULT_FORM_STATE: LimitFormState = {
  behavior: "hard",
  limitType: "token_cost",
  entityType: "organization",
  entityId: "",
  limitValue: "",
  cleanupInterval: DEFAULT_LIMIT_CLEANUP_INTERVAL,
  hasExplicitInterval: false,
  models: [],
  isAllModels: true,
  labels: [],
  reason: "",
};

// Stable empty lists, so a disabled query does not hand each render a new
// array and replace the pickers' items.
const EMPTY_LIST: never[] = [];

function targetKey(target: LimitFormTarget | null) {
  if (!target) return "none";
  if (target.kind === "create") return `create:${target.session}`;
  return `${target.kind}:${target.limit.id}`;
}

function buildEditFormState(limit: LimitData): LimitFormState {
  const models = getLimitModels(limit);
  const isAllModels = models.length === 0;

  return {
    behavior: limit.behavior ?? "hard",
    limitType:
      limit.limitType === "requests_per_minute"
        ? "requests"
        : limit.limitType === "tokens_per_minute"
          ? "tokens"
          : (limit.limitType as LimitFormState["limitType"]),
    entityType: limit.entityType,
    entityId: limit.entityType === "organization" ? "" : limit.entityId,
    limitValue: String(limit.limitValue),
    cleanupInterval: getLimitInterval(limit),
    hasExplicitInterval: true,
    models: isAllModels ? [] : models,
    isAllModels,
    // A limit read before labels existed carries none; the labels field
    // shows open now, so it needs a list.
    labels: limit.labels ?? [],
    reason: limit.reason ?? "",
  };
}

function buildDefaultFormState(limit: DefaultUserLimit): LimitFormState {
  const models = limit.model ?? [];
  return {
    ...DEFAULT_FORM_STATE,
    entityType: DEFAULT_USER_LIMIT_SCOPE,
    entityId: defaultLimitScope(limit),
    limitValue: String(limit.limitValue),
    cleanupInterval: limit.cleanupInterval,
    hasExplicitInterval: true,
    models,
    isAllModels: models.length === 0,
  };
}

function LimitForm({
  target,
  seed,
  limitValueRef,
  onClose,
}: {
  /** What is open; null while closed, when the form still renders. */
  target: LimitFormTarget | null;
  /** What the form was opened on, kept while the dialog closes. */
  seed: LimitFormTarget | null;
  limitValueRef: RefObject<HTMLInputElement | null>;
  onClose: () => void;
}) {
  const access = useTeamLimitAccess();
  const { data: allTeams = EMPTY_LIST } = useTeams({
    includeRelations: false,
    enabled: access.globalCreate || access.globalRead,
  });
  // Limits permission does not imply organization-wide team access. Keep
  // administered descendants even when the team list only has memberships.
  const teams = useMemo(
    () => [
      ...new Map(
        [
          ...access.teams,
          ...(access.globalCreate || access.globalRead ? allTeams : []),
        ].map((team) => [team.id, team]),
      ).values(),
    ],
    [access.teams, access.globalCreate, access.globalRead, allTeams],
  );
  const createTeams = access.globalCreate ? teams : access.managedTeams;
  const { data: organization } = useOrganization();
  const { data: defaultUserLimits = EMPTY_LIST, isLoading: isDefaultsLoading } =
    useDefaultUserLimits(access.globalRead);
  const { data: virtualKeysData } = useAllVirtualApiKeys({
    everyPage: true,
    enabled: access.globalRead,
  });
  const virtualKeys = virtualKeysData?.data ?? EMPTY_LIST;
  const { data: oauthClientsData } = useOauthClients({
    everyPage: true,
    capability: "llm:proxy",
    enabled: access.globalRead,
  });
  const oauthClients = oauthClientsData?.data ?? EMPTY_LIST;
  const { data: environmentsData, isLoading: isEnvironmentsLoading } =
    useEnvironments(access.globalRead);
  const environments = environmentsData?.environments ?? EMPTY_LIST;
  // Default user limits are named after their environment and offered per
  // environment, so both lists must be in before either is shown.
  const isDefaultLimitsLoading = isDefaultsLoading || isEnvironmentsLoading;
  const { data: modelsWithApiKeys = EMPTY_LIST } = useLlmModelOptions();
  const createLimit = useCreateLimit();
  const updateLimit = useUpdateLimit();
  const createDefaultLimit = useCreateDefaultUserLimit();
  const updateDefaultLimit = useUpdateDefaultUserLimit();
  const labelsRef = useRef<ProfileLabelsRef>(null);

  const editingLimit = target?.kind === "limit" ? target.limit : null;
  const editingDefault = target?.kind === "default" ? target.limit : null;
  const [formState, setFormState] = useState<LimitFormState>(() => {
    if (seed?.kind === "limit") return buildEditFormState(seed.limit);
    if (seed?.kind === "default") return buildDefaultFormState(seed.limit);
    if (seed?.kind === "create") {
      return {
        ...DEFAULT_FORM_STATE,
        entityType: access.globalCreate ? "organization" : "team",
        entityId: access.globalCreate ? "" : (access.managedTeams[0]?.id ?? ""),
        labels: [],
      };
    }
    return DEFAULT_FORM_STATE;
  });

  const modelOptions = useMemo(
    () =>
      modelsWithApiKeys.map((model) => ({
        value: model.modelId,
        model: model.modelId,
        provider: model.provider,
        pricePerMillionInput: model.pricePerMillionInput ?? "0",
        pricePerMillionOutput: model.pricePerMillionOutput ?? "0",
      })),
    [modelsWithApiKeys],
  );

  const organizationDefault = defaultUserLimits.find(
    (limit) => limit.environmentId === null,
  );
  const organizationDefaultAmount = organizationDefault
    ? formatLimit(organizationDefault.limitValue)
    : undefined;
  const defaultLimitScopes = useMemo(
    () =>
      availableDefaultLimitScopes({
        defaults: defaultUserLimits,
        environments,
      }),
    [defaultUserLimits, environments],
  );

  const shouldShowDefaultUserLimitNotice =
    access.globalRead &&
    formState.entityType === "user" &&
    defaultUserLimits.length > 0;

  const isDefaultForm = formState.entityType === DEFAULT_USER_LIMIT_SCOPE;
  const isEditing = Boolean(editingLimit || editingDefault);
  const isSaving =
    createLimit.isPending ||
    updateLimit.isPending ||
    createDefaultLimit.isPending ||
    updateDefaultLimit.isPending;
  // Editing shows the one scope the default has; creating offers what is free.
  const defaultScopeItems = editingDefault
    ? [
        {
          value: defaultLimitScope(editingDefault),
          label: defaultLimitScopeName(editingDefault, environments),
        },
      ]
    : defaultLimitScopes;

  const closeDialog = onClose;

  async function handleSubmit() {
    if (!canSubmit || isSaving) return;
    if (formState.entityType === DEFAULT_USER_LIMIT_SCOPE) {
      // `canSubmit` rules the per-minute interval out; this narrows the type.
      if (formState.cleanupInterval === "minute") return;
      const defaultBody = {
        limitValue: Number(formState.limitValue),
        cleanupInterval: formState.cleanupInterval,
        model: formState.isAllModels ? null : formState.models,
      };
      // The hooks resolve to null on a failed request: keep the dialog open.
      const saved = editingDefault
        ? await updateDefaultLimit.mutateAsync({
            id: editingDefault.id,
            ...defaultBody,
          })
        : await createDefaultLimit.mutateAsync({
            ...defaultBody,
            environmentId: defaultLimitEnvironmentId(formState.entityId),
          });
      if (saved) closeDialog();
      return;
    }
    const finalLabels =
      labelsRef.current?.saveUnsavedLabel() ?? formState.labels;
    const body = {
      entityType: formState.entityType,
      entityId:
        formState.entityType === "organization"
          ? (organization?.id ?? "")
          : formState.entityId,
      limitType: formState.limitType,
      limitValue: Number(formState.limitValue),
      behavior: formState.behavior,
      cleanupInterval: formState.cleanupInterval,
      model: formState.isAllModels ? null : formState.models,
      labels: finalLabels,
      reason: formState.reason.trim() || null,
    };

    if (editingLimit) {
      const result = await updateLimit.mutateAsync({
        id: editingLimit.id,
        ...body,
      });
      if (result) closeDialog();
      return;
    }

    const result = await createLimit.mutateAsync(body);
    if (result) closeDialog();
  }

  const validAmount =
    /^\d+$/.test(formState.limitValue) &&
    Number.isSafeInteger(Number(formState.limitValue)) &&
    Number(formState.limitValue) > 0 &&
    Number(formState.limitValue) <= 2147483647;
  const canSubmit =
    validAmount &&
    ((formState.limitType === "token_cost" &&
      formState.cleanupInterval !== "minute") ||
      ["organization", "team", "virtual_key"].includes(formState.entityType)) &&
    (formState.isAllModels || formState.models.length > 0) &&
    (isDefaultForm
      ? // The scope must still be free: another admin may have taken it, or
        // its environment may be gone, since the dialog opened.
        !isDefaultLimitsLoading &&
        defaultScopeItems.some((scope) => scope.value === formState.entityId)
      : formState.entityType === "organization" ||
        formState.entityId.length > 0);

  return (
    <DialogForm
      className="flex min-h-0 flex-1 flex-col"
      onSubmit={(e) => {
        e.preventDefault();
        void handleSubmit();
      }}
    >
      <DialogBody className="space-y-4">
        <InlineNotice variant="warning">
          <Info aria-hidden="true" />
          <InlineNoticeText>
            Requests are blocked when any applicable hard limit is reached; soft
            limits only record metrics. A key with allowance remaining is still
            blocked if its team or organization reaches a hard limit.
          </InlineNoticeText>
        </InlineNotice>

        {shouldShowDefaultUserLimitNotice && (
          <InlineNotice variant="info">
            <Info aria-hidden="true" />
            <InlineNoticeText>
              {formState.behavior === "soft"
                ? "This soft custom user spend limit observes usage alongside the default user spend limit."
                : "This custom user spend limit will override the default user spend limit for the selected user."}
            </InlineNoticeText>
          </InlineNotice>
        )}

        {/* Nothing left to pick means nothing to explain. */}
        {isDefaultForm && defaultScopeItems.length > 0 && (
          <InlineNotice variant="info">
            <Info aria-hidden="true" />
            <InlineNoticeText>
              {defaultLimitNotice({
                scope: formState.entityId,
                environmentName: environments.find(
                  (environment) => environment.id === formState.entityId,
                )?.name,
                organizationDefaultAmount,
              })}
            </InlineNoticeText>
          </InlineNotice>
        )}

        <div className="space-y-4">
          <div className="space-y-2">
            <Label>Apply to</Label>
            {isEditing && (
              <FieldDescription>
                Create a new limit to change who it applies to.
              </FieldDescription>
            )}
            <div className="flex flex-col gap-2 sm:flex-row">
              <SearchableSelect
                value={formState.entityType}
                onValueChange={(value) =>
                  setFormState((current) => {
                    const entityType = value as FormEntityType;
                    if (entityType !== DEFAULT_USER_LIMIT_SCOPE) {
                      return { ...current, entityType, entityId: "" };
                    }
                    // Start on "All environments" while it is free, and
                    // on the organization default's interval unless the
                    // person already picked one.
                    return {
                      ...current,
                      entityType,
                      entityId:
                        defaultLimitScopes[0]?.value === ALL_ENVIRONMENTS_SCOPE
                          ? ALL_ENVIRONMENTS_SCOPE
                          : "",
                      cleanupInterval:
                        organizationDefault && !current.hasExplicitInterval
                          ? organizationDefault.cleanupInterval
                          : current.cleanupInterval,
                    };
                  })
                }
                placeholder="Select scope"
                ariaLabel="Limit scope"
                disabled={isEditing}
                items={ENTITY_TYPE_ITEMS.filter(
                  (item) =>
                    item.value === formState.entityType ||
                    // Which defaults exist is only known with
                    // organization-wide read access.
                    (item.value === DEFAULT_USER_LIMIT_SCOPE
                      ? access.globalRead &&
                        formState.limitType === "token_cost" &&
                        formState.cleanupInterval !== "minute"
                      : (formState.limitType === "token_cost" &&
                          formState.cleanupInterval !== "minute") ||
                        ["organization", "team", "virtual_key"].includes(
                          item.value,
                        )),
                ).map((item) => ({
                  value: item.value,
                  label: item.label,
                  disabled: !access.globalCreate && item.value !== "team",
                  searchText: `${item.label} ${item.description}`,
                  content: (
                    <span className="flex flex-col gap-0.5">
                      <span className="flex items-center gap-2">
                        {item.icon}
                        {item.label}
                      </span>
                      <span className="pl-6 text-xs text-muted-foreground">
                        {!access.globalCreate && item.value !== "team"
                          ? "Requires organization-wide Limits permission."
                          : formState.limitType === "token_cost"
                            ? item.description
                            : "Shared allowance across matching requests."}
                      </span>
                    </span>
                  ),
                  selectedContent: (
                    <span className="flex items-center gap-2">
                      {item.icon}
                      {item.label}
                    </span>
                  ),
                }))}
                className="w-full sm:flex-1"
                showSearchIcon={false}
              />

              {isDefaultForm && (
                <SearchableSelect
                  value={formState.entityId}
                  onValueChange={(value) =>
                    setFormState((current) => ({
                      ...current,
                      entityId: value,
                    }))
                  }
                  placeholder="Select environment"
                  ariaLabel="Environment"
                  items={defaultScopeItems}
                  className="w-full sm:flex-1"
                  disabled={
                    isEditing ||
                    isDefaultLimitsLoading ||
                    defaultScopeItems.length === 0
                  }
                />
              )}

              {formState.entityType === "team" && (
                <TeamSelect
                  ariaLabel="Team"
                  value={formState.entityId || null}
                  onValueChange={(value) =>
                    setFormState((current) => ({
                      ...current,
                      entityId: value ?? "",
                    }))
                  }
                  placeholder="Select team"
                  teams={editingLimit ? teams : createTeams}
                  className="w-full sm:flex-1"
                  disabled={Boolean(editingLimit)}
                />
              )}

              {formState.entityType === "user" && (
                <RemoteUserSelect
                  value={formState.entityId}
                  onValueChange={(value) =>
                    setFormState((current) => ({
                      ...current,
                      entityId: value,
                    }))
                  }
                  placeholder="Select user"
                  disabled={Boolean(editingLimit)}
                  className="w-full sm:flex-1"
                />
              )}

              {formState.entityType === "virtual_key" && (
                <VirtualKeySearchableSelect
                  value={formState.entityId}
                  onValueChange={(value) =>
                    setFormState((current) => ({
                      ...current,
                      entityId: value,
                    }))
                  }
                  virtualKeys={virtualKeys}
                  disabled={Boolean(editingLimit)}
                  placeholder="Select virtual key"
                  className="w-full sm:flex-1"
                />
              )}

              {formState.entityType === "agent" && (
                <AgentSelector
                  mode="single"
                  flat
                  disabled={Boolean(editingLimit)}
                  remote={{
                    filters: {
                      agentType: "agent",
                      searchMode: "name_or_description",
                    },
                  }}
                  value={formState.entityId}
                  onValueChange={(value) =>
                    setFormState((current) => ({
                      ...current,
                      entityId: value,
                    }))
                  }
                  placeholder="Select agent"
                  className="w-full sm:flex-1"
                />
              )}

              {formState.entityType === "llm_oauth_client" && (
                <SearchableSelect
                  value={formState.entityId}
                  onValueChange={(value) =>
                    setFormState((current) => ({
                      ...current,
                      entityId: value,
                    }))
                  }
                  placeholder="Select OAuth client"
                  disabled={Boolean(editingLimit)}
                  items={oauthClients.map((client) => ({
                    value: client.id,
                    label: client.name,
                    description: client.clientId,
                  }))}
                  className="w-full sm:flex-1"
                />
              )}

              {formState.entityType === "environment" && (
                <EnvironmentSelector
                  mode="scope"
                  value={formState.entityId}
                  disabled={Boolean(editingLimit)}
                  onChange={(value) =>
                    setFormState((current) => ({
                      ...current,
                      entityId: value,
                    }))
                  }
                  className="w-full sm:flex-1"
                />
              )}
            </div>
            {isDefaultForm &&
              !isEditing &&
              !isDefaultLimitsLoading &&
              defaultScopeItems.length === 0 && (
                <FieldDescription>
                  Every default user limit is already set. Edit one from the
                  table.
                </FieldDescription>
              )}
          </div>

          <div className="space-y-2">
            <Label>Select models</Label>
            {modelOptions.length === 0 ? (
              <FieldDescription>
                No model pricing configured.{" "}
                <Link
                  href="/llm/models"
                  className="underline underline-offset-4"
                >
                  Add pricing
                </Link>
              </FieldDescription>
            ) : (
              <LlmModelPicker
                multiple
                sortDirection="desc"
                value={formState.isAllModels ? ["all"] : formState.models}
                onValueChange={(values) => {
                  const isAllModels = values.includes("all");
                  setFormState((current) => ({
                    ...current,
                    models: isAllModels ? [] : values,
                    isAllModels,
                  }));
                }}
                models={modelOptions}
                editable
                includeAllOption
              />
            )}
          </div>
        </div>

        <div className="space-y-4 border-t pt-4">
          <div className="grid items-start gap-4 sm:grid-cols-[8rem_minmax(0,1fr)_minmax(0,1.4fr)]">
            <div className="flex flex-col gap-2">
              <Label className="h-5" htmlFor="limit-kind">
                Limit kind
              </Label>
              <Select
                value={formState.limitType}
                // A default user limit is always a spend limit.
                disabled={isEditing || isDefaultForm}
                onValueChange={(value) =>
                  setFormState((current) => ({
                    ...current,
                    limitType: value as LimitFormState["limitType"],
                    limitValue: "",
                    cleanupInterval: current.hasExplicitInterval
                      ? current.cleanupInterval
                      : value === "token_cost"
                        ? DEFAULT_LIMIT_CLEANUP_INTERVAL
                        : "minute",
                  }))
                }
              >
                <SelectTrigger
                  id="limit-kind"
                  aria-label="Limit kind"
                  className="w-full"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="token_cost">
                    <LimitKindLabel limitType="token_cost" />
                  </SelectItem>
                  <SelectItem value="tokens">
                    <LimitKindLabel limitType="tokens" />
                  </SelectItem>
                  <SelectItem value="requests">
                    <LimitKindLabel limitType="requests" />
                  </SelectItem>
                </SelectContent>
              </Select>
            </div>

            <div className="flex flex-col gap-2">
              <div className="flex h-5 items-center">
                <Label htmlFor="limit-value">Limit value</Label>
              </div>
              <Input
                id="limit-value"
                ref={limitValueRef}
                aria-label="Limit value"
                aria-describedby={
                  formState.limitValue && !validAmount
                    ? "limit-value-error"
                    : undefined
                }
                aria-invalid={Boolean(formState.limitValue) && !validAmount}
                required
                value={formState.limitValue}
                onChange={(event) =>
                  setFormState((current) => ({
                    ...current,
                    limitValue: /^\d{1,3}(,\d{3})+$/.test(event.target.value)
                      ? event.target.value.replace(/,/g, "")
                      : event.target.value,
                  }))
                }
                placeholder={getLimitValuePlaceholder(
                  formState.limitType,
                  formState.cleanupInterval,
                )}
                inputMode="numeric"
              />
              {formState.limitValue && !validAmount ? (
                <p id="limit-value-error" className="text-xs text-destructive">
                  Enter a whole number from 1 to 2,147,483,647. Decimal and
                  negative amounts are not supported.
                </p>
              ) : null}
            </div>

            <div className="flex flex-col gap-2">
              <Label className="h-5" htmlFor="limit-interval">
                Interval
              </Label>
              <div>
                {isDefaultForm ? (
                  // No per-minute option: a default resets per interval.
                  <LimitCleanupIntervalSelect
                    id="limit-interval"
                    ariaLabel="Interval"
                    value={
                      formState.cleanupInterval === "minute"
                        ? DEFAULT_LIMIT_CLEANUP_INTERVAL
                        : formState.cleanupInterval
                    }
                    onExplicitSelection={() =>
                      setFormState((current) => ({
                        ...current,
                        hasExplicitInterval: true,
                      }))
                    }
                    onValueChange={(value) =>
                      setFormState((current) => ({
                        ...current,
                        cleanupInterval: value,
                        hasExplicitInterval: true,
                      }))
                    }
                  />
                ) : (
                  <LimitCleanupIntervalSelect
                    id="limit-interval"
                    ariaLabel="Interval"
                    includeMinute
                    minuteDisabled={
                      Boolean(editingLimit) &&
                      !["organization", "team", "virtual_key"].includes(
                        formState.entityType,
                      )
                    }
                    value={formState.cleanupInterval}
                    onExplicitSelection={() =>
                      setFormState((current) => ({
                        ...current,
                        hasExplicitInterval: true,
                      }))
                    }
                    onValueChange={(value) =>
                      setFormState((current) => ({
                        ...current,
                        cleanupInterval: value,
                        hasExplicitInterval: true,
                      }))
                    }
                  />
                )}
              </div>
            </div>
          </div>
          {editingLimit && (
            <FieldDescription>
              Create a new limit to change between spend, tokens and requests.
            </FieldDescription>
          )}
          {isDefaultForm ? (
            <FieldDescription>
              Each user's spend resets to $0 at the start of every interval.
            </FieldDescription>
          ) : (
            <FieldDescription>
              Per-minute allowance recovers continuously. Rolling intervals
              reset after elapsed time; calendar intervals reset at the next
              day, week or month boundary.
            </FieldDescription>
          )}
          {!(
            formState.limitType === "token_cost" &&
            formState.cleanupInterval !== "minute"
          ) &&
            !["organization", "team", "virtual_key"].includes(
              formState.entityType,
            ) && (
              <InlineNotice variant="info">
                <Info />
                <InlineNoticeText>
                  Choose an organization, team or virtual key for this
                  allowance.
                </InlineNoticeText>
              </InlineNotice>
            )}
          {formState.limitType === "tokens" && (
            <FieldDescription>
              Counts token usage reported by the provider. Requests in flight
              can exceed this limit.
            </FieldDescription>
          )}
        </div>

        {/* A default user limit stores no reason, behavior or labels. */}
        {!isDefaultForm && (
          <>
            <div className="space-y-2">
              <Label htmlFor="limit-reason">Reason (optional)</Label>
              <FieldDescription>
                Shown with the limit so others know why it is there.
              </FieldDescription>
              <Input
                id="limit-reason"
                placeholder="For example, keep Opus experiments in check"
                maxLength={500}
                value={formState.reason}
                onChange={(event) =>
                  setFormState((current) => ({
                    ...current,
                    reason: event.target.value,
                  }))
                }
              />
            </div>

            <AdvancedSection keepMounted>
              <div className="space-y-2">
                <Label htmlFor="limit-behavior">Behavior</Label>
                <FieldDescription id="limit-behavior-description">
                  Choose whether reaching this limit blocks requests or only
                  records metrics.
                </FieldDescription>
                <Select
                  value={formState.behavior}
                  onValueChange={(value) =>
                    setFormState((current) => ({
                      ...current,
                      behavior: value as LimitFormState["behavior"],
                    }))
                  }
                >
                  <SelectTrigger
                    id="limit-behavior"
                    aria-label="Behavior"
                    aria-describedby="limit-behavior-description"
                    className="w-full"
                  >
                    <SelectValue>
                      <span className="flex items-center gap-2">
                        {formState.behavior === "hard" ? (
                          <ShieldCheck className="size-4" />
                        ) : (
                          <Activity className="size-4" />
                        )}
                        {formState.behavior === "hard"
                          ? "Hard limit"
                          : "Soft limit"}
                      </span>
                    </SelectValue>
                  </SelectTrigger>
                  <SelectContent className="w-[var(--radix-select-trigger-width)]">
                    <SelectItem
                      value="hard"
                      textValue="Hard limit"
                      icon={<ShieldCheck className="size-4" />}
                      description="Block requests when the limit is reached."
                    >
                      Hard limit
                    </SelectItem>
                    <SelectItem
                      value="soft"
                      textValue="Soft limit"
                      icon={<Activity className="size-4" />}
                      description="Keep requests flowing and record exceeded limits in metrics."
                    >
                      Soft limit
                    </SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <AdvancedLabelsSection
                ref={labelsRef}
                labels={formState.labels}
                onLabelsChange={(labels) =>
                  setFormState((current) => ({ ...current, labels }))
                }
              />
            </AdvancedSection>
          </>
        )}
      </DialogBody>
      <DialogStickyFooter className="mt-0">
        <Button type="button" variant="outline" onClick={closeDialog}>
          Cancel
        </Button>
        <Button type="submit" disabled={!canSubmit || isSaving}>
          {isEditing ? "Save changes" : "Create limit"}
        </Button>
      </DialogStickyFooter>
    </DialogForm>
  );
}

const ENTITY_TYPE_ITEMS: Array<{
  value: FormEntityType;
  label: string;
  description: string;
  icon: React.ReactNode;
}> = [
  {
    value: "organization",
    label: "Organization",
    description: "A shared spend limit across your organization.",
    icon: <Building2 className="h-4 w-4 shrink-0 text-muted-foreground" />,
  },
  {
    value: "team",
    label: "Team",
    description:
      "Caps the combined spend of every agent and LLM proxy in a team.",
    icon: <Users className="h-4 w-4 shrink-0 text-muted-foreground" />,
  },
  {
    value: "agent",
    label: "Agent",
    description: "Caps spend for a single agent.",
    icon: (
      <AgentIcon
        icon={null}
        fallbackType="agent"
        className="h-4 w-4 shrink-0 text-muted-foreground"
      />
    ),
  },
  {
    value: "user",
    label: "User",
    description: "Caps one user's spend across the whole organization.",
    icon: <User className="h-4 w-4 shrink-0 text-muted-foreground" />,
  },
  {
    value: DEFAULT_USER_LIMIT_SCOPE,
    label: "Default user limit",
    description: "Caps each user's spend, in all environments or in one.",
    icon: <UsersRound className="h-4 w-4 shrink-0 text-muted-foreground" />,
  },
  {
    value: "virtual_key",
    label: "Virtual Key",
    description:
      "Caps spend for requests made with a specific virtual API key.",
    icon: <Key className="h-4 w-4 shrink-0 text-muted-foreground" />,
  },
  {
    value: "llm_oauth_client",
    label: "LLM OAuth Client",
    description:
      "Caps spend for requests made by an application through an LLM OAuth client.",
    icon: <KeyRound className="h-4 w-4 shrink-0 text-muted-foreground" />,
  },
  {
    value: "environment",
    label: "Environment",
    description:
      "Caps the combined spend of all users in a deployment environment (e.g. production).",
    icon: <Boxes className="h-4 w-4 shrink-0 text-muted-foreground" />,
  },
];

function getLimitValuePlaceholder(
  unit: LimitFormState["limitType"],
  interval: LimitCleanupInterval,
) {
  const examples: Record<
    LimitCleanupInterval,
    [spend: number, requests: number, tokens: number]
  > = {
    minute: [1, 60, 100_000],
    "1h": [10, 1_000, 1_000_000],
    "12h": [50, 5_000, 5_000_000],
    "24h": [100, 10_000, 10_000_000],
    calendar_day: [100, 10_000, 10_000_000],
    "1w": [500, 50_000, 50_000_000],
    calendar_week_sunday: [500, 50_000, 50_000_000],
    calendar_week_monday: [500, 50_000, 50_000_000],
    "1m": [2_000, 200_000, 200_000_000],
    calendar_month: [2_000, 200_000, 200_000_000],
  };
  const [spend, requests, tokens] = examples[interval];
  const amount =
    unit === "token_cost" ? spend : unit === "requests" ? requests : tokens;
  return `e.g. ${amount.toLocaleString("en-US")}`;
}
