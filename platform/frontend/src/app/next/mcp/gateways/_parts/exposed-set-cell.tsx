"use client";

import { ExposedSetNames } from "@/app/mcp/gateways/gateway-exposed-set-cell";
import {
  gatewaySubagentNames,
  gatewayToolNames,
} from "@/app/mcp/gateways/gateway-tools";
import { Tooltip } from "@/components/kit/tooltip";

/**
 * What a gateway exposes, in one table cell: everything (which grows as
 * servers are installed), nothing, or how many were picked. The names are
 * read when the tooltip opens, so a page of gateways loads only counts.
 */
export function ExposedSetCell({
  gatewayId,
  kind,
  exposesEverything,
  count,
  agentTypes,
  status,
}: {
  gatewayId: string;
  kind: "tool" | "subagent";
  exposesEverything: boolean;
  count: number;
  agentTypes: Array<"mcp_gateway" | "profile">;
  status?: "active" | "deleted";
}) {
  if (exposesEverything) {
    return (
      <Tooltip
        content={`Every ${kind} this gateway's environment offers, minus its exclusions. The set grows as servers are installed.`}
      >
        <span
          // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- focusable so the tooltip opens from the keyboard
          tabIndex={0}
          className="block truncate whitespace-nowrap underline decoration-muted-foreground/60 decoration-dotted underline-offset-4 outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
        >
          All
        </span>
      </Tooltip>
    );
  }
  if (count === 0) {
    return <span className="text-muted-foreground">None</span>;
  }
  return (
    <Tooltip
      content={
        <ExposedSetNames
          gatewayId={gatewayId}
          agentTypes={agentTypes}
          status={status}
          noun={kind}
          pick={kind === "tool" ? gatewayToolNames : gatewaySubagentNames}
        />
      }
    >
      <span
        // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- focusable so the tooltip opens from the keyboard
        tabIndex={0}
        className="block truncate whitespace-nowrap underline decoration-muted-foreground/60 decoration-dotted underline-offset-4 outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
      >
        {count} selected
      </span>
    </Tooltip>
  );
}
