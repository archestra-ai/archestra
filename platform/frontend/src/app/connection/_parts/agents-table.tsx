"use client";

// The Connect page of a person whose app is signed in: their agents, each
// with what it has from the organization. The app connects them, so the
// table has nothing to set up: each cell says what the agent has, and leads
// to where that is managed.

import { ChevronRight } from "lucide-react";
import type { ReactNode } from "react";
import Link from "@/components/link";
import { OpenAppaSolidIcon } from "@/components/openappa-icon";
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
import { cn } from "@/lib/utils/tailwind";
import { ClientIcon } from "../client-icon";
import type {
  ConnectedAgent,
  ConnectOverview,
  GuardrailsMode,
} from "./use-connect-overview";

const COLUMNS = ["MCPs", "Skills", "Guardrails", "AI Gateway"] as const;

export function AgentsTable({ overview }: { overview: ConnectOverview }) {
  const { agents } = overview;
  // The computer the agents are on, where they are all on one.
  const computers = [...new Set(agents.flatMap((agent) => agent.deviceNames))];
  return (
    <section
      aria-label="Your agents"
      className="overflow-hidden rounded-2xl border bg-card shadow-xs"
    >
      <Table>
        <TableHeader>
          <TableRow className="hover:bg-transparent">
            <TableHead className="h-12 w-2/5 pl-6 md:pl-6">Agent</TableHead>
            {COLUMNS.map((column) => (
              <TableHead key={column} className="h-12">
                {column}
              </TableHead>
            ))}
          </TableRow>
        </TableHeader>
        <TableBody>
          <TableRow className="bg-muted/40 hover:bg-muted/40">
            <TableCell
              colSpan={COLUMNS.length + 1}
              className="py-3 pl-6 text-xs font-semibold tracking-wide text-muted-foreground uppercase md:pl-6"
            >
              {computers.length === 1
                ? `Your local agents (${computers[0]})`
                : "Your local agents"}
            </TableCell>
          </TableRow>
          {agents.length === 0 ? (
            <TableRow className="hover:bg-transparent">
              <TableCell
                colSpan={COLUMNS.length + 1}
                className="px-6 py-8 text-sm text-muted-foreground"
              >
                No agents yet. The app connects each agent it finds on your
                computer, and any you install later.
              </TableCell>
            </TableRow>
          ) : (
            agents.map((agent) => (
              <AgentRow
                key={agent.clientId}
                agent={agent}
                overview={overview}
              />
            ))
          )}
        </TableBody>
      </Table>
    </section>
  );
}

function AgentRow({
  agent,
  overview,
}: {
  agent: ConnectedAgent;
  overview: ConnectOverview;
}) {
  return (
    <TableRow className="hover:bg-transparent">
      <TableCell className="py-4 pl-6 md:pl-6">
        <div className="flex items-center gap-3">
          <ClientIcon client={agent.client} size={40} />
          <div className="min-w-0">
            <p className="flex items-center gap-2">
              <span className="truncate font-semibold">
                {agent.client.label}
              </span>
              <span className={cn(CHIP, CHIP_ON, "rounded-full")}>
                Connected
              </span>
            </p>
            <p className="truncate text-sm text-muted-foreground">
              {agent.deviceNames.length > 0
                ? agent.deviceNames.join(", ")
                : "Signed in to the gateway"}
            </p>
          </div>
        </div>
      </TableCell>
      <TableCell>
        <PartChip
          agent={agent}
          part="tools"
          href="/mcp/gateways"
          on={countOf(overview.mcpServers, "MCP", "MCPs")}
          off="No MCPs"
        />
      </TableCell>
      <TableCell>
        <PartChip
          agent={agent}
          part="skills"
          href="/skills"
          on={countOf(overview.skills, "skill", "skills")}
          off="No skills"
        />
      </TableCell>
      <TableCell>
        <Guardrails agent={agent} mode={overview.guardrails} />
      </TableCell>
      <TableCell>
        <Gateway agent={agent} />
      </TableCell>
    </TableRow>
  );
}

type Part = NonNullable<ConnectedAgent["parts"]>[number];

/** Whether the app reported a part of the agent's setup as done. */
function has(agent: ConnectedAgent, part: Part["part"]): boolean {
  return (
    agent.parts?.some(
      (entry) => entry.part === part && entry.state === "done",
    ) ?? false
  );
}

/** "10 MCPs", or the bare word when the count is not the reader's to see. */
function countOf(count: number | null, one: string, many: string): string {
  if (count === null) return many;
  return `${COUNT.format(count)} ${count === 1 ? one : many}`;
}

const COUNT = new Intl.NumberFormat("en-US");

/**
 * One part of an agent's setup, as the app last reported it: what the agent
 * has of it, as a link to where that is managed. A setup the app did not
 * make reports no parts: the cell then says nothing either way.
 */
function PartChip({
  agent,
  part,
  href,
  on,
  off,
}: {
  agent: ConnectedAgent;
  part: Part["part"];
  href: string;
  on: string;
  off: string;
}) {
  if (!agent.parts) return <Unknown />;
  const reported = agent.parts.find((entry) => entry.part === part);
  if (!reported)
    return (
      <ChipLink href={href} className="border-dashed text-muted-foreground">
        {off}
      </ChipLink>
    );
  if (reported.state === "done")
    return (
      <ChipLink href={href} className={CHIP_ON}>
        {on}
      </ChipLink>
    );
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <ChipLink
          href={href}
          className="border-amber-300 bg-amber-50 text-amber-800 dark:border-amber-500/40 dark:bg-amber-500/10 dark:text-amber-300"
        >
          Needs a step
        </ChipLink>
      </TooltipTrigger>
      <TooltipContent className="max-w-xs">
        {reported.detail ?? "Open the app on your computer to finish it."}
      </TooltipContent>
    </Tooltip>
  );
}

function ChipLink({
  href,
  className,
  children,
  ...props
}: {
  href: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <Link
      href={href}
      className={cn(CHIP, "hover:underline", className)}
      {...props}
    >
      <span>{children}</span>
      <ChevronRight aria-hidden className="size-3" />
    </Link>
  );
}

/**
 * Whether the organization's guardrails check this agent's tool calls. They
 * work through the LLM proxy; Cursor's come with its MCP gateway setup.
 */
function Guardrails({
  agent,
  mode,
}: {
  agent: ConnectedAgent;
  mode: GuardrailsMode | null;
}) {
  if (mode === null || !agent.parts) return <Unknown />;
  const reached =
    mode !== "off" &&
    (has(agent, "proxy") ||
      (agent.clientId === "cursor" && has(agent, "tools")));
  return (
    <Link
      href="/openappa"
      className={cn(
        "inline-flex items-center gap-2 text-sm hover:underline",
        reached
          ? "text-emerald-700 dark:text-emerald-400"
          : "text-muted-foreground",
      )}
    >
      <OpenAppaSolidIcon aria-hidden className="size-4 shrink-0" />
      <span>
        {!reached
          ? "Not enforced"
          : mode === "observe"
            ? "Observe only"
            : "Enforced"}
      </span>
      <ChevronRight aria-hidden className="size-3" />
    </Link>
  );
}

/** Whether the agent's model calls go through the LLM proxy. */
function Gateway({ agent }: { agent: ConnectedAgent }) {
  if (!agent.parts) return <Unknown />;
  const on = has(agent, "proxy");
  return (
    <span
      className={cn(
        CHIP,
        "rounded-full",
        on ? CHIP_ON : "border-transparent bg-muted text-muted-foreground",
      )}
    >
      {on ? "On" : "Off"}
    </span>
  );
}

function Unknown() {
  return (
    <span className="text-sm text-muted-foreground">
      <span aria-hidden>—</span>
      <span className="sr-only">Not reported</span>
    </span>
  );
}

const CHIP =
  "inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-xs font-medium whitespace-nowrap";
const CHIP_ON =
  "border-emerald-200 bg-emerald-50 text-emerald-800 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-300";
