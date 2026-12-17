"use client";

import {
  builtInProviderLabel,
  GITHUB_COPILOT_ORGANIZATION_LABEL,
  isPersonalSubscriptionProvider,
  MAX_INTEGRATION_DISPLAY_NAME_LENGTH,
  type ModelProviderOverride,
  type ModelProviderOverrides,
  PERSONAL_SUBSCRIPTION_LABELS,
  type ProviderPlan,
  ProviderPlanSchema,
  providerPlans,
  pruneIntegrationOverrides,
  type SupportedProvider,
  SupportedProviders,
  subscriptionKindForProvider,
} from "@archestra/shared";
import { Pencil, RotateCcw } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import {
  CollectionFilters,
  FilterBar,
  filterSearchClass,
} from "@/components/filter-bar";
import { ProviderIcon } from "@/components/provider-icon";
import { WithPermissions } from "@/components/roles/with-permissions";
import { SearchInput } from "@/components/search-input";
import {
  SettingsBlock,
  SettingsSaveBar,
} from "@/components/settings/settings-block";
import { SubscriptionBrandIcon } from "@/components/subscription-brand-icon";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Switch } from "@/components/ui/switch";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import {
  useOrganization,
  useUpdateIntegrationSettings,
} from "@/lib/organization.query";
import { providerSearchHaystack } from "@/lib/provider-search";

/**
 * Which model providers this deployment offers, and what it calls them.
 *
 * Availability and the name live on one row per provider because they are the
 * same decision made twice: a provider you offer usually needs the name your
 * organization knows it by. Splitting them into a chip list and a separate
 * list of name fields made the reader match provider to row across two
 * controls.
 *
 * A provider switched off leaves every picker, and the API refuses to
 * configure it. Keys that already exist keep working. A provider with more
 * than one way in gets one row per plan, so each switches off separately:
 * OpenAI, Anthropic and xAI API keys beside ChatGPT, Claude Code and
 * SuperGrok, and GitHub Copilot personal subscriptions beside enterprise
 * plans. Every plan off is the provider off.
 */
export function ModelProvidersSection() {
  const { data: organization } = useOrganization();
  const updateMutation = useUpdateIntegrationSettings(
    "Model providers updated",
    "Failed to update model providers",
  );

  const overrides = organization?.modelProviderOverrides ?? null;
  const savedDraft = toDraft(overrides);
  const savedKey = JSON.stringify(savedDraft);

  const [draft, setDraft] = useState(savedDraft);
  const [search, setSearch] = useState("");

  // Adopt what the server holds once the organization arrives, and again after
  // a save replaces it.
  const lastSavedKey = useRef(savedKey);
  useEffect(() => {
    if (lastSavedKey.current === savedKey) return;
    lastSavedKey.current = savedKey;
    setDraft(savedDraft);
  }, [savedKey, savedDraft]);

  const hasChanges = JSON.stringify(draft) !== savedKey;

  // Matches the organization's own name too, so a renamed provider is findable
  // by the name people here actually know it by, and the entry's aliases, so a
  // generic entry is findable by the products it serves.
  const query = search.trim().toLowerCase();
  const visible = CARDS.filter((card) =>
    providerSearchHaystack({
      provider: card.provider,
      labels: [
        cardLabel(card),
        cardName(draft[card.provider] ?? EMPTY_DRAFT_ENTRY, card),
        cardNote(card),
        // A personal subscription is also found by the provider it runs on.
        isPersonalCard(card) ? builtInProviderLabel(card.provider) : null,
      ],
    })
      .toLowerCase()
      .includes(query),
  );

  const patch = (provider: SupportedProvider, changes: Partial<DraftEntry>) =>
    setDraft((prev) => ({
      ...prev,
      [provider]: { ...prev[provider], ...changes },
    }));

  const handleSave = async () => {
    const next: ModelProviderOverrides = {};
    for (const provider of SupportedProviders) {
      next[provider] = toOverride(provider, draft[provider]);
    }
    await updateMutation.mutateAsync({
      modelProviderOverrides: pruneIntegrationOverrides(next),
    });
  };

  return (
    <>
      <SettingsBlock
        id="model-providers"
        title="Model providers"
        description="Which providers this deployment offers, and the name it shows them under. A provider you switch off leaves every picker, and the API refuses to configure it — keys that already exist keep working."
        control={null}
      >
        <WithPermissions
          permissions={{ organizationSettings: ["update"] }}
          noPermissionHandle="tooltip"
        >
          {({ hasPermission }) => {
            const locked = updateMutation.isPending || !hasPermission;
            return (
              <div>
                <CollectionFilters>
                  <FilterBar
                    onClearFilters={search ? () => setSearch("") : undefined}
                    search={
                      <SearchInput
                        value={search}
                        onSearchChange={setSearch}
                        syncQueryParams={false}
                        placeholder="Search providers…"
                        className={filterSearchClass}
                      />
                    }
                  />
                </CollectionFilters>

                {visible.length === 0 ? (
                  <p className="py-6 text-center text-sm text-muted-foreground">
                    No providers match “{search}”.
                  </p>
                ) : (
                  <ScrollingList>
                    <ul className="divide-y" aria-label="Model providers">
                      {visible.map((card) => {
                        const { provider, plan } = card;
                        const entry = draft[provider] ?? EMPTY_DRAFT_ENTRY;
                        return (
                          <ProviderRow
                            key={cardId(card)}
                            card={card}
                            name={cardName(entry, card)}
                            available={
                              plan ? !entry.hiddenPlans[plan] : !entry.hidden
                            }
                            locked={locked}
                            onAvailableChange={(checked) =>
                              plan
                                ? patch(provider, {
                                    hiddenPlans: {
                                      ...entry.hiddenPlans,
                                      [plan]: !checked,
                                    },
                                  })
                                : patch(provider, { hidden: !checked })
                            }
                            onRename={(name) =>
                              patch(provider, { [cardNameField(card)]: name })
                            }
                          />
                        );
                      })}
                    </ul>
                  </ScrollingList>
                )}
              </div>
            );
          }}
        </WithPermissions>
      </SettingsBlock>
      <SettingsSaveBar
        hasChanges={hasChanges}
        isSaving={updateMutation.isPending}
        permissions={{ organizationSettings: ["update"] }}
        onSave={handleSave}
        onCancel={() => setDraft(savedDraft)}
      />
    </>
  );
}

/**
 * The bordered list, about nine rows tall, scrolling inside itself so every
 * provider does not push the rest of the page down. A fade at an edge says
 * there are more rows that way.
 */
function ScrollingList({ children }: { children: ReactNode }) {
  const root = useRef<HTMLDivElement>(null);
  const [more, setMore] = useState({ above: false, below: false });
  const measure = () => {
    const viewport = root.current?.querySelector<HTMLElement>(
      "[data-slot=scroll-area-viewport]",
    );
    if (!viewport) return;
    const { scrollTop, scrollHeight, clientHeight } = viewport;
    const above = scrollTop > 1;
    const below = scrollTop + clientHeight < scrollHeight - 1;
    setMore((prev) =>
      prev.above === above && prev.below === below ? prev : { above, below },
    );
  };
  // The rows change with the search, so measure after every render.
  useEffect(measure);

  return (
    <div className="relative overflow-hidden rounded-lg border bg-card">
      <ScrollArea
        ref={root}
        type="auto"
        onScrollCapture={measure}
        className="[&_[data-slot=scroll-area-viewport]]:max-h-[470px] [&_[data-slot=scroll-area-viewport]>div]:!block"
      >
        {children}
      </ScrollArea>
      <div
        aria-hidden="true"
        data-visible={more.above}
        className="pointer-events-none absolute inset-x-0 top-0 h-6 bg-gradient-to-b from-card to-transparent opacity-0 transition-opacity data-[visible=true]:opacity-100"
      />
      <div
        aria-hidden="true"
        data-visible={more.below}
        className="pointer-events-none absolute inset-x-0 bottom-0 h-12 bg-gradient-to-t from-card to-transparent opacity-0 transition-opacity data-[visible=true]:opacity-100"
      />
    </div>
  );
}

/**
 * One provider in the list: its icon, the name it shows under, and its
 * switch. The name is edited in place rather than in an always-open field, so
 * a list of every provider stays one line a provider; a renamed provider keeps
 * its own name beside the new one, so an admin still knows what it is.
 */
function ProviderRow({
  card,
  name,
  available,
  locked,
  onAvailableChange,
  onRename,
}: {
  card: ProviderCard;
  name: string;
  available: boolean;
  locked: boolean;
  onAvailableChange: (available: boolean) => void;
  onRename: (name: string) => void;
}) {
  const { provider } = card;
  const id = cardId(card);
  const label = cardLabel(card);
  const note = cardNote(card);
  // "ChatGPT personal subscription", "OpenAI API keys".
  const fullLabel = note
    ? `${label} ${note.replace(/^[A-Z][a-z]/, (start) => start.toLowerCase())}`
    : label;
  const customName = name.trim();
  const renamed = customName !== "" && customName !== label;

  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(name);
  const renameButton = useRef<HTMLButtonElement>(null);
  const resetButton = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  // Escape ends the edit before the input loses focus; the blur that follows
  // must not keep what Escape threw away.
  const cancelled = useRef(false);
  // Enter and Escape hand focus back to the button that opened the edit, for
  // the keyboard; a click elsewhere keeps focus where it landed.
  const refocus = useRef(false);
  useEffect(() => {
    if (editing || !refocus.current) return;
    refocus.current = false;
    renameButton.current?.focus();
  }, [editing]);

  const startEditing = () => {
    cancelled.current = false;
    setValue(name);
    setEditing(true);
  };
  const finishEditing = () => {
    if (!cancelled.current) onRename(value.trim());
    cancelled.current = true;
    setEditing(false);
  };
  const cancelEditing = () => {
    cancelled.current = true;
    setEditing(false);
  };

  return (
    <li
      data-testid={`model-provider-row-${id}`}
      data-hidden={!available}
      className="group flex items-center gap-3 py-2.5 pl-3 pr-4"
    >
      <span className="flex size-7 shrink-0 items-center justify-center transition-opacity group-data-[hidden=true]:opacity-50">
        {isPersonalCard(card) ? (
          <SubscriptionBrandIcon
            provider={provider}
            kind={subscriptionKindForProvider(provider)}
            size={19}
          />
        ) : (
          <ProviderIcon provider={provider} size={19} />
        )}
      </span>
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1 transition-opacity group-data-[hidden=true]:opacity-50">
        {editing ? (
          <Input
            ref={inputRef}
            autoFocus
            aria-label={`${fullLabel} display name`}
            value={value}
            onChange={(event) => setValue(event.target.value)}
            onBlur={(event) => {
              // Moving to the reset button keeps the edit open for it.
              if (event.relatedTarget === resetButton.current) return;
              finishEditing();
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                refocus.current = true;
                finishEditing();
              } else if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                refocus.current = true;
                cancelEditing();
              }
            }}
            placeholder={label}
            maxLength={MAX_INTEGRATION_DISPLAY_NAME_LENGTH}
            className="h-7 max-w-xs px-2"
          />
        ) : (
          <span className="text-sm font-medium break-words">
            {renamed ? customName : label}
          </span>
        )}
        {renamed && !editing ? (
          <span className="text-xs text-muted-foreground">
            renamed from {label}
          </span>
        ) : null}
        {note ? (
          <span className="inline-flex shrink-0 items-center rounded-sm bg-muted px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground">
            {note}
          </span>
        ) : null}
        {editing ? (
          <span className="hidden text-xs text-muted-foreground sm:inline">
            Enter to apply, Esc to cancel
          </span>
        ) : null}
        {editing && renamed ? (
          <Button
            ref={resetButton}
            size="xs"
            variant="ghost"
            className="text-muted-foreground"
            // Keeps focus in the field, so the click lands before the edit
            // closes on blur.
            onMouseDown={(event) => event.preventDefault()}
            onBlur={(event) => {
              if (event.relatedTarget !== inputRef.current) finishEditing();
            }}
            onClick={() => {
              cancelled.current = true;
              refocus.current = true;
              onRename("");
              setEditing(false);
            }}
          >
            <RotateCcw className="size-3" />
            <span>Reset to {label}</span>
          </Button>
        ) : null}
      </div>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            ref={renameButton}
            size="icon-xs"
            variant="ghost"
            className="shrink-0 text-muted-foreground"
            aria-label={`Rename ${fullLabel}`}
            disabled={locked || editing}
            onClick={startEditing}
          >
            <Pencil className="size-3.5" />
          </Button>
        </TooltipTrigger>
        <TooltipContent>Rename</TooltipContent>
      </Tooltip>
      <Switch
        checked={available}
        onCheckedChange={onAvailableChange}
        disabled={locked}
        aria-label={`Make ${fullLabel} available`}
      />
    </li>
  );
}

/**
 * One row in the list: a provider, or one plan of a provider with more than
 * one way in.
 */
type ProviderCard = { provider: SupportedProvider; plan?: ProviderPlan };

const CARDS: ProviderCard[] = SupportedProviders.flatMap(
  (provider): ProviderCard[] => {
    const plans = providerPlans(provider);
    return plans.length > 0
      ? plans.map((plan) => ({ provider, plan }))
      : [{ provider }];
  },
);

/**
 * The card's id in test ids and control ids. A provider's API key card keeps
 * the provider's own id, as it had before the provider got a second card.
 */
function cardId({ provider, plan }: ProviderCard): string {
  return plan && plan !== "apiKey" ? `${provider}-${plan}` : provider;
}

/**
 * A card that stands for a person's own subscription: a personal plan, or a
 * provider that is a personal subscription and nothing else.
 */
function isPersonalCard({ provider, plan }: ProviderCard): boolean {
  return (
    plan === "personal" ||
    (plan === undefined && isPersonalSubscriptionProvider(provider))
  );
}

/**
 * The name a card ships with: the GitHub Copilot enterprise plan and the
 * personal subscriptions beside API keys (ChatGPT, Claude Code, SuperGrok)
 * have their own, every other card the provider's.
 */
function cardLabel(card: ProviderCard): string {
  if (card.plan === "enterprise") return GITHUB_COPILOT_ORGANIZATION_LABEL;
  if (cardNameField(card) === "personalDisplayName") {
    return PERSONAL_SUBSCRIPTION_LABELS[
      card.provider as keyof typeof PERSONAL_SUBSCRIPTION_LABELS
    ];
  }
  return builtInProviderLabel(card.provider);
}

/** The draft field a card's name input edits. */
function cardNameField(
  card: ProviderCard,
): "displayName" | "personalDisplayName" | "enterpriseDisplayName" {
  if (card.plan === "enterprise") return "enterpriseDisplayName";
  // GitHub Copilot's personal plan shows under the provider's name.
  if (card.plan === "personal" && card.provider !== "github-copilot") {
    return "personalDisplayName";
  }
  return "displayName";
}

/** The name an admin typed on this card. */
function cardName(entry: DraftEntry, card: ProviderCard): string {
  return entry[cardNameField(card)];
}

const PERSONAL_SUBSCRIPTION_NOTE = "Personal subscription";
const ENTERPRISE_PLAN_NOTE = "Enterprise plan";
const API_KEYS_NOTE = "API keys";

/**
 * The note beside a card's name, so an admin tells the cards of one provider
 * apart: "API keys", "Personal subscription" or "Enterprise plan". Every
 * personal subscription is noted, from the shared list, so a subscription
 * added later is noted with no edit here.
 */
function cardNote(card: ProviderCard): string | null {
  if (card.plan === "enterprise") return ENTERPRISE_PLAN_NOTE;
  if (card.plan === "apiKey") return API_KEYS_NOTE;
  return isPersonalCard(card) ? PERSONAL_SUBSCRIPTION_NOTE : null;
}

/**
 * The name inputs are controlled, so the draft holds "" rather than null. The
 * provider's name is `displayName`; the personal subscription beside API keys
 * and the GitHub Copilot enterprise plan have their own.
 */
type DraftEntry = {
  hidden: boolean;
  displayName: string;
  /** Providers with plans: their cards read and write these, never `hidden`. */
  hiddenPlans: Record<ProviderPlan, boolean>;
  personalDisplayName: string;
  enterpriseDisplayName: string;
};

const EMPTY_DRAFT_ENTRY: DraftEntry = {
  hidden: false,
  displayName: "",
  hiddenPlans: { apiKey: false, personal: false, enterprise: false },
  personalDisplayName: "",
  enterpriseDisplayName: "",
};

function toDraft(
  overrides: ModelProviderOverrides | null,
): Record<SupportedProvider, DraftEntry> {
  const draft = {} as Record<SupportedProvider, DraftEntry>;
  for (const provider of SupportedProviders) {
    const override = overrides?.[provider];
    const hidden = override?.hidden === true;
    draft[provider] = {
      hidden,
      displayName: override?.displayName ?? "",
      // A provider switched off as a whole shows every plan card off.
      hiddenPlans: Object.fromEntries(
        ProviderPlanSchema.options.map((plan) => [
          plan,
          hidden || override?.plans?.[plan]?.hidden === true,
        ]),
      ) as Record<ProviderPlan, boolean>,
      personalDisplayName: override?.plans?.personal?.displayName ?? "",
      enterpriseDisplayName: override?.plans?.enterprise?.displayName ?? "",
    };
  }
  return draft;
}

/**
 * What one provider's cards save. Every plan card off is the provider off,
 * stored as the provider switch so every other place reads one answer; the
 * plans' names stay, so switching back on restores them.
 */
function toOverride(
  provider: SupportedProvider,
  entry: DraftEntry,
): ModelProviderOverride {
  const displayName = entry.displayName.trim() || null;
  const plans = providerPlans(provider);
  if (plans.length === 0) return { hidden: entry.hidden, displayName };
  const allOff = plans.every((plan) => entry.hiddenPlans[plan]);
  const names: Partial<Record<ProviderPlan, string | null>> = {
    personal:
      provider === "github-copilot"
        ? undefined
        : entry.personalDisplayName.trim() || null,
    enterprise: entry.enterpriseDisplayName.trim() || null,
  };
  const planOverrides: NonNullable<ModelProviderOverride["plans"]> = {};
  for (const plan of plans) {
    const name = names[plan];
    planOverrides[plan] = {
      ...(allOff ? {} : { hidden: entry.hiddenPlans[plan] }),
      ...(name !== undefined ? { displayName: name } : {}),
    };
  }
  return allOff
    ? { hidden: true, displayName, plans: planOverrides }
    : { displayName, plans: planOverrides };
}
