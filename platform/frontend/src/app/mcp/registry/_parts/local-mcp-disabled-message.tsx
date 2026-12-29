"use client";

import { DocsPage, getDocsUrl } from "@archestra/shared";
import { ExternalDocsLink } from "@/components/external-docs-link";
import { useLocalMcpDisabledReason } from "@/lib/mcp/use-orchestrator";

export function LocalMcpDisabledMessage() {
  return (
    <>
      {useLocalMcpDisabledReason()} Try restarting the backend.{" "}
      <ExternalDocsLink
        href={getDocsUrl(DocsPage.PlatformOrchestrator)}
        className="text-primary hover:underline"
        showIcon={false}
      >
        Learn more
      </ExternalDocsLink>
    </>
  );
}
