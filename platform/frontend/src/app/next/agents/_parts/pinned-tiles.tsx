"use client";

import { MessageSquare, PinOff, TerminalSquare } from "lucide-react";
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
import { useFeature } from "@/lib/config/config.query";
import { formatRelativeTimeFromNow } from "@/lib/utils/date-time";
import type { AgentActionReasons } from "./agent-action-reasons";
import { agentHref } from "./agent-links";
import {
  AgentMenu,
  type AgentRowData,
  type AgentRowHandlers,
  type PersonalDefault,
} from "./agent-rows";
import { runtimeLabel } from "./runtime-label";

/**
 * The agents pinned above the table: the reader's own pins, and the ones
 * pinned for them (their default, their personal agent, the organization's
 * default), each saying why. Those three follow the settings that make
 * them, so they can't be unpinned here.
 */
export function PinnedAgentTiles({
  agents,
  pinnedFor,
  isLoading,
  reasonsFor,
  personalDefaultFor,
  handlers,
}: {
  /** Every agent a tile may show, the reader's pins first. */
  agents: AgentRowData[];
  pinnedFor: Array<{ id: string; reasons: string[] }>;
  isLoading: boolean;
  reasonsFor: (agent: AgentRowData) => AgentActionReasons;
  personalDefaultFor: (agent: AgentRowData) => PersonalDefault | undefined;
  handlers: AgentRowHandlers;
}) {
  const runtimeEnabled = useFeature("agentRuntime") === true;
  const known = new Map(agents.map((agent) => [agent.id, agent]));
  const automatic = new Map(pinnedFor.map(({ id, reasons }) => [id, reasons]));
  const order = [
    ...pinnedFor.map(({ id }) => id),
    ...agents
      .filter((agent) => agent.pinnedAt && !automatic.has(agent.id))
      .map(({ id }) => id),
  ];
  const tiles = order.flatMap((id) => {
    const agent = known.get(id);
    return agent ? [agent] : [];
  });
  if (isLoading && tiles.length === 0) {
    return (
      <TileGrid title="Pinned">
        <Skeleton className="h-[136px] rounded-lg" />
        <Skeleton className="h-[136px] rounded-lg" />
      </TileGrid>
    );
  }
  if (tiles.length === 0) return null;
  return (
    <TileGrid title="Pinned">
      {tiles.map((agent) => {
        const because = automatic.get(agent.id);
        const chat = agentAction(
          getAgentActionModel({
            kind: "agent",
            agent,
            agentRuntimeEnabled: runtimeEnabled,
          }),
          "chat",
        );
        const runtime = runtimeEnabled ? runtimeLabel(agent.runtime) : null;
        return (
          <Tile
            key={agent.id}
            icon={<AgentIcon icon={agent.icon} size={16} />}
            title={agent.name}
            href={agentHref(agent.id)}
            description={`Last used ${formatRelativeTimeFromNow(
              agent.lastUsedAt ?? null,
              { neverLabel: "never", strict: true },
            )}`}
            chips={
              (because?.length || runtime) && (
                <>
                  {because?.map((reason) => (
                    <Chip key={reason}>{reason}</Chip>
                  ))}
                  {runtime && <Chip>{runtime}</Chip>}
                </>
              )
            }
            action={
              <div className="flex flex-wrap items-center gap-2">
                {chat.visible && chat.href && (
                  <Button asChild>
                    <Link href={chat.href}>
                      {chat.startsRun ? <TerminalSquare /> : <MessageSquare />}
                      <span>{chat.label}</span>
                    </Link>
                  </Button>
                )}
                {!because && (
                  <Tooltip content="Unpin">
                    <Button
                      type="button"
                      variant="ghost"
                      icon
                      aria-label={`Unpin ${agent.name}`}
                      onClick={() => handlers.onTogglePin(agent)}
                    >
                      <PinOff />
                    </Button>
                  </Tooltip>
                )}
              </div>
            }
            menu={
              <AgentMenu
                agent={agent}
                reasons={reasonsFor(agent)}
                handlers={handlers}
                personalDefault={personalDefaultFor(agent)}
              />
            }
          />
        );
      })}
    </TileGrid>
  );
}
