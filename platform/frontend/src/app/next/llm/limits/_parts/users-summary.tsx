"use client";

import { ArrowRight } from "lucide-react";
import type { UserLimitsSummaryProps } from "@/app/llm/(costs)/limits/_parts/user-limits-overview";
import {
  formatLimit,
  formatUsd,
  pluralUsers,
} from "@/app/llm/(costs)/limits/_parts/user-limits-shared";
import { Avatar } from "@/components/kit/avatar";
import { Button, PlainButton } from "@/components/kit/button";
import { Card } from "@/components/kit/card";
import { Chip } from "@/components/kit/chip";
import { HelpTip } from "@/components/kit/help-tip";
import { Skeleton } from "@/components/kit/skeleton";
import { Tooltip } from "@/components/kit/tooltip";
import type { UserLimitUsage } from "@/lib/default-user-limit.query";
import { cn } from "@/lib/utils/tailwind";

/**
 * One line above the limits: who is at or near their personal limit, or,
 * with no limit at all, who is spending. Each count opens the users list
 * filtered to it; a face opens that user; "Users and their limits" opens
 * everyone.
 */
export function UsersSummary({
  rows,
  summary,
  onOpen,
}: UserLimitsSummaryProps) {
  const at = summary?.at ?? 0;
  const near = summary?.near ?? 0;
  const flagged = at + near;
  // With no default, only users on a custom limit can be near one. Say so,
  // or "2 near" beside "22 with no limit" reads oddly.
  const onlyCustom = flagged > 0 && summary?.flaggedCustom === flagged;
  const total = summary?.total ?? 0;
  const unlimited = summary?.none ?? 0;
  const allUnlimited = total > 0 && unlimited === total;
  const spenders = summary?.spenders ?? 0;
  const noOneAffected =
    Boolean(summary) && (allUnlimited ? spenders === 0 : flagged === 0);
  const faces = allUnlimited
    ? rows.filter((row) => row.spent > 0)
    : rows.filter((row) => row.status !== "ok");
  const hidden = Math.max(
    (allUnlimited ? spenders : flagged) - faces.length,
    0,
  );

  return (
    <Card
      role="region"
      aria-label="Users and their limits"
      className="flex min-h-16 flex-wrap items-center gap-x-4 gap-y-2 py-3"
    >
      <div className="flex shrink-0 items-center gap-1">
        <h2 className="text-sm font-medium text-strong">
          {noOneAffected ? "No one affected by limits" : "Affected by limits"}
        </h2>
        <HelpTip topic="how limits apply">
          Every user gets the default user limit. A default user limit for their
          environment replaces it, and a custom user limit replaces both.
        </HelpTip>
      </div>
      {!summary ? (
        <Skeleton className="h-6 w-40" />
      ) : (
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          {!noOneAffected && faces.length > 0 && (
            <Faces
              rows={faces}
              hidden={hidden}
              onOpen={onOpen}
              describe={(row) =>
                allUnlimited
                  ? `${formatUsd(row.spent)} this window`
                  : `${formatUsd(row.spent)} of ${formatLimit(row.limitValue ?? 0)}, ${Math.round(row.percent ?? 0)}%`
              }
            />
          )}
          {!noOneAffected && allUnlimited && (
            <Chip
              tone="neutral"
              dot="hollow"
              onClick={() => onOpen({ filter: "none" })}
            >
              {`${spenders.toLocaleString("en-US")} spending without a limit, ${formatUsd(summary.spent)} this window`}
            </Chip>
          )}
          {!allUnlimited && at > 0 && (
            <Chip
              tone="destructive"
              dot
              onClick={() => onOpen({ filter: "at" })}
            >
              {`${at.toLocaleString("en-US")} at ${onlyCustom ? "their custom limit" : "limit"}`}
            </Chip>
          )}
          {!allUnlimited && near > 0 && (
            <Chip tone="warning" dot onClick={() => onOpen({ filter: "near" })}>
              {`${near.toLocaleString("en-US")} near${onlyCustom ? " their custom limit" : " limit"}`}
            </Chip>
          )}
          {unlimited > 0 && (!allUnlimited || noOneAffected) && (
            <Chip
              tone="neutral"
              dot="hollow"
              onClick={() => onOpen({ filter: "none" })}
            >
              {`${pluralUsers(unlimited)} with no limit`}
            </Chip>
          )}
        </div>
      )}
      {total > 0 && (
        <Button
          type="button"
          variant="ghost"
          className="ml-auto text-muted-foreground"
          onClick={() => onOpen({})}
        >
          Users and their limits
          <ArrowRight aria-hidden />
        </Button>
      )}
    </Card>
  );
}

// ===

/** Larger "+N" counts overflow the face-sized bubble; show "99+" instead. */
const MAX_HIDDEN_LABEL = 99;

function Faces({
  rows,
  hidden,
  onOpen,
  describe,
}: {
  rows: UserLimitUsage[];
  hidden: number;
  onOpen: UserLimitsSummaryProps["onOpen"];
  describe: (row: UserLimitUsage) => string;
}) {
  return (
    <div className="flex shrink-0 items-center -space-x-2">
      {rows.map((row) => (
        <Tooltip
          key={row.userId}
          content={
            <span className="flex flex-col">
              <span className="font-medium">{row.name}</span>
              <span className="tabular-nums text-muted-foreground">
                {describe(row)}
              </span>
            </span>
          }
        >
          <PlainButton
            onClick={() => onOpen({ focusId: row.userId })}
            aria-label={`${row.name}, ${describe(row)}`}
            className="relative rounded-full ring-2 ring-card outline-none hover:z-10 focus-visible:z-10 focus-visible:ring-ring/50"
          >
            <Avatar
              src={row.image}
              alt=""
              fallback={initials(row.name)}
              className={cn(
                row.status === "at" && "outline-2 outline-destructive",
                row.status === "near" && "outline-2 outline-warning",
              )}
            />
          </PlainButton>
        </Tooltip>
      ))}
      {hidden > 0 && (
        <PlainButton
          onClick={() => onOpen({})}
          aria-label={`${hidden.toLocaleString("en-US")} more users`}
          className="relative flex size-8 items-center justify-center rounded-full bg-muted text-xs tabular-nums ring-2 ring-card outline-none hover:bg-accent focus-visible:ring-ring/50"
        >
          {hidden > MAX_HIDDEN_LABEL ? `${MAX_HIDDEN_LABEL}+` : `+${hidden}`}
        </PlainButton>
      )}
    </div>
  );
}

function initials(name: string) {
  const parts = name.split(" ").filter(Boolean);
  const first = parts[0]?.[0] ?? "";
  const last = parts.length > 1 ? (parts[parts.length - 1][0] ?? "") : "";
  return `${first}${last}`.toUpperCase();
}
