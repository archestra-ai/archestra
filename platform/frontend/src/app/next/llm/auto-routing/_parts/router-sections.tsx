"use client";

import { type ReactNode, useId, useState } from "react";
import {
  TIER_COLOR,
  TIER_LABELS,
  TIER_NAMES,
  type TierName,
} from "@/app/llm/auto-routing/_parts/tiers";
import { Button } from "@/components/kit/button";
import { Card, EditCard, FactCard } from "@/components/kit/card";
import { Field, Input } from "@/components/kit/field";
import { Notice } from "@/components/kit/notice";
import { Section } from "@/components/kit/section";
import { SegmentedControl } from "@/components/kit/segmented-control";
import { ShareBar } from "@/components/kit/share-bar";
import { Switch } from "@/components/kit/switch";
import Link from "@/components/link";
import {
  LlmModelSearchableSelect,
  type LlmModelSelectOption,
} from "@/components/llm-model-select";
import { LlmProviderApiKeyDropdown } from "@/components/llm-provider-api-key-dropdown";
import type { AutoRouter, AutoRoutingState } from "@/lib/auto-routing.query";
import { formatCurrency } from "@/lib/utils/format-currency";
import { cn } from "@/lib/utils/tailwind";
import { ADD_JEV_KEY_HREF } from "./past-sessions";
import {
  BUDGET_MODES,
  type BudgetMode,
  DEFAULT_DECISION_KEY,
  type DecisionValue,
  type RouterDraft,
  TIER_HINTS,
  type TierValue,
  validateBudget,
  validateFactor,
} from "./router-form";
import { useBudgetEstimate } from "./use-budget-estimate";
import { type TierOptions, useDecisionOptions } from "./use-router-options";

/** What every editable section of the router page gets from the page. */
type SectionProps = {
  draft: RouterDraft;
  saved: RouterDraft;
  update: (patch: Partial<RouterDraft>) => void;
  /** The saved router; null on the New page. */
  router: AutoRouter | null;
  state: AutoRoutingState;
  /** May change the router; readers see the facts only. */
  editable: boolean;
  /** The editor is open. */
  open: boolean;
  onEdit: () => void;
  /** Puts the saved values back and closes the editor. */
  onCancel: () => void;
};

export const MODELS_SECTION_ID = "auto-router-models";

/** The model and key each tier runs on. */
export function ModelsSection({
  options,
  notices,
  ...props
}: SectionProps & {
  options: TierOptions;
  /** The tier problems the page found (unshared key, no organization key). */
  notices: {
    noOrganizationKey: boolean;
    unsharedKeyName: string | null;
  };
}) {
  const { draft, router, update, open } = props;
  const limitedTiers = TIER_NAMES.flatMap(
    (tier) => options.chatLimits.get(draft.tiers[tier].modelId) ?? [],
  );
  // One such tier limits the whole router; the tier with no chat completions
  // at all limits it most.
  const limitedTier =
    limitedTiers.find((limit) => limit.kind === "responses-only") ??
    limitedTiers[0];
  const setTier = (tier: TierName, value: TierValue) =>
    update({ tiers: { ...draft.tiers, [tier]: value } });
  return (
    <div id={MODELS_SECTION_ID} className="scroll-mt-24">
      <Section title="Models">
        <div className="flex flex-col gap-3">
          {notices.noOrganizationKey && (
            <Notice
              tone="warning"
              title="No provider key is shared with the whole organization"
              action={
                props.editable && (
                  <Button size="sm" asChild>
                    <Link href="/llm/model-providers?create=any&access=organization">
                      Add provider API key
                    </Link>
                  </Button>
                )
              }
            >
              {router
                ? "To change the router's tiers"
                : "To create an auto router"}
              , add a provider API key shared with everyone in your
              organization.
            </Notice>
          )}
          {notices.unsharedKeyName && (
            <Notice
              tone="warning"
              title={`"${notices.unsharedKeyName}" is not shared with the whole organization`}
              action={
                <Button size="sm" asChild>
                  <Link href="/next/llm/model-providers">Model Providers</Link>
                </Button>
              }
            >
              The router keeps running on it, but changing the tiers needs
              organization-wide keys.
            </Notice>
          )}
          {limitedTier && (
            <Notice
              tone="info"
              title={
                limitedTier.kind === "responses-only"
                  ? `${limitedTier.name} is served only on the Responses API`
                  : `${limitedTier.name} takes tools only on the Responses API`
              }
            >
              {limitedTier.kind === "responses-only"
                ? "While it is a tier, the router serves Responses requests only. Chat completions requests are refused, and chats and agents on the router are not routed."
                : "While it is a tier, chats and agents on the router are not routed. Requests to the Unified Model API still are."}
            </Notice>
          )}
          {open ? (
            <EditCard onCancel={props.onCancel}>
              <div className="@container flex flex-col gap-6">
                {TIER_NAMES.map((tier) => (
                  <TierEditor
                    key={tier}
                    tier={tier}
                    value={draft.tiers[tier]}
                    onChange={(value) => setTier(tier, value)}
                    options={options}
                  />
                ))}
              </div>
            </EditCard>
          ) : (
            <Facts {...props}>
              <div className="flex flex-col gap-2">
                {TIER_NAMES.map((tier) => {
                  const value = draft.tiers[tier];
                  const savedTier = router?.tiers[tier] ?? null;
                  const model =
                    (savedTier?.id === value.modelId
                      ? savedTier.modelId
                      : null) ?? options.modelName(value.modelId);
                  const key =
                    options.keys.find(
                      (each) => each.id === value.providerApiKeyId,
                    )?.name ??
                    (savedTier?.apiKey.id === value.providerApiKeyId
                      ? savedTier.apiKey.name
                      : null);
                  return (
                    <div
                      key={tier}
                      className="flex min-w-0 flex-wrap items-baseline gap-x-2"
                    >
                      <span className="w-16 shrink-0 text-foreground">
                        {TIER_LABELS[tier]}
                      </span>
                      {model ? (
                        <>
                          <span className="min-w-0 truncate font-mono text-foreground">
                            {model}
                          </span>
                          {key && (
                            <span className="min-w-0 truncate">on {key}</span>
                          )}
                        </>
                      ) : (
                        <span>Not set</span>
                      )}
                    </div>
                  );
                })}
              </div>
            </Facts>
          )}
        </div>
      </Section>
    </div>
  );
}

/** A preset the router re-derives from usage on every plan, or a custom daily budget. */
export function BudgetSection(props: SectionProps) {
  const { draft, open } = props;
  const mode = BUDGET_MODES.find((option) => option.value === draft.budgetMode);
  return (
    <Section title="Budget">
      {open ? (
        <EditCard onCancel={props.onCancel}>
          <BudgetEditor {...props} />
        </EditCard>
      ) : (
        <Facts {...props}>
          <p className="text-foreground">
            {draft.budgetMode === "custom"
              ? draft.budgetUsdPerDay
                ? `${formatCurrency(Number(draft.budgetUsdPerDay))} a day`
                : "Not set"
              : mode?.label}
          </p>
          <p>{mode?.hint}</p>
        </Facts>
      )}
    </Section>
  );
}

/**
 * Whether the router also learns from the organization's past sessions, and
 * how much busier than them it is expected to be.
 */
export function LearningSection({
  pastSessionsUnused,
  ...props
}: SectionProps & {
  /** Set to learn from past sessions, but a custom decision model can't read them. */
  pastSessionsUnused: boolean;
}) {
  const { draft, update, router, open } = props;
  const factorError = draft.learnFromPastSessions
    ? validateFactor(draft.expectedTrafficFactor)
    : null;
  const baseline = router?.traffic.pastBaseline ?? null;
  return (
    <Section title="Learning">
      <div className="flex flex-col gap-3">
        {pastSessionsUnused && (
          <Notice tone="info" title="Past sessions are not used">
            Past sessions are scored with the default decision model, so a
            router with a custom one learns from its own sessions only.
          </Notice>
        )}
        {open ? (
          <EditCard onCancel={props.onCancel}>
            <div className="flex flex-col gap-6">
              <div className="flex flex-col gap-2">
                <Switch
                  checked={draft.learnFromPastSessions}
                  onCheckedChange={(on) =>
                    update({ learnFromPastSessions: on })
                  }
                  label="Learn from past sessions"
                />
                <p className="text-xs text-muted-foreground">
                  Starts the router from the organization&apos;s scored past
                  sessions instead of waiting for its own. Only the default
                  decision model can read them.
                </p>
              </div>
              {draft.learnFromPastSessions && (
                <Field
                  label="Expected traffic"
                  hint={`${
                    baseline
                      ? `Past traffic across the organization: about ${Math.round(baseline.sessionsPerDay).toLocaleString("en-US")} sessions and ${Math.round(baseline.tokensPerDay).toLocaleString("en-US")} tokens a day. `
                      : ""
                  }The plan is sized for this multiple of it until the router's own traffic spans a week.`}
                  error={factorError}
                >
                  <Input
                    type="number"
                    inputMode="decimal"
                    step="any"
                    suffix="× past traffic"
                    className="max-w-48"
                    value={draft.expectedTrafficFactor}
                    onChange={(event) =>
                      update({ expectedTrafficFactor: event.target.value })
                    }
                  />
                </Field>
              )}
            </div>
          </EditCard>
        ) : (
          <Facts {...props}>
            <p className="text-foreground">
              {draft.learnFromPastSessions
                ? `Learns from past sessions, sized for ${Number(draft.expectedTrafficFactor).toLocaleString("en-US")}× past traffic`
                : "Learns from its own sessions only"}
            </p>
          </Facts>
        )}
      </div>
    </Section>
  );
}

/**
 * The model that reads each session and judges how hard it is: one of an
 * organization-wide key's synced models with the `decisions` output, picked
 * like the tiers (key, then model), or Jev on the organization's default key.
 */
export function DecisionSection(props: SectionProps) {
  const { draft, saved, router, state, open } = props;
  const { keys } = useDecisionOptions(state, draft.decision.apiKeyId);
  const onDefault = draft.decision.apiKeyId === DEFAULT_DECISION_KEY;
  const keyName = onDefault
    ? "the organization's default Jev key"
    : (keys.find((key) => key.id === draft.decision.apiKeyId)?.name ?? null);
  const scorerKey = router?.status.scorerApiKey ?? null;
  return (
    <Section title="Decision model">
      <div className="flex flex-col gap-3">
        {router !== null && draft.decision.model !== saved.decision.model && (
          <Notice tone="warning" title="Routing starts over">
            Sessions scored by the current decision model stop counting. Until
            enough are scored again, every session uses the normal model.
          </Notice>
        )}
        {open ? (
          <EditCard onCancel={props.onCancel}>
            <DecisionEditor {...props} />
          </EditCard>
        ) : (
          <Facts {...props}>
            <p className="min-w-0 truncate">
              <span className="font-mono text-foreground">
                {draft.decision.model}
              </span>
              {keyName && ` on ${keyName}`}
            </p>
            {scorerKey && (
              <p>
                Sessions are scored with {scorerKey.name}.{" "}
                <Link
                  href="/next/llm/model-providers"
                  className="text-link underline-offset-4 hover:underline"
                >
                  Manage in Model Providers
                </Link>
              </p>
            )}
          </Facts>
        )}
      </div>
    </Section>
  );
}

// ===== Internal =====

/** A closed section's facts, with Edit for those who may change them. */
function Facts({
  editable,
  router,
  onEdit,
  children,
}: Pick<SectionProps, "editable" | "router" | "onEdit"> & {
  children: ReactNode;
}) {
  if (!editable) {
    return (
      <Card>
        <div className="min-w-0 space-y-1 text-sm text-muted-foreground">
          {children}
        </div>
      </Card>
    );
  }
  // On the New page Edit shows at once; on a saved router it waits for hover.
  return (
    <FactCard onEdit={onEdit} revealEdit={router === null}>
      {children}
    </FactCard>
  );
}

function TierEditor({
  tier,
  value,
  onChange,
  options,
}: {
  tier: TierName;
  value: TierValue;
  onChange: (value: TierValue) => void;
  options: TierOptions;
}) {
  const [keyOpen, setKeyOpen] = useState(false);
  const headingId = useId();
  const keyId = value.providerApiKeyId;
  return (
    <fieldset aria-labelledby={headingId} className="flex flex-col gap-2">
      <div id={headingId} className="flex min-w-0 items-baseline gap-2">
        <span className="text-sm font-medium text-strong">
          {TIER_LABELS[tier]}
        </span>
        <span className="min-w-0 truncate text-xs text-muted-foreground">
          {TIER_HINTS[tier]}
        </span>
      </div>
      <div className="grid gap-2 @md:grid-cols-2">
        <LlmProviderApiKeyDropdown
          triggerVariant="kit"
          availableKeys={options.keys}
          selectedApiKeyId={keyId || null}
          open={keyOpen}
          onOpenChange={setKeyOpen}
          disabled={options.keys.length === 0}
          onSelectKey={(next) =>
            // A new key has other models: the model is picked again.
            onChange({ providerApiKeyId: next, modelId: "" })
          }
          triggerAriaLabel={`${TIER_LABELS[tier]} provider key`}
          emptyTriggerLabel={
            options.keysLoaded && options.keys.length === 0
              ? "No organization key yet"
              : "Select provider key"
          }
        />
        <LlmModelSearchableSelect
          variant="kit"
          options={options.modelsByKey.get(keyId) ?? []}
          value={value.modelId}
          onValueChange={(modelId) => onChange({ ...value, modelId })}
          disabled={!keyId}
          placeholder={keyId ? "Select model" : "Select a key first"}
          emptyMessage="This key has no synced models."
          ariaLabel={`${TIER_LABELS[tier]} model`}
        />
      </div>
    </fieldset>
  );
}

function BudgetEditor({ draft, update, router, state }: SectionProps) {
  const mode = draft.budgetMode;
  const hint = BUDGET_MODES.find((option) => option.value === mode)?.hint;
  const headingId = useId();
  const budgetError =
    mode === "custom" ? validateBudget(draft.budgetUsdPerDay) : null;
  const factorError = draft.learnFromPastSessions
    ? validateFactor(draft.expectedTrafficFactor)
    : null;
  const saved = router;
  const tiersEdited =
    saved !== null &&
    TIER_NAMES.some(
      (tier) =>
        draft.tiers[tier].modelId !== (saved.tiers[tier]?.id ?? "") ||
        draft.tiers[tier].providerApiKeyId !==
          (saved.tiers[tier]?.apiKey.id ?? ""),
    );
  // The estimate runs on the saved router, so it says nothing of a draft
  // that reads past sessions differently.
  const eligibilityEdited =
    saved !== null &&
    (draft.learnFromPastSessions !== saved.learnFromPastSessions ||
      draft.decision.model !== saved.decisionModel.model);
  const estimate = useBudgetEstimate({
    mode,
    budgetText: draft.budgetUsdPerDay,
    expectedTrafficFactor: !draft.learnFromPastSessions
      ? (saved?.expectedTrafficFactor ?? 1)
      : factorError === null
        ? Number(draft.expectedTrafficFactor)
        : null,
    settings: saved,
    tiersEdited,
    eligibilityEdited,
    draftReadsPastSessions:
      draft.learnFromPastSessions &&
      draft.decision.model === state.defaultDecisionModel,
  });
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-2">
        <span id={headingId} className="text-sm font-medium text-strong">
          Daily budget
        </span>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <SegmentedControl<BudgetMode>
            size="sm"
            aria-labelledby={headingId}
            value={mode}
            onValueChange={(next) => update({ budgetMode: next })}
            options={BUDGET_MODES.map(({ value, label }) => ({
              value,
              label,
            }))}
          />
          {mode !== "custom" && estimate.split && (
            <p
              className={cn(
                "text-sm font-medium whitespace-nowrap text-strong tabular-nums",
                estimate.stale && "opacity-50",
              )}
            >
              About {formatCurrency(estimate.split.budgetUsdPerDay)} a day at
              today&apos;s traffic
            </p>
          )}
        </div>
        <p className="text-xs text-muted-foreground">{hint}</p>
      </div>
      {mode === "custom" && (
        <Field label="Spend up to" error={budgetError}>
          <Input
            type="number"
            inputMode="decimal"
            step="any"
            prefix="$"
            suffix="/ day"
            className="max-w-48"
            value={draft.budgetUsdPerDay}
            onChange={(event) =>
              update({ budgetUsdPerDay: event.target.value })
            }
          />
        </Field>
      )}
      {estimate.split ? (
        <div className="flex flex-col gap-2">
          <ShareBar
            dimmed={estimate.stale}
            rows={[{ name: "Sessions", shares: [...estimate.split.shares] }]}
            series={TIER_NAMES.map((tier) => ({
              key: tier,
              label: TIER_LABELS[tier],
              color: TIER_COLOR[tier].css,
            }))}
            legend={(i) =>
              `${TIER_LABELS[TIER_NAMES[i]]} ${Math.round((estimate.split?.shares[i] ?? 0) * 100)}%`
            }
          />
          <p className="text-xs text-muted-foreground">
            Where sessions would go at today&apos;s traffic
          </p>
        </div>
      ) : (
        estimate.note && (
          <p className="text-xs text-muted-foreground">{estimate.note}</p>
        )
      )}
    </div>
  );
}

function DecisionEditor({ draft, update, state }: SectionProps) {
  const decision = draft.decision;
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
  const set = (next: DecisionValue) => update({ decision: next });
  return (
    <div className="@container flex flex-col gap-2">
      <div className="grid gap-2 @md:grid-cols-2">
        <LlmProviderApiKeyDropdown
          triggerVariant="kit"
          availableKeys={keys}
          selectedApiKeyId={onDefault ? null : decision.apiKeyId}
          open={false}
          onOpenChange={() => {}}
          allowOrganizationDefault
          organizationDefaultSelected={onDefault}
          organizationDefaultDescription="Jev, on the organization's primary Jev key"
          onSelectOrganizationDefault={() =>
            set({
              apiKeyId: DEFAULT_DECISION_KEY,
              model: state.defaultDecisionModel,
            })
          }
          onSelectKey={(apiKeyId) =>
            set({
              apiKeyId,
              model: modelsByKey.get(apiKeyId)?.[0]?.value ?? "",
            })
          }
          triggerAriaLabel="Decision model provider key"
          emptyTriggerLabel="Organization default key"
        />
        <LlmModelSearchableSelect
          variant="kit"
          options={options}
          value={decision.model}
          onValueChange={(model) => set({ ...decision, model })}
          placeholder="Select decision model"
          emptyMessage="This key serves no decision model."
          ariaLabel="Decision model"
        />
      </div>
      {keys.length === 0 && (
        <p className="text-xs text-muted-foreground">
          No organization-wide key serves a decision model yet.{" "}
          <Link
            href={ADD_JEV_KEY_HREF}
            className="text-link underline-offset-4 hover:underline"
          >
            Add an organization-wide Jev key
          </Link>
        </p>
      )}
    </div>
  );
}
