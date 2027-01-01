"use client";

import type { ReactNode } from "react";
import { McpCapabilityBadges } from "@/app/mcp/registry/_parts/mcp-capability-badges";
import type { RegistryListItem } from "@/app/mcp/registry/_parts/mcp-server-card";
import { EnvironmentBadge } from "@/app/mcp/registry/_parts/shared-environments-badge";
import { TableRowName, TableRowNote } from "@/components/kit/table";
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
          <TableRowName href={serverHref(row.id)}>{row.name}</TableRowName>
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
          <TableRowNote tone="danger">{problem}</TableRowNote>
        ) : row.description ? (
          <TableRowNote>{row.description}</TableRowNote>
        ) : null}
      </div>
    </div>
  );
}
