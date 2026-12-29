"use client";

import { ErrorBoundary } from "@/app/_parts/error-boundary";
import { useMcpInstallationStatusCacheSync } from "@/lib/mcp/mcp-server.query";

/** As on /skills: MCP install status stays fresh for the MCP-served skills. */
export default function NextSkillsLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  useMcpInstallationStatusCacheSync();
  return <ErrorBoundary>{children}</ErrorBoundary>;
}
