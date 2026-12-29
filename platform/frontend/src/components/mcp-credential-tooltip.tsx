"use client";

import { TooltipContent } from "@/components/ui/tooltip";

/**
 * The tooltip that explains which credential a tool call reached its MCP
 * server with: a few labelled facts, then a sentence. Shared by the MCP log
 * table and the "Called as" badge, so both read the same.
 */
export function McpCredentialTooltipContent({
  facts,
  explanation,
}: {
  facts: ReadonlyArray<readonly [label: string, value: string]>;
  explanation: string;
}) {
  return (
    <TooltipContent className="max-w-72 px-2 py-1.5">
      <dl className="grid grid-cols-[auto_auto] gap-x-4 gap-y-0.5">
        {facts.map(([label, value]) => (
          <div key={label} className="contents">
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="text-right">{value}</dd>
          </div>
        ))}
      </dl>
      <p className="mt-1.5 leading-snug text-muted-foreground">{explanation}</p>
    </TooltipContent>
  );
}
