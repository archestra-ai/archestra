"use client";

import { requiredPagePermissionsMap } from "@archestra/shared/access-control";
import {
  ArrowLeftRight,
  BookOpen,
  Puzzle,
  ShieldCheck,
  Wrench,
} from "lucide-react";
import type { ReactNode } from "react";
import { Chip } from "@/components/kit/chip";
import { RowList, RowListItem } from "@/components/kit/row-list";
import { Section } from "@/components/kit/section";
import { useHasPermissions } from "@/lib/auth/auth.query";
import type { BrowseTab } from "../../../connection/_parts/browse-dialog";
import {
  type Status,
  statusOf,
  type Tile,
  tilesOf,
} from "../../../connection/_parts/ready-tiles";
import type { ConnectOverview } from "../../../connection/_parts/use-connect-overview";

/**
 * What the organization runs, which the app brings to every agent it
 * connects: one row each, with its count or state. Once the app is signed
 * in, each row also says how its part is on the reader's agents. A row
 * opens what it holds: a list in a dialog, or its own page.
 */
export function ReadySection({
  overview,
  connected,
  onBrowse,
}: {
  overview: ConnectOverview;
  connected: boolean;
  onBrowse: (tab: BrowseTab) => void;
}) {
  // The Guardrails page has its own permission.
  const { data: canOpenGuardrails } = useHasPermissions(
    requiredPagePermissionsMap["/openappa"] ?? {},
  );
  const tiles = tilesOf(overview, canOpenGuardrails === true);
  if (tiles.length === 0) return null;
  return (
    <Section
      // Before connecting, say these are what connecting brings.
      title={
        connected
          ? "What your agents get"
          : "What your agents get once connected"
      }
    >
      <RowList>
        {tiles.map((tile) => {
          const status = connected
            ? statusOf(overview.agents, tile.part)
            : null;
          const { opens } = tile;
          return (
            <RowListItem
              key={tile.label}
              icon={ICONS[tile.label]}
              title={
                <span className="flex min-w-0 items-center gap-2">
                  <span className="truncate">{tile.label}</span>
                  {status && <StatusChip status={status} />}
                </span>
              }
              href={opens && "href" in opens ? opens.href : undefined}
              onOpen={
                opens && "tab" in opens ? () => onBrowse(opens.tab) : undefined
              }
              trailing={
                <span className="text-muted-foreground tabular-nums">
                  {tile.value}
                </span>
              }
            />
          );
        })}
      </RowList>
    </Section>
  );
}

const ICONS: Record<Tile["label"], ReactNode> = {
  "MCP tools": <Wrench aria-hidden />,
  Skills: <BookOpen aria-hidden />,
  "LLM proxy": <ArrowLeftRight aria-hidden />,
  Guardrails: <ShieldCheck aria-hidden />,
  Plugins: <Puzzle aria-hidden />,
};

function StatusChip({ status }: { status: Status }) {
  if (status === "connected")
    return (
      <Chip tone="success" dot>
        Connected
      </Chip>
    );
  if (status === "step")
    return (
      <Chip tone="warning" dot>
        Needs a step
      </Chip>
    );
  return (
    <Chip tone="muted" dot="hollow">
      Not connected
    </Chip>
  );
}
