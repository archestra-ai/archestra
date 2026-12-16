"use client";

// The user's own connected agents: which one they connected last, the
// Manage dialog to disconnect any of them, and how disconnecting works
// before anything is connected. An agent that the `archestra` program took
// off its computer and kept to connect again is listed too, as disconnected.

import {
  cursorDisconnectCommand,
  INSTALLER_CLIENT_FOOTPRINT,
  revokeSignsOut,
  startupGuardDisconnectCommand,
  startupGuardStem,
} from "@archestra/shared/connection-setup";
import { History, Trash2, Unplug } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { CopyButton } from "@/components/copy-button";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { useConnectManifest } from "@/lib/connect-program.query";
import {
  type ConnectedClient,
  useConnectedClients,
  useDisconnectConnectedClient,
  useDisconnectReference,
} from "@/lib/connected-client.query";
import { formatRelativeTimeFromNow } from "@/lib/utils/date-time";
import { cn } from "@/lib/utils/tailwind";
import { ClientIcon } from "./client-icon";
import {
  CONNECT_CLIENTS,
  type ConnectClient,
  usesGenericInstructions,
} from "./clients";
import type { ConnectPageData } from "./connect-page-data";
import { fmt, nameOf, plural, TextButton } from "./connect-page-parts";
import { ProgramLinkButton } from "./connect-program-setup";
import {
  connectsWithProgram,
  disconnectProgramCommand,
  offersProgramLinks,
  programLink,
} from "./connect-program.utils";
import { RunParts } from "./connect-run";
import { DetailsFold } from "./details-fold";
import { readsPrompts, setupModeFor } from "./manual-setup";
import { detectPlatform } from "./platform.utils";

/** No traffic for this long and the agent reads as idle in Manage. */
const IDLE_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;
/** How often, and how long, the connected card asks for the program's report. */
const NEW_REPORT_POLL_MS = 3000;
const NEW_REPORT_WAIT_MS = 10 * 60_000;

/** A connected agent the Connect page knows how to show. */
export interface ConnectedAgent extends ConnectedClient {
  client: ConnectClient;
}

/**
 * The user's connected agents, newest connect first, and the one marked as
 * last connected: the newest connect we have also seen traffic from. A setup
 * that never made a gateway or LLM proxy call may have failed or been
 * removed, so it is never the one marked, and neither is one that is
 * disconnected on its computer. A failed read shows nothing.
 */
export function useConnectedAgents(): {
  agents: ConnectedAgent[];
  lastConnected: ConnectedAgent | null;
} {
  const { data } = useConnectedClients();
  const agents = (data ?? []).map((record) => ({
    ...record,
    client: connectClientOf(record),
  }));
  return {
    agents,
    lastConnected:
      agents.find((a) => !a.disconnectedAt && a.lastSeenAt !== null) ?? null,
  };
}

/**
 * The Connect page app a connected agent is. One no app lists, known only
 * from its gateway sign-in, shows under the name it registered, with the
 * generic client's instructions and an initial for its logo.
 */
function connectClientOf(record: ConnectedClient): ConnectClient {
  const listed = CONNECT_CLIENTS.find((c) => c.id === record.clientId);
  if (listed) return listed;
  // Pi's native OAuth registration uses the name "pi". Recognize its mark
  // for display only: retain the opaque connection id and generic actions.
  const piDisplay =
    record.clientId.startsWith("oauth:") &&
    record.name.trim().toLowerCase() === "pi"
      ? CONNECT_CLIENTS.find((c) => c.id === "pi")
      : undefined;
  return {
    ...GENERIC_CLIENT,
    id: record.clientId,
    label: piDisplay?.label ?? record.name,
    svg: piDisplay?.svg,
    svgViewBox: piDisplay?.svgViewBox,
    iconColor: piDisplay?.iconColor,
    tileBg: piDisplay?.tileBg,
    sub: "Signed in to the gateway",
    iconOverride: {
      ...GENERIC_CLIENT.iconOverride,
      glyph: record.name.trim().charAt(0).toUpperCase() || "?",
    },
  };
}

const GENERIC_CLIENT = (() => {
  const generic = CONNECT_CLIENTS.find((c) => c.id === "generic");
  if (!generic?.iconOverride) throw new Error("Generic client is missing");
  return { ...generic, iconOverride: generic.iconOverride };
})();

/** The small mark on the last connected agent, with when it was. */
export function LastConnectedMark({
  agent,
  className,
}: {
  agent: ConnectedAgent;
  className?: string;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span
          role="img"
          aria-label="Last connected"
          className={cn(
            "grid size-5 place-items-center rounded-full border bg-background text-muted-foreground",
            className,
          )}
        >
          <History className="size-3" />
        </span>
      </TooltipTrigger>
      <TooltipContent>
        {`Last connected ${formatRelativeTimeFromNow(agent.lastConnectedAt)}`}
        {agent.lastSeenAt
          ? ` · active ${formatRelativeTimeFromNow(agent.lastSeenAt)}`
          : ""}
      </TooltipContent>
    </Tooltip>
  );
}

/**
 * "Manage" next to the picker: the connected agents, one disconnect each.
 * One that is disconnected on its computer says so, and its button forgets
 * it: the setup is revoked at once, as nothing of it is left to clean up.
 */
export function ManageAgents({
  data,
  agents,
  onHowItWorks,
}: {
  data: ConnectPageData;
  agents: ConnectedAgent[];
  /** Opens How to disconnect, for an agent not connected yet. */
  onHowItWorks?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [disconnecting, setDisconnecting] = useState<ConnectedAgent | null>(
    null,
  );
  const forget = useDisconnectConnectedClient({ quiet: true });
  // Revoking drops the agent from the list, which closes its dialog.
  const current = disconnecting
    ? (agents.find((a) => a.clientId === disconnecting.clientId) ?? null)
    : null;
  if (agents.length === 0) return null;
  return (
    <>
      <TextButton onClick={() => setOpen(true)}>Manage</TextButton>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-w-lg">
          <DialogHeader className="px-4">
            <DialogTitle>Manage connected agents</DialogTitle>
            <DialogDescription className="sr-only">
              Your connected agents, with a way to disconnect each.
            </DialogDescription>
          </DialogHeader>
          <DialogBody>
            <p className="mb-3 text-sm text-muted-foreground">
              Agents you connected from this page or signed in to the gateway.
              Disconnecting one leaves the others as they are.
            </p>
            <ul className="max-h-[60vh] divide-y overflow-y-auto rounded-lg border">
              {agents.map((agent) => (
                <li
                  key={agent.clientId}
                  className="flex items-center gap-3 py-2 pr-2 pl-3"
                >
                  <ClientIcon client={agent.client} size={26} />
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm font-medium">
                      {agent.client.label}
                    </div>
                    {agent.disconnectedAt ? (
                      <div className="text-xs text-muted-foreground">
                        {disconnectedLine(agent.deviceNames)}
                      </div>
                    ) : (
                      <>
                        <div
                          className="truncate text-xs text-muted-foreground"
                          title={agent.deviceNames.join(", ") || undefined}
                        >
                          {`Connected ${formatRelativeTimeFromNow(agent.lastConnectedAt)}`}
                          {agent.deviceNames.length > 0
                            ? ` on ${agent.deviceNames.join(", ")}`
                            : ""}
                        </div>
                        <ActivityLine agent={agent} />
                        <ReportedSetup
                          report={agent}
                          app={nameOf(agent.client)}
                          className="mt-1.5"
                        />
                      </>
                    )}
                  </div>
                  {agent.disconnectedAt ? (
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={forget.isPending}
                      onClick={() => forget.mutate(agent.clientId)}
                    >
                      <Trash2 />
                      <span>Forget</span>
                    </Button>
                  ) : (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => {
                        setOpen(false);
                        setDisconnecting(agent);
                      }}
                    >
                      <Unplug />
                      <span>Disconnect</span>
                    </Button>
                  )}
                </li>
              ))}
            </ul>
            {onHowItWorks && (
              <p className="mt-3 text-xs text-muted-foreground">
                Disconnecting an agent you haven't connected yet?{" "}
                <TextButton
                  onClick={() => {
                    setOpen(false);
                    onHowItWorks();
                  }}
                >
                  How it works
                </TextButton>
              </p>
            )}
          </DialogBody>
        </DialogContent>
      </Dialog>
      <DisconnectDialog
        data={data}
        agent={current}
        onOpenChange={(v) => !v && setDisconnecting(null)}
      />
    </>
  );
}

/** The line of an agent that is disconnected on the computers it was on. */
function disconnectedLine(computers: string[]): string {
  const where = computers.length > 0 ? ` on ${computers.join(", ")}` : "";
  return `Disconnected${where}. It can connect again without approval.`;
}

/**
 * What the `archestra` program reported of an agent's newest setup: each
 * part with its state, and the sign-in to the MCP gateway: done, or what to
 * do while it is not. Nothing for a setup it reported nothing about.
 */
function ReportedSetup({
  report,
  app,
  className,
}: {
  report: Pick<ConnectedClient, "parts" | "signIn">;
  app: string;
  className?: string;
}) {
  const parts = report.parts ?? [];
  const signInNeeded =
    report.signIn && report.signIn.state !== "done"
      ? (report.signIn.howTo ?? `Sign in to it in ${app}.`)
      : null;
  const signedIn = report.signIn?.state === "done";
  if (parts.length === 0 && !signInNeeded && !signedIn) return null;
  return (
    <RunParts
      parts={parts}
      signInNeeded={signInNeeded}
      signedIn={signedIn}
      className={className}
    />
  );
}

/**
 * On the connected card of a connect the program makes from its command: what
 * it reports of the new setup, once it does. A report from before the card
 * opened is of an earlier setup, so it is not shown. The page reads the list
 * again every few seconds until the report comes, and while the sign-in it
 * reports is still under way, for ten minutes at most.
 */
export function NewSetupReport({
  clientId,
  app,
  className,
}: {
  clientId: string;
  app: string;
  className?: string;
}) {
  const [openedAt] = useState(() => Date.now());
  // When the program last reported, as the card first read it.
  const [before, setBefore] = useState<string | null | undefined>(undefined);
  const reportOf = (data: ConnectedClient[] | undefined) =>
    data?.find((c) => c.clientId === clientId);
  const isNew = (report: ConnectedClient | undefined) =>
    before !== undefined &&
    !!report?.reportedAt &&
    report.reportedAt !== before;
  const { data } = useConnectedClients({
    refetchInterval: (latest) => {
      const fresh = reportOf(latest);
      const settled = isNew(fresh) && fresh?.signIn?.state !== "needed";
      return settled || Date.now() - openedAt > NEW_REPORT_WAIT_MS
        ? false
        : NEW_REPORT_POLL_MS;
    },
  });
  const report = reportOf(data);
  const loaded = data !== undefined;
  const reportedAt = report?.reportedAt ?? null;
  useEffect(() => {
    if (loaded && before === undefined) setBefore(reportedAt);
  }, [loaded, before, reportedAt]);
  return report && isNew(report) ? (
    <ReportedSetup report={report} app={app} className={className} />
  ) : null;
}

/**
 * When we last saw the agent's traffic. No traffic is said as such: the
 * setup may have failed or been removed on the machine, and only the user
 * can tell.
 */
function ActivityLine({ agent }: { agent: ConnectedAgent }) {
  const idle =
    !agent.lastSeenAt ||
    Date.now() - new Date(agent.lastSeenAt).getTime() > IDLE_DAYS * DAY_MS;
  return (
    <div
      className={cn(
        "flex items-center gap-1.5 text-xs",
        idle ? "text-amber-600 dark:text-amber-500" : "text-muted-foreground",
      )}
    >
      <span
        aria-hidden
        className={cn(
          "size-1.5 shrink-0 rounded-full",
          idle ? "bg-amber-500" : "bg-emerald-500",
        )}
      />
      <span className="truncate">
        {agent.lastSeenAt
          ? idle
            ? `No activity in ${IDLE_DAYS} days, last ${formatRelativeTimeFromNow(agent.lastSeenAt)}`
            : `Active ${formatRelativeTimeFromNow(agent.lastSeenAt)}`
          : "No activity in the last 30 days"}
      </span>
    </div>
  );
}

// === Disconnect: clean up the machine, then revoke access ===

function DisconnectDialog({
  data,
  agent,
  onOpenChange,
}: {
  data: ConnectPageData;
  agent: ConnectedAgent | null;
  onOpenChange: (v: boolean) => void;
}) {
  const disconnect = useDisconnectConnectedClient();
  const client = agent?.client;
  return (
    <Dialog open={!!agent} onOpenChange={onOpenChange}>
      {agent && client && (
        <DialogContent className="max-w-lg">
          <DialogHeader className="px-4">
            <DialogTitle className="flex items-center gap-2.5">
              <span aria-hidden>
                <ClientIcon client={client} size={22} />
              </span>
              Disconnect {client.label}
            </DialogTitle>
            <DialogDescription>Two steps, in this order.</DialogDescription>
          </DialogHeader>
          <DisconnectSteps
            data={data}
            client={client}
            revoke={
              <div className="space-y-3">
                <p className="text-muted-foreground">
                  Once the cleanup is done, revoke access.{" "}
                  <RevokeEffect client={client} />
                </p>
                {agent.deviceNames.length > 1 && (
                  <p className="text-muted-foreground">
                    Connected on {agent.deviceNames.join(", ")}. Revoking cuts
                    all of them; run the cleanup prompt on each.
                  </p>
                )}
                <Button
                  variant="destructive"
                  size="sm"
                  disabled={disconnect.isPending}
                  onClick={() => disconnect.mutate(agent.clientId)}
                >
                  <Unplug />
                  <span>Revoke access</span>
                </Button>
              </div>
            }
          />
          <DialogFooter>
            <Button variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
          </DialogFooter>
        </DialogContent>
      )}
    </Dialog>
  );
}

// === Before connecting: how a connection comes off again ===

/**
 * Beside the picker: that a connection comes off again, then one link. With
 * nothing connected it opens How to disconnect; once something is, Manage
 * opens the connected agents, which link to How to disconnect themselves.
 */
export function DisconnectLine({
  data,
  picked,
  agents,
}: {
  data: ConnectPageData;
  /** The agent picked on the page; How to disconnect opens on it. */
  picked: ConnectClient;
  agents: ConnectedAgent[];
}) {
  const [howTo, setHowTo] = useState(false);
  // One that is disconnected on its computer is listed in Manage, not counted.
  const connected = agents.filter((agent) => !agent.disconnectedAt).length;
  return (
    <span className="text-xs text-muted-foreground">
      You can disconnect at any time ·{" "}
      {agents.length === 0 ? (
        <TextButton onClick={() => setHowTo(true)}>How it works</TextButton>
      ) : (
        <>
          {connected > 0 && <span>{fmt(connected)} connected · </span>}
          <ManageAgents
            data={data}
            agents={agents}
            onHowItWorks={() => setHowTo(true)}
          />
        </>
      )}
      <HowToDisconnect
        data={data}
        picked={picked}
        open={howTo}
        onOpenChange={setHowTo}
      />
    </span>
  );
}

/**
 * How disconnecting works, for the agent picked on the page. The dialog opens
 * over that pick, so it shows only its steps.
 */
function HowToDisconnect({
  data,
  picked: client,
  open,
  onOpenChange,
}: {
  data: ConnectPageData;
  picked: ConnectClient;
  open: boolean;
  onOpenChange: (v: boolean) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl">
        <DialogHeader className="px-4">
          <DialogTitle className="flex items-center gap-2.5">
            <span aria-hidden>
              <ClientIcon client={client} size={22} />
            </span>
            Disconnect {nameOf(client)}
          </DialogTitle>
          <DialogDescription className="sr-only">
            How to remove {nameOf(client)}'s connection to {data.appName}.
          </DialogDescription>
        </DialogHeader>
        <DisconnectSteps
          // The details fold resets per agent.
          key={client.id}
          data={data}
          client={client}
          revoke={
            <p className="text-muted-foreground">
              Once it's connected, open Manage on this page, press Disconnect,
              then Revoke access.
            </p>
          }
        />
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** What Revoke access does. */
function RevokeEffect({ client }: { client: ConnectClient }) {
  // Agents signed in to the gateway lose their sign-in; a setup-only agent
  // keeps any it has until it expires.
  return revokeSignsOut(client.id) ? (
    <span>
      Revoke access removes {nameOf(client)} from this list, signs it out of the
      gateway, and revokes the skill links it created. The cleanup prompt
      removes access on the machine.
    </span>
  ) : (
    <span>
      Revoke access removes {nameOf(client)} from this list and revokes the
      skill links it created. Its gateway sign-in lasts until it expires; the
      cleanup prompt removes access on the machine.
    </span>
  );
}

interface DisconnectStepsProps {
  data: ConnectPageData;
  client: ConnectClient;
  /** Step 2's body: how, or the button, to revoke access. */
  revoke: ReactNode | null;
}

function DisconnectSteps(props: DisconnectStepsProps) {
  return <LocalDisconnectSteps {...props} />;
}

/** What the setup added to this agent, and the prompt that removes it. */
function LocalDisconnectSteps({ data, client, revoke }: DisconnectStepsProps) {
  const manualOnly = !readsPrompts(client);
  const skills = data.footprintFor(client).skillsInstalled;
  const guard = startupGuardStem(client.id);
  // The steps are on screen only while their dialog is open, so a reference
  // is issued when a person is about to use the prompt.
  const { data: reference } = useDisconnectReference();
  const [origin, setOrigin] = useState("");
  const [windows, setWindows] = useState(false);
  useEffect(() => {
    setOrigin(window.location.origin);
    setWindows(detectPlatform() === "windows");
  }, []);
  const local = [
    ...(skills > 0 ? [`${fmt(skills)} ${plural(skills, "skill")}`] : []),
    ...((INSTALLER_CLIENT_FOOTPRINT as Record<string, string[]>)[client.id] ??
      (client.id === "n8n"
        ? ["The MCP Client Tool node you added in n8n"]
        : [`The ${data.appName} MCP entry in your agent's config`])),
  ];
  const shell = windows ? "Windows PowerShell" : "macOS or Linux";
  // Where the Connect page sets this app up with the `archestra` program (its
  // terminal command, decided the same way), the program takes the setup out
  // again. The page read the manifest before it showed anything, so this
  // reads its cache. The dialog cannot tell a computer that today's installer
  // set up (the connected list does not say how each setup was made); the
  // cleanup prompt's instructions can.
  const { data: manifest } = useConnectManifest({
    platform: detectPlatform(),
  });
  const program =
    setupModeFor(client) === "script" &&
    connectsWithProgram({
      manifest: manifest ?? null,
      clientId: client.id,
      origin: window.location.origin,
    });
  // Where the program's links work, a button starts its disconnect: the
  // program asks in its terminal window before it changes anything.
  const linksHere =
    program &&
    offersProgramLinks({
      manifest: manifest ?? null,
      platform: detectPlatform(),
    });
  const programTerminal = program ? (
    <div className="space-y-2">
      {linksHere ? (
        <>
          <p className="text-muted-foreground">
            {`If ${nameOf(client)} won't run it, disconnect it yourself:`}
          </p>
          <ProgramLinkButton
            link={programLink({ action: "disconnect", clientId: client.id })}
            icon={<Unplug />}
            label="Disconnect on this computer"
            note={`Your browser asks to open ${data.appName}. A terminal window asks you to confirm.`}
            nothingOpened="Nothing opened? Run the command below."
            variant="outline"
          />
          <p className="pt-2 text-muted-foreground">
            Or run this in a terminal:
          </p>
        </>
      ) : (
        <p className="text-muted-foreground">
          {`If ${nameOf(client)} won't run it, run this in a terminal yourself:`}
        </p>
      )}
      <CopyPrompt text={disconnectProgramCommand(client.id)} />
      <p className="text-muted-foreground">
        {`The command removes the setup from this computer only. It needs the ${data.appName} CLI, which archestra connect installs.`}
      </p>
    </div>
  ) : null;
  const installerTerminal =
    guard || client.id === "pi" || client.id === "cursor" ? (
      <div className="space-y-2">
        <p className="text-muted-foreground">
          {client.id === "chatgpt"
            ? `Run this in a terminal on the computer where you ran setup (${shell}):`
            : `If ${nameOf(client)} won't run it, run this in a terminal yourself (${shell}):`}
        </p>
        <CopyPrompt
          text={
            client.id === "pi"
              ? "arcpi --disconnect"
              : client.id === "cursor"
                ? cursorDisconnectCommand(windows ? "windows" : "bash", {
                    wait: true,
                  })
                : (startupGuardDisconnectCommand(
                    client.id,
                    windows ? "windows" : "bash",
                  ) ?? "")
          }
        />
      </div>
    ) : null;
  const terminal = programTerminal ?? installerTerminal;
  const cleanup = (
    <div className="space-y-3">
      {client.id === "chatgpt" && terminal}
      <div className="space-y-2">
        <p className="text-muted-foreground">
          {manualOnly
            ? `In ${nameOf(client)}, delete the MCP Client Tool node you added.`
            : `${client.id === "chatgpt" ? "Or paste" : "Paste"} this into ${nameOf(client)} to remove it:`}
        </p>
        {!manualOnly && (
          <CopyPrompt
            text={disconnectPrompt({
              data,
              client,
              origin,
              reference: reference ?? null,
            })}
          />
        )}
      </div>
      {!manualOnly && client.id !== "chatgpt" && terminal}
      {client.id === "chatgpt" && (
        <p className="text-muted-foreground">
          Restart ChatGPT after cleanup. ChatGPT desktop and Codex share local
          settings; this also removes their shared gateway sign-in and model
          routing. Other MCP connections are left in place. If you uploaded the
          web plugin separately, remove it from ChatGPT Plugins and any dots
          that use it.
        </p>
      )}
    </div>
  );
  const steps = [
    { title: "Clean up this computer", body: cleanup },
    ...(revoke ? [{ title: "Revoke access", body: revoke }] : []),
  ];
  // First what disconnecting does, then how.
  // The list of what's removed stays folded until asked for.
  const preamble = (
    <div className="mb-5 space-y-2.5">
      <p className="text-muted-foreground">
        Disconnecting removes what the setup added to {nameOf(client)} on this
        computer
        {revoke ? `, then revokes its access to ${data.appName}` : ""}.
      </p>
      <DetailsFold>
        <ul className="list-disc space-y-0.5 pl-4">
          {local.map((l) => (
            <li key={l}>{l}</li>
          ))}
        </ul>
      </DetailsFold>
    </div>
  );
  // One step needs no numbers.
  if (steps.length === 1)
    return (
      <DialogBody className="text-sm">
        {preamble}
        <h3 className="font-medium">{steps[0].title}</h3>
        <div className="mt-2 min-w-0">{steps[0].body}</div>
      </DialogBody>
    );
  return (
    <DialogBody className="text-sm">
      {preamble}
      <ol className="flex flex-col">
        {steps.map((step, i) => (
          <li
            key={step.title}
            className="relative grid grid-cols-[1.75rem_minmax(0,1fr)] gap-x-3 pb-6 last:pb-0"
          >
            {i < steps.length - 1 && (
              <span
                aria-hidden
                className="absolute top-8 bottom-1 left-[0.875rem] w-px bg-border"
              />
            )}
            <span className="grid size-7 place-items-center rounded-full border bg-background text-xs tabular-nums text-muted-foreground">
              {i + 1}
            </span>
            <div className="min-w-0">
              <h3 className="pt-1 font-medium">{step.title}</h3>
              <div className="mt-2 min-w-0">{step.body}</div>
            </div>
          </li>
        ))}
      </ol>
    </DialogBody>
  );
}

/**
 * The cleanup prompt: disconnect.md removes what connect.md set up. Apps with
 * an installer get their own steps, other agents the generic ones; both point
 * at the base the setup wrote when it isn't this page's own. The reference
 * rides in the link, so it is in the conversation from its first message:
 * Guardrails leave the conversation that presents it unchecked.
 */
function disconnectPrompt({
  data,
  client,
  origin,
  reference,
}: {
  data: ConnectPageData;
  client: ConnectClient;
  origin: string;
  reference: string | null;
}) {
  // Generic client: the prompt for whichever agent reads it.
  const any = client.id === "generic";
  const params = new URLSearchParams(
    any
      ? {}
      : { client: usesGenericInstructions(client) ? "generic" : client.id },
  );
  if (data.baseUrl !== `${origin}/v1`) params.set("base", data.baseUrl);
  if (reference) params.set("ref", reference);
  const query = params.size ? `?${decodeURIComponent(params.toString())}` : "";
  return `Read ${origin}/disconnect.md${query} and disconnect ${any ? "this agent" : client.label} from ${data.appName}.`;
}

/** The text gets the width; the copy is one icon. */
function CopyPrompt({ text }: { text: string }) {
  return (
    <div className="relative rounded-lg border bg-muted/40 py-2.5 pr-11 pl-3">
      <code className="block font-mono text-xs leading-relaxed break-words whitespace-pre-wrap">
        {text}
      </code>
      <CopyButton text={text} className="absolute top-1.5 right-1.5" />
    </div>
  );
}
