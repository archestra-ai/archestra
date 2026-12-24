"use client";
import Link from "next/link";
import type { ReactNode } from "react";

type AgentRunHeaderProps = {
  title: string;
  status: ReactNode;
  agentName: string;
  agentHref: string;
  agentImage: ReactNode;
  actions: ReactNode;
};

export function AgentRunHeader({
  title,
  status,
  agentName,
  agentHref,
  agentImage,
  actions,
}: AgentRunHeaderProps) {
  return (
    <header className="flex shrink-0 items-center gap-2 border-b px-3 py-2 sm:gap-3 sm:px-4">
      <Link
        href={agentHref}
        aria-label={`View Agent ${agentName}`}
        className="flex size-6 shrink-0 items-center justify-center rounded-md border bg-muted/40 sm:size-8 focus-visible:outline-2 focus-visible:outline-ring"
      >
        {agentImage}
      </Link>
      {/* The title has its line to itself. The status reads as the first
          words of the line under it, plain coloured text rather than a
          badge, followed by the agent. When the run started lives in the
          actions menu. */}
      <div className="min-w-0 flex-1">
        <h1
          className="min-w-0 truncate text-sm font-medium leading-5"
          title={title}
        >
          {title}
        </h1>
        <p className="flex min-w-0 items-center gap-1.5 text-xs leading-4 text-muted-foreground">
          <span className="inline-flex shrink-0 [&_span]:text-xs">
            {status}
          </span>
          <span aria-hidden>·</span>
          <Link
            href={agentHref}
            className="min-w-0 truncate rounded hover:text-foreground hover:underline focus-visible:outline-2 focus-visible:outline-ring"
          >
            {agentName}
          </Link>
        </p>
      </div>
      <div className="flex shrink-0 items-center justify-end">{actions}</div>
    </header>
  );
}
