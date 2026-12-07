"use client";

import type { McpDeploymentStatusEntry } from "@archestra/shared";
import type { ColumnDef } from "@tanstack/react-table";
import { Network } from "lucide-react";
import { useMemo } from "react";
import { SettingsSection } from "@/components/settings-section";
import { TableRowActions } from "@/components/table-row-actions";
import { DataTable } from "@/components/ui/data-table";
import { useHasPermissions } from "@/lib/auth/auth.query";
import {
  type EnvironmentWithAssignedCount,
  useEnvironmentPlaywrightBrowsers,
  useEnvironments,
} from "@/lib/environment.query";
import { useMcpDeploymentStatuses } from "@/lib/mcp/mcp-server.query";
import { useDefaultEnvironment } from "@/lib/organization.query";
import {
  DeploymentStatusDot,
  getDeploymentLabel,
  toDeploymentState,
} from "./deployment-status";
import {
  ENVIRONMENT_DEFAULT_VALUE,
  environmentEgressHref,
} from "./environment-edit-link";
import { NetworkPolicyCell } from "./environments-section";

/**
 * The Playwright page's list of browsers: one per environment, each with its
 * live status and the egress policy it runs under. Shown only to viewers who
 * can change an environment's policy, the same viewers the settings page takes.
 */
export function PlaywrightEnvironmentBrowsersSection() {
  const { data: canUpdateEnvironments } = useHasPermissions({
    environment: ["update"],
  });
  const { data: browsers, isPending } = useEnvironmentPlaywrightBrowsers(
    !!canUpdateEnvironments,
  );
  const { data: environmentList } = useEnvironments(!!canUpdateEnvironments);
  const defaultEnvironment = useDefaultEnvironment();
  const { statuses } = useMcpDeploymentStatuses();

  const rows = useMemo<BrowserRow[]>(() => {
    const environmentsById = new Map(
      (environmentList?.environments ?? []).map((environment) => [
        environment.id,
        environment,
      ]),
    );
    return (browsers ?? []).flatMap((browser): BrowserRow[] => {
      if (browser.environmentId === null) {
        return [
          {
            id: ENVIRONMENT_DEFAULT_VALUE,
            name: defaultEnvironment.name,
            serverId: browser.serverId,
            networkPolicy: defaultEnvironment.networkPolicy,
          },
        ];
      }
      const environment = environmentsById.get(browser.environmentId);
      if (!environment) return [];
      return [
        {
          id: environment.id,
          name: environment.name,
          serverId: browser.serverId,
          // An environment without a policy of its own runs under Default's.
          networkPolicy:
            environment.networkPolicy ?? defaultEnvironment.networkPolicy,
        },
      ];
    });
  }, [browsers, environmentList?.environments, defaultEnvironment]);

  const columns = useMemo<ColumnDef<BrowserRow>[]>(
    () => [
      {
        id: "name",
        header: "Environment",
        cell: ({ row }) => (
          <span className="font-medium">{row.original.name}</span>
        ),
      },
      {
        id: "status",
        header: "Status",
        cell: ({ row }) => (
          <BrowserStatus
            status={
              row.original.serverId ? statuses[row.original.serverId] : null
            }
          />
        ),
      },
      {
        id: "networkPolicy",
        header: "Network Policy",
        cell: ({ row }) => (
          <NetworkPolicyCell policy={row.original.networkPolicy} />
        ),
      },
      {
        id: "actions",
        header: "Actions",
        size: 88,
        cell: ({ row }) => (
          <TableRowActions
            itemName={row.original.name}
            actions={[
              {
                icon: <Network className="h-4 w-4" />,
                label: "Open Network Egress Policy for",
                tooltip: "Open Network Egress Policy",
                href: environmentEgressHref(row.original.id),
              },
            ]}
          />
        ),
      },
    ],
    [statuses],
  );

  if (!canUpdateEnvironments) return null;

  return (
    <SettingsSection
      title="Environments"
      description="A browser runs per environment. Browser and network egress policy are selected from the using agent's environment."
    >
      <DataTable
        columns={columns}
        data={rows}
        getRowId={(row) => row.id}
        isLoading={isPending}
        hidePaginationWhenSinglePage
        fixedWidthColumnIds={["actions"]}
      />
    </SettingsSection>
  );
}

type BrowserRow = {
  /** The environment id, or the Default sentinel the settings link takes. */
  id: string;
  name: string;
  serverId: string | null;
  networkPolicy: EnvironmentWithAssignedCount["networkPolicy"];
};

function BrowserStatus({
  status,
}: {
  status: McpDeploymentStatusEntry | null | undefined;
}) {
  if (!status) return <span className="text-muted-foreground">—</span>;
  const state = toDeploymentState(status.state);
  return (
    <span className="flex items-center gap-1.5 text-sm">
      <DeploymentStatusDot state={state} />
      <span>{getDeploymentLabel(state)}</span>
    </span>
  );
}
