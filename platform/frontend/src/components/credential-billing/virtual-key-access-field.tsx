"use client";

import type { SupportedProvider } from "@archestra/shared";
import {
  Check,
  ChevronDown,
  KeyRound,
  LayersIcon,
  Plus,
  Shuffle,
  X,
} from "lucide-react";
import { Fragment, type ReactNode, useMemo, useState } from "react";
import {
  poolAnswers,
  poolServes,
} from "@/components/credential-billing/model-pool-access";
import {
  isSubscriptionKey,
  keysByProvider,
  pickProviderKey,
  takesSeveralKeys,
  useKeyOwnerLabel,
  useModelIdsByKey,
} from "@/components/credential-billing/provider-key-data";
import {
  NoProviderKeys,
  PrimaryBadge,
} from "@/components/credential-billing/provider-key-list";
import { Button as KitButton } from "@/components/kit/button";
import { Chip } from "@/components/kit/chip";
import { RowList, RowListAdd, RowListItem } from "@/components/kit/row-list";
import { Tooltip as KitTooltip } from "@/components/kit/tooltip";
import type { LlmProviderApiKeyResponse } from "@/components/llm-provider-api-key-form";
import { ProviderIcon } from "@/components/provider-icon";
import type { ProviderApiKeyMappings } from "@/components/provider-key-mappings-field";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
} from "@/components/ui/command";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { UnstyledButton } from "@/components/ui/unstyled-button";
import {
  useAutoRouters,
  useAvailableAutoRouters,
} from "@/lib/auto-routing.query";
import { useModelProviderCatalog } from "@/lib/integration-overrides";
import { type ModelPool, useModelPools } from "@/lib/model-pools.query";
import {
  isOrganizationSubscription,
  ORGANIZATION_SUBSCRIPTIONS_HEADING,
  organizationSubscriptionName,
  organizationSubscriptionSubtitle,
} from "@/lib/organization-subscription";
import { cn } from "@/lib/utils/tailwind";

/**
 * Everything a new virtual key can reach: one picker that adds all of the
 * organization's providers, a provider key, a model pool or an auto router,
 * and one list of what's added. A provider row switches between that
 * provider's keys in place, or, for a provider whose keys are separate
 * endpoints (Azure AI Foundry, vLLM, Ollama, …), picks several of them; pool
 * and router rows open to show what's behind them. Saves the same fields the
 * separate pickers did.
 */
export function VirtualKeyAccessField(props: AccessProps) {
  const model = useAccess(props);

  if (props.variant === "card") {
    return (
      <RowList aria-label="Models" add={<AccessPicker model={model} dashed />}>
        {cardRows(model)}
      </RowList>
    );
  }

  return (
    <div className="space-y-2">
      <AccessPicker model={model} />
      <ChosenRows model={model} />
    </div>
  );
}

/** The routers, pools and providers the key reaches, one row each. */
function ChosenRows({ model }: { model: AccessModel }) {
  return (
    <div className="space-y-0.5">
      {model.listedRouters.length > 0 && (
        <section aria-label="Auto routers" className="space-y-0.5">
          {model.listedRouters.map((router) => (
            <ExpandableRow
              key={router.id}
              icon={<Shuffle className="size-4" aria-hidden />}
              name={<span className="font-mono">{router.name}</span>}
              label={router.name}
              meta={<RouterPicks tiers={model.tiersByRouter.get(router.id)} />}
              onRemove={() => model.removeRouter(router.id)}
            >
              <RouterDetails model={model} routerId={router.id} />
            </ExpandableRow>
          ))}
        </section>
      )}
      {model.listedPools.length > 0 && (
        <section aria-label="Model pools" className="space-y-0.5">
          {model.listedPools.map((pool) => (
            <ExpandableRow
              key={pool.id}
              icon={<LayersIcon className="size-4" aria-hidden />}
              name={<span className="font-mono">{pool.name}</span>}
              label={pool.name}
              meta={<PoolMeta pool={pool} />}
              onRemove={() => model.removePool(pool.id)}
            >
              <PoolDetails model={model} pool={pool} />
            </ExpandableRow>
          ))}
        </section>
      )}
      <section aria-label="Providers" className="space-y-0.5">
        <ProvidersBlock model={model} />
      </section>
    </div>
  );
}

/**
 * The chosen routers, pools and providers as kit rows, for the card variant:
 * the same list as `ChosenRows`, drawn the way "Who can use it" is.
 */
function cardRows(model: AccessModel): ReactNode[] {
  const rows: ReactNode[] = [];
  for (const router of model.listedRouters)
    rows.push(
      <RowListItem
        key={`router:${router.id}`}
        icon={<Shuffle aria-hidden />}
        title={<span className="font-mono">{router.name}</span>}
        description={<RouterPicks tiers={model.tiersByRouter.get(router.id)} />}
        details={<RouterDetails model={model} routerId={router.id} />}
        detailsLabel={router.name}
        onRemove={() => model.removeRouter(router.id)}
        removeLabel={`Remove ${router.name}`}
      />,
    );
  for (const pool of model.listedPools)
    rows.push(
      <RowListItem
        key={`pool:${pool.id}`}
        icon={<LayersIcon aria-hidden />}
        title={<span className="font-mono">{pool.name}</span>}
        description={<PoolMeta pool={pool} />}
        details={<PoolDetails model={model} pool={pool} />}
        detailsLabel={pool.name}
        onRemove={() => model.removePool(pool.id)}
        removeLabel={`Remove ${pool.name}`}
      />,
    );
  if (model.includeFutureProviders)
    rows.push(
      <RowListItem
        key="all-providers"
        icon={<KeyRound aria-hidden />}
        title={
          <span className="flex min-w-0 items-center gap-2">
            <span className="truncate">All organization providers</span>
            <SharedProviderIcons model={model} />
          </span>
        }
        description="Including ones added later. Personal and subscription keys are left out."
        onRemove={() => model.setAllProviders(false)}
        removeLabel="Stop using all organization providers"
      />,
    );
  else if (model.noProviderKeys)
    rows.push(
      <div key="no-provider-keys" className="px-4 py-3">
        <NoProviderKeys />
      </div>,
    );
  else
    for (const row of model.providerRows)
      rows.push(
        <RowListItem
          key={`provider:${row.provider}`}
          icon={<ProviderIcon provider={row.provider} size={16} />}
          title={row.label}
          trailing={
            <span className="flex min-w-0 items-center gap-2 text-muted-foreground">
              <CompactKeyInfo model={model} row={row} />
            </span>
          }
          onRemove={() => model.removeProvider(row.provider)}
          removeLabel={`Stop using ${row.label}`}
        />,
      );
  return rows;
}

/** Remove, at the end of every row. */
function RemoveButton({
  label,
  onClick,
}: {
  label: string;
  onClick: () => void;
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-xs"
      // Centres the X under the picker's and owner field's chevrons.
      className="mr-1.5 shrink-0"
      aria-label={label}
      onClick={onClick}
    >
      <X />
    </Button>
  );
}

/**
 * A router or pool: its name and a short line, a chevron that opens
 * read-only details under it, and remove on the right.
 */
function ExpandableRow({
  icon,
  name,
  label,
  meta,
  onRemove,
  children,
}: {
  icon: ReactNode;
  name: ReactNode;
  /** Plain name, for the buttons' labels. */
  label: string;
  meta: ReactNode;
  onRemove: () => void;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <div className="flex items-center gap-2">
        <CollapsibleTrigger asChild>
          <UnstyledButton
            type="button"
            aria-label={`${open ? "Hide" : "Show"} ${label} details`}
            className="flex min-h-9 min-w-0 flex-1 items-center gap-2 rounded-md text-left outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
          >
            {/* Same columns as a provider row: icon, name, then details. */}
            <span className="flex size-4 shrink-0 items-center justify-center text-muted-foreground">
              {icon}
            </span>
            <span className="w-40 shrink-0 truncate text-sm">{name}</span>
            <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
              {meta}
            </span>
            <ChevronDown
              className={cn(
                "size-3.5 shrink-0 text-muted-foreground transition-transform",
                open && "rotate-180",
              )}
              aria-hidden
            />
          </UnstyledButton>
        </CollapsibleTrigger>
        <RemoveButton label={`Remove ${label}`} onClick={onRemove} />
      </div>
      <CollapsibleContent>
        <div className="mb-2 mt-0.5 ml-6 rounded-md bg-muted/40 p-2.5 text-xs">
          {children}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

// ---------------------------------------------------------------------------
// Providers
// ---------------------------------------------------------------------------

function ProvidersBlock({ model }: { model: AccessModel }) {
  if (model.includeFutureProviders) return <AllProvidersRow model={model} />;
  if (model.noProviderKeys) return <NoProviderKeys />;
  if (model.providerRows.length === 0)
    return (
      <p className="flex min-h-9 items-center gap-2 text-sm text-muted-foreground">
        <KeyRound className="size-4 shrink-0" aria-hidden />
        <span>No providers yet. Add one above.</span>
      </p>
    );
  return (
    <>
      {model.providerRows.map((row) => (
        <ProviderRowView key={row.provider} model={model} row={row} />
      ))}
    </>
  );
}

/**
 * A provider, the key it uses (a switcher when the provider has several),
 * how many models that key serves, and remove. A provider that takes several
 * keys picks any number of them in the switcher, and counts the models they
 * serve together.
 */
function ProviderRowView({
  model,
  row,
}: {
  model: AccessModel;
  row: ProviderRow;
}) {
  return (
    <div className="flex min-h-9 items-center gap-2">
      <ProviderIcon provider={row.provider} size={16} />
      <span className="w-40 shrink-0 truncate text-sm">{row.label}</span>
      <span className="flex min-w-0 flex-1 items-center gap-1.5 text-xs text-muted-foreground">
        <ProviderKeyInfo model={model} row={row} />
      </span>
      <RemoveButton
        label={`Stop using ${row.label}`}
        onClick={() => model.removeProvider(row.provider)}
      />
    </div>
  );
}

/**
 * The key a provider row uses (a switcher when it has several), its note,
 * how many models it serves, and whether it is the primary key.
 */
function ProviderKeyInfo({
  model,
  row,
}: {
  model: AccessModel;
  row: ProviderRow;
}) {
  const [only] = row.chosen;
  const hasChoice = row.options.length > 1;
  const switcher = hasChoice && (row.several || row.chosen.length === 1);
  return (
    <>
      {switcher ? (
        <KeySwitcher model={model} row={row} />
      ) : row.chosen.length > 1 ? (
        <SeveralKeys row={row} />
      ) : only ? (
        <span className="min-w-0 truncate text-foreground">{only.name}</span>
      ) : null}
      {row.chosen.length === 1 && only ? (
        <>
          {keyNote(only) && (
            <span className="min-w-0 truncate">· {keyNote(only)}</span>
          )}
          <ModelCount modelIds={only.modelIds} separator />
          {only.key.isPrimary && <PrimaryBadge />}
        </>
      ) : (
        <ModelCount modelIds={servedModelIds(row.chosen)} separator />
      )}
    </>
  );
}

/**
 * The card row's key, at a glance: how many models it serves, and a pill
 * when it is a personal key or a subscription. The key's name, owner and
 * whether it is the primary key wait in a tooltip on the count. "No models"
 * shows in the warning colour, because the key can't work.
 */
function CompactKeyInfo({
  model,
  row,
}: {
  model: AccessModel;
  row: ProviderRow;
}) {
  const [only] = row.chosen;
  const single = row.chosen.length === 1 && only ? only : null;
  const switcher =
    row.options.length > 1 && (row.several || row.chosen.length === 1);
  if (switcher) return <KeySwitcher model={model} row={row} quiet />;
  if (!single) return <SeveralKeys row={row} />;
  const personal = single.owner === "Yours";
  const subscription = isSubscriptionKey(single.key);
  const pill =
    personal && subscription
      ? "Personal subscription"
      : subscription
        ? "Subscription"
        : personal
          ? "Personal"
          : null;
  const detail = [
    single.name,
    keyNote(single),
    single.key.isPrimary ? "primary key" : null,
  ]
    .filter(Boolean)
    .join(", ");
  const count = single.modelIds;
  return (
    <>
      {pill && <Chip>{pill}</Chip>}
      {count === null || count.length === 0 ? (
        <ModelCount modelIds={count} />
      ) : (
        <KitTooltip content={detail}>
          <KitButton
            type="button"
            variant="ghost"
            size="sm"
            className="cursor-default text-sm font-normal text-muted-foreground tabular-nums"
          >
            {plural(count.length, "model", "models")}
          </KitButton>
        </KitTooltip>
      )}
    </>
  );
}

/**
 * Picks which of the provider's keys the virtual key uses. Each option says
 * who owns the key, how it bills and how many models it serves. For a
 * provider that takes several keys each pick adds or removes a key and the
 * list stays open; the last key stays until the provider is removed.
 */
function KeySwitcher({
  model,
  row,
  quiet = false,
}: {
  model: AccessModel;
  row: ProviderRow;
  /** Borderless until hovered, for the card's rows. */
  quiet?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const chosenIds = new Set(row.chosen.map((option) => option.key.id));
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant={quiet ? "ghost" : "outline"}
          size="xs"
          role="combobox"
          aria-expanded={open}
          aria-label={`${row.label} key`}
          className={cn(
            "min-w-0 font-normal",
            row.chosen.length > 1 ? "max-w-96" : "max-w-56",
          )}
        >
          <span className="truncate">{chosenSummary(row.chosen)}</span>
          <ChevronDown className="opacity-50" />
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-72 p-0" align="start">
        <Command filter={matchesEveryWord}>
          {row.options.length > KEY_SEARCH_THRESHOLD && (
            <CommandInput placeholder="Search keys…" />
          )}
          <CommandList className="max-h-[300px]">
            <CommandEmpty>No matches.</CommandEmpty>
            <CommandGroup>
              {row.options.map((option) => (
                <CommandItem
                  key={option.key.id}
                  value={`key:${option.key.id}`}
                  keywords={[option.name, option.owner, billingKind(option)]}
                  onSelect={() => {
                    if (row.several) {
                      model.toggleKey(row.provider, option.key.id);
                      return;
                    }
                    model.swapKey(row.provider, option.key.id);
                    setOpen(false);
                  }}
                >
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="flex min-w-0 items-center gap-2">
                      <span className="truncate text-sm font-medium">
                        {option.name}
                      </span>
                      {option.key.isPrimary && <PrimaryBadge />}
                    </span>
                    <span className="flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
                      <span className="truncate">{option.detail}</span>
                      <ModelCount modelIds={option.modelIds} separator />
                    </span>
                  </span>
                  {chosenIds.has(option.key.id) && (
                    <Check className="size-4 shrink-0" aria-hidden />
                  )}
                </CommandItem>
              ))}
            </CommandGroup>
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}

/**
 * A starting value can give a one-key provider several keys: name them all.
 */
function SeveralKeys({ row }: { row: ProviderRow }) {
  const names = row.chosen.map((option) => option.name).join(", ");
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className="min-w-0 truncate text-foreground">
          {plural(row.chosen.length, "key", "keys")}: {names}
        </span>
      </TooltipTrigger>
      <TooltipContent>{names}</TooltipContent>
    </Tooltip>
  );
}

/** "· 14 models", or a warning when the key serves none. */
function ModelCount({
  modelIds,
  separator = false,
}: {
  modelIds: string[] | null;
  separator?: boolean;
}) {
  if (modelIds === null) return null;
  const count = modelIds.length;
  const text = `${separator ? "· " : ""}${count ? plural(count, "model", "models") : "No models"}`;
  return (
    <span
      className={cn(
        "shrink-0 tabular-nums",
        count ? "text-muted-foreground" : "text-amber-700 dark:text-amber-400",
      )}
    >
      {text}
    </span>
  );
}

/** Every shared provider's primary key, now and later. */
function AllProvidersRow({ model }: { model: AccessModel }) {
  return (
    <div className="flex items-start gap-2 py-2">
      <KeyRound
        className="mt-0.5 size-4 shrink-0 text-muted-foreground"
        aria-hidden
      />
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-2 text-sm">
          <span>All organization providers</span>
          <SharedProviderIcons model={model} />
        </span>
        <span className="block text-xs text-muted-foreground">
          Including ones added later. Personal and subscription keys are left
          out.
        </span>
      </span>
      <RemoveButton
        label="Stop using all organization providers"
        onClick={() => model.setAllProviders(false)}
      />
    </div>
  );
}

function SharedProviderIcons({ model }: { model: AccessModel }) {
  return (
    <span className="flex shrink-0 items-center gap-1">
      {model.sharedProviders.map((provider) => (
        <ProviderIcon key={provider} provider={provider} size={14} />
      ))}
    </span>
  );
}

// ---------------------------------------------------------------------------
// Model pools and auto routers
// ---------------------------------------------------------------------------

/** "fails over across" its providers, and whether it won't answer. */
function PoolMeta({ pool }: { pool: ModelPool }) {
  return (
    <>
      <span className="shrink-0">fails over across</span>
      <PoolProviderIcons pool={pool} />
      {!poolAnswers(pool) && (
        <Badge variant="outline" className="text-muted-foreground">
          Won&apos;t answer
        </Badge>
      )}
    </>
  );
}

function PoolProviderIcons({ pool }: { pool: ModelPool }) {
  const providers = [
    ...new Set(
      pool.members.map((member) => member.provider as SupportedProvider),
    ),
  ];
  return (
    <span className="flex shrink-0 items-center gap-1">
      {providers.map((provider) => (
        <ProviderIcon key={provider} provider={provider} size={14} />
      ))}
    </span>
  );
}

/** What a pool serves, then its members in priority order. */
function PoolDetails({ model, pool }: { model: AccessModel; pool: ModelPool }) {
  const members = [...pool.members].sort((a, b) => a.priority - b.priority);
  const serves = poolServes(pool);
  return (
    <div className="space-y-2">
      {serves.first && serves.first !== pool.name && (
        <p className="text-muted-foreground">
          Serves{" "}
          <span className="font-mono text-foreground">{serves.first}</span>
          {serves.otherModels > 0 && (
            <span> and {plural(serves.otherModels, "other", "others")}</span>
          )}
        </p>
      )}
      <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1.3fr)] items-center gap-x-3 gap-y-1.5">
        {members.map((member) => {
          const keyName = model.keyNameById.get(member.providerApiKeyId);
          return (
            <Fragment key={member.id}>
              <ProviderCell
                provider={member.provider as SupportedProvider}
                label={model.catalog.label(member.provider)}
                detail={keyName}
                off={!member.enabled}
              />
              <span
                className={cn(
                  "truncate font-mono",
                  !member.enabled && "text-muted-foreground line-through",
                )}
              >
                {member.modelId}
              </span>
            </Fragment>
          );
        })}
      </div>
    </div>
  );
}

/** "picks gemini-3-flash, claude-haiku-4-5 or claude-sonnet-4-5" */
function RouterPicks({ tiers }: { tiers: RouterTiers | undefined }) {
  const modelIds = [
    ...new Set(tierModelsOf(tiers).map((model) => model.modelId)),
  ];
  if (modelIds.length === 0) return null;
  return <span className="truncate">picks {listWithOr(modelIds)}</span>;
}

/** A router's tier table and endpoint note. */
function RouterDetails({
  model,
  routerId,
}: {
  model: AccessModel;
  routerId: string;
}) {
  const tierModels = tierModelsOf(model.tiersByRouter.get(routerId));
  return (
    <div className="space-y-2">
      {tierModels.length > 0 ? (
        <div className="grid grid-cols-[auto_minmax(0,1fr)_minmax(0,1.3fr)] items-center gap-x-3 gap-y-1.5">
          {tierModels.map((tier) => (
            <Fragment key={tier.tier}>
              <span className="text-muted-foreground">
                {TIER_LABELS[tier.tier]}
              </span>
              <ProviderCell
                provider={tier.provider}
                label={model.catalog.label(tier.provider)}
              />
              <span className="truncate font-mono">{tier.modelId}</span>
            </Fragment>
          ))}
        </div>
      ) : (
        <p className="text-muted-foreground">{ROUTER_HINT}</p>
      )}
      <p className="text-muted-foreground">{ROUTER_ENDPOINT_NOTE}</p>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Props and state
// ---------------------------------------------------------------------------

type AccessProps = {
  /**
   * `card`: the chosen rows in one white card, with the add row dashed at
   * its foot (the /next pages). Default: the add row above bare rows.
   */
  variant?: "stacked" | "card";
  providerApiKeys: LlmProviderApiKeyResponse[];
  value: ProviderApiKeyMappings;
  onChange: (value: ProviderApiKeyMappings) => void;
  includeFutureProviders: boolean;
  onIncludeFutureProvidersChange: (value: boolean) => void;
  canIncludeFutureProviders: boolean;
  modelPoolIds: string[];
  onModelPoolIdsChange: (value: string[]) => void;
  canSetModelPools: boolean;
  autoRouterIds: string[];
  onAutoRouterIdsChange: (value: string[]) => void;
  canSetAutoRouters: boolean;
};

type TierModel = { provider: SupportedProvider; modelId: string };
type RouterTiers = {
  fast: TierModel | null;
  normal: TierModel | null;
  smart: TierModel | null;
};
const TIER_LABELS = {
  fast: "Fast",
  normal: "Normal",
  smart: "Smart",
} as const;

const ROUTER_HINT =
  "Apps send its name as the model, and it picks a fast, normal or smart model for each session.";
const ROUTER_ENDPOINT_NOTE = "Works only on the OpenAI-compatible endpoint.";

/** A key switcher offers search once the provider has more keys than this. */
const KEY_SEARCH_THRESHOLD = 6;

type KeyOption = {
  key: LlmProviderApiKeyResponse;
  name: string;
  owner: string;
  /** Owner and billing, e.g. "Organization · Metered". */
  detail: string;
  /** Discovered models; null while they load. */
  modelIds: string[] | null;
};

type ProviderRow = {
  provider: SupportedProvider;
  label: string;
  /**
   * The keys in the list: one, unless the provider takes several or a
   * starting value had several.
   */
  chosen: KeyOption[];
  /** Whether the provider takes several keys, each another endpoint. */
  several: boolean;
  /** Every key of the provider, for the switcher. */
  options: KeyOption[];
};

type PickerProvider = {
  provider: SupportedProvider;
  label: string;
  /** Keys the picker offers. */
  keys: KeyOption[];
};

type AccessModel = ReturnType<typeof useAccess>;

/**
 * What's listed, what the picker can still add, and the actions. The picker
 * adds one key per provider; once a provider is listed its keys leave the
 * picker, and its row switches between them. A provider that takes several
 * keys keeps its other keys in the picker, and its row picks several. With all
 * organization providers it adds no provider keys: every shared provider's
 * primary key is already in.
 */
function useAccess(props: AccessProps) {
  const {
    providerApiKeys,
    value,
    onChange,
    includeFutureProviders,
    onIncludeFutureProvidersChange,
    canIncludeFutureProviders,
    modelPoolIds,
    onModelPoolIdsChange,
    canSetModelPools,
    autoRouterIds,
    onAutoRouterIdsChange,
    canSetAutoRouters,
  } = props;
  const catalog = useModelProviderCatalog();
  const ownerLabel = useKeyOwnerLabel();
  const { byKey: modelIdsByKey, pending: modelsPending } = useModelIdsByKey();
  const { data: pools = [] } = useModelPools({ enabled: canSetModelPools });
  const { data: routers = [] } = useAvailableAutoRouters({
    enabled: canSetAutoRouters,
  });
  const { data: routerDetails = [] } = useAutoRouters({
    enabled: canSetAutoRouters,
  });
  const tiersByRouter = useMemo(
    () =>
      new Map<string, RouterTiers>(
        routerDetails.map((router) => [router.id, router.tiers]),
      ),
    [routerDetails],
  );
  const grouped = useMemo(
    () => keysByProvider(providerApiKeys),
    [providerApiKeys],
  );
  const providers = [...grouped.keys()].sort((a, b) =>
    catalog.label(a).localeCompare(catalog.label(b)),
  );
  const sharedProviders = providers.filter((provider) =>
    (grouped.get(provider) ?? []).some(isSharedPrimary),
  );

  const keyName = (key: LlmProviderApiKeyResponse) =>
    isOrganizationSubscription(key)
      ? organizationSubscriptionName(key, catalog.enterprisePlanName)
      : key.name;
  const keyNameById = new Map(
    providerApiKeys.map((key) => [key.id, keyName(key)]),
  );
  const keyOption = (key: LlmProviderApiKeyResponse): KeyOption => ({
    key,
    name: keyName(key),
    owner: ownerLabel(key),
    detail: isOrganizationSubscription(key)
      ? `${ORGANIZATION_SUBSCRIPTIONS_HEADING} · ${organizationSubscriptionSubtitle(key)}`
      : `${ownerLabel(key)} · ${isSubscriptionKey(key) ? "Subscription" : "Metered"}`,
    modelIds: modelsPending ? null : (modelIdsByKey.get(key.id) ?? []),
  });
  const chosenKeys = (provider: SupportedProvider) => {
    const keys = grouped.get(provider) ?? [];
    return value.flatMap((mapping) =>
      mapping.provider === provider
        ? (keys.find((key) => key.id === mapping.providerApiKeyId) ?? [])
        : [],
    );
  };
  const providerRows: ProviderRow[] = providers
    .filter((provider) => chosenKeys(provider).length > 0)
    .map((provider) => ({
      provider,
      label: catalog.label(provider),
      chosen: chosenKeys(provider).map(keyOption),
      several: takesSeveralKeys(provider),
      options: (grouped.get(provider) ?? []).map(keyOption),
    }));

  // Every key the picker can still add, by provider. A listed provider is
  // left out: one key per provider, switched in its row. A provider that
  // takes several keys offers the ones not yet listed.
  const pickerProviders: PickerProvider[] = includeFutureProviders
    ? []
    : providers.flatMap((provider) => {
        const chosenIds = new Set(chosenKeys(provider).map((key) => key.id));
        if (chosenIds.size > 0 && !takesSeveralKeys(provider)) return [];
        const keys = (grouped.get(provider) ?? [])
          .filter((key) => !chosenIds.has(key.id))
          .map(keyOption);
        return keys.length
          ? [{ provider, label: catalog.label(provider), keys }]
          : [];
      });

  const listedRouters = routers.filter((router) =>
    autoRouterIds.includes(router.id),
  );
  const listedPools = pools.filter((pool) => modelPoolIds.includes(pool.id));
  const addableRouters = canSetAutoRouters
    ? routers.filter((router) => !autoRouterIds.includes(router.id))
    : [];
  const addablePools = canSetModelPools
    ? pools.filter((pool) => !modelPoolIds.includes(pool.id))
    : [];

  const addKey = (provider: SupportedProvider, providerApiKeyId: string) =>
    onChange([...value, { provider, providerApiKeyId }]);
  const swapKey = (provider: SupportedProvider, providerApiKeyId: string) =>
    onChange(
      value.map((mapping) =>
        mapping.provider === provider
          ? { provider, providerApiKeyId }
          : mapping,
      ),
    );
  // Adds or removes one of a several-key provider's keys, never its last one.
  const toggleKey = (provider: SupportedProvider, providerApiKeyId: string) => {
    const next = pickProviderKey(value, provider, providerApiKeyId);
    if (next.some((mapping) => mapping.provider === provider)) onChange(next);
  };
  const removeProvider = (provider: SupportedProvider) =>
    onChange(value.filter((mapping) => mapping.provider !== provider));
  const setAllProviders = (next: boolean) =>
    onIncludeFutureProvidersChange(next);
  // Rebuilt from the pools and routers that still exist, so one deleted
  // elsewhere drops out on the next change instead of failing Create.
  const listedPoolIds = listedPools.map((pool) => pool.id);
  const listedRouterIds = listedRouters.map((router) => router.id);
  const addPool = (id: string) => onModelPoolIdsChange([...listedPoolIds, id]);
  const removePool = (id: string) =>
    onModelPoolIdsChange(listedPoolIds.filter((poolId) => poolId !== id));
  const addRouter = (id: string) =>
    onAutoRouterIdsChange([...listedRouterIds, id]);
  const removeRouter = (id: string) =>
    onAutoRouterIdsChange(
      listedRouterIds.filter((routerId) => routerId !== id),
    );

  return {
    catalog,
    includeFutureProviders,
    canIncludeFutureProviders,
    sharedProviders,
    noProviderKeys: providers.length === 0,
    providerRows,
    pickerProviders,
    listedRouters,
    listedPools,
    addableRouters,
    addablePools,
    tiersByRouter,
    keyNameById,
    addKey,
    swapKey,
    toggleKey,
    removeProvider,
    setAllProviders,
    addPool,
    removePool,
    addRouter,
    removeRouter,
  };
}

// ---------------------------------------------------------------------------
// The picker: all providers, provider keys, model pools and auto routers
// ---------------------------------------------------------------------------

/**
 * Adds all of the organization's providers, one provider key, a model pool or
 * an auto router. Closes after each pick; anything already added is left out.
 */
function AccessPicker({
  model,
  dashed = false,
}: {
  model: AccessModel;
  /** The add row at the foot of a card: dashed, quiet, full width. */
  dashed?: boolean;
}) {
  const label = model.includeFutureProviders
    ? "Add a model pool or auto router"
    : "Add a provider, model pool or auto router";
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const changeOpen = (next: boolean) => {
    setOpen(next);
    if (!next) setSearch("");
  };
  // Offered even before any provider key exists: it also covers the
  // providers added later.
  const offerAllProviders = !model.includeFutureProviders;
  const routers = model.addableRouters;
  const pools = model.addablePools;
  const providers = model.pickerProviders;
  const nothingLeft =
    !offerAllProviders &&
    routers.length === 0 &&
    pools.length === 0 &&
    providers.length === 0;

  return (
    <Popover open={open} onOpenChange={changeOpen}>
      <PopoverTrigger asChild>
        {dashed ? (
          <RowListAdd role="combobox" aria-expanded={open} aria-label={label}>
            {label}
          </RowListAdd>
        ) : (
          <Button
            type="button"
            variant="outline"
            role="combobox"
            aria-expanded={open}
            aria-label={label}
            className="w-full justify-start font-normal"
          >
            <Plus className="text-muted-foreground" />
            <span className="flex-1 truncate text-left text-muted-foreground">
              {label}
            </span>
            <ChevronDown className="opacity-50" />
          </Button>
        )}
      </PopoverTrigger>
      <PopoverContent
        className="w-[var(--radix-popover-trigger-width)] min-w-[320px] p-0"
        align="start"
      >
        <Command filter={matchesEveryWord}>
          <CommandInput
            value={search}
            onValueChange={setSearch}
            placeholder={
              model.includeFutureProviders
                ? "Search pools and routers…"
                : "Search providers, keys, pools and routers…"
            }
          />
          <CommandList className="max-h-[360px]">
            <CommandEmpty>
              {nothingLeft ? "Everything is already added." : "No matches."}
            </CommandEmpty>
            {offerAllProviders && (
              <CommandGroup>
                <CommandItem
                  value="all-providers"
                  keywords={["all organization providers", "future", "shared"]}
                  disabled={!model.canIncludeFutureProviders}
                  onSelect={() => {
                    model.setAllProviders(true);
                    changeOpen(false);
                  }}
                >
                  <KeyRound className="size-3.5 shrink-0" aria-hidden />
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate text-sm">
                      All organization providers
                    </span>
                    <span className="truncate text-xs text-muted-foreground">
                      {model.canIncludeFutureProviders
                        ? "Including ones added later"
                        : "Needs access to every provider key"}
                    </span>
                  </span>
                  <SharedProviderIcons model={model} />
                </CommandItem>
              </CommandGroup>
            )}
            {providers.length > 0 && (
              <>
                {offerAllProviders && <CommandSeparator />}
                <CommandGroup>
                  {providers.flatMap((entry) =>
                    entry.keys.map((option) => (
                      <CommandItem
                        key={option.key.id}
                        value={`key:${option.key.id}`}
                        keywords={keyKeywords(entry, option)}
                        onSelect={() => {
                          model.addKey(entry.provider, option.key.id);
                          changeOpen(false);
                        }}
                      >
                        <ProviderIcon provider={entry.provider} size={14} />
                        <span className="flex min-w-0 flex-1 items-center gap-2">
                          <span className="truncate text-sm">
                            <span>{entry.label}</span>
                            <span className="text-muted-foreground">
                              {" "}
                              · {option.name}
                            </span>
                            {keyNote(option) && (
                              <span className="text-xs text-muted-foreground">
                                , {keyNote(option)}
                              </span>
                            )}
                          </span>
                          {option.key.isPrimary && <PrimaryBadge />}
                        </span>
                        <span className="text-xs">
                          <ModelCount modelIds={option.modelIds} />
                        </span>
                      </CommandItem>
                    )),
                  )}
                </CommandGroup>
              </>
            )}
            {pools.length > 0 && (
              <>
                <CommandSeparator />
                <CommandGroup>
                  {pools.map((pool) => (
                    <CommandItem
                      key={pool.id}
                      value={`pool:${pool.id}`}
                      keywords={[pool.name, "model pool"]}
                      disabled={!poolAnswers(pool)}
                      onSelect={() => {
                        model.addPool(pool.id);
                        changeOpen(false);
                      }}
                    >
                      <LayersIcon className="size-3.5 shrink-0" aria-hidden />
                      <span className="flex min-w-0 flex-1 items-center gap-2 text-xs text-muted-foreground">
                        <span className="truncate font-mono text-sm text-foreground">
                          {pool.name}
                        </span>
                        <PoolMeta pool={pool} />
                      </span>
                    </CommandItem>
                  ))}
                </CommandGroup>
              </>
            )}
            {routers.length > 0 && (
              <>
                <CommandSeparator />
                <CommandGroup>
                  {routers.map((router) => (
                    <CommandItem
                      key={router.id}
                      value={`router:${router.id}`}
                      keywords={[router.name, "auto router"]}
                      onSelect={() => {
                        model.addRouter(router.id);
                        changeOpen(false);
                      }}
                    >
                      <Shuffle className="size-3.5 shrink-0" aria-hidden />
                      <span className="flex min-w-0 flex-1 items-center gap-2 text-xs text-muted-foreground">
                        <span className="shrink-0 font-mono text-sm text-foreground">
                          {router.name}
                        </span>
                        <RouterPicks
                          tiers={model.tiersByRouter.get(router.id)}
                        />
                      </span>
                    </CommandItem>
                  ))}
                </CommandGroup>
              </>
            )}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}

// ---------------------------------------------------------------------------
// Small shared bits
// ---------------------------------------------------------------------------

/** "Archestra 1P", or "2 keys: Archestra 1P, Archestra 3P". */
function chosenSummary(chosen: KeyOption[]): string {
  const names = chosen.map((option) => option.name).join(", ");
  return chosen.length > 1
    ? `${plural(chosen.length, "key", "keys")}: ${names}`
    : names;
}

/** The models the keys serve together; null while any of them loads. */
function servedModelIds(chosen: KeyOption[]): string[] | null {
  if (chosen.some((option) => option.modelIds === null)) return null;
  return [...new Set(chosen.flatMap((option) => option.modelIds ?? []))];
}

function tierModelsOf(tiers: RouterTiers | undefined) {
  return (Object.keys(TIER_LABELS) as (keyof typeof TIER_LABELS)[]).flatMap(
    (tier) => {
      const model = tiers?.[tier];
      return model ? [{ tier, ...model }] : [];
    },
  );
}

function ProviderCell({
  provider,
  label,
  detail,
  off = false,
}: {
  provider: SupportedProvider;
  label: string;
  /** The key, beside the provider's name. */
  detail?: string;
  off?: boolean;
}) {
  return (
    <span
      className={cn(
        "flex min-w-0 items-center gap-1.5",
        off && "text-muted-foreground line-through",
      )}
    >
      <ProviderIcon provider={provider} size={14} />
      <span className="truncate">
        <span>{label}</span>
        {detail && <span className="text-muted-foreground"> · {detail}</span>}
      </span>
    </span>
  );
}

/** "Metered" or "Subscription", for search. */
function billingKind(option: KeyOption): string {
  return isSubscriptionKey(option.key) ? "subscription" : "metered";
}

/**
 * What sets a key apart from an organization's metered key:
 * "your personal key", "Team: Platform", "subscription".
 */
function keyNote(option: KeyOption): string | null {
  const notes = [
    ...(option.owner === "Organization"
      ? []
      : [option.owner === "Yours" ? "your personal key" : option.owner]),
    ...(isSubscriptionKey(option.key) ? ["subscription"] : []),
  ];
  return notes.length ? notes.join(", ") : null;
}

/** What a provider key is found by in the picker's search. */
function keyKeywords(entry: PickerProvider, option: KeyOption): string[] {
  return [
    entry.label,
    entry.provider,
    option.name,
    option.owner,
    billingKind(option),
  ];
}

function matchesEveryWord(
  value: string,
  search: string,
  keywords?: string[],
): number {
  const haystack = [value, ...(keywords ?? [])].join(" ").toLowerCase();
  return search
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((word) => haystack.includes(word))
    ? 1
    : 0;
}

function isSharedPrimary(key: LlmProviderApiKeyResponse): boolean {
  return key.userId === null && key.isPrimary && !key.requiresReauthentication;
}

/** "a", "a or b", "a, b or c" */
function listWithOr(items: string[]): string {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} or ${items[items.length - 1]}`;
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}
