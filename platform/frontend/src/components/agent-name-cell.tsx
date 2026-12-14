"use client";

import type { archestraApiTypes } from "@archestra/shared";
import type { ReactNode } from "react";
import { RowClickShield } from "@/components/agent-pages/row-click-shield";
import { BuiltInAgentBadge } from "@/components/built-in-agent-badge";
import { IntentPrefetchLink } from "@/components/intent-prefetch-link";
import { LabelTags } from "@/components/label-tags";
import { PersonalResourceOwner } from "@/components/personal-resource-owner";
import { UnstyledButton } from "@/components/ui/unstyled-button";
import { cn } from "@/lib/utils/tailwind";

type AgentLabels = archestraApiTypes.GetAgentResponses["200"]["labels"];

export function AgentNameCell({
  name,
  href,
  onClick,
  builtIn = false,
  description,
  labels,
  extraBadges,
  nameIndicator,
  icon,
  owner,
  underlineOnHover = true,
}: {
  name: string;
  /**
   * When set, the name links to the entity's detail page. Left unset for rows
   * with no page to open, such as trashed records.
   */
  href?: string;
  /** Open an entity dialog when it has no separate detail page. */
  onClick?: () => void;
  builtIn?: boolean;
  description?: string | null;
  labels?: AgentLabels;
  extraBadges?: ReactNode;
  /**
   * Compact trailing affordance that stays visible when metadata badges wrap.
   * Beside the name, or on the second line for a built-in row, whose name
   * line holds the Built-in badge.
   */
  nameIndicator?: ReactNode;
  /**
   * The entity's icon, rendered inline before the name (as the knowledge
   * connectors table does) rather than in its own column, so the table isn't
   * spending a fixed slot of horizontal space on it.
   */
  icon?: ReactNode;
  /**
   * Underline the name on hover, the cue that it is a link. Off for tables
   * whose whole row opens the record, where the underline singles out the
   * name as if it did something the rest of the row does not.
   */
  underlineOnHover?: boolean;
  owner?: {
    resource: {
      scope: "personal" | "team" | "org";
      authorId: string | null;
      authorEmail?: string | null;
    };
    currentUserId: string | null | undefined;
  };
}) {
  const hasMetadata = !!extraBadges || !!labels?.length;
  const baseNameClass = cn(
    "max-w-full truncate leading-tight",
    builtIn ? "min-w-0 shrink" : "shrink-0",
  );
  const nameClass = cn(baseNameClass, underlineOnHover && "hover:underline");

  // Two short lines whatever the row holds — name and badges, then owner and
  // description — so rows keep one height and a long description cannot make
  // one of them several times taller than the rest.
  const content = (
    <div className="min-w-0 font-medium">
      <div
        className={cn(
          "flex min-w-0 items-center gap-2",
          // Not on a built-in row: its name shrinks already, and this rule
          // would also shrink the Built-in badge and cut off its label.
          nameIndicator &&
            !builtIn &&
            "[&>a]:min-w-0 [&>a]:shrink [&>button]:min-w-0 [&>button]:shrink [&>span]:min-w-0 [&>span]:shrink",
          // The height of the badge box below, which a built-in row lacks
          // when it has no other badge.
          builtIn && "min-h-6",
        )}
      >
        {href ? (
          // The row itself navigates to the same page; the link stays for
          // keyboard users and open-in-new-tab, and keeps its click to
          // itself so the row handler does not fire a second navigation. It
          // prefetches on hover or focus, not for every row in view.
          <IntentPrefetchLink
            href={href}
            className={nameClass}
            title={name}
            onClick={(e) => e.stopPropagation()}
          >
            {name}
          </IntentPrefetchLink>
        ) : onClick ? (
          <UnstyledButton
            type="button"
            className={nameClass}
            title={name}
            onClick={(event) => {
              event.stopPropagation();
              onClick();
            }}
          >
            {name}
          </UnstyledButton>
        ) : (
          <span className={baseNameClass} title={name}>
            {name}
          </span>
        )}
        {nameIndicator && !builtIn && (
          <RowClickShield className="flex shrink-0 items-center empty:hidden">
            {nameIndicator}
          </RowClickShield>
        )}
        {builtIn && <BuiltInAgentBadge />}
        {hasMetadata && (
          // The name comes first and keeps its width (a built-in row's name
          // gives way to its Built-in badge, which stays out of this box);
          // badges take what is left. One that does not fit wraps onto a
          // second line this box hides, so a badge is shown whole or not at
          // all, never cut. The empty first item gives even the first badge
          // a line to wrap from: a flex line's only item stays on it however
          // wide it is.
          <RowClickShield className="flex h-6 min-w-0 flex-1 flex-wrap content-start items-center gap-x-1.5 gap-y-2 overflow-hidden [&>*]:shrink-0">
            <span aria-hidden="true" className="-mr-1.5 h-6 w-0" />
            {extraBadges}
            {labels && labels.length > 0 && <LabelTags labels={labels} />}
          </RowClickShield>
        )}
      </div>
      {(owner || description || (builtIn && nameIndicator)) && (
        // One line: the owner and the description each truncate rather
        // than wrap, so a long owner email cannot make the row taller. The
        // owner keeps its width, up to a cap; the description gives way.
        <div className="mt-0.5 flex min-w-0 items-center gap-1 text-xs font-normal text-muted-foreground [&>span:not(:last-child)]:max-w-[60%] [&>span]:shrink-0 [&>span]:truncate">
          {owner && <PersonalResourceOwner {...owner} />}
          {description && (
            // The separator only when an owner was actually written before
            // it: the owner line renders nothing for an org-wide record.
            <span
              className="min-w-0 !max-w-none !shrink truncate [&:not(:first-child)]:before:content-['·_']"
              title={description}
            >
              {description}
            </span>
          )}
          {builtIn && nameIndicator && (
            // The negative margin keeps this line as tall as its text, so a
            // row with a schedule is as tall as one without.
            <RowClickShield className="-my-0.5 flex shrink-0 items-center empty:hidden">
              {nameIndicator}
            </RowClickShield>
          )}
        </div>
      )}
    </div>
  );

  if (!icon) return content;

  return (
    <div className="flex min-w-0 items-center gap-3">
      <span className="flex shrink-0 items-center justify-center">{icon}</span>
      <div className="min-w-0">{content}</div>
    </div>
  );
}
