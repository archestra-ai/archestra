"use client";

import { CircleDashed, UsersRound } from "lucide-react";
import type { ReactNode } from "react";
import { SearchableSelect } from "@/components/ui/searchable-select";
import type { Team } from "@/lib/teams/team.query";

/**
 * The one team picker. Every place that picks a team uses this, so team
 * options look the same everywhere: a searchable
 * popover with a bounded, scrolling list, and rows showing a round team icon,
 * the name, and a muted subtitle with the member count and description, so
 * similarly named teams can be told apart.
 *
 * Do not hand-roll a `Select` over teams: with a few hundred teams a plain
 * dropdown becomes an unsearchable wall of names.
 */
export function TeamSelect({
  id,
  ariaLabel,
  value,
  onValueChange,
  teams,
  noneOption,
  labelFor,
  placeholder = "Select a team",
  emptyMessage = "No matching teams.",
  className,
  size,
  disabled,
  "data-testid": testId,
  "aria-describedby": ariaDescribedBy,
}: {
  id?: string;
  ariaLabel?: string;
  /** The team id, or null for the none option. */
  value: string | null;
  onValueChange: (teamId: string | null) => void;
  teams: TeamOption[];
  /** A standing "no team" choice, pinned above the search results. */
  noneOption?: { label: string; description?: string };
  /** The option's name, e.g. the team's path in the hierarchy. Defaults to the team name. */
  labelFor?: (team: TeamOption) => string;
  placeholder?: string;
  emptyMessage?: string;
  className?: string;
  size?: "default" | "sm";
  disabled?: boolean;
  "data-testid"?: string;
  "aria-describedby"?: string;
}) {
  return (
    <SearchableSelect
      id={id}
      ariaLabel={ariaLabel}
      data-testid={testId}
      aria-describedby={ariaDescribedBy}
      value={value ?? (noneOption ? NONE : "")}
      onValueChange={(next) => onValueChange(next === NONE ? null : next)}
      placeholder={placeholder}
      searchPlaceholder={SEARCH_PLACEHOLDER}
      emptyMessage={emptyMessage}
      className={className}
      size={size}
      disabled={disabled}
      pinnedItems={
        noneOption
          ? [
              {
                value: NONE,
                label: noneOption.label,
                content: (
                  <TeamRow
                    icon={<CircleDashed className="size-3" aria-hidden />}
                    name={noneOption.label}
                    subtitle={noneOption.description}
                  />
                ),
                selectedContent: (
                  <TeamChip
                    icon={<CircleDashed className="size-2.5" aria-hidden />}
                    name={noneOption.label}
                  />
                ),
              },
            ]
          : undefined
      }
      items={teams.map((team) => buildTeamSelectItem(team, labelFor))}
    />
  );
}

// `memberCount` is optional: team lists restored from a session snapshot
// written before the field existed lack it until they refetch.
type TeamOption = Pick<Team, "id" | "name"> & {
  description?: string | null;
  memberCount?: number;
};

// ===

const NONE = "__none__";
const SEARCH_PLACEHOLDER = "Search teams";

function buildTeamSelectItem(
  team: TeamOption,
  labelFor?: (team: TeamOption) => string,
) {
  const name = labelFor?.(team) ?? team.name;
  return {
    value: team.id,
    label: name,
    searchText: `${name} ${team.description ?? ""}`,
    content: (
      <TeamRow
        icon={<UsersRound className="size-3" aria-hidden />}
        name={name}
        subtitle={describeTeam(team)}
      />
    ),
    selectedContent: (
      <TeamChip
        icon={<UsersRound className="size-2.5" aria-hidden />}
        name={name}
      />
    ),
  };
}

function describeTeam(
  team: Pick<TeamOption, "description" | "memberCount">,
): string | undefined {
  const count = team.memberCount;
  const members =
    count === undefined
      ? null
      : `${count} ${count === 1 ? "member" : "members"}`;
  return (
    [members, team.description?.trim() || null].filter(Boolean).join(" · ") ||
    undefined
  );
}

function TeamRow({
  icon,
  name,
  subtitle,
}: {
  icon: ReactNode;
  name: string;
  subtitle?: string;
}) {
  return (
    <div className="flex min-h-8 min-w-0 items-center gap-2">
      <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-muted">
        {icon}
      </span>
      <div className="flex min-w-0 flex-1 flex-col">
        <span className="truncate text-sm font-medium">{name}</span>
        {subtitle && (
          <span className="truncate text-xs text-muted-foreground">
            {subtitle}
          </span>
        )}
      </div>
    </div>
  );
}

function TeamChip({ icon, name }: { icon: ReactNode; name: string }) {
  return (
    <div className="flex min-w-0 items-center gap-2">
      <span className="flex size-4 shrink-0 items-center justify-center rounded-full bg-muted">
        {icon}
      </span>
      <span className="truncate">{name}</span>
    </div>
  );
}
