"use client";

import {
  modelLacksChatCompletions,
  modelRequiresResponsesApi,
  providerSupportsChat,
} from "@archestra/shared";
import { Info, Loader2, TriangleAlert } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { Controller, type UseFormReturn, useForm } from "react-hook-form";
import { FormDialog } from "@/components/form-dialog";
import Link from "@/components/link";
import {
  LlmModelSearchableSelect,
  type LlmModelSelectOption,
} from "@/components/llm-model-select";
import { LlmProviderApiKeyDropdown } from "@/components/llm-provider-api-key-dropdown";
import { Button } from "@/components/ui/button";
import { DialogBody, DialogStickyFooter } from "@/components/ui/dialog";
import {
  InlineNotice,
  InlineNoticeBody,
  InlineNoticeText,
} from "@/components/ui/inline-notice";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Switch } from "@/components/ui/switch";
import { DialogCancelButton } from "@/components/unsaved-changes-guard";
import {
  AUTO_ROUTER_NAME,
  AUTO_ROUTER_NAME_PREFIX,
} from "@/lib/auto-router-name";
import {
  type AutoRouter,
  type AutoRouterCreate,
  AutoRouterIdContext,
  type AutoRouterUpdate,
  type AutoRoutingState,
  useAutoRoutingState,
  useCreateAutoRouter,
  useSimulateAutoRouting,
  useUpdateAutoRouter,
} from "@/lib/auto-routing.query";
import { useFeature } from "@/lib/config/config.query";
import { useDebouncedValue } from "@/lib/hooks/use-debounced-value";
import { useModelProviderCatalog } from "@/lib/integration-overrides";
import { useModelsWithApiKeys } from "@/lib/llm-models.query";
import { useLlmProviderApiKeys } from "@/lib/llm-provider-api-keys.query";
import { formatCurrency } from "@/lib/utils/format-currency";
import { cn } from "@/lib/utils/tailwind";
import { AddJevKeyLink } from "./add-jev-key";
import { BUDGET_PRESET_LABELS, type BudgetPreset } from "./budget-presets";
import { MAX_BUDGET, MIN_BUDGET } from "./budget-scale";
import { parsePlanSummary } from "./plan-document";
import { coldStartProgress } from "./router-status";
import { TIER_COLOR, TIER_LABELS, TIER_NAMES, type TierName } from "./tiers";

type TierValue = { providerApiKeyId: string; modelId: string };
type BudgetMode = BudgetPreset | "custom";
type DecisionValue = { apiKeyId: string; model: string };
type FormValues = {
  /** What follows `auto:`; empty for the router named `auto`. */
  nameSuffix: string;
  decision: DecisionValue;
  budgetMode: BudgetMode;
  budgetUsdPerDay: string;
  learnFromPastSessions: boolean;
  expectedTrafficFactor: string;
  tiers: Record<TierName, TierValue>;
};

const BUDGET_MODES: { value: BudgetMode; label: string; hint: string }[] = [
  {
    value: "cost_efficient",
    label: BUDGET_PRESET_LABELS.cost_efficient,
    hint: "Mostly the fast model, sized to your traffic on every refit.",
  },
  {
    value: "balanced",
    label: BUDGET_PRESET_LABELS.balanced,
    hint: "A mix of all three models, sized to your traffic on every refit.",
  },
  {
    value: "intelligence",
    label: BUDGET_PRESET_LABELS.intelligence,
    hint: "Mostly the smart model, sized to your traffic on every refit.",
  },
  {
    value: "custom",
    label: "Custom",
    hint: "The router spends up to this much a day, sending the sessions that benefit most to the bigger models.",
  },
];

const TIER_HINTS: Record<TierName, string> = {
  fast: "Short, simple sessions",
  normal: "Most sessions, and every session until the first plan",
  smart: "The hardest sessions",
};

/** The key a router scores with when none is picked: the organization's own. */
const DEFAULT_DECISION_KEY = "default";
const NAME_SUFFIX_PATTERN = /^[a-z0-9][a-z0-9._-]{0,62}$/;
const MAX_TRAFFIC_FACTOR = 100;

/**
 * Everything one auto router needs, in one place: its name, the model and key
 * each tier runs on, the daily budget, and the model that decides. Saving
 * re-plans. Without a router it creates one.
 */
export function ConfigureAutoRoutingDialog({
  router,
  existingNames = [],
  onOpenChange,
}: {
  router: AutoRouter | null;
  /** The other routers' names, which a name may not repeat. */
  existingNames?: string[];
  onOpenChange: (open: boolean) => void;
}) {
  const { data: state } = useAutoRoutingState();
  if (!state) return null;
  return (
    <AutoRouterIdContext.Provider value={router?.id ?? null}>
      <ConfigureForm
        router={router}
        state={state}
        existingNames={existingNames}
        onOpenChange={onOpenChange}
      />
    </AutoRouterIdContext.Provider>
  );
}

// =============================================================================
// Internal
// =============================================================================

function ConfigureForm({
  router,
  state,
  existingNames,
  onOpenChange,
}: {
  router: AutoRouter | null;
  state: AutoRoutingState;
  existingNames: string[];
  onOpenChange: (open: boolean) => void;
}) {
  const create = useCreateAutoRouter();
  const update = useUpdateAutoRouter();
  const isPending = create.isPending || update.isPending;
  const form = useForm<FormValues>({
    defaultValues: toFormValues(router, state),
  });
  const options = useTierOptions(router, state);
  const values = form.watch();
  const missingTier = TIER_NAMES.find(
    (tier) =>
      !values.tiers[tier].providerApiKeyId || !values.tiers[tier].modelId,
  );
  // A saved key may predate the organization-wide rule; it keeps working until the tiers change.
  const unsharedKey = TIER_NAMES.map(
    (tier) => values.tiers[tier].providerApiKeyId,
  )
    .filter((id) => id && !options.eligible.has(id))
    .map((id) => options.keys.find((key) => key.id === id))[0];
  const budgetError =
    values.budgetMode === "custom"
      ? validateBudget(values.budgetUsdPerDay)
      : null;
  // The factor is hidden, and goes out unchanged, while learning is off.
  const factorError = values.learnFromPastSessions
    ? validateFactor(values.expectedTrafficFactor)
    : null;
  // The tiers are saved together, so an edited one needs the other two.
  const tiersEdited = !router || !!form.formState.dirtyFields.tiers;
  const nameError = validateName(values.nameSuffix, router, existingNames);
  // One such tier limits the whole router; the tier with no chat completions at all limits it most.
  const limitedTiers = TIER_NAMES.flatMap(
    (tier) => options.chatLimits.get(values.tiers[tier].modelId) ?? [],
  );
  const limitedTier =
    limitedTiers.find((limit) => limit.kind === "responses-only") ??
    limitedTiers[0];
  const noOrganizationKey =
    options.keysLoaded &&
    !options.keys.some((key) => options.eligible.has(key.id));
  const missingKeyProblem =
    noOrganizationKey && tiersEdited
      ? "Add a provider key shared with the whole organization first."
      : null;
  const problem =
    nameError ??
    (missingKeyProblem
      ? missingKeyProblem
      : missingTier && tiersEdited
        ? `Choose a ${missingTier} model and key.`
        : unsharedKey && tiersEdited
          ? `Share "${unsharedKey.name}" with the whole organization, or pick another key.`
          : !values.decision.model
            ? "Choose a decision model."
            : (budgetError ?? factorError));
  const isDirty = form.formState.isDirty;
  // Without an organization key no edit can fix the form, so say why Create
  // is off before any edit.
  const footerProblem = isDirty ? problem : missingKeyProblem;

  const onSubmit = form.handleSubmit((submitted) => {
    const close = (saved: unknown) => {
      if (saved) onOpenChange(false);
    };
    if (router) {
      update.mutate(
        { id: router.id, body: changedFields(submitted, router, state) },
        { onSuccess: close },
      );
    } else {
      create.mutate(toCreateBody(submitted), { onSuccess: close });
    }
  });

  return (
    <FormDialog
      open
      onOpenChange={onOpenChange}
      title={router ? `Configure ${router.name}` : "Create auto router"}
      description="Choose the model each tier runs on, a daily budget and the model that decides. Saving builds a new routing plan."
      size="small"
      className="sm:max-w-[720px]"
      isDirty={isDirty}
    >
      <form onSubmit={onSubmit} className="flex min-h-0 flex-col">
        <DialogBody className="space-y-6">
          <NameSection
            form={form}
            router={router}
            autoTaken={existingNames.includes(AUTO_ROUTER_NAME)}
            error={isDirty ? nameError : null}
            disabled={isPending}
          />
          <section className="space-y-3">
            <div className="space-y-1">
              <h3 className="text-sm font-medium">Models</h3>
              {!noOrganizationKey && (
                <p className="text-xs text-muted-foreground">
                  Only provider keys shared with the whole organization can run
                  a router, since every chat, agent and virtual key on it uses
                  them.
                </p>
              )}
            </div>
            {noOrganizationKey && (
              <NoOrganizationKeyNotice personalKeys={options.personalKeys} />
            )}
            <ul className="divide-y rounded-md border">
              {TIER_NAMES.map((tier) => (
                <TierRow
                  key={tier}
                  tier={tier}
                  form={form}
                  options={options}
                  disabled={isPending}
                />
              ))}
            </ul>
            {limitedTier && (
              <InlineNotice variant="info">
                <Info />
                <InlineNoticeBody>
                  <span className="font-medium">
                    {limitedTier.kind === "responses-only"
                      ? `${limitedTier.name} is served only on the Responses API`
                      : `${limitedTier.name} takes tools only on the Responses API`}
                  </span>
                  <InlineNoticeText>
                    {limitedTier.kind === "responses-only"
                      ? "While it is a tier, the router serves Responses requests only. Chat completions requests are refused, and chats and agents on the router are not routed."
                      : "While it is a tier, chats and agents on the router are not routed. Requests to the Unified Model API still are."}
                  </InlineNoticeText>
                </InlineNoticeBody>
              </InlineNotice>
            )}
            {unsharedKey && (
              <InlineNotice>
                <TriangleAlert />
                <InlineNoticeBody>
                  <span className="font-medium">
                    {`"${unsharedKey.name}" is not shared with the whole organization`}
                  </span>
                  <InlineNoticeText>
                    The router keeps running on it, but changing the tiers needs
                    organization-wide keys.
                  </InlineNoticeText>
                </InlineNoticeBody>
                <Link
                  href="/llm/model-providers"
                  className="ml-auto text-primary hover:underline"
                >
                  Model Providers
                </Link>
              </InlineNotice>
            )}
          </section>
          <BudgetSection
            form={form}
            settings={router}
            defaultDecisionModel={state.defaultDecisionModel}
            disabled={isPending}
            budgetError={budgetError}
            factorError={factorError}
          />
          <PastSessionsSection
            form={form}
            settings={router}
            disabled={isPending}
            factorError={factorError}
          />
          <DecisionSection
            form={form}
            state={state}
            disabled={isPending}
            savedModel={router?.decisionModel.model ?? null}
          />
        </DialogBody>
        <DialogStickyFooter className="mt-0">
          {footerProblem ? (
            <p className="mr-auto text-xs text-destructive">
              <span>{footerProblem}</span>
            </p>
          ) : null}
          <DialogCancelButton>Cancel</DialogCancelButton>
          <Button
            type="submit"
            disabled={!isDirty || problem !== null || isPending}
          >
            {isPending && <Loader2 className="animate-spin" />}
            <span>{router ? "Save" : "Create"}</span>
          </Button>
        </DialogStickyFooter>
      </form>
    </FormDialog>
  );
}

/** The model name clients request: `auto`, or `auto:` and a name of its own. */
function NameSection({
  form,
  router,
  autoTaken,
  error,
  disabled,
}: {
  form: UseFormReturn<FormValues>;
  router: AutoRouter | null;
  autoTaken: boolean;
  /** What is wrong with the name as typed, shown under the field. */
  error: string | null;
  disabled: boolean;
}) {
  // The bare name `auto` is a name like any other: free unless another router has it.
  const autoFree = !autoTaken || router?.name === AUTO_ROUTER_NAME;
  return (
    <section className="space-y-2">
      <Label htmlFor="auto-router-name" className="text-sm font-medium">
        Name
      </Label>
      <div className="flex items-center">
        <span className="flex h-9 items-center rounded-l-md border border-r-0 bg-muted px-3 font-mono text-sm text-muted-foreground">
          {AUTO_ROUTER_NAME_PREFIX}
        </span>
        <Input
          id="auto-router-name"
          className="rounded-l-none font-mono"
          placeholder="support"
          autoComplete="off"
          disabled={disabled}
          aria-invalid={error !== null}
          aria-describedby="auto-router-name-hint"
          {...form.register("nameSuffix")}
        />
      </div>
      <p
        id="auto-router-name-hint"
        className={cn(
          "text-xs",
          error ? "text-destructive" : "text-muted-foreground",
        )}
      >
        {error ??
          (autoFree
            ? "The model name clients request. Leave it empty to name the router auto."
            : "The model name clients request. Lowercase letters, numbers, dots, dashes and underscores.")}
      </p>
    </section>
  );
}

/**
 * The model that reads each session and judges how hard it is: one of an
 * organization-wide key's synced models with the `decisions` output, picked
 * like the tiers (key, then model), or Jev on the organization's default key.
 */
function DecisionSection({
  form,
  state,
  disabled,
  savedModel,
}: {
  form: UseFormReturn<FormValues>;
  state: AutoRoutingState;
  disabled: boolean;
  /** The saved router's decision model; null while creating one. */
  savedModel: string | null;
}) {
  const [keyOpen, setKeyOpen] = useState(false);
  const decision = form.watch("decision");
  const { keys, modelsByKey } = useDecisionOptions(state, decision.apiKeyId);
  const onDefault = decision.apiKeyId === DEFAULT_DECISION_KEY;
  const defaultOption: LlmModelSelectOption = {
    value: state.defaultDecisionModel,
    model: state.defaultDecisionModel,
    modelId: state.defaultDecisionModel,
    provider: "jev",
  };
  const options = onDefault
    ? [defaultOption]
    : (modelsByKey.get(decision.apiKeyId) ?? []);
  const set = (next: DecisionValue) =>
    form.setValue("decision", next, { shouldDirty: true });
  return (
    <section className="space-y-3" aria-label="Decision model">
      <div className="space-y-1">
        <h3 className="text-sm font-medium">Decision model</h3>
        <p className="text-xs text-muted-foreground">
          Reads each session to judge how hard it is. Changing it starts the
          router learning again from its own sessions.
        </p>
      </div>
      <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1.25fr)]">
        <LlmProviderApiKeyDropdown
          availableKeys={keys}
          selectedApiKeyId={onDefault ? null : decision.apiKeyId}
          open={keyOpen}
          onOpenChange={setKeyOpen}
          disabled={disabled}
          allowOrganizationDefault
          organizationDefaultSelected={onDefault}
          organizationDefaultDescription="Jev, on the organization's primary Jev key"
          onSelectOrganizationDefault={() => {
            set({
              apiKeyId: DEFAULT_DECISION_KEY,
              model: state.defaultDecisionModel,
            });
            setKeyOpen(false);
          }}
          onSelectKey={(apiKeyId) => {
            set({
              apiKeyId,
              model: modelsByKey.get(apiKeyId)?.[0]?.value ?? "",
            });
            setKeyOpen(false);
          }}
          triggerVariant="select"
          triggerClassName="w-full"
          triggerAriaLabel="Decision model provider key"
          emptyTriggerLabel="Organization default key"
        />
        <LlmModelSearchableSelect
          options={options}
          value={decision.model}
          onValueChange={(model) => set({ ...decision, model })}
          disabled={disabled}
          placeholder="Select decision model..."
          emptyMessage="This key serves no decision model."
          className="w-full"
          popoverContentClassName="w-[400px]"
          popoverAlign="start"
        />
      </div>
      {keys.length === 0 && (
        <p className="text-xs text-muted-foreground">
          <span>No organization-wide key serves a decision model yet. </span>
          <AddJevKeyLink />
        </p>
      )}
      {savedModel !== null && decision.model !== savedModel && (
        <InlineNotice data-testid="auto-routing-decision-model-change">
          <TriangleAlert />
          <span className="font-medium">Routing starts over</span>
          <InlineNoticeText>
            Sessions scored by the current decision model stop counting. Until
            enough are scored again, every session uses the normal model.
          </InlineNoticeText>
        </InlineNotice>
      )}
    </section>
  );
}

/**
 * The organization-wide keys of decision providers that serve a decision
 * model (plus the saved key, so the dialog can name it), and each key's
 * decision models by provider model id, the name a router stores.
 */
function useDecisionOptions(state: AutoRoutingState, savedKeyId: string) {
  const { data: allKeys = [] } = useLlmProviderApiKeys();
  const { data: models = [] } = useModelsWithApiKeys({
    includeAssignments: false,
  });
  const modelsByKey = useMemo(() => {
    const byKey = new Map<string, LlmModelSelectOption[]>();
    for (const model of models) {
      if (model.ignored || !model.outputModalities?.includes("decisions")) {
        continue;
      }
      for (const key of model.apiKeys) {
        byKey.set(key.id, [
          ...(byKey.get(key.id) ?? []),
          {
            value: model.modelId,
            model: model.description || model.modelId,
            modelId: model.modelId,
            provider: model.provider,
          },
        ]);
      }
    }
    // Jev's catalog is fixed, so a Jev key offers its default model before
    // its first sync, as the backend accepts.
    for (const key of allKeys) {
      if (key.provider === "jev" && !byKey.has(key.id)) {
        byKey.set(key.id, [
          {
            value: state.defaultDecisionModel,
            model: state.defaultDecisionModel,
            modelId: state.defaultDecisionModel,
            provider: "jev",
          },
        ]);
      }
    }
    return byKey;
  }, [models, allKeys, state.defaultDecisionModel]);
  const keys = useMemo(() => {
    const offered = new Set(
      state.decisionProviders.flatMap((provider) =>
        provider.apiKeys.map((key) => key.id),
      ),
    );
    return allKeys.filter(
      (key) =>
        key.id === savedKeyId ||
        (offered.has(key.id) && modelsByKey.has(key.id)),
    );
  }, [allKeys, state.decisionProviders, modelsByKey, savedKeyId]);
  return { keys, modelsByKey };
}

/**
 * A preset the router re-derives from usage on every plan, or a custom daily budget:
 * a line on what the choice does, one row of the segmented choice and its
 * cost, then where sessions would land on today's traffic.
 */
function BudgetSection({
  form,
  settings,
  defaultDecisionModel,
  disabled,
  budgetError,
  factorError,
}: {
  form: UseFormReturn<FormValues>;
  settings: AutoRouter | null;
  defaultDecisionModel: string;
  disabled: boolean;
  budgetError: string | null;
  factorError: string | null;
}) {
  const mode = form.watch("budgetMode");
  const hint = BUDGET_MODES.find((option) => option.value === mode)?.hint;
  const factorText = form.watch("expectedTrafficFactor");
  const learn = form.watch("learnFromPastSessions");
  // The estimate runs on the saved router, so it says nothing of a draft
  // that reads past sessions differently.
  const eligibilityEdited =
    settings !== null &&
    (learn !== settings.learnFromPastSessions ||
      form.watch("decision.model") !== settings.decisionModel.model);
  const estimate = useBudgetEstimate(
    mode,
    form.watch("budgetUsdPerDay"),
    !learn
      ? (settings?.expectedTrafficFactor ?? 1)
      : factorError === null
        ? Number(factorText)
        : null,
    settings,
    !!form.formState.dirtyFields.tiers,
    eligibilityEdited,
    learn && form.watch("decision.model") === defaultDecisionModel,
  );
  return (
    <section className="space-y-3">
      <div className="space-y-1">
        <h3 id="auto-routing-budget-heading" className="text-sm font-medium">
          Daily budget
        </h3>
        <p className="text-xs text-muted-foreground">{hint}</p>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <Controller
          control={form.control}
          name="budgetMode"
          render={({ field }) => (
            // The soft segmented look of the table/card view toggle, built on
            // radios so the choice keeps radio semantics and arrow keys.
            <RadioGroup
              value={field.value}
              onValueChange={(value) => field.onChange(value as BudgetMode)}
              disabled={disabled}
              aria-labelledby="auto-routing-budget-heading"
              className="inline-flex h-8 items-center gap-0.5 rounded-md border bg-muted p-px"
            >
              {BUDGET_MODES.map((option) => (
                <Label
                  key={option.value}
                  className="flex h-7 cursor-pointer items-center rounded-sm px-2.5 text-xs font-normal text-muted-foreground hover:text-foreground has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring has-[[data-state=checked]]:bg-raised has-[[data-state=checked]]:text-foreground has-[[data-state=checked]]:shadow-sm dark:has-[[data-state=checked]]:bg-accent"
                >
                  <RadioGroupItem value={option.value} className="sr-only" />
                  <span>{option.label}</span>
                </Label>
              ))}
            </RadioGroup>
          )}
        />
        <div className="ml-auto">
          {mode === "custom" ? (
            <div className="flex items-center gap-1.5 text-sm">
              <span className="text-muted-foreground">$</span>
              <Input
                id="auto-routing-budget"
                type="number"
                inputMode="decimal"
                step="any"
                aria-label="USD per day"
                className="h-8 w-24"
                disabled={disabled}
                aria-invalid={budgetError !== null}
                {...form.register("budgetUsdPerDay")}
              />
              <span className="text-muted-foreground">/ day</span>
            </div>
          ) : estimate.split ? (
            <p
              className={cn(
                "text-sm font-medium",
                estimate.stale && "opacity-60",
              )}
              title="At today's traffic"
              data-testid="auto-routing-preset-estimate"
            >
              ≈ {formatCurrency(estimate.split.budgetUsdPerDay)}/day
            </p>
          ) : null}
        </div>
      </div>
      {estimate.split ? (
        <TierSplit shares={estimate.split.shares} stale={estimate.stale} />
      ) : estimate.note ? (
        <p
          className="text-xs text-muted-foreground"
          data-testid="auto-routing-budget-note"
        >
          {estimate.note}
        </p>
      ) : null}
    </section>
  );
}

/**
 * Whether the router also learns from the organization's past sessions, and
 * how much busier than them it is expected to be while its own traffic is
 * too young to size the plan.
 */
function PastSessionsSection({
  form,
  settings,
  disabled,
  factorError,
}: {
  form: UseFormReturn<FormValues>;
  settings: AutoRouter | null;
  disabled: boolean;
  factorError: string | null;
}) {
  const learn = form.watch("learnFromPastSessions");
  const baseline = settings?.traffic.pastBaseline ?? null;
  return (
    <section className="space-y-3">
      <div className="flex items-start justify-between gap-3">
        <div className="space-y-1">
          <Label
            htmlFor="auto-routing-learn-past-sessions"
            className="text-sm font-medium"
          >
            Learn from past sessions
          </Label>
          <p className="text-xs text-muted-foreground">
            Starts the router from the organization's scored past sessions
            instead of waiting for its own. Only the default decision model can
            read them.
          </p>
        </div>
        <Controller
          control={form.control}
          name="learnFromPastSessions"
          render={({ field }) => (
            <Switch
              id="auto-routing-learn-past-sessions"
              checked={field.value}
              onCheckedChange={field.onChange}
              disabled={disabled}
            />
          )}
        />
      </div>
      {learn && (
        <div className="space-y-1">
          <div className="flex items-center justify-between gap-3">
            <Label
              htmlFor="auto-routing-traffic-factor"
              className="text-sm font-medium"
            >
              Expected traffic
            </Label>
            <div className="flex items-center gap-1.5 text-sm">
              <Input
                id="auto-routing-traffic-factor"
                type="number"
                inputMode="decimal"
                step="any"
                className="h-8 w-20"
                disabled={disabled}
                aria-invalid={factorError !== null}
                {...form.register("expectedTrafficFactor")}
              />
              <span className="text-muted-foreground">× past traffic</span>
            </div>
          </div>
          <p
            className="text-xs text-muted-foreground"
            data-testid="auto-routing-traffic-baseline"
          >
            {baseline
              ? `Past traffic across the organization: ~${Math.round(baseline.sessionsPerDay).toLocaleString("en-US")} sessions/day, ~${Math.round(baseline.tokensPerDay).toLocaleString("en-US")} tokens/day. `
              : ""}
            The plan is sized for this multiple of it until the router's own
            traffic spans a week.
          </p>
        </div>
      )}
    </section>
  );
}

type BudgetSplit = {
  budgetUsdPerDay: number;
  shares: readonly [number, number, number];
};

/**
 * The selected budget re-solved on today's traffic with the saved tiers: its
 * cost and the share of sessions each tier would get. A custom budget is
 * estimated once typing pauses; the last split stays up, dimmed, meanwhile.
 */
function useBudgetEstimate(
  mode: BudgetMode,
  budgetText: string,
  /** The factor being edited; null while it is invalid. */
  expectedTrafficFactor: number | null,
  settings: AutoRouter | null,
  tiersEdited: boolean,
  /** Whether the draft learns from past sessions or decides with another model than the saved router. */
  eligibilityEdited: boolean,
  draftReadsPastSessions: boolean,
): { split: BudgetSplit | null; stale: boolean; note: string | null } {
  const tiersSaved =
    settings !== null &&
    TIER_NAMES.every((tier) => settings.tiers[tier] !== null);
  const coldStart = settings?.status.coldStart ?? {
    scorerVersionId: "",
    sessions: 0,
    required: 1,
    pastSessions: 0,
  };
  const ready =
    tiersSaved &&
    !tiersEdited &&
    !eligibilityEdited &&
    coldStart.sessions >= coldStart.required;
  const budget = Number(budgetText);
  const debouncedBudget = useDebouncedValue(budget, 400);
  const debouncedFactor = useDebouncedValue(expectedTrafficFactor, 400);
  const customValid = validateBudget(budgetText) === null;
  // At the factor as typed, applied as a fit applies it: to past traffic only.
  const factor =
    expectedTrafficFactor !== null && debouncedFactor === expectedTrafficFactor
      ? expectedTrafficFactor
      : null;
  const body: Parameters<typeof useSimulateAutoRouting>[0] =
    !ready || factor === null
      ? null
      : mode !== "custom"
        ? { budgetPreset: mode, expectedTrafficFactor: factor }
        : customValid && debouncedBudget === budget
          ? { budgetUsdPerDay: budget, expectedTrafficFactor: factor }
          : null;
  const { data, isFetching, isError } = useSimulateAutoRouting(body);
  const summary =
    body && data?.status === "feasible" ? parsePlanSummary(data.summary) : null;
  const current: BudgetSplit | null =
    data?.status === "feasible" && summary
      ? {
          budgetUsdPerDay: data.budgetUsdPerDay,
          shares: summary.tier_session_share,
        }
      : null;
  // The last split shown, kept up (dimmed) while the next one loads.
  const lastRef = useRef<BudgetSplit | null>(null);
  if (current) lastRef.current = current;
  const last = lastRef.current;

  if (!settings) {
    return {
      split: null,
      stale: false,
      note: draftReadsPastSessions
        ? "A new router starts from the organization's scored past sessions. Save to see where sessions would land."
        : "A new router starts cold: every session runs on the normal model until it has scored enough of its own.",
    };
  }
  if (!tiersSaved || tiersEdited) {
    return {
      split: null,
      stale: false,
      note: "Save the models to see where sessions would land.",
    };
  }
  if (eligibilityEdited) {
    return {
      split: null,
      stale: false,
      note: "Save to see where sessions would land with these past sessions.",
    };
  }
  if (coldStart.sessions < coldStart.required) {
    return {
      split: null,
      stale: false,
      note: `Set once enough sessions are scored: ${coldStartProgress(coldStart)}. Until then, the router uses the normal model.`,
    };
  }
  if (mode === "custom" && !customValid) {
    return { split: null, stale: false, note: null };
  }
  if (data?.status === "infeasible" && !isFetching) {
    return {
      split: null,
      stale: false,
      note: `Today's traffic needs at least ${formatCurrency(data.minBudgetUsdPerDay)}/day.`,
    };
  }
  if (current && !isFetching)
    return { split: current, stale: false, note: null };
  if (last && !isError) return { split: last, stale: true, note: null };
  return {
    split: null,
    stale: false,
    note: isError ? "No estimate at today's traffic." : "Estimating…",
  };
}

/** One thin bar of the session share per tier, with the percentages under it. */
function TierSplit({
  shares,
  stale,
}: {
  shares: readonly [number, number, number];
  stale: boolean;
}) {
  return (
    <div
      className={cn("space-y-2", stale && "opacity-60")}
      data-testid="auto-routing-budget-split"
    >
      <div className="flex h-2 gap-0.5 overflow-hidden rounded-full">
        {TIER_NAMES.map((tier, i) =>
          shares[i] > 0 ? (
            <div
              key={tier}
              className={cn("transition-[flex-grow]", TIER_COLOR[tier].swatch)}
              style={{ flexGrow: shares[i] }}
            />
          ) : null,
        )}
      </div>
      <p className="flex flex-wrap gap-x-3 text-xs text-muted-foreground">
        {TIER_NAMES.map((tier, i) => (
          <span key={tier} className="flex items-center gap-1.5">
            <span
              className={cn("size-2 rounded-sm", TIER_COLOR[tier].swatch)}
            />
            <span>
              {Math.round(shares[i] * 100)}% {tier}
            </span>
          </span>
        ))}
        <span className="ml-auto">of sessions at today's traffic</span>
      </p>
    </div>
  );
}

type TierOptions = ReturnType<typeof useTierOptions>;

/**
 * Why no tier can be picked, and the way forward: a router runs every caller
 * on its tiers' keys, so a personal subscription or key cannot back one. A
 * caller holding one is offered an API key of the same provider, shared with
 * the organization.
 */
function NoOrganizationKeyNotice({
  personalKeys,
}: {
  personalKeys: TierOptions["personalKeys"];
}) {
  // Fresh, as Model providers reads it, so the link never names a provider
  // the admins just turned off.
  const catalog = useModelProviderCatalog({ fresh: true });
  const geminiVertexAiEnabled = useFeature("geminiVertexAiEnabled");
  const provider = personalKeys.find(
    (key) =>
      catalog.canAddApiKey(key.provider) &&
      !(key.provider === "gemini" && geminiVertexAiEnabled),
  )?.provider;
  const names = [...new Set(personalKeys.map((key) => key.name))];
  return (
    <InlineNotice variant="warning" data-testid="auto-routing-no-org-key">
      <TriangleAlert aria-hidden />
      <InlineNoticeBody>
        <span className="font-medium">
          No provider key is shared with the whole organization
        </span>
        <InlineNoticeText>
          Every chat, agent and virtual key on a router runs on its tiers' keys.{" "}
          {names.length > 0 ? (
            <span>
              {formatList(names)} {names.length === 1 ? "is" : "are"} only
              yours, so {names.length === 1 ? "it" : "they"} can't run a
              router.{" "}
            </span>
          ) : null}
          Add an API key or an enterprise plan for the whole organization.
        </InlineNoticeText>
      </InlineNoticeBody>
      <Button asChild variant="outline" size="xs" className="ml-auto">
        <Link
          href={
            provider
              ? `/llm/model-providers?create=${provider}&access=organization`
              : "/llm/model-providers?create=any&access=organization"
          }
        >
          {provider
            ? `Add ${catalog.label(provider)} API key`
            : "Add a provider key"}
        </Link>
      </Button>
    </InlineNotice>
  );
}

function formatList(items: string[]): string {
  return new Intl.ListFormat("en", { type: "conjunction" }).format(items);
}

function TierRow({
  tier,
  form,
  options,
  disabled,
}: {
  tier: TierName;
  form: UseFormReturn<FormValues>;
  options: TierOptions;
  disabled: boolean;
}) {
  const [keyOpen, setKeyOpen] = useState(false);
  const keyId = form.watch(`tiers.${tier}.providerApiKeyId`);
  return (
    <li className="grid gap-3 p-3 sm:grid-cols-[9rem_minmax(0,1fr)_minmax(0,1.25fr)] sm:items-start">
      <div className="space-y-1 sm:pt-2">
        <span className="block text-sm font-medium">{TIER_LABELS[tier]}</span>
        <span className="block text-xs text-muted-foreground">
          {TIER_HINTS[tier]}
        </span>
      </div>
      <LlmProviderApiKeyDropdown
        availableKeys={options.keys}
        selectedApiKeyId={keyId || null}
        open={keyOpen}
        onOpenChange={setKeyOpen}
        disabled={disabled || options.keys.length === 0}
        onSelectKey={(next) => {
          form.setValue(`tiers.${tier}.providerApiKeyId`, next, {
            shouldDirty: true,
          });
          form.setValue(`tiers.${tier}.modelId`, "", { shouldDirty: true });
          setKeyOpen(false);
        }}
        triggerVariant="select"
        triggerClassName="w-full"
        triggerAriaLabel={`${TIER_LABELS[tier]} provider key`}
        emptyTriggerLabel={
          options.keysLoaded && options.keys.length === 0
            ? "No organization key yet"
            : "Select provider key..."
        }
      />
      <Controller
        control={form.control}
        name={`tiers.${tier}.modelId`}
        render={({ field }) => (
          <LlmModelSearchableSelect
            options={options.modelsByKey.get(keyId) ?? []}
            value={field.value}
            onValueChange={field.onChange}
            disabled={disabled || !keyId}
            placeholder={keyId ? "Select model..." : "Select a key first"}
            emptyMessage="This key has no synced models."
            className="w-full"
            popoverContentClassName="w-[400px]"
            popoverAlign="start"
          />
        )}
      />
    </li>
  );
}

/**
 * The organization-wide keys a tier may run on, plus any key a tier is saved
 * on so the dialog can name it, and each key's chat models by catalog id.
 */
function useTierOptions(router: AutoRouter | null, state: AutoRoutingState) {
  const { eligibleApiKeyIds } = state;
  const tiers = router?.tiers;
  // Only a key list that loaded proves the organization has no key.
  const { data: allKeys = [], isSuccess: keysLoaded } = useLlmProviderApiKeys();
  const { data: models = [] } = useModelsWithApiKeys({
    includeAssignments: false,
  });
  const eligible = useMemo(
    () => new Set(eligibleApiKeyIds),
    [eligibleApiKeyIds],
  );
  const keys = useMemo(() => {
    const saved = new Set(TIER_NAMES.map((tier) => tiers?.[tier]?.apiKey.id));
    return allKeys.filter(
      (key) =>
        (eligible.has(key.id) || saved.has(key.id)) &&
        providerSupportsChat(key.provider),
    );
  }, [allKeys, eligible, tiers]);
  const modelsByKey = useMemo(() => {
    const byKey = new Map<string, LlmModelSelectOption[]>();
    for (const model of models) {
      // Decision-only models answer no chat: they are decision models.
      if (
        model.ignored ||
        model.embeddingDimensions ||
        (model.outputModalities && !model.outputModalities.includes("text"))
      ) {
        continue;
      }
      for (const key of model.apiKeys) {
        byKey.set(key.id, [
          ...(byKey.get(key.id) ?? []),
          {
            value: model.id,
            model: model.description || model.modelId,
            modelId: model.modelId,
            provider: model.provider,
            badge:
              chatLimit(model) === "responses-only"
                ? "Responses only"
                : undefined,
          },
        ]);
      }
    }
    return byKey;
  }, [models]);
  const chatLimits = useMemo(
    () =>
      new Map(
        models.flatMap((model) => {
          const kind = chatLimit(model);
          const name = model.description || model.modelId;
          return kind ? [[model.id, { kind, name }] as const] : [];
        }),
      ),
    [models],
  );
  // The caller's own chat credentials (personal subscriptions and keys): they
  // cannot run a router, which every caller on it would spend.
  const personalKeys = useMemo(
    () =>
      allKeys.filter(
        (key) =>
          key.scope === "personal" &&
          !eligible.has(key.id) &&
          providerSupportsChat(key.provider),
      ),
    [allKeys, eligible],
  );
  return {
    keys,
    keysLoaded,
    eligible,
    modelsByKey,
    chatLimits,
    personalKeys,
  };
}

/**
 * How a model as a tier limits its router. "responses-only": the provider has
 * no chat-completions endpoint for it, so those requests are refused.
 * "no-chat-tools": its chat-completions endpoint rejects tools, which the
 * platform's own chats and agents send. Both take chats and agents off the
 * router.
 */
function chatLimit(model: {
  provider: string;
  modelId: string;
  supportedEndpoints: unknown;
}): "responses-only" | "no-chat-tools" | null {
  const { supportedEndpoints } = model;
  const described = {
    provider: model.provider,
    modelId: model.modelId,
    supportedEndpoints: Array.isArray(supportedEndpoints)
      ? supportedEndpoints.filter((entry) => typeof entry === "string")
      : null,
  };
  if (modelLacksChatCompletions(described)) return "responses-only";
  return modelRequiresResponsesApi(described) ? "no-chat-tools" : null;
}

function toFormValues(
  router: AutoRouter | null,
  state: AutoRoutingState,
): FormValues {
  const tier = (name: TierName): TierValue => ({
    providerApiKeyId: router?.tiers[name]?.apiKey.id ?? "",
    modelId: router?.tiers[name]?.id ?? "",
  });
  return {
    nameSuffix: router?.name.startsWith(AUTO_ROUTER_NAME_PREFIX)
      ? router.name.slice(AUTO_ROUTER_NAME_PREFIX.length)
      : "",
    // Nothing chosen yet starts on Balanced.
    budgetMode:
      router?.budgetPreset ??
      (router?.budgetUsdPerDay == null ? "balanced" : "custom"),
    budgetUsdPerDay: router?.budgetUsdPerDay?.toString() ?? "",
    learnFromPastSessions: router?.learnFromPastSessions ?? true,
    expectedTrafficFactor: (router?.expectedTrafficFactor ?? 1).toString(),
    tiers: { fast: tier("fast"), normal: tier("normal"), smart: tier("smart") },
    decision: toDecisionValue(router, state),
  };
}

/** A router without a key of its own asks Jev on the organization's default key. */
function toDecisionValue(
  router: AutoRouter | null,
  state: AutoRoutingState,
): DecisionValue {
  const saved = router?.decisionModel;
  return {
    apiKeyId: saved?.apiKeyId ?? DEFAULT_DECISION_KEY,
    model: saved?.model ?? state.defaultDecisionModel,
  };
}

function toName(suffix: string): string {
  const trimmed = suffix.trim();
  return trimmed ? `${AUTO_ROUTER_NAME_PREFIX}${trimmed}` : AUTO_ROUTER_NAME;
}

function validateName(
  suffix: string,
  router: AutoRouter | null,
  existingNames: string[],
): string | null {
  const trimmed = suffix.trim();
  if (trimmed && !NAME_SUFFIX_PATTERN.test(trimmed)) {
    return "Use lowercase letters, numbers, dots, dashes and underscores in the name.";
  }
  const name = toName(suffix);
  if (name !== router?.name && existingNames.includes(name)) {
    return trimmed
      ? `Another router is already named ${name}.`
      : "Give the router a name.";
  }
  return null;
}

function validateBudget(value: string): string | null {
  if (!value.trim()) return "Set a daily budget.";
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < MIN_BUDGET || parsed > MAX_BUDGET) {
    return `Enter a budget between ${MIN_BUDGET} and ${MAX_BUDGET.toLocaleString("en-US")}.`;
  }
  return null;
}

function validateFactor(value: string): string | null {
  const parsed = Number(value);
  if (
    !value.trim() ||
    !Number.isFinite(parsed) ||
    parsed <= 0 ||
    parsed > MAX_TRAFFIC_FACTOR
  ) {
    return `Enter an expected traffic multiple above 0 and up to ${MAX_TRAFFIC_FACTOR}.`;
  }
  return null;
}

function toDecisionBody(decision: DecisionValue) {
  return {
    apiKeyId:
      decision.apiKeyId === DEFAULT_DECISION_KEY ? null : decision.apiKeyId,
    model: decision.model,
  };
}

function toCreateBody(values: FormValues): AutoRouterCreate {
  return {
    name: toName(values.nameSuffix),
    ...(values.budgetMode === "custom"
      ? { budgetUsdPerDay: Number(values.budgetUsdPerDay) }
      : { budgetPreset: values.budgetMode }),
    tiers: values.tiers,
    decisionModel: toDecisionBody(values.decision),
    learnFromPastSessions: values.learnFromPastSessions,
    ...(values.learnFromPastSessions && {
      expectedTrafficFactor: Number(values.expectedTrafficFactor),
    }),
  };
}

/** Only edited fields go out; the tiers go together. */
function changedFields(
  values: FormValues,
  router: AutoRouter,
  state: AutoRoutingState,
): AutoRouterUpdate {
  const saved = toFormValues(router, state);
  const tiersChanged = TIER_NAMES.some(
    (tier) =>
      values.tiers[tier].providerApiKeyId !==
        saved.tiers[tier].providerApiKeyId ||
      values.tiers[tier].modelId !== saved.tiers[tier].modelId,
  );
  const custom = values.budgetMode === "custom";
  const savedMode =
    router.budgetPreset ?? (router.budgetUsdPerDay === null ? null : "custom");
  const name = toName(values.nameSuffix);
  return {
    ...(name !== router.name ? { name } : {}),
    ...(values.budgetMode !== savedMode
      ? {
          budgetPreset:
            values.budgetMode === "custom" ? null : values.budgetMode,
        }
      : {}),
    ...(custom && values.budgetUsdPerDay !== saved.budgetUsdPerDay
      ? { budgetUsdPerDay: Number(values.budgetUsdPerDay) }
      : {}),
    ...(tiersChanged ? { tiers: values.tiers } : {}),
    ...(values.decision.apiKeyId !== saved.decision.apiKeyId ||
    values.decision.model !== saved.decision.model
      ? { decisionModel: toDecisionBody(values.decision) }
      : {}),
    ...(values.learnFromPastSessions !== saved.learnFromPastSessions
      ? { learnFromPastSessions: values.learnFromPastSessions }
      : {}),
    ...(values.learnFromPastSessions &&
    Number(values.expectedTrafficFactor) !== Number(saved.expectedTrafficFactor)
      ? { expectedTrafficFactor: Number(values.expectedTrafficFactor) }
      : {}),
  };
}
