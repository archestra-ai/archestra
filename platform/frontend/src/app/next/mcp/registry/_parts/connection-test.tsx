"use client";

import { isPlaywrightCatalogItem } from "@archestra/shared";
import { useQueryClient } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { useTestConnectionTarget } from "@/app/mcp/registry/_parts/catalog-setup-wizard";
import type { CatalogItem } from "@/app/mcp/registry/_parts/mcp-server-card";
import { TestConnectionLogs } from "@/app/mcp/registry/_parts/test-connection-logs";
import { Button } from "@/components/kit/button";
import { Notice } from "@/components/kit/notice";
import { useHasPermissions } from "@/lib/auth/auth.query";
import {
  useMcpDeploymentStatuses,
  useReloadMcpServerTools,
} from "@/lib/mcp/mcp-server.query";
import { batteryMatchesQueryKey } from "@/lib/openappa-batteries.query";

/**
 * Asks the live server for its tools over an existing connection, with the
 * saved settings, and says whether it answered.
 */
export function useConnectionTest(item: CatalogItem): {
  button: ReactNode;
  result: ReactNode;
} {
  const queryClient = useQueryClient();
  const { target } = useTestConnectionTarget(item);
  const { statuses } = useMcpDeploymentStatuses();
  const test = useReloadMcpServerTools({ quiet: true });
  const { data: allowed } = useHasPermissions({
    mcpServerInstallation: ["create"],
  });
  // Until someone installs it there is nothing to test: the page offers
  // Install. The built-in browsers run per environment, with no connection.
  if (!allowed || !target || isPlaywrightCatalogItem(item.id)) {
    return { button: null, result: null };
  }

  const isLocal = item.serverType === "local";
  const button = (
    <Button
      type="button"
      size="sm"
      disabled={test.isPending}
      onClick={() =>
        test.mutate(
          { id: target.id, name: item.name, catalogId: item.id },
          {
            // Reading the tools attaches the batteries they stand for.
            onSuccess: () =>
              queryClient.invalidateQueries({
                queryKey: batteryMatchesQueryKey(item.id),
              }),
          },
        )
      }
    >
      {test.isPending ? "Testing…" : "Test connection"}
    </Button>
  );

  if (test.isSuccess) {
    const { created, updated, unchanged } = test.data ?? {
      created: 0,
      updated: 0,
      unchanged: 0,
    };
    const count = created + updated + unchanged;
    return {
      button,
      result: (
        <Notice tone="success" title="Connected">
          {count === 1 ? "1 tool found" : `${count} tools found`}
        </Notice>
      ),
    };
  }
  if (test.isError) {
    return {
      button,
      result: (
        <>
          <Notice tone="error" title="Connection failed">
            <span className="wrap-anywhere">{test.error.message}</span>
          </Notice>
          {isLocal && (
            <TestConnectionLogs
              serverId={target.id}
              serverName={target.name}
              status={statuses[target.id]}
            />
          )}
        </>
      ),
    };
  }
  return { button, result: null };
}
