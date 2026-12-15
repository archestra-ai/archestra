"use client";

import { Badge } from "@/components/ui/badge";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { useEnvironments } from "@/lib/environment.query";
import { resolveSharedEnvironmentNames } from "./catalog-environment-label";

/**
 * Marks an MCP server that is shared with environments beyond its own: a
 * count, with the environment names on hover. Someone who cannot list
 * environments still sees the count. Renders nothing for a server that is not
 * shared.
 */
export function SharedEnvironmentsBadge({
  sharedEnvironmentIds,
}: {
  sharedEnvironmentIds: string[] | undefined;
}) {
  const { data: environmentList } = useEnvironments();
  const names = resolveSharedEnvironmentNames({
    sharedEnvironmentIds,
    environments: environmentList?.environments ?? [],
  });
  const count = sharedEnvironmentIds?.length ?? 0;
  if (count === 0) return null;
  const description =
    names.length > 0
      ? `Also available in ${names.join(", ")}`
      : `Also available in ${count} more ${count === 1 ? "environment" : "environments"}`;

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Badge
          variant="outline"
          className="shrink-0 text-muted-foreground"
          aria-label={description}
        >
          <span>+{count}</span>
        </Badge>
      </TooltipTrigger>
      <TooltipContent>
        <span>{description}</span>
      </TooltipContent>
    </Tooltip>
  );
}
