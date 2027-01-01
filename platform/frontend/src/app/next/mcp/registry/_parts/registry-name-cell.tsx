"use client";

import type { ReactNode } from "react";
import { McpCapabilityBadges } from "@/app/mcp/registry/_parts/mcp-capability-badges";
import type { RegistryListItem } from "@/app/mcp/registry/_parts/mcp-server-card";
import { EnvironmentBadge } from "@/app/mcp/registry/_parts/shared-environments-badge";
import Link from "@/components/link";
import { serverHref } from "./registry-links";

/** A server in a table: its tile, its name with what describes it, a line on it. */
export function RegistryNameCell({
  row,
  leading,
  environmentLabel,
  problem,
  children,
}: {
  row: RegistryListItem;
  /** The icon tile, which may double as the select box. */
  leading: ReactNode;
  environmentLabel: string | null;
  /** What went wrong, in place of the description. */
  problem?: string;
  /** Chips right after the name. */
  children?: ReactNode;
}) {
  return (
    <div className="flex min-w-0 items-center gap-2">
      {leading}
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-2">
          <Link
            href={serverHref(row.id)}
            title={row.name}
            className="truncate font-medium underline-offset-4 hover:underline"
          >
            {row.name}
          </Link>
          {children}
          <span className="hidden min-w-0 items-center gap-2 @md:flex">
            <EnvironmentBadge
              label={environmentLabel}
              sharedEnvironmentIds={row.sharedEnvironmentIds}
            />
            <McpCapabilityBadges
              providesUi={row.providesUi}
              providesSkills={row.providesSkills}
              skillCount={row.skillCount}
            />
          </span>
        </div>
        {problem ? (
          <div className="truncate text-xs text-danger">{problem}</div>
        ) : row.description ? (
          <div
            className="truncate text-xs text-muted-foreground"
            title={row.description}
          >
            {row.description}
          </div>
        ) : null}
      </div>
    </div>
  );
}
