"use client";

// The reader's agents, each with what it has from the organization. Before
// anything is connected the table shows where they will be: a few of the
// agents the app connects, as an example, under one line that says so.

import { Check, CircleAlert } from "lucide-react";
import type { ReactNode } from "react";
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
import { cn } from "@/lib/utils/tailwind";
import { ClientIcon } from "../client-icon";
import { CONNECT_CLIENTS, type ConnectClient } from "../clients";
import { SectionTitle } from "./ready-tiles";
import type {
  ConnectedAgent,
  ConnectOverview,
  GuardrailsMode,
} from "./use-connect-overview";

/** How many agents the example shows. */
const EXAMPLE_ROWS = 3;

export function AgentsTable({ overview }: { overview: ConnectOverview }) {
  const { agents, appSignedIn } = overview;
  const connected = agents.length > 0;
  return (
    <section aria-labelledby="connect-agents-title">
      <SectionTitle id="connect-agents-title">
        {connected || appSignedIn ? "Your agents" : "After you connect"}
      </SectionTitle>
      <div className="relative mt-3 overflow-hidden rounded-2xl border bg-card shadow-xs">
        {connected ? (
          <AgentRows agents={agents} guardrails={overview.guardrails} />
        ) : appSignedIn ? (
          <p className="px-6 py-10 text-center text-sm text-muted-foreground">
            No agents yet. The app connects each agent it finds on your
            computer, and any you install later.
          </p>
        ) : (
          <ExampleRows apps={overview.apps} />
        )}
      </div>
    </section>
  );
}

const COLUMNS = ["MCPs", "Skills", "Guardrails", "AI Gateway"] as const;

function Head() {
  return (
    <TableHeader>
      <TableRow className="hover:bg-transparent">
        <TableHead className="h-12 w-2/5 pl-6 text-muted-foreground md:pl-6">
          Agent
        </TableHead>
        {COLUMNS.map((column) => (
          <TableHead key={column} className="h-12 text-muted-foreground">
            {column}
          </TableHead>
        ))}
      </TableRow>
    </TableHeader>
  );
}

function AgentCell({
  client,
  where,
}: {
  client: ConnectClient;
  where: ReactNode;
}) {
  return (
    <TableCell className="py-4 pl-6 md:pl-6">
      <div className="flex items-center gap-3">
        <ClientIcon client={client} size={40} />
        <div className="min-w-0">
          <p className="truncate font-semibold">{client.label}</p>
          <p className="truncate text-sm text-muted-foreground">{where}</p>
        </div>
      </div>
    </TableCell>
  );
}

// === Connected ===

function AgentRows({
  agents,
  guardrails,
}: {
  agents: ConnectedAgent[];
  guardrails: GuardrailsMode | null;
}) {
  return (
    <Table>
      <Head />
      <TableBody>
        {agents.map((agent) => (
          <TableRow key={agent.clientId} className="hover:bg-transparent">
            <AgentCell client={agent.client} where={<Where agent={agent} />} />
            <TableCell>
              <PartState agent={agent} part="tools" />
            </TableCell>
            <TableCell>
              <PartState agent={agent} part="skills" />
            </TableCell>
            <TableCell>
              <GuardrailsState agent={agent} mode={guardrails} />
            </TableCell>
            <TableCell>
              <PartState agent={agent} part="proxy" />
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

/** The computers an agent is connected on. */
function Where({ agent }: { agent: ConnectedAgent }) {
  const names = agent.deviceNames;
  if (names.length === 0) return <span>Signed in to the gateway</span>;
  if (names.length === 1) return <span>{`On ${names[0]}`}</span>;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <UnstyledButton className="cursor-default rounded-sm focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none">
          {`On ${names.length} computers`}
        </UnstyledButton>
      </TooltipTrigger>
      <TooltipContent>{names.join(", ")}</TooltipContent>
    </Tooltip>
  );
}

type Part = NonNullable<ConnectedAgent["parts"]>[number];

/**
 * One part of an agent's setup, as the app last reported it. A setup the app
 * did not make reports no parts: the cell then says nothing either way.
 */
function PartState({
  agent,
  part,
}: {
  agent: ConnectedAgent;
  part: Part["part"];
}) {
  if (!agent.parts) return <Unknown />;
  const reported = agent.parts.find((entry) => entry.part === part);
  if (!reported) return <State tone="off">Off</State>;
  if (reported.state === "done") return <State tone="on">On</State>;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <UnstyledButton className="cursor-default rounded-sm focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none">
          <State tone="step">Needs a step</State>
        </UnstyledButton>
      </TooltipTrigger>
      <TooltipContent className="max-w-xs">
        {reported.detail ?? "Open the app on your computer to finish it."}
      </TooltipContent>
    </Tooltip>
  );
}

/**
 * Whether the organization's guardrails check this agent's tool calls. They
 * work through the LLM proxy; Cursor's come with its MCP gateway setup.
 */
function GuardrailsState({
  agent,
  mode,
}: {
  agent: ConnectedAgent;
  mode: GuardrailsMode | null;
}) {
  if (mode === null || !agent.parts) return <Unknown />;
  if (mode === "off") return <State tone="off">Off</State>;
  const done = (part: Part["part"]) =>
    agent.parts?.some((entry) => entry.part === part && entry.state === "done");
  const reached =
    done("proxy") || (agent.clientId === "cursor" && done("tools"));
  if (!reached) return <State tone="off">Not enforced</State>;
  return mode === "observe" ? (
    <State tone="on">Observe only</State>
  ) : (
    <State tone="on">Enforced</State>
  );
}

function State({
  tone,
  children,
}: {
  tone: "on" | "off" | "step";
  children: string;
}) {
  return (
    <span
      className={cn(
        "inline-flex h-5 items-center gap-1.5 align-middle text-sm",
        tone === "off" && "text-muted-foreground",
        tone === "step" && "text-amber-700 dark:text-amber-400",
      )}
    >
      {tone === "on" && (
        <Check
          aria-hidden
          className="size-4 text-emerald-600 dark:text-emerald-400"
        />
      )}
      {tone === "step" && <CircleAlert aria-hidden className="size-4" />}
      <span>{children}</span>
    </span>
  );
}

function Unknown() {
  return (
    <span className="inline-flex h-5 items-center align-middle text-sm text-muted-foreground">
      <span aria-hidden>—</span>
      <span className="sr-only">Not reported</span>
    </span>
  );
}

// === Example ===

/**
 * The table before anything is connected: an example, not data. It is hidden
 * from a screen reader, which gets the line over it.
 */
function ExampleRows({ apps }: { apps: ConnectClient[] }) {
  const examples = (apps.length > 0 ? apps : FALLBACK_APPS).slice(
    0,
    EXAMPLE_ROWS,
  );
  return (
    <>
      <div aria-hidden inert className="opacity-55 select-none">
        <Table>
          <Head />
          <TableBody>
            {examples.map((client) => (
              <TableRow key={client.id} className="hover:bg-transparent">
                <AgentCell client={client} where="On this computer" />
                <TableCell>
                  <ExampleChip>MCPs</ExampleChip>
                </TableCell>
                <TableCell>
                  <ExampleChip>Skills</ExampleChip>
                </TableCell>
                <TableCell className="text-sm text-muted-foreground">
                  Guardrails
                </TableCell>
                <TableCell className="text-sm text-muted-foreground">
                  AI Gateway
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
      <p className="absolute top-1/2 left-1/2 w-max max-w-[calc(100%-2rem)] -translate-x-1/2 rounded-full border bg-card px-5 py-2.5 text-center text-sm font-medium shadow-sm">
        Your agents and computers show up here
      </p>
    </>
  );
}

function ExampleChip({ children }: { children: string }) {
  return (
    <span className="rounded-md border border-dashed px-2.5 py-0.5 text-sm text-muted-foreground">
      {children}
    </span>
  );
}

const FALLBACK_APPS = ["claude-code", "cursor", "codex"].flatMap((id) =>
  CONNECT_CLIENTS.filter((client) => client.id === id),
);
