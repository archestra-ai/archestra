"use client";

// "Ready for you now": what the organization already runs, which the app
// brings to every agent it connects. A part the organization turned off, or
// the reader cannot see, has no tile.

import type { ConnectOverview, GuardrailsMode } from "./use-connect-overview";

interface Tile {
  label: string;
  value: string;
}

export function ReadyTiles({ overview }: { overview: ConnectOverview }) {
  const tiles = tilesOf(overview);
  if (tiles.length === 0) return null;
  return (
    <section aria-labelledby="connect-ready-title">
      <SectionTitle id="connect-ready-title">Ready for you now</SectionTitle>
      <ul className="mt-3 grid grid-cols-2 gap-4 md:grid-cols-3 xl:grid-cols-5">
        {tiles.map((tile) => (
          <li
            key={tile.label}
            className="rounded-2xl border bg-card p-5 shadow-xs"
          >
            <p className="text-sm text-muted-foreground">{tile.label}</p>
            <p className="mt-1 text-2xl font-semibold tracking-tight tabular-nums">
              {tile.value}
            </p>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** A section's title, above its content, as a table section's is. */
export function SectionTitle({
  id,
  children,
}: {
  id: string;
  children: React.ReactNode;
}) {
  return (
    <h2
      id={id}
      className="text-sm font-medium tracking-wide text-muted-foreground uppercase"
    >
      {children}
    </h2>
  );
}

function tilesOf(overview: ConnectOverview): Tile[] {
  const { mcpTools, skills, llmProxyOn, guardrails, plugins } = overview;
  const tiles: Tile[] = [];
  if (mcpTools !== null)
    tiles.push({ label: "MCP tools", value: COUNT.format(mcpTools) });
  if (skills !== null)
    tiles.push({ label: "Skills", value: COUNT.format(skills) });
  if (llmProxyOn !== null)
    tiles.push({ label: "LLM proxy", value: llmProxyOn ? "On" : "Off" });
  if (guardrails)
    tiles.push({ label: "Guardrails", value: GUARDRAILS[guardrails] });
  if (plugins !== null)
    tiles.push({ label: "Plugins", value: COUNT.format(plugins) });
  return tiles;
}

const COUNT = new Intl.NumberFormat("en-US");

const GUARDRAILS: Record<GuardrailsMode, string> = {
  enforced: "Enforced",
  observe: "Observe only",
  off: "Off",
};
