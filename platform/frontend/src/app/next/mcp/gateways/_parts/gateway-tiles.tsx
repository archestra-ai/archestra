"use client";

import { PinOff } from "lucide-react";
import type { ReactNode } from "react";
import { gatewayToolNames } from "@/app/mcp/gateways/gateway-tools";
import { AgentIcon } from "@/components/agent-icon";
import {
  agentAction,
  getAgentActionModel,
} from "@/components/agent-pages/agent-actions-model";
import { Button } from "@/components/kit/button";
import { Chip } from "@/components/kit/chip";
import { Skeleton } from "@/components/kit/skeleton";
import { Tile, TileGrid } from "@/components/kit/tile";
import { Tooltip } from "@/components/kit/tooltip";
import Link from "@/components/link";
import { useDefaultMcpGateway, useProfile } from "@/lib/agent.query";
import { useOrganization } from "@/lib/organization.query";
import { formatRelativeTimeFromNow } from "@/lib/utils/date-time";
import type { GatewayRow } from "./gateway-actions";
import { gatewayHref } from "./gateway-links";
import { collectPinReasons, pinnedTileOrder } from "./gateway.utils";

/**
 * Gateways pinned for the viewer without their pinning them, with why: their
 * personal gateway, and the one the Connect page starts on. The table leaves
 * these out, since they are tiles. `isLoading` holds while either is unknown.
 */
export function useGatewaysPinnedForViewer() {
  const { data: personal, isLoading: personalLoading } = useDefaultMcpGateway();
  const { data: organization, isLoading: organizationLoading } =
    useOrganization();
  const personalId = personal?.id ?? null;
  const connectDefaultId =
    organization?.connectionDefaultMcpGatewayId ?? personalId;
  return {
    pins: collectPinReasons([
      [personalId, "Personal"],
      [connectDefaultId, "Connect default"],
    ]),
    isLoading: personalLoading || organizationLoading,
  };
}

/**
 * The pinned gateways above the table: the automatic pins, then the ones the
 * viewer pinned. Each tile has its icon, name, when it was last used, what it
 * exposes, Connect, and its ⋯ menu; a pin the viewer made can be taken back.
 */
export function GatewayTiles({
  pinned,
  known,
  loading,
  renderMenu,
  onUnpin,
}: {
  /** Gateways the viewer pinned, newest first. */
  pinned: GatewayRow[];
  /** Every list row at hand, which carries when it was last used. */
  known: GatewayRow[];
  loading: boolean;
  renderMenu: (gateway: GatewayRow) => ReactNode;
  onUnpin: (gateway: GatewayRow) => void;
}) {
  const { pins, isLoading: pinsLoading } = useGatewaysPinnedForViewer();
  const byId = new Map<string, TileGateway>(
    [...known, ...pinned].map((gateway) => [gateway.id, gateway]),
  );
  // Automatic pins the list rows don't hold are read one by one (at most two).
  const missing = pins.map(({ id }) => id).filter((id) => !byId.has(id));
  const first = useProfile(missing[0]);
  const second = useProfile(missing[1]);
  for (const gateway of [first.data, second.data]) {
    if (gateway && !byId.has(gateway.id)) byId.set(gateway.id, gateway);
  }
  const order = pinnedTileOrder({
    automatic: pins,
    pinnedIds: pinned.map(({ id }) => id),
  });
  const tiles = order.flatMap((entry) => {
    const gateway = byId.get(entry.id);
    return gateway ? [{ ...entry, gateway }] : [];
  });

  if (loading || pinsLoading) {
    return (
      <TileGrid aria-label="Pinned" aria-busy>
        <Skeleton className="h-[90px] rounded-lg" />
        <Skeleton className="h-[90px] rounded-lg" />
      </TileGrid>
    );
  }
  if (tiles.length === 0) return null;

  return (
    <TileGrid aria-label="Pinned">
      {tiles.map(({ id, reasons, unpinnable, gateway }) => {
        const connect = agentAction(
          getAgentActionModel({ kind: "mcp_gateway", agent: gateway }),
          "connect",
        );
        // Only a list row carries the full record the menu acts on.
        const row = isListRow(gateway) ? gateway : null;
        return (
          <Tile
            key={id}
            icon={
              <AgentIcon
                icon={gateway.icon}
                size={16}
                fallbackType="mcp_gateway"
              />
            }
            title={gateway.name}
            href={gatewayHref(id)}
            chips={
              <>
                {reasons?.map((reason) => (
                  <Chip key={reason} tone="muted">
                    {reason}
                  </Chip>
                ))}
                <ToolsChip gateway={gateway} />
              </>
            }
            actions={
              <>
                {"lastUsedAt" in gateway &&
                  gateway.lastUsedAt !== undefined && (
                    <span className="min-w-0 truncate text-xs text-muted-foreground">
                      {gateway.lastUsedAt
                        ? formatRelativeTimeFromNow(gateway.lastUsedAt, {
                            strict: true,
                          })
                        : "Never used"}
                    </span>
                  )}
                {connect.visible && (
                  <Button size="sm" asChild>
                    <Link href={gatewayHref(id, "connect")}>
                      {connect.label}
                    </Link>
                  </Button>
                )}
                {unpinnable && row && (
                  <Tooltip content="Unpin">
                    <Button
                      size="sm"
                      variant="ghost"
                      icon
                      type="button"
                      aria-label={`Unpin ${gateway.name}`}
                      onClick={() => onUnpin(row)}
                    >
                      <PinOff />
                    </Button>
                  </Tooltip>
                )}
              </>
            }
            menu={row ? renderMenu(row) : undefined}
          />
        );
      })}
    </TileGrid>
  );
}

type SingleGateway = NonNullable<ReturnType<typeof useProfile>["data"]>;
type TileGateway = GatewayRow | SingleGateway;

function isListRow(gateway: TileGateway): gateway is GatewayRow {
  return "toolsCount" in gateway && typeof gateway.toolsCount === "number";
}

/** What the gateway exposes, decided as the table's Tools column decides. */
function ToolsChip({ gateway }: { gateway: TileGateway }) {
  if (gateway.accessAllTools) {
    return (
      <Tooltip content="Exposes every tool you have access to.">
        <span
          // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- focusable so the tooltip opens from the keyboard
          tabIndex={0}
          className="rounded-md outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
        >
          <Chip>All your tools</Chip>
        </span>
      </Tooltip>
    );
  }
  const count = isListRow(gateway)
    ? gateway.toolsCount
    : gatewayToolNames(gateway.tools ?? []).length;
  return <Chip>{count === 1 ? "1 tool" : `${count} tools`}</Chip>;
}
