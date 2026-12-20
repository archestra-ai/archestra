"use client";

// What the organization already runs, which the app brings to every agent it
// connects: "Ready for you now" before the app signs in, and after, with how
// each part is on the reader's agents. The app connects the same parts to
// every agent, so that is said here once, not on each agent. A part the
// organization turned off, or the reader cannot see, has no tile. A tile
// opens what it holds: the servers, skills and plugins in a dialog, the LLM
// proxy and the guardrails on their own pages.

import { requiredPagePermissionsMap } from "@archestra/shared/access-control";
import Link from "@/components/link";
import { UnstyledButton } from "@/components/ui/unstyled-button";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { cn } from "@/lib/utils/tailwind";
import type { BrowseTab } from "./browse-dialog";
import type {
  ConnectedAgent,
  ConnectOverview,
  GuardrailsMode,
} from "./use-connect-overview";

export interface Tile {
  /**
   * What a click opens: the dialog of a kind, or the page of what the tile
   * names. Null: a page that the reader may not open.
   */
  opens: { tab: BrowseTab } | { href: string } | null;
  label: string;
  value: string;
  /** The part of an agent's setup that brings it, where one does. */
  part: Part | null;
}

/** A part of an agent's setup, as the app reports it. */
type Part = "tools" | "skills" | "proxy" | "plugins";

/** How a part is on the reader's agents, taken together. */
export type Status = "connected" | "step" | "off";

export function ReadyTiles({
  overview,
  connected,
  onBrowse,
}: {
  overview: ConnectOverview;
  /**
   * The app is signed in: each tile also says how its part is on the
   * reader's agents. The app connects the same parts to every agent.
   */
  connected: boolean;
  /** The reader asked what a tile holds. */
  onBrowse: (tab: BrowseTab) => void;
}) {
  // The Guardrails page has its own permission.
  const { data: canOpenGuardrails } = useHasPermissions(
    requiredPagePermissionsMap["/openappa"] ?? {},
  );
  const tiles = tilesOf(overview, canOpenGuardrails === true);
  if (tiles.length === 0) return null;
  return (
    <section aria-labelledby="connect-ready-title">
      <SectionTitle id="connect-ready-title">
        {connected ? "What your agents get" : "Ready for you now"}
      </SectionTitle>
      <ul className="mt-3 grid grid-cols-2 gap-4 md:grid-cols-3 xl:grid-cols-5">
        {tiles.map((tile) => (
          <li key={tile.label}>
            <TileFrame tile={tile} onBrowse={onBrowse}>
              <span className="block text-sm text-muted-foreground">
                {tile.label}
              </span>
              <span className="mt-1 block text-2xl font-semibold tracking-tight tabular-nums">
                {tile.value}
              </span>
              {connected && (
                <StatusLine status={statusOf(overview.agents, tile.part)} />
              )}
            </TileFrame>
          </li>
        ))}
      </ul>
    </section>
  );
}

const TILE = "block w-full rounded-2xl border bg-card p-5 text-left shadow-xs";
const TILE_OPENS =
  "transition-colors hover:border-foreground/30 hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none";

/** A tile as what it opens: a button for a dialog, a link for a page. */
function TileFrame({
  tile,
  onBrowse,
  children,
}: {
  tile: Tile;
  onBrowse: (tab: BrowseTab) => void;
  children: React.ReactNode;
}) {
  const { opens } = tile;
  if (!opens) return <div className={TILE}>{children}</div>;
  if ("href" in opens)
    return (
      <Link href={opens.href} className={cn(TILE, TILE_OPENS)}>
        {children}
      </Link>
    );
  return (
    <UnstyledButton
      onClick={() => onBrowse(opens.tab)}
      className={cn(TILE, TILE_OPENS)}
    >
      {children}
    </UnstyledButton>
  );
}

/**
 * How a part is on the agents: connected on every one that reported, in
 * need of a step on one of them, or left out. Null where no agent reported.
 */
export function statusOf(
  agents: ConnectedAgent[],
  part: Part | null,
): Status | null {
  const reported = agents.flatMap((agent) =>
    agent.parts ? [agent.parts] : [],
  );
  if (!part || reported.length === 0) return null;
  const states = reported.map(
    (parts) => parts.find((entry) => entry.part === part)?.state ?? null,
  );
  if (states.some((state) => state === "needs_step")) return "step";
  return states.some((state) => state === "done") ? "connected" : "off";
}

const STATUS: Record<Status, { text: string; dot: string }> = {
  connected: { text: "Connected", dot: "bg-emerald-500" },
  step: { text: "Needs a step", dot: "bg-amber-500" },
  off: { text: "Not connected", dot: "bg-muted-foreground/40" },
};

/** The line under a tile's value. It keeps its room with nothing to say. */
function StatusLine({ status }: { status: Status | null }) {
  return (
    <span className="mt-2 flex h-5 items-center gap-2 text-sm text-muted-foreground">
      {status && (
        <span
          aria-hidden
          className={cn("size-2 rounded-full", STATUS[status].dot)}
        />
      )}
      {status && <span>{STATUS[status].text}</span>}
    </span>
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

export function tilesOf(
  overview: ConnectOverview,
  canOpenGuardrails: boolean,
): Tile[] {
  const { mcpTools, skills, llmProxyOn, guardrails, plugins } = overview;
  const tiles: Tile[] = [];
  if (mcpTools !== null)
    tiles.push({
      opens: { tab: "servers" },
      part: "tools",
      label: "MCP tools",
      value: COUNT.format(mcpTools),
    });
  if (skills !== null)
    tiles.push({
      opens: { tab: "skills" },
      part: "skills",
      label: "Skills",
      value: COUNT.format(skills),
    });
  if (llmProxyOn !== null)
    tiles.push({
      // Its own page says what it does. The tile is there for a reader who
      // may open it.
      opens: { href: "/llm/proxy" },
      // A proxy the organization turned off connects to no agent.
      part: llmProxyOn ? "proxy" : null,
      label: "LLM proxy",
      value: llmProxyOn ? "On" : "Off",
    });
  if (guardrails)
    tiles.push({
      opens: canOpenGuardrails ? { href: "/openappa" } : null,
      // Guardrails reach an agent through the LLM proxy.
      part: guardrails === "off" ? null : "proxy",
      label: "Guardrails",
      value: GUARDRAILS[guardrails],
    });
  if (plugins !== null)
    tiles.push({
      opens: { tab: "plugins" },
      part: "plugins",
      label: "Plugins",
      value: COUNT.format(plugins),
    });
  return tiles;
}

const COUNT = new Intl.NumberFormat("en-US");

const GUARDRAILS: Record<GuardrailsMode, string> = {
  enforced: "Enforced",
  observe: "Observe only",
  off: "Off",
};
