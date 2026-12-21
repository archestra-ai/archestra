"use client";

import { NATIVE_SESSION_CLIENT_LABELS } from "@archestra/shared/connection-setup";
import { useMemo } from "react";
import { PlainButton } from "@/components/kit/button";
import { Chip } from "@/components/kit/chip";
import { RowList, RowListItem } from "@/components/kit/row-list";
import { Section } from "@/components/kit/section";
import { Skeleton } from "@/components/kit/skeleton";
import { Tooltip } from "@/components/kit/tooltip";
import { OpenAppaSolidIcon } from "@/components/openappa-icon";
import { useConnectedClients } from "@/lib/connected-client.query";
import { useConnectedDevices } from "@/lib/connected-device.query";
import { formatRelativeTimeFromNow } from "@/lib/utils/date-time";
import { isAgentOnline, needOf } from "../../../connection/_parts/agents-table";
import {
  type ConnectedAgent,
  type ConnectOverview,
  clientOf,
} from "../../../connection/_parts/use-connect-overview";
import { ClientIcon } from "../../../connection/client-icon";

/**
 * The reader's agents, once the app is signed in. The app connects the same
 * parts to every agent (the section below says how those are), so a row has
 * only what is the agent's own: what it still needs, whether its computer
 * is online, whether guardrails know its sessions, and when it was last
 * active.
 */
export function AgentsSection({
  overview,
  connecting = false,
  local = false,
}: {
  overview: Pick<ConnectOverview, "agents" | "guardrails">;
  /** The person just approved the app's sign-in: its agents are on the way. */
  connecting?: boolean;
  /**
   * The local app: it neither sees the agents' calls (no last active) nor
   * the organization's computers (no online state).
   */
  local?: boolean;
}) {
  const { agents } = overview;
  const devices = useConnectedDevices({ enabled: !local }).data;
  // The computer the agents are on, where they are all on one.
  const computers = [...new Set(agents.flatMap((agent) => agent.deviceNames))];
  const guardrails = overview.guardrails !== null;
  return (
    <Section
      title={
        computers.length === 1 ? `Agents on ${computers[0]}` : "Your agents"
      }
    >
      <RowList
        empty={
          connecting
            ? "The app is connecting the agents on your computer…"
            : "No agents yet. The app connects each agent it finds on your computer, and any you install later."
        }
      >
        {agents.map((agent) => (
          <AgentRow
            key={agent.clientId}
            agent={agent}
            guardrails={guardrails}
            online={local ? null : isAgentOnline(agent, devices)}
            lastActive={!local}
            showComputers={computers.length !== 1}
          />
        ))}
      </RowList>
    </Section>
  );
}

/** The local app's Connect page: the agents this computer connected. */
export function LocalAgentsSection() {
  const connected = useConnectedClients();
  const agents = useMemo(
    () =>
      (connected.data?.clients ?? [])
        .filter((record) => !record.disconnectedAt)
        .map((record) => ({ ...record, client: clientOf(record) })),
    [connected.data?.clients],
  );
  if (connected.isPending)
    return (
      <output aria-label="Loading" className="block">
        <Skeleton className="h-48 w-full" />
      </output>
    );
  return <AgentsSection overview={{ agents, guardrails: null }} local />;
}

function AgentRow({
  agent,
  guardrails,
  online,
  lastActive,
  showComputers,
}: {
  agent: ConnectedAgent;
  guardrails: boolean;
  /** Null while the devices are not known, or never (the local app). */
  online: boolean | null;
  lastActive: boolean;
  showComputers: boolean;
}) {
  const need = needOf(agent);
  const native = agent.clientId in NATIVE_SESSION_CLIENT_LABELS;
  return (
    <RowListItem
      icon={<ClientIcon client={agent.client} size={16} />}
      title={
        <span className="flex min-w-0 items-center gap-2">
          <span className="truncate">{agent.client.label}</span>
          {need ? (
            <Tooltip content={need.detail}>
              {/* A button so the detail also opens by keyboard. */}
              <PlainButton className="inline-flex cursor-default rounded-md outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50">
                <Chip tone="warning" dot>
                  {need.text}
                </Chip>
              </PlainButton>
            </Tooltip>
          ) : online === true ? (
            <Chip tone="success" dot>
              Online
            </Chip>
          ) : online === false ? (
            <Chip tone="muted" dot="hollow">
              Offline
            </Chip>
          ) : null}
          {guardrails && native && (
            <Chip icon={<OpenAppaSolidIcon aria-hidden />}>
              Native guardrails
            </Chip>
          )}
        </span>
      }
      description={
        showComputers && agent.deviceNames.length > 0
          ? agent.deviceNames.join(", ")
          : undefined
      }
      trailing={
        lastActive && (
          <span className="text-muted-foreground">
            {agent.lastSeenAt
              ? formatRelativeTimeFromNow(agent.lastSeenAt)
              : "Not active yet"}
          </span>
        )
      }
    />
  );
}
