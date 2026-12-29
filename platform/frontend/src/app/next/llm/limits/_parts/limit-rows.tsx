"use client";

import {
  Bot,
  Boxes,
  Building2,
  Key,
  KeyRound,
  MoreHorizontal,
  Pencil,
  RotateCcw,
  Trash2,
  User,
  Users,
  UsersRound,
} from "lucide-react";
import type { ReactNode } from "react";
import {
  defaultLimitScopeName,
  defaultLimitWhoIsLimited,
} from "@/app/llm/(costs)/limits/_parts/default-limit-rows.utils";
import { LimitKindLabel } from "@/app/llm/(costs)/limits/_parts/limit-form-dialog";
import type { LimitFilterModel } from "@/app/llm/(costs)/limits/_parts/limit-model-filter";
import {
  formatCurrency,
  formatLimitAmount,
  formatNextLimitReset,
  formatResetDate,
  getLimitInterval,
  getLimitModels,
  getNextCalendarResetDate,
  isCalendarCleanupInterval,
  isUsageKnown,
  type LimitData,
  type UsageSummary,
} from "@/app/llm/(costs)/limits/_parts/limit-rules.utils";
import {
  formatLimit,
  pluralUsers,
} from "@/app/llm/(costs)/limits/_parts/user-limits-shared";
import { ModelSelectorLogo } from "@/components/ai-elements/model-selector";
import { EstimatedAmount } from "@/components/estimated-amount";
import { Button, PlainButton } from "@/components/kit/button";
import { Chip } from "@/components/kit/chip";
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuTrigger,
} from "@/components/kit/menu";
import {
  TABLE_ROW_ACTION_CLASS,
  TableRowSelect,
  Td,
  Tr,
} from "@/components/kit/table";
import { Tooltip } from "@/components/kit/tooltip";
import { Truncate } from "@/components/kit/truncate";
import { LabelTags } from "@/components/label-tags";
import { CLEANUP_INTERVAL_LABELS } from "@/components/limit-cleanup-interval-select";
import type { DefaultUserLimit } from "@/lib/default-user-limit.query";
import { logoNameForProvider } from "@/lib/provider-logos";
import { cn } from "@/lib/utils/tailwind";

/**
 * The limits table's columns. Usage leaves last as the card narrows, then
 * Kind, then Models, so "Applied to" keeps its 240px (the card's inside is
 * 766px at most).
 */
export const LIMIT_COLUMN = {
  models: "w-[160px] hidden @[47.5rem]:table-cell",
  kind: "w-[104px] hidden @[37.5rem]:table-cell",
  usage: "w-[192px] hidden @[31rem]:table-cell",
  actions: "w-[60px] pr-4",
} as const;

export type RowSelection = {
  checked: boolean;
  anySelected: boolean;
  /** Absent when the row can't be selected; `disabledReason` says why. */
  onCheck?: (checked: boolean) => void;
  disabledReason?: string;
};

/** Why an action is refused here, or undefined when it may be taken. */
export type RowActionReasons = {
  edit?: string;
  reset?: string;
  remove?: string;
};

/** A limit: who it applies to, its models, its kind and its usage. */
export function LimitRow({
  limit,
  name,
  usage,
  modelByModelId,
  note,
  selection,
  reasons,
  onEdit,
  onReset,
  onDelete,
}: {
  limit: LimitData;
  name: string;
  usage: UsageSummary;
  modelByModelId: Map<string, LimitFilterModel>;
  /** The grey second line: why the limit is there, or why it is locked. */
  note?: string;
  selection: RowSelection;
  reasons: RowActionReasons;
  onEdit: () => void;
  /** Absent for limits that can't be started over (rate limits). */
  onReset?: () => void;
  onDelete: () => void;
}) {
  const label = `${name} ${limitKindWord(limit)} limit`;
  return (
    <Tr selected={selection.checked}>
      <Td>
        <NameCell
          icon={ENTITY_ICONS[limit.entityType]}
          name={name}
          selectLabel={`Select ${label}`}
          selection={selection}
          onOpen={reasons.edit ? undefined : onEdit}
          chips={
            <>
              <UsageStatusChip limit={limit} usage={usage} />
              <LabelTags labels={limit.labels} />
            </>
          }
          note={note}
        />
      </Td>
      <Td className={LIMIT_COLUMN.models}>
        <LimitModels
          models={getLimitModels(limit)}
          modelByModelId={modelByModelId}
        />
      </Td>
      <Td className={LIMIT_COLUMN.kind}>
        <div className="flex min-w-0 items-center gap-2">
          <LimitKindLabel limitType={limit.limitType} />
          {limit.behavior === "soft" && <Chip tone="muted">Soft</Chip>}
        </div>
      </Td>
      <Td className={LIMIT_COLUMN.usage}>
        <LimitUsage limit={limit} usage={usage} />
      </Td>
      <Td actions className={LIMIT_COLUMN.actions}>
        <RowMenu label={label}>
          <MenuItem icon={<Pencil />} reason={reasons.edit} onSelect={onEdit}>
            Edit
          </MenuItem>
          {onReset && (
            <MenuItem
              icon={<RotateCcw />}
              reason={reasons.reset}
              onSelect={onReset}
            >
              Reset usage
            </MenuItem>
          )}
          <MenuItem
            destructive
            icon={<Trash2 />}
            reason={reasons.remove}
            onSelect={onDelete}
          >
            Delete
          </MenuItem>
        </RowMenu>
      </Td>
    </Tr>
  );
}

/**
 * A default user limit: where it applies, its amount per user and how many
 * users it covers. Users are counted, not summed, so the row has no single
 * usage figure; the count opens the users list.
 */
export function DefaultLimitRow({
  limit,
  environments,
  usage,
  modelByModelId,
  anySelected,
  reasons,
  onViewUsers,
  onEdit,
  onDelete,
}: {
  limit: DefaultUserLimit;
  environments: Array<{ id: string; name: string }>;
  /** Who it covers and how many are at or near it; undefined while loading. */
  usage: { users: number; at: number; near: number } | undefined;
  modelByModelId: Map<string, LimitFilterModel>;
  anySelected: boolean;
  reasons: Omit<RowActionReasons, "reset">;
  onViewUsers: () => void;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const scopeName = defaultLimitScopeName(limit, environments);
  const interval = limit.cleanupInterval;
  return (
    <Tr>
      <Td>
        <NameCell
          icon={<UsersRound aria-hidden />}
          name={scopeName}
          selectLabel={`Select ${scopeName} default user limit`}
          selection={{
            checked: false,
            anySelected,
            disabledReason: "Default user limits are deleted one at a time",
          }}
          onOpen={reasons.edit ? undefined : onEdit}
          chips={
            <>
              {usage && usage.at > 0 && (
                <Chip tone="destructive" dot>
                  {`${usage.at.toLocaleString("en-US")} at limit`}
                </Chip>
              )}
              {usage && usage.near > 0 && (
                <Chip tone="warning" dot>
                  {`${usage.near.toLocaleString("en-US")} near limit`}
                </Chip>
              )}
            </>
          }
          note={defaultLimitWhoIsLimited(limit)}
        />
      </Td>
      <Td className={LIMIT_COLUMN.models}>
        <LimitModels
          models={limit.model ?? []}
          modelByModelId={modelByModelId}
        />
      </Td>
      <Td className={LIMIT_COLUMN.kind}>
        <LimitKindLabel limitType="token_cost" />
      </Td>
      <Td className={LIMIT_COLUMN.usage}>
        <div className="min-w-0 text-sm">
          <p className="flex min-w-0 items-baseline gap-1 tabular-nums">
            <span className="font-medium whitespace-nowrap">
              {formatLimit(limit.limitValue)}
            </span>
            <span className="whitespace-nowrap text-muted-foreground">
              per user,
            </span>
            {usage === undefined ? null : usage.users > 0 ? (
              <PlainButton
                onClick={onViewUsers}
                aria-label={`View usage of ${pluralUsers(usage.users)}`}
                className="truncate rounded-sm text-muted-foreground underline decoration-dotted underline-offset-4 outline-none hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50"
              >
                {pluralUsers(usage.users)}
              </PlainButton>
            ) : (
              <span className="truncate text-muted-foreground">
                {pluralUsers(usage.users)}
              </span>
            )}
          </p>
          <p className="truncate text-xs text-muted-foreground">
            {CLEANUP_INTERVAL_LABELS[interval]}
            {/* A rolling window starts per user: only calendar ones have a date. */}
            {isCalendarCleanupInterval(interval) &&
              `, ${lowerFirst(formatResetDate(getNextCalendarResetDate(new Date(), interval)))}`}
          </p>
        </div>
      </Td>
      <Td actions className={LIMIT_COLUMN.actions}>
        <RowMenu label={`${scopeName} default user limit`}>
          <MenuItem icon={<Pencil />} reason={reasons.edit} onSelect={onEdit}>
            Edit
          </MenuItem>
          <MenuItem
            destructive
            icon={<Trash2 />}
            reason={reasons.remove}
            onSelect={onDelete}
          >
            Delete
          </MenuItem>
        </RowMenu>
      </Td>
    </Tr>
  );
}

/** "Near limit", "At limit" or "Over limit" beside the name; nothing below 75%. */
export function usageStatusText(
  limit: LimitData,
  usage: UsageSummary,
): string | null {
  if (!isUsageKnown(limit) || usage.status === "safe") return null;
  if (usage.actualUsage > usage.actualLimit) return "Over limit";
  if (usage.actualUsage === usage.actualLimit) return "At limit";
  return usage.status === "danger" ? "Critical" : "Near limit";
}

// ===

const ENTITY_ICONS: Record<LimitData["entityType"], ReactNode> = {
  organization: <Building2 aria-hidden />,
  team: <Users aria-hidden />,
  agent: <Bot aria-hidden />,
  user: <User aria-hidden />,
  virtual_key: <Key aria-hidden />,
  llm_oauth_client: <KeyRound aria-hidden />,
  environment: <Boxes aria-hidden />,
};

const MAX_VISIBLE_MODELS = 1;

function limitKindWord(limit: LimitData) {
  return limit.limitType === "token_cost"
    ? "spend"
    : limit.limitType === "requests" ||
        limit.limitType === "requests_per_minute"
      ? "requests"
      : "tokens";
}

function lowerFirst(text: string) {
  return text.charAt(0).toLowerCase() + text.slice(1);
}

function NameCell({
  icon,
  name,
  selectLabel,
  selection,
  onOpen,
  chips,
  note,
}: {
  icon: ReactNode;
  name: string;
  selectLabel: string;
  selection: RowSelection;
  /** Opens the limit's editor; absent when it can't be changed here. */
  onOpen?: () => void;
  chips?: ReactNode;
  note?: string;
}) {
  return (
    <div className="flex min-w-0 items-center gap-2">
      <TableRowSelect
        icon={icon}
        label={selectLabel}
        checked={selection.checked}
        anySelected={selection.anySelected}
        onCheckedChange={selection.onCheck}
        disabledReason={selection.disabledReason}
      />
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-2">
          {onOpen ? (
            <PlainButton
              onClick={onOpen}
              className="min-w-0 truncate rounded-sm text-left font-medium text-strong underline-offset-4 outline-none hover:underline focus-visible:ring-[3px] focus-visible:ring-ring/50"
            >
              {name}
            </PlainButton>
          ) : (
            <Truncate className="font-medium text-strong">{name}</Truncate>
          )}
          {chips}
        </div>
        {note && (
          <Truncate className="text-xs text-muted-foreground">{note}</Truncate>
        )}
      </div>
    </div>
  );
}

function UsageStatusChip({
  limit,
  usage,
}: {
  limit: LimitData;
  usage: UsageSummary;
}) {
  const text = usageStatusText(limit, usage);
  if (!text) return null;
  return (
    <Chip tone={usage.status === "danger" ? "destructive" : "warning"} dot>
      {text}
    </Chip>
  );
}

function LimitModels({
  models,
  modelByModelId,
}: {
  models: string[];
  modelByModelId: Map<string, LimitFilterModel>;
}) {
  if (models.length === 0) {
    return <span className="text-muted-foreground">All models</span>;
  }
  const visible = models.slice(0, MAX_VISIBLE_MODELS);
  const rest = models.slice(MAX_VISIBLE_MODELS);
  const nameOf = (model: string) =>
    modelByModelId.get(model)?.displayName ?? model;
  return (
    <div className="flex min-w-0 items-center gap-2">
      {visible.map((model) => {
        const known = modelByModelId.get(model);
        return (
          <span key={model} className="flex min-w-0 items-center gap-2">
            {known && (
              <ModelSelectorLogo
                provider={logoNameForProvider(known.provider)}
                className="size-4 shrink-0"
              />
            )}
            <Truncate>{nameOf(model)}</Truncate>
          </span>
        );
      })}
      {rest.length > 0 && (
        <Tooltip
          content={
            <span className="flex flex-col gap-1">
              {rest.map((model) => (
                <span key={model}>{nameOf(model)}</span>
              ))}
            </span>
          }
        >
          {/* oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- lets keyboard users open the list */}
          <span tabIndex={0} className="shrink-0 rounded-sm outline-none">
            <Chip tone="muted">{`+${rest.length}`}</Chip>
          </span>
        </Tooltip>
      )}
    </div>
  );
}

/**
 * "$12.40 / $500" over "Calendar month, resets Feb 1": the usage counts the
 * cap's own interval. Tokens and requests that are not counted read as
 * unavailable, never as zero.
 */
function LimitUsage({
  limit,
  usage,
}: {
  limit: LimitData;
  usage: UsageSummary;
}) {
  const interval = getLimitInterval(limit);
  const known = isUsageKnown(limit);
  const used = known
    ? limit.limitType === "token_cost"
      ? formatCurrency(usage.actualUsage, 2)
      : usage.actualUsage.toLocaleString(undefined, {
          maximumFractionDigits: 1,
        })
    : "—";
  const reset =
    interval === "minute"
      ? ""
      : limit.throughputUsage?.resetsAt
        ? formatResetDate(new Date(limit.throughputUsage.resetsAt))
        : formatNextLimitReset(limit.lastCleanup, interval);
  return (
    <div className="min-w-0 text-sm">
      <p className="flex min-w-0 items-baseline gap-1 tabular-nums">
        <EstimatedAmount
          amount={used}
          estimated={known && Boolean(limit.estimatedUsage)}
          className="font-medium whitespace-nowrap"
        />
        <span className="truncate text-muted-foreground">
          {`/ ${formatLimitAmount(limit, usage.actualLimit)}`}
        </span>
        {known && (
          <span
            className={cn(
              "ml-auto shrink-0 text-xs text-muted-foreground",
              usage.status === "danger" && "text-destructive",
            )}
          >
            {`${formatPercent(usage.percentage)}%`}
          </span>
        )}
      </p>
      <p className="truncate text-xs text-muted-foreground">
        {known
          ? CLEANUP_INTERVAL_LABELS[interval]
          : `Usage unavailable, ${lowerFirst(CLEANUP_INTERVAL_LABELS[interval])}`}
        {reset && `, ${lowerFirst(reset)}`}
      </p>
    </div>
  );
}

function formatPercent(value: number) {
  return value > 0 && value < 1 ? "<1" : Math.round(value).toLocaleString();
}

/** The row's ⋯ menu, waiting for hover. */
function RowMenu({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className={cn("flex justify-end", TABLE_ROW_ACTION_CLASS)}>
      <Menu>
        <MenuTrigger asChild>
          <Button
            variant="ghost"
            icon
            type="button"
            aria-label={`More actions for ${label}`}
          >
            <MoreHorizontal />
          </Button>
        </MenuTrigger>
        <MenuContent align="end" className="w-72">
          {children}
        </MenuContent>
      </Menu>
    </div>
  );
}
