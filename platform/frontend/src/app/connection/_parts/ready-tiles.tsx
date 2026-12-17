"use client";

// "Ready for you now": what the organization already runs, which the app
// brings to every agent it connects. A part the organization turned off, or
// the reader cannot see, has no tile.

import { typeRole } from "@/lib/design/type-scale";
import type { ConnectOverview, GuardrailsMode } from "./use-connect-overview";

interface Tile {
  label: string;
  value: string;
  detail: string;
}

export function ReadyTiles({ overview }: { overview: ConnectOverview }) {
  const tiles = tilesOf(overview);
  if (tiles.length === 0) return null;
  return (
    <section aria-labelledby="connect-ready-title">
      <SectionTitle id="connect-ready-title">Ready for you now</SectionTitle>
      <ul className="mt-3 grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5">
        {tiles.map((tile) => (
          <li
            key={tile.label}
            className="flex min-w-0 flex-col gap-1 rounded-xl border bg-card p-3 sm:p-4"
          >
            <p className={typeRole({ role: "label" })}>{tile.label}</p>
            <p className="text-2xl font-semibold tracking-tight tabular-nums">
              {tile.value}
            </p>
            <p className={typeRole({ role: "meta" })}>{tile.detail}</p>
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
  const { mcpServers, skills, llmProxyOn, guardrails, plugins } = overview;
  const tiles: Tile[] = [];
  if (mcpServers !== null)
    tiles.push({
      label: "MCP gateway",
      value: COUNT.format(mcpServers),
      detail:
        mcpServers === 1
          ? "MCP server your organization shares"
          : "MCP servers your organization shares",
    });
  if (skills)
    tiles.push({
      label: "Skills",
      value: COUNT.format(skills.total),
      detail:
        skills.total === 1
          ? "Skill, loaded when a task needs it"
          : "Skills, loaded when a task needs one",
    });
  if (llmProxyOn !== null)
    tiles.push({
      label: "LLM proxy",
      value: llmProxyOn ? "On" : "Off",
      detail: llmProxyOn
        ? "Every model call goes through it"
        : "Agents keep their own model routing",
    });
  if (guardrails)
    tiles.push({ label: "Guardrails", ...GUARDRAILS[guardrails] });
  if (plugins !== null)
    tiles.push({
      label: "Plugin registry",
      value: plugins > 0 ? COUNT.format(plugins) : "Ready",
      detail:
        plugins === 1 ? "Plugin for your agents" : "Plugins for your agents",
    });
  return tiles;
}

const COUNT = new Intl.NumberFormat("en-US");

const GUARDRAILS: Record<GuardrailsMode, { value: string; detail: string }> = {
  enforced: { value: "Enforced", detail: "Checked against your policy" },
  observe: { value: "Observe only", detail: "Logged, not blocked" },
  off: { value: "Off", detail: "Tool calls are not checked" },
};
