"use client";

import {
  isOpenRouterLatestAlias,
  providerRequiresPerUserCredential,
  type ResourceVisibilityScope,
} from "@archestra/shared";
import {
  ArrowLeftRight,
  Boxes,
  CircleFadingArrowUp,
  Eye,
  EyeOff,
  Fingerprint,
  KeyRound,
  type LucideIcon,
  MoreHorizontal,
  Pencil,
  Server,
  Sparkles,
  Star,
  Trash2,
  TrendingUp,
  TriangleAlert,
  UserRound,
  UserRoundCheck,
  Users,
} from "lucide-react";
import type * as React from "react";
import {
  displayNameAddsToModelId,
  isUnpricedModel,
  resolveDisplayContextLength,
  resolveDisplayOutputLength,
} from "@/app/llm/models/models-page-utils";
import Image from "@/components/image";
import { Button, PlainButton } from "@/components/kit/button";
import { Chip } from "@/components/kit/chip";
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuSeparator,
  MenuTrigger,
} from "@/components/kit/menu";
import {
  type SortDirection,
  TABLE_ROW_ACTION_CLASS,
  Table,
  TableBody,
  TableHeader,
  TableRowSelect,
  TableSelectAll,
  Td,
  Th,
  Tr,
} from "@/components/kit/table";
import { Tooltip } from "@/components/kit/tooltip";
import { LabelTags } from "@/components/label-tags";
import { PROVIDER_CONFIG } from "@/components/llm-provider-api-key-form";
import { scopeLabel } from "@/components/scope-vocabulary";
import type { LinkedApiKey, ModelWithApiKeys } from "@/lib/llm-models.query";
import {
  formatMediaPricing,
  formatPricePerMillion,
} from "@/lib/model-price-format";
import { formatContextLength } from "@/lib/utils/format-context-length";
import { formatThousands } from "@/lib/utils/format-thousands";
import { cn } from "@/lib/utils/tailwind";

/**
 * Columns leave as the card narrows, least useful first, so the table never
 * scrolls sideways and Model keeps 240px. Without the Source column, the
 * source shows as an icon after the model ID.
 */
const COLUMN = {
  price: "hidden @[30rem]:table-cell",
  limits: "hidden @[36rem]:table-cell",
  source: "hidden @[47rem]:table-cell",
};

/** What a row may do, worked out by the page. */
export type ModelRowFacts = {
  model: ModelWithApiKeys;
  /** Why Edit and Hide are refused; null when they're allowed. */
  editReason: string | null;
  deleteReason: string | null;
  /** Requests in the last 30 days, when the list filters by them. */
  recentRequests?: number;
  onEdit: () => void;
  onToggleHidden: () => void;
  onDelete: () => void;
};

/** The models table: the rows of one page, with their select boxes. */
export function ModelsTable({
  rows,
  sort,
  onSort,
  isSelected,
  anySelected,
  pageAllSelected,
  onSelectPage,
  onSelect,
}: {
  rows: ModelRowFacts[];
  sort: SortDirection | null;
  onSort: (direction: SortDirection) => void;
  isSelected: (id: string) => boolean;
  anySelected: boolean;
  pageAllSelected: boolean;
  onSelectPage: (on: boolean) => void;
  onSelect: (id: string, on: boolean) => void;
}) {
  return (
    <Table>
      <TableHeader>
        <Th sort={{ direction: sort, onSort }}>
          <div className="flex items-center gap-2">
            <TableSelectAll
              label="Select all models on this page"
              checked={pageAllSelected}
              anySelected={anySelected}
              onCheckedChange={onSelectPage}
            />
            Model
          </div>
        </Th>
        <Th className={cn("w-[144px]", COLUMN.source)}>Source</Th>
        <Th className={cn("w-[152px]", COLUMN.price)}>In / out per 1M</Th>
        <Th className={cn("w-[136px]", COLUMN.limits)}>Context / output</Th>
        <Th className="w-[72px]">
          <span className="sr-only">Actions</span>
        </Th>
      </TableHeader>
      <TableBody>
        {rows.map((row) => (
          <ModelRow
            key={row.model.id}
            row={row}
            checked={isSelected(row.model.id)}
            anySelected={anySelected}
            onCheck={(on) => onSelect(row.model.id, on)}
          />
        ))}
      </TableBody>
    </Table>
  );
}

/** Whether a model has nothing known about it yet: no limits, prices or modalities. */
export function hasUnknownCapabilities(model: ModelWithApiKeys): boolean {
  return (
    !(model.inputModalities && model.inputModalities.length > 0) &&
    !(model.outputModalities && model.outputModalities.length > 0) &&
    model.supportsToolCalling === null &&
    model.contextLength === null &&
    model.effectiveContextLength === null &&
    resolveDisplayOutputLength(model).display === null &&
    model.pricePerMillionInput === null &&
    model.pricePerMillionOutput === null
  );
}

// ===== Internal =====

function ModelRow({
  row,
  checked,
  anySelected,
  onCheck,
}: {
  row: ModelRowFacts;
  checked: boolean;
  anySelected: boolean;
  onCheck: (on: boolean) => void;
}) {
  const { model } = row;
  const logo = PROVIDER_CONFIG[model.provider]?.icon;
  const unknown = hasUnknownCapabilities(model);
  const displayName =
    model.description &&
    displayNameAddsToModelId(model.modelId, model.description)
      ? model.description
      : null;
  return (
    <Tr selected={checked}>
      <Td>
        <div className="flex min-w-0 items-center gap-2">
          <TableRowSelect
            icon={
              logo ? (
                <Image
                  src={logo}
                  alt=""
                  width={16}
                  height={16}
                  className="rounded-sm dark:invert"
                />
              ) : (
                <Boxes aria-hidden />
              )
            }
            label={`Select ${model.modelId}`}
            checked={checked}
            anySelected={anySelected}
            onCheckedChange={onCheck}
          />
          <div className={cn("min-w-0", model.ignored && "opacity-60")}>
            <div className="flex min-w-0 items-center gap-1.5">
              <span
                title={model.modelId}
                className="truncate font-medium text-strong"
              >
                {model.modelId}
              </span>
              <Markers model={model} />
              {model.ignored && <Chip tone="muted">Hidden</Chip>}
              <LabelTags labels={model.labels} />
            </div>
            {displayName && (
              <div className="truncate text-xs text-muted-foreground">
                {displayName}
              </div>
            )}
          </div>
        </div>
      </Td>
      <Td className={cn(COLUMN.source, model.ignored && "opacity-60")}>
        <SourceCell model={model} />
      </Td>
      <Td className={cn(COLUMN.price, model.ignored && "opacity-60")}>
        {!unknown && <PriceCell row={row} />}
      </Td>
      <Td className={cn(COLUMN.limits, model.ignored && "opacity-60")}>
        {unknown ? (
          <Tooltip content="The provider reported no limits, prices or modalities for this model yet.">
            <PlainButton className="cursor-default rounded-md focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none">
              <Chip tone="muted">Unknown</Chip>
            </PlainButton>
          </Tooltip>
        ) : (
          <span className="whitespace-nowrap tabular-nums">
            <ContextLimit model={model} />
            <span className="text-muted-foreground"> / </span>
            <OutputLimit model={model} />
          </span>
        )}
      </Td>
      <Td actions className="pr-4">
        <div
          className={cn(
            "relative z-10 flex justify-end",
            TABLE_ROW_ACTION_CLASS,
          )}
        >
          <Button
            variant="ghost"
            icon
            type="button"
            aria-label={`Edit ${model.modelId}`}
            aria-disabled={row.editReason ? true : undefined}
            title={row.editReason ?? undefined}
            onClick={() => {
              if (!row.editReason) row.onEdit();
            }}
          >
            <Pencil />
          </Button>
          <Menu>
            <MenuTrigger asChild>
              <Button
                variant="ghost"
                icon
                type="button"
                aria-label={`More actions for ${model.modelId}`}
              >
                <MoreHorizontal />
              </Button>
            </MenuTrigger>
            <MenuContent align="end" className="w-72">
              <MenuItem
                icon={model.ignored ? <Eye /> : <EyeOff />}
                reason={row.editReason}
                description={
                  model.ignored
                    ? "Back in pickers and requests, subject to its permissions"
                    : "Out of pickers, and new requests are refused"
                }
                onSelect={row.onToggleHidden}
              >
                {model.ignored ? "Show model" : "Hide model"}
              </MenuItem>
              <MenuSeparator />
              <MenuItem
                destructive
                icon={<Trash2 />}
                reason={row.deleteReason}
                onSelect={row.onDelete}
              >
                Delete
              </MenuItem>
            </MenuContent>
          </Menu>
        </div>
      </Td>
    </Tr>
  );
}

/**
 * Small icons after the model ID (best, free, embedding, limited to teams or
 * people), whose meaning is their tooltip and accessible name. The source
 * joins them when its column has left.
 */
function Markers({ model }: { model: ModelWithApiKeys }) {
  const { modelId, provider, teams, users } = model;
  const perUser =
    providerRequiresPerUserCredential(provider) &&
    // A model listed under a shared key (an organization GitHub App key) is
    // not per-user.
    !model.apiKeys.some((key) => key.scope !== "personal");
  const markers = [
    model.isBest && (
      <Marker
        key="best"
        icon={Star}
        label="Best model for this provider"
        className="text-strong [&_svg]:fill-current"
      />
    ),
    model.isFree && (
      <Marker
        key="free"
        icon={Sparkles}
        label="Free model"
        className="text-success"
      />
    ),
    isOpenRouterLatestAlias(provider, modelId) && (
      <Marker
        key="latest"
        icon={CircleFadingArrowUp}
        label="Latest alias: always the newest model in this family"
      />
    ),
    perUser && (
      <Marker
        key="per-user"
        icon={UserRound}
        label="Per-user: each member runs it on their own connected account"
      />
    ),
    model.embeddingDimensions !== null && (
      <Marker key="embedding" icon={Fingerprint} label="Embedding model" />
    ),
    teams.length > 0 && (
      <Marker
        key="teams"
        icon={Users}
        label={`Limited to ${teams.length === 1 ? "1 team" : `${teams.length} teams`}: ${teams.map((team) => team.name).join(", ")}`}
        count={teams.length}
      />
    ),
    users.length > 0 && (
      <Marker
        key="users"
        icon={UserRoundCheck}
        label={`Limited to ${users.length === 1 ? "1 person" : `${users.length} people`}: ${users.map((user) => user.name).join(", ")}`}
        count={users.length}
      />
    ),
  ].filter(Boolean);
  const source = sourceOf(model);
  return (
    <>
      {markers}
      {source && (
        <span className="@[47rem]:hidden">
          <Marker icon={source.icon} label={source.label} />
        </span>
      )}
    </>
  );
}

function Marker({
  icon: Icon,
  label,
  count,
  className,
}: {
  icon: LucideIcon;
  label: string;
  count?: number;
  className?: string;
}) {
  return (
    <Tooltip content={label}>
      <PlainButton
        aria-label={label}
        className={cn(
          "inline-flex shrink-0 cursor-default items-center gap-0.5 rounded-sm text-muted-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none",
          className,
        )}
      >
        <Icon className="size-3.5" aria-hidden />
        {count !== undefined && (
          <span className="text-xs tabular-nums">{count}</span>
        )}
      </PlainButton>
    </Tooltip>
  );
}

/** Where a model comes from: the first provider key that lists it, and how many more. */
function SourceCell({ model }: { model: ModelWithApiKeys }) {
  const source = sourceOf(model);
  if (!source) return <span className="text-muted-foreground">None</span>;
  const [first, ...others] = model.apiKeys;
  return (
    <Tooltip content={source.label}>
      <PlainButton
        aria-label={source.label}
        className="inline-flex max-w-full cursor-default items-center gap-1.5 rounded-sm focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none"
      >
        <source.icon
          className="size-3.5 shrink-0 text-muted-foreground"
          aria-hidden
        />
        <span className="truncate">
          {first ? first.name : "Seen in requests"}
        </span>
        {others.length > 0 && (
          <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
            +{others.length}
          </span>
        )}
      </PlainButton>
    </Tooltip>
  );
}

function sourceOf(
  model: ModelWithApiKeys,
): { icon: LucideIcon; label: string } | null {
  const { apiKeys } = model;
  if (apiKeys.length === 0) {
    return model.discoveredViaLlmProxy
      ? {
          icon: ArrowLeftRight,
          label: "Seen in requests; no provider key lists this model.",
        }
      : null;
  }
  const list = apiKeys.map((key) => `${key.name} (${keyKind(key)})`).join(", ");
  return {
    icon: apiKeys[0].isSystem ? Server : KeyRound,
    label: `Listed under ${apiKeys.length === 1 ? "1 provider key" : `${apiKeys.length} provider keys`}: ${list}`,
  };
}

function keyKind(key: LinkedApiKey): string {
  if (key.isSystem) return "system";
  return isVisibilityScope(key.scope)
    ? scopeLabel(key.scope).toLowerCase()
    : key.scope;
}

function isVisibilityScope(scope: string): scope is ResourceVisibilityScope {
  return scope === "personal" || scope === "team" || scope === "org";
}

/**
 * The price per 1M tokens, "$3 / $15" (in / out), with the cache prices
 * under it. A media model shows its media rates instead.
 */
function PriceCell({ row }: { row: ModelRowFacts }) {
  const {
    pricePerMillionInput: input,
    pricePerMillionOutput: output,
    pricePerMillionCacheRead: cacheRead,
    pricePerMillionCacheWrite: cacheWrite,
    mediaPricing,
  } = row.model;
  if (mediaPricing) {
    return (
      <span className="tabular-nums">{formatMediaPricing(mediaPricing)}</span>
    );
  }
  const unpriced = isUnpricedModel(row.model);
  const money = (value: string | null) =>
    value ? `$${formatPricePerMillion(value)}` : "–";
  const hasCache = cacheRead !== null || cacheWrite !== null;
  return (
    <div className="min-w-0">
      <div className="flex items-center gap-1.5">
        <span className="whitespace-nowrap tabular-nums">
          {input || output ? `${money(input)} / ${money(output)}` : "–"}
        </span>
        {unpriced && (
          <UnpricedMarker
            input={input}
            output={output}
            recentRequests={row.recentRequests}
          />
        )}
        <TierMarker model={row.model} />
      </div>
      {hasCache && (
        <div className="truncate text-xs text-muted-foreground tabular-nums">
          Cache {money(cacheRead)} / {money(cacheWrite)}
        </div>
      )}
    </div>
  );
}

function UnpricedMarker({
  input,
  output,
  recentRequests,
}: {
  input: string | null;
  output: string | null;
  recentRequests?: number;
}) {
  const estimate =
    input !== null && output !== null
      ? `$${formatPricePerMillion(input)} / $${formatPricePerMillion(output)}`
      : null;
  const traffic =
    recentRequests === undefined
      ? ""
      : ` ${formatThousands(recentRequests)} ${recentRequests === 1 ? "request" : "requests"} in 30 days.`;
  const label = estimate
    ? `Unpriced: charged at the default estimate of ${estimate} per 1M tokens. Set its price to track costs.${traffic}`
    : `Unpriced: its requests are recorded at $0. Set its price to track costs.${traffic}`;
  return (
    <Marker icon={TriangleAlert} label={label} className="text-warning-icon" />
  );
}

/** Marks a model whose long prompts are charged at a higher tier. */
function TierMarker({ model }: { model: ModelWithApiKeys }) {
  const synced = model.syncedLongContextPricing;
  const threshold = model.longContextThreshold ?? synced?.threshold;
  if (threshold == null) return null;
  // A custom tier leaves a price empty to keep the synced one.
  const input =
    model.longContextPricePerMillionInput ?? synced?.pricePerMillionInput;
  const output =
    model.longContextPricePerMillionOutput ?? synced?.pricePerMillionOutput;
  const kind = model.longContextThreshold !== null ? "Custom" : "Synced";
  const prices =
    input != null && output != null
      ? ` Prompts over ${formatThousands(threshold)} tokens are charged $${formatPricePerMillion(input)} / $${formatPricePerMillion(output)} per 1M tokens.`
      : "";
  return (
    <Marker
      icon={TrendingUp}
      label={`${kind} tier above ${formatThousands(threshold)} tokens.${prices}`}
    />
  );
}

/** The context window a model runs with, explained when capped or set by hand. */
function ContextLimit({ model }: { model: ModelWithApiKeys }) {
  const { display, architectural, isCapped, isCustom } =
    resolveDisplayContextLength(model);
  if (isCapped) {
    return (
      <Explained value={display}>
        {`This model supports ${formatContextLength(architectural)} tokens, but is capped at ${formatContextLength(display)} by its Ollama Modelfile or a configured num_ctx.`}
      </Explained>
    );
  }
  if (isCustom) {
    return (
      <Explained value={display}>
        Context window set by hand, in place of what the provider reports.
      </Explained>
    );
  }
  return <span>{limit(display)}</span>;
}

/** The output limit, preferring the one set by hand. */
function OutputLimit({ model }: { model: ModelWithApiKeys }) {
  const { display, isCustom } = resolveDisplayOutputLength(model);
  if (!isCustom) return <span>{limit(display)}</span>;
  return (
    <Explained value={display}>
      Max output set by hand, in place of what the provider reports.
    </Explained>
  );
}

/** A number with a dotted underline whose reason is in its tooltip. */
function Explained({
  value,
  children,
}: {
  value: number | null;
  children: React.ReactNode;
}) {
  return (
    <Tooltip content={children}>
      <PlainButton className="cursor-default rounded-sm underline decoration-dotted underline-offset-4 focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none">
        {limit(value)}
      </PlainButton>
    </Tooltip>
  );
}

/** "200K", or a dash when the provider gives none. */
function limit(value: number | null) {
  return value === null ? "–" : formatContextLength(value);
}
