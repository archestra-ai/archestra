// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
"use client";

import type { ColumnDef } from "@tanstack/react-table";
import { Ban, Check } from "lucide-react";
import { DelegationStatusBadge } from "@/components/service-account-status-badge";
import { SettingsSection } from "@/components/settings-section";
import { TableRowActions } from "@/components/table-row-actions";
import { DataTable } from "@/components/ui/data-table";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import {
  type MyDelegation,
  useApproveDelegation,
  useMyDelegations,
  useRevokeDelegation,
} from "@/lib/service-account-delegation.query";

const PAUSED_REASON_LABELS: Record<
  MyDelegation["pausedReasons"][number],
  string
> = {
  agent_changed: "An agent changed",
  federated_credentials_changed: "Who can sign in as it changed",
  schedules_changed: "A schedule that runs as it changed",
  service_account_has_api_keys: "It has API keys",
  user_lost_agent_access: "You can no longer use an agent",
  user_inactive: "Your account is inactive",
};

/**
 * Service accounts that ask to act on your behalf, shown only when one does.
 * Approving covers the agents, sign-ins and schedules listed, as they are now.
 */
export function DelegationsSection() {
  const { data: delegations } = useMyDelegations();
  const approve = useApproveDelegation();
  const revoke = useRevokeDelegation();
  if (!delegations?.length) return null;

  const columns: ColumnDef<MyDelegation>[] = [
    {
      id: "account",
      header: "Service account",
      cell: ({ row }) => (
        <span className="font-medium">{row.original.serviceAccount.name}</span>
      ),
    },
    {
      id: "agents",
      header: "Agents",
      cell: ({ row }) =>
        row.original.agents.map((agent) => agent.name).join(", "),
    },
    {
      id: "signs-in-as",
      header: "Signs in as",
      cell: ({ row }) => <SignsInAs delegation={row.original} />,
    },
    {
      id: "schedules",
      header: "Schedules",
      cell: ({ row }) => <Schedules delegation={row.original} />,
    },
    {
      id: "status",
      header: "Status",
      size: 150,
      cell: ({ row }) => <Status delegation={row.original} />,
    },
    {
      id: "actions",
      header: "Actions",
      size: 90,
      cell: ({ row }) => {
        const { serviceAccount, status, approvedAt } = row.original;
        return (
          <TableRowActions
            itemName={serviceAccount.name}
            actions={[
              ...(status === "active"
                ? []
                : [
                    {
                      icon: <Check className="h-4 w-4" />,
                      label: "Approve",
                      disabled: approve.isPending,
                      onClick: () => approve.mutate(serviceAccount.id),
                    },
                  ]),
              ...(approvedAt
                ? [
                    {
                      icon: <Ban className="h-4 w-4" />,
                      label: "Revoke",
                      variant: "destructive" as const,
                      disabled: revoke.isPending,
                      onClick: () => revoke.mutate(serviceAccount.id),
                    },
                  ]
                : []),
            ]}
          />
        );
      },
    },
  ];

  return (
    <SettingsSection
      title="Acting on your behalf"
      description="Service accounts that run agents with your connections."
    >
      <DataTable
        columns={columns}
        data={delegations}
        getRowId={(row) => row.serviceAccount.id}
        hidePaginationWhenSinglePage
      />
    </SettingsSection>
  );
}

/** The workloads that can sign in as the account; the issuer on hover. */
function SignsInAs({ delegation }: { delegation: MyDelegation }) {
  if (delegation.federatedCredentials.length === 0) {
    return <span className="text-muted-foreground">Nobody</span>;
  }
  return (
    <ul>
      {delegation.federatedCredentials.map((credential) => (
        <li key={`${credential.issuer} ${credential.subject}`}>
          <Tooltip>
            <TooltipTrigger asChild>
              <code className="text-xs">{credential.subject}</code>
            </TooltipTrigger>
            <TooltipContent>{credential.issuer}</TooltipContent>
          </Tooltip>
        </li>
      ))}
    </ul>
  );
}

/** The schedules that run as the account; when they run on hover. */
function Schedules({ delegation }: { delegation: MyDelegation }) {
  if (delegation.schedules.length === 0) {
    return <span className="text-muted-foreground">None</span>;
  }
  return (
    <ul>
      {delegation.schedules.map((schedule) => (
        <li key={schedule.id}>
          <Tooltip>
            <TooltipTrigger asChild>
              <span>{schedule.name}</span>
            </TooltipTrigger>
            <TooltipContent>
              <code>{schedule.cronExpression}</code> {schedule.timezone}
            </TooltipContent>
          </Tooltip>
        </li>
      ))}
    </ul>
  );
}

/** The status, with why it paused on hover. */
function Status({ delegation }: { delegation: MyDelegation }) {
  const badge = <DelegationStatusBadge status={delegation.status} />;
  if (delegation.status !== "paused") return badge;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span>{badge}</span>
      </TooltipTrigger>
      <TooltipContent>
        {delegation.pausedReasons
          .map((reason) => PAUSED_REASON_LABELS[reason])
          .join(". ")}
        . Approve again to resume.
      </TooltipContent>
    </Tooltip>
  );
}
