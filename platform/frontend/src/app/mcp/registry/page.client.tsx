"use client";

import { appLifecycle } from "@/lib/app-lifecycle";
import { startMcpRegistryEarlyRequests } from "@/lib/mcp/mcp-registry.query";
import { InternalMCPCatalog } from "./_parts/internal-mcp-catalog";
import { registryPageRequestFromUrl } from "./_parts/registry-list-query";

// A full page load evaluates this module while the app is still checking the
// session: start the page's requests now, so the page mounts into a warm
// cache instead of asking only after the shell renders. A client-side
// navigation needs none of this: the link that started it prefetched the
// first page.
if (window.location.pathname === "/mcp/registry" && !appLifecycle.hasRendered) {
  startMcpRegistryEarlyRequests({
    page: registryPageRequestFromUrl(
      new URLSearchParams(window.location.search),
    ),
  });
}

export default function McpRegistryClient() {
  return (
    <div>
      <InternalMCPCatalog />
    </div>
  );
}
