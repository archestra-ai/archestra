"use client";

import { Badge } from "@/components/ui/badge";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { UnstyledButton } from "@/components/ui/unstyled-button";
import { useEnvironments } from "@/lib/environment.query";
import { resolveSharedEnvironmentNames } from "./catalog-environment-label";

/** Past this many names the tooltip ends with "and N more". */
const MAX_LISTED_ENVIRONMENTS = 8;

/**
 * A server's environment as one pill: the home environment's name, then
 * "+N" for the further environments it is shared with, named on hover.
 * Renders nothing for a server with neither a label nor any shares.
 */
export function EnvironmentBadge({
  label,
  sharedEnvironmentIds,
}: {
  /** The home environment's name; null for Default, which stays unlabeled. */
  label: string | null | undefined;
  sharedEnvironmentIds: string[] | undefined;
}) {
  const { data: environmentList } = useEnvironments();
  const count = sharedEnvironmentIds?.length ?? 0;
  if (!label && count === 0) return null;
  // A server homed in Default is labeled only once it is shared out.
  const home = label ?? "Default";

  const pill = (
    <Badge
      variant="outline"
      className="shrink-0 gap-0 p-0 text-muted-foreground"
    >
      <span className="max-w-32 truncate px-2 py-0.5">{home}</span>
      {count > 0 && (
        <span className="border-l px-1.5 py-0.5 tabular-nums">+{count}</span>
      )}
    </Badge>
  );
  if (count === 0) return pill;

  const names = resolveSharedEnvironmentNames({
    sharedEnvironmentIds,
    environments: environmentList?.environments ?? [],
  });
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span
          className="inline-flex shrink-0"
          aria-label={sharedEnvironmentsSentence({ home, names, count })}
        >
          {pill}
        </span>
      </TooltipTrigger>
      <TooltipContent>
        <SharedEnvironmentsList home={home} names={names} count={count} />
      </TooltipContent>
    </Tooltip>
  );
}

/**
 * The "+N" that follows a home environment's name in running text, such as
 * the server page's Environment fact. The names show on hover.
 */
export function SharedEnvironmentsCount({
  home,
  names,
}: {
  home: string;
  names: string[];
}) {
  if (names.length === 0) return null;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <UnstyledButton
          className="ml-1.5 cursor-default rounded-md border px-1.5 text-xs leading-5 text-muted-foreground tabular-nums"
          aria-label={sharedEnvironmentsSentence({
            home,
            names,
            count: names.length,
          })}
        >
          +{names.length}
        </UnstyledButton>
      </TooltipTrigger>
      <TooltipContent>
        <SharedEnvironmentsList
          home={home}
          names={names}
          count={names.length}
        />
      </TooltipContent>
    </Tooltip>
  );
}

function SharedEnvironmentsList({
  home,
  names,
  count,
}: {
  home: string;
  names: string[];
  count: number;
}) {
  // Someone who cannot list environments still learns how many there are.
  if (names.length === 0) {
    return (
      <span>
        Runs in {home}. Also available in {count} more{" "}
        {count === 1 ? "environment" : "environments"}.
      </span>
    );
  }
  const listed = names.slice(0, MAX_LISTED_ENVIRONMENTS);
  const rest = count - listed.length;
  return (
    <div className="space-y-1">
      <div>Runs in {home}. Also available in:</div>
      <ul className="list-inside list-disc">
        {listed.map((name) => (
          <li key={name}>{name}</li>
        ))}
      </ul>
      {rest > 0 && <div>and {rest} more</div>}
    </div>
  );
}

function sharedEnvironmentsSentence({
  home,
  names,
  count,
}: {
  home: string;
  names: string[];
  count: number;
}) {
  return names.length > 0
    ? `Runs in ${home}, also available in ${names.join(", ")}`
    : `Runs in ${home}, also available in ${count} more environments`;
}
