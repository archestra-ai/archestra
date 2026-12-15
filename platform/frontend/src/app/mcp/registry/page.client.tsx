"use client";

import { appLifecycle } from "@/lib/app-lifecycle";
import { startMcpRegistryEarlyRequests } from "@/lib/mcp/mcp-registry.query";
import { GuardrailsDeletionsProgress } from "./_parts/guardrails-change-progress";
import { InternalMCPCatalog } from "./_parts/internal-mcp-catalog";
import { registryPageRequestFromUrl } from "./_parts/registry-list-query";

// A full page load evaluates this module while the app is still checking the
// session: start the page's requests now, so the page mounts into a warm
// cache instead of asking only after the shell renders. A client-side
// navigation needs none of this: the link that started it prefetched the
// first page.
// With the API mocked, the mock worker starts only once the app mounts: a
// request sent before that would reach the dev server instead of the mocks.
if (
  window.location.pathname === "/mcp/registry" &&
  !appLifecycle.hasRendered &&
  import.meta.env.VITE_API_MOCKING !== "enabled"
) {
  startMcpRegistryEarlyRequests({
    page: registryPageRequestFromUrl(
      new URLSearchParams(window.location.search),
    ),
  });
}

export default function McpRegistryClient() {
  return (
    <div className="space-y-4">
      <GuardrailsDeletionsProgress />
      <InternalMCPCatalog />
    </div>
  );
}
