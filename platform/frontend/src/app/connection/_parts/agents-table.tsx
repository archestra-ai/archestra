"use client";

// The reader's agents, once the app is signed in. The app connects the same
// parts to every agent, and the tiles above say how those are. A row has
// only what is the agent's own: whether it is connected, where, whether
// guardrails know it, and what it still needs.

import {
  NATIVE_SESSION_CLIENT_LABELS,
  oauthAgentIdOf,
} from "@archestra/shared/connection-setup";
import { OpenAppaSolidIcon } from "@/components/openappa-icon";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { UnstyledButton } from "@/components/ui/unstyled-button";
import {
  type ConnectedDevice,
  useConnectedDevices,
} from "@/lib/connected-device.query";
import { formatRelativeTimeFromNow } from "@/lib/utils/date-time";
import { cn } from "@/lib/utils/tailwind";
import { ClientIcon } from "../client-icon";
import { SectionTitle } from "./ready-tiles";
import type { ConnectedAgent, ConnectOverview } from "./use-connect-overview";

/**
 * The width of the "Last active" column, the last one, which the devices
 * table over this one has too: both tables give it this width, so the two
 * columns stand in one line. On a wide page it is what the column gets by
 * itself (the first column is two fifths, the others share the rest: a
 * fifth with the Guardrails column, three tenths without). On a narrower
 * page that would not hold the time beside the Revoke of a device, so it
 * has a width of its own.
 */
export function lastActiveColumn(guardrails: boolean): string {
  return guardrails ? "sm:w-60 2xl:w-1/5" : "sm:w-60 xl:w-[30%]";
}

export function AgentsTable({
  overview,
  connecting = false,
  lastActive = true,
  online = true,
}: {
  overview: Pick<ConnectOverview, "agents" | "guardrails"> &
    Partial<Pick<ConnectOverview, "lastSeenLoading">>;
  /** The person just approved the app's sign-in: its agents are on the way. */
  connecting?: boolean;
  /**
   * The "Last active" column: off in the local app, which does not see the
   * agents' calls.
   */
  lastActive?: boolean;
  /**
   * Whether each agent's computer is online: off in the local app, which
   * has no route for the organization's computers.
   */
  online?: boolean;
}) {
  const { agents } = overview;
  const devices = useConnectedDevices({ enabled: online }).data;
  // The computer the agents are on, where they are all on one.
  const computers = [...new Set(agents.flatMap((agent) => agent.deviceNames))];
  // Guardrails know some agents and not others, where the deployment has them.
  const guardrails = overview.guardrails !== null;
  return (
    <section aria-labelledby="connect-agents-title">
      <SectionTitle id="connect-agents-title">
        {computers.length === 1
          ? `Your local agents (${computers[0]})`
          : "Your local agents"}
      </SectionTitle>
      <div className="mt-3 overflow-hidden rounded-2xl border bg-card shadow-xs">
        {agents.length === 0 ? (
          <p className="px-6 py-8 text-sm text-muted-foreground">
            {connecting
              ? "The app is connecting the agents on your computer…"
              : "No agents yet. The app connects each agent it finds on your computer, and any you install later."}
          </p>
        ) : (
          <Table>
            <TableHeader>
              <TableRow className="hover:bg-transparent">
                <TableHead className="h-12 w-2/5 pl-6 md:pl-6">Agent</TableHead>
                <TableHead className="h-12">Status</TableHead>
                {guardrails && (
                  <TableHead className="h-12">Guardrails</TableHead>
                )}
                {lastActive && (
                  <TableHead
                    className={cn("h-12", lastActiveColumn(guardrails))}
                  >
                    Last active
                  </TableHead>
                )}
              </TableRow>
            </TableHeader>
            <TableBody>
              {agents.map((agent) => (
                <AgentRow
                  key={agent.clientId}
                  agent={agent}
                  guardrails={guardrails}
                  online={isAgentOnline(agent, devices)}
                  lastActive={lastActive}
                  lastSeenLoading={overview.lastSeenLoading}
                  // More than one computer: each row says which.
                  showComputers={computers.length !== 1}
                />
              ))}
            </TableBody>
          </Table>
        )}
      </div>
    </section>
  );
}

/**
 * When the agent was last active. It is read after the table shows; when it
 * could not be read, the cell stays empty rather than say "Not yet".
 */
function LastActive({
  at,
  loading,
}: {
  at: string | null | undefined;
  loading: boolean;
}) {
  if (at === undefined)
    return loading ? (
      <output aria-label="Loading last active" className="block">
        <Skeleton className="h-4 w-20" />
      </output>
    ) : null;
  return <span>{at ? formatRelativeTimeFromNow(at) : "Not yet"}</span>;
}

function AgentRow({
  agent,
  guardrails,
  online,
  lastActive,
  lastSeenLoading = false,
  showComputers,
}: {
  agent: ConnectedAgent;
  guardrails: boolean;
  /** Null while the devices are not known. */
  online: boolean | null;
  lastActive: boolean;
  lastSeenLoading?: boolean;
  showComputers: boolean;
}) {
  const need = needOf(agent);
  return (
    <TableRow className="hover:bg-transparent">
      <TableCell className="py-4 pl-6 md:pl-6">
        <div className="flex items-center gap-3">
          {/* The dot on the logo, as the app's menu has it. */}
          <span className="relative shrink-0">
            <ClientIcon client={agent.client} size={40} />
            <span
              aria-hidden
              data-state={
                need
                  ? "needs"
                  : online === null
                    ? "unknown"
                    : online
                      ? "online"
                      : "offline"
              }
              className={cn(
                "absolute -right-0.5 -bottom-0.5 size-3 rounded-full ring-2 ring-card",
                need
                  ? "bg-amber-500"
                  : online === null
                    ? // Not known yet: no dot, rather than a wrong one.
                      "invisible"
                    : online
                      ? "bg-emerald-500"
                      : "bg-muted-foreground/50",
              )}
            />
          </span>
          <div className="min-w-0">
            <p className="truncate font-semibold">{agent.client.label}</p>
            {showComputers && agent.deviceNames.length > 0 && (
              <p className="truncate text-sm text-muted-foreground">
                {agent.deviceNames.join(", ")}
              </p>
            )}
          </div>
        </div>
      </TableCell>
      <TableCell>
        {need ? (
          <Tooltip>
            <TooltipTrigger asChild>
              <UnstyledButton className="cursor-default rounded-sm text-sm text-amber-700 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none dark:text-amber-400">
                {need.text}
              </UnstyledButton>
            </TooltipTrigger>
            <TooltipContent className="max-w-xs">{need.detail}</TooltipContent>
          </Tooltip>
        ) : (
          <span className="text-sm">Connected</span>
        )}
      </TableCell>
      {guardrails && (
        <TableCell>
          <NativeGuardrails agent={agent} />
        </TableCell>
      )}
      {lastActive && (
        <TableCell className="text-sm text-muted-foreground">
          <LastActive at={agent.lastSeenAt} loading={lastSeenLoading} />
        </TableCell>
      )}
    </TableRow>
  );
}

/**
 * Whether a computer the agent is on is online, as the devices table shows
 * them. An agent on no listed computer (signed in to the gateway by hand)
 * counts as online. Null while the devices are not read, or could not be:
 * the row then shows no dot.
 */
export function isAgentOnline(
  agent: ConnectedAgent,
  devices: ConnectedDevice[] | undefined,
): boolean | null {
  if (!devices) return null;
  // ChatGPT's setup and Codex's gateway sign-in are one agent's.
  const id = oauthAgentIdOf(agent.clientId);
  const on = devices.filter((device) =>
    device.agents.some((listed) => oauthAgentIdOf(listed.clientId) === id),
  );
  return on.length === 0 || on.some((device) => device.online);
}

/**
 * What an agent still needs before it is connected as the app set it up: its
 * sign-in to the gateway, or a step of one of its parts. Null: nothing.
 */
export function needOf(
  agent: ConnectedAgent,
): { text: string; detail: string } | null {
  if (agent.signIn && agent.signIn.state !== "done")
    return {
      text: "Sign-in needed",
      detail:
        agent.signIn.howTo ??
        "Sign the agent in to the gateway from the app on your computer.",
    };
  const step = agent.parts?.find((part) => part.state === "needs_step");
  if (step)
    return {
      text: "Needs a step",
      detail:
        step.detail ?? `Open the app on your computer to finish ${step.label}.`,
    };
  return null;
}

/**
 * Whether guardrails know this agent's conversations by themselves. Whether
 * they are enforced is the organization's, and on its tile.
 */
function NativeGuardrails({ agent }: { agent: ConnectedAgent }) {
  const native = agent.clientId in NATIVE_SESSION_CLIENT_LABELS;
  return (
    <span
      className={cn(
        "inline-flex items-center gap-2 text-sm",
        !native && "text-muted-foreground",
      )}
    >
      <OpenAppaSolidIcon aria-hidden className="size-4 shrink-0" />
      <span>{native ? "Native support" : "Not recognized"}</span>
    </span>
  );
}
