"use client";

import { useConnectionBaseUrl } from "@/components/virtual-key-connection-base-url";

/**
 * A gateway's MCP endpoint: the organization's connection base URL, then
 * `/mcp/<slug>`. The same URL the "How to connect" guide shows.
 */
export function useGatewayEndpoint(slug: string): string {
  return `${useConnectionBaseUrl()}/mcp/${slug}`;
}
