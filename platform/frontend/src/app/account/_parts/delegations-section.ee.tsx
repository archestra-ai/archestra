// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
"use client";

import type { ColumnDef } from "@tanstack/react-table";
import { Ban, Check } from "lucide-react";
import { useEffect } from "react";
import { LinkedItemList } from "@/components/linked-item-list";
import { OnboardingDot } from "@/components/onboarding-dot";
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
  DELEGATIONS_SECTION_ID,
  needsYou,
  useApproveDelegation,
  useMyDelegations,
  useRevokeDelegation,
} from "@/lib/service-account-delegation.query";
import { cn } from "@/lib/utils/tailwind";

const PAUSED_REASON_LABELS: Record<
  MyDelegation["pausedReasons"][number],
  string
> = {
  agent_changed: "An agent changed",
  federated_credentials_changed: "Who can sign in as it changed",
  schedules_changed: "A schedule that runs as it changed",
  webhook_triggers_changed: "A webhook trigger that runs as it changed",
  service_account_has_api_keys: "It has API keys",
  user_lost_agent_access: "You can no longer use an agent",
  user_inactive: "Your account is inactive",
};

/**
 * Service accounts that ask to act on your behalf, shown only when one does.
 * Approving covers the agents, sign-ins, schedules and webhook triggers
 * listed, as they are now.
 */
export function DelegationsSection() {
  const { data: delegations } = useMyDelegations();
  const approve = useApproveDelegation();
  const revoke = useRevokeDelegation();
  const loaded = delegations !== undefined;
  // The user menu links here when one waits on you; the section loads after
  // the page, so the browser's own jump to the anchor finds nothing.
  useEffect(() => {
    if (loaded && window.location.hash === `#${DELEGATIONS_SECTION_ID}`) {
      document
        .getElementById(DELEGATIONS_SECTION_ID)
        ?.scrollIntoView({ block: "start", behavior: "smooth" });
    }
  }, [loaded]);
  if (!delegations?.length) return null;
  const awaiting = delegations.filter(needsYou).length;

  const columns: ColumnDef<MyDelegation>[] = [
    {
      id: "account",
      header: "Service account",
      size: 130,
      cell: ({ row }) => (
        <div className="flex flex-col gap-0.5">
          <LinkedItemList
            items={[
              {
                id: row.original.serviceAccount.id,
                label: row.original.serviceAccount.name,
                href: `/settings/service-accounts/${row.original.serviceAccount.id}`,
              },
            ]}
          />
          <Subscriptions delegation={row.original} />
        </div>
      ),
    },
    {
      id: "agents",
      header: "Agents",
      size: 120,
      cell: ({ row }) => (
        <LinkedItemList
          maxVisible={1}
          items={row.original.agents.map((agent) => ({
            id: agent.id,
            label: agent.name,
            href: `/agents/${agent.id}`,
          }))}
        />
      ),
    },
    {
      id: "signs-in-as",
      header: "Signs in as",
      size: 120,
      cell: ({ row }) => <SignsInAs delegation={row.original} />,
    },
    {
      id: "schedules",
      header: "Triggers",
      size: 120,
      cell: ({ row }) => <Triggers delegation={row.original} />,
    },
    {
      id: "status",
      header: "Status",
      // Fits "Needs approval" and its glyph, which do not wrap.
      size: 140,
      cell: ({ row }) => <Status delegation={row.original} />,
    },
    {
      id: "actions",
      header: "Actions",
      size: 96,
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
      id={DELEGATIONS_SECTION_ID}
      className="scroll-mt-6"
      title="Acting on your behalf"
      description="Service accounts that run agents with your connections and subscriptions."
      // Beside the title on a phone, where the table drops below the label
      // and the count would otherwise sit between the description and it.
      titleExtra={
        awaiting > 0 && <WaitingForYou count={awaiting} className="md:hidden" />
      }
      headerExtra={
        awaiting > 0 && (
          <WaitingForYou count={awaiting} className="hidden md:flex" />
        )
      }
    >
      <DataTable
        columns={columns}
        data={delegations}
        getRowId={(row) => row.serviceAccount.id}
        // A thin accent on the rows that wait on you.
        getRowClassName={(row) =>
          needsYou(row)
            ? "[&>td:first-child]:shadow-[inset_2px_0_0_var(--sidebar-attention-foreground)]"
            : undefined
        }
        hidePaginationWhenSinglePage
        fixedWidthColumnIds={["status", "actions"]}
        flexibleColumnIds={["agents", "signs-in-as", "schedules"]}
      />
    </SettingsSection>
  );
}

/**
 * The subscriptions of yours the account's runs draw on, by name: their usage
 * counts against your own plan's limits. Nothing for an account whose agents
 * all run on company keys.
 */
function Subscriptions({ delegation }: { delegation: MyDelegation }) {
  const names = [
    ...new Set(
      delegation.agents.flatMap((agent) =>
        agent.subscription ? [agent.subscription] : [],
      ),
    ),
  ];
  if (names.length === 0) return null;
  return (
    <span className="text-xs text-muted-foreground">
      Uses your {names.join(", ")}{" "}
      {names.length === 1 ? "subscription" : "subscriptions"}
    </span>
  );
}

/** The workloads that can sign in as the account, by name; who exactly on hover. */
function SignsInAs({ delegation }: { delegation: MyDelegation }) {
  if (delegation.federatedCredentials.length === 0) {
    return <span className="text-muted-foreground">Nobody</span>;
  }
  return (
    <LinkedItemList
      maxVisible={1}
      items={delegation.federatedCredentials.map((credential) => ({
        id: `${credential.issuer} ${credential.subject}`,
        label: credential.name,
        hint: (
          <span className="flex flex-col gap-0.5">
            <code>{credential.subject}</code>
            <span className="opacity-70">{credential.issuer}</span>
          </span>
        ),
        href: `/settings/service-accounts/${delegation.serviceAccount.id}?tab=federated-credentials`,
      }))}
    />
  );
}

/**
 * The schedules and webhook triggers that run as the account; when a
 * schedule runs on hover.
 */
function Triggers({ delegation }: { delegation: MyDelegation }) {
  if (
    delegation.schedules.length === 0 &&
    delegation.webhookTriggers.length === 0
  ) {
    return <span className="text-muted-foreground">None</span>;
  }
  return (
    <LinkedItemList
      maxVisible={1}
      items={[
        ...delegation.schedules.map((schedule) => ({
          id: schedule.id,
          label: schedule.name,
          hint: (
            <span>
              <code>{schedule.cronExpression}</code> {schedule.timezone}
            </span>
          ),
          href: schedule.projectId
            ? `/projects/${schedule.projectId}/schedules/${schedule.id}`
            : undefined,
        })),
        ...delegation.webhookTriggers.map((trigger) => ({
          id: trigger.id,
          label: trigger.name,
          hint: <span>Webhook trigger</span>,
          href: `/agents/${trigger.agentId}`,
        })),
      ]}
    />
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

function WaitingForYou({
  count,
  className,
}: {
  count: number;
  className?: string;
}) {
  return (
    <span
      className={cn(
        "flex items-center gap-1.5 text-xs font-medium text-sidebar-attention-foreground",
        className,
      )}
    >
      <OnboardingDot label="" />
      <span>{count} waiting for you</span>
    </span>
  );
}
