"use client";
import type { ReactNode } from "react";
import { ChatBackPill } from "@/components/chat/chat-back-pill";
import { ChatSwitcher } from "@/components/chat/chat-switcher";
import Link from "@/components/link";
import { nextPages } from "@/lib/next-pages";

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
    <header className="flex shrink-0 items-center gap-3 border-b px-3 py-2 sm:px-4">
      {!nextPages.isOldDesign && <ChatBackPill />}
      <Link
        href={agentHref}
        aria-label={`View Agent ${agentName}`}
        className="flex size-8 shrink-0 items-center justify-center rounded-md border bg-muted/40 focus-visible:outline-2 focus-visible:outline-ring"
      >
        {agentImage}
      </Link>
      {/* The title has its line to itself. The status reads as the first
          words of the line under it, plain coloured text rather than a
          badge, followed by the agent. When the run started lives in the
          actions menu. */}
      <div className="min-w-0 flex-1">
        {nextPages.isOldDesign ? (
          <h1
            className="min-w-0 truncate text-sm font-medium leading-5"
            title={title}
          >
            {title}
          </h1>
        ) : (
          <div className="-ml-2.5 flex">
            <ChatSwitcher title={title} />
          </div>
        )}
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
