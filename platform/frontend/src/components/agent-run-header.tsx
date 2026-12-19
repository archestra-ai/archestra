"use client";
import type { ReactNode } from "react";
import Link from "@/components/link";

type AgentRunHeaderProps = {
  title: string;
  status: ReactNode;
  agentName: string;
  agentHref: string;
  agentImage: ReactNode;
  started: string;
  startedTitle: string;
  actions: ReactNode;
};

export function AgentRunHeader({
  title,
  status,
  agentName,
  agentHref,
  agentImage,
  started,
  startedTitle,
  actions,
}: AgentRunHeaderProps) {
  return (
    <header className="flex shrink-0 items-center gap-3 border-b px-3 py-2 sm:px-4">
      <Link
        href={agentHref}
        aria-label={`View Agent ${agentName}`}
        className="flex size-8 shrink-0 items-center justify-center rounded-md border bg-muted/40 focus-visible:outline-2 focus-visible:outline-ring"
      >
        {agentImage}
      </Link>
      <div className="min-w-0 flex-1">
        {/* The status sits right after the title, where the eye already
            is, rather than floating halfway across the bar. */}
        <div className="flex min-w-0 items-center gap-2">
          <h1
            className="min-w-0 truncate text-sm font-medium leading-5"
            title={title}
          >
            {title}
          </h1>
          <span className="inline-flex shrink-0 text-xs [&_span]:text-xs">
            {status}
          </span>
        </div>
        <p className="flex min-w-0 items-center gap-1.5 text-xs leading-4 text-muted-foreground">
          <Link
            href={agentHref}
            className="min-w-0 truncate rounded hover:text-foreground hover:underline focus-visible:outline-2 focus-visible:outline-ring"
          >
            {agentName}
          </Link>
          <span aria-hidden>·</span>
          <time title={startedTitle} className="shrink-0">
            {started}
          </time>
        </p>
      </div>
      <div className="flex shrink-0 items-center justify-end">{actions}</div>
    </header>
  );
}
