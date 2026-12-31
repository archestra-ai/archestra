// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
"use client";

import { Ban } from "lucide-react";
import { type ReactNode, useEffect } from "react";
import { Button } from "@/components/kit/button";
import { Chip } from "@/components/kit/chip";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/kit/popover";
import { Section } from "@/components/kit/section";
import {
  TABLE_ROW_ACTION_CLASS,
  Table,
  TableBody,
  TableCard,
  TableHeader,
  Td,
  Th,
  Tr,
} from "@/components/kit/table";
import { Tooltip } from "@/components/kit/tooltip";
import { Truncate } from "@/components/kit/truncate";
import Link from "@/components/link";
import {
  DELEGATIONS_SECTION_ID,
  type MyDelegation,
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

/** Columns leave as the card narrows, least useful first. */
const COLUMN = {
  agents: "hidden @lg:table-cell w-[144px]",
  signsInAs: "hidden @2xl:table-cell w-[128px]",
  schedules: "hidden @[47.5rem]:table-cell w-[112px]",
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

  return (
    <div id={DELEGATIONS_SECTION_ID} className="scroll-mt-6">
      <Section
        title="Acting on your behalf"
        aside={
          awaiting > 0 && (
            <Chip tone="warning" dot>
              {awaiting} waiting for you
            </Chip>
          )
        }
      >
        <TableCard>
          <Table>
            <TableHeader>
              <Th>Service account</Th>
              <Th className={COLUMN.agents}>Agents</Th>
              <Th className={COLUMN.signsInAs}>Signs in as</Th>
              <Th className={COLUMN.schedules}>Triggers</Th>
              <Th className="w-[128px]">
                <span className="sr-only">Actions</span>
              </Th>
            </TableHeader>
            <TableBody>
              {delegations.map((delegation) => {
                const { serviceAccount, status, approvedAt } = delegation;
                return (
                  <Tr key={serviceAccount.id}>
                    <Td>
                      <div className="flex min-w-0 flex-col gap-0.5">
                        <div className="flex min-w-0 items-center gap-2">
                          <Link
                            href={`/settings/service-accounts/${serviceAccount.id}`}
                            className="min-w-0 font-medium text-strong underline-offset-4 hover:underline"
                          >
                            <Truncate>{serviceAccount.name}</Truncate>
                          </Link>
                          <StatusChip delegation={delegation} />
                        </div>
                        <Subscriptions delegation={delegation} />
                      </div>
                    </Td>
                    <Td className={COLUMN.agents}>
                      <LinkList
                        empty="None"
                        items={delegation.agents.map((agent) => ({
                          id: agent.id,
                          label: agent.name,
                          href: `/agents/${agent.id}`,
                        }))}
                      />
                    </Td>
                    <Td className={COLUMN.signsInAs}>
                      <LinkList
                        empty="Nobody"
                        items={delegation.federatedCredentials.map(
                          (credential) => ({
                            id: `${credential.issuer} ${credential.subject}`,
                            label: credential.name,
                            hint: (
                              <span className="flex flex-col gap-1">
                                <code>{credential.subject}</code>
                                <span className="text-muted-foreground">
                                  {credential.issuer}
                                </span>
                              </span>
                            ),
                            href: `/settings/service-accounts/${serviceAccount.id}?tab=federated-credentials`,
                          }),
                        )}
                      />
                    </Td>
                    <Td className={COLUMN.schedules}>
                      <LinkList
                        empty="None"
                        items={[
                          ...delegation.schedules.map((schedule) => ({
                            id: schedule.id,
                            label: schedule.name,
                            hint: (
                              <span>
                                <code>{schedule.cronExpression}</code>{" "}
                                {schedule.timezone}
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
                    </Td>
                    <Td actions className="pr-4">
                      <div className="flex items-center justify-end gap-1">
                        {approvedAt && (
                          <Button
                            type="button"
                            variant="ghost"
                            icon
                            aria-label={`Revoke ${serviceAccount.name}`}
                            className={cn(
                              "text-destructive hover:text-destructive",
                              TABLE_ROW_ACTION_CLASS,
                            )}
                            disabled={revoke.isPending}
                            onClick={() => revoke.mutate(serviceAccount.id)}
                          >
                            <Ban aria-hidden />
                          </Button>
                        )}
                        {status !== "active" && (
                          <Button
                            type="button"
                            aria-label={`Approve ${serviceAccount.name}`}
                            disabled={approve.isPending}
                            onClick={() => approve.mutate(serviceAccount.id)}
                          >
                            Approve
                          </Button>
                        )}
                      </div>
                    </Td>
                  </Tr>
                );
              })}
            </TableBody>
          </Table>
        </TableCard>
      </Section>
    </div>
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

/** Whether you approved it; why it paused, on hover. */
function StatusChip({ delegation }: { delegation: MyDelegation }) {
  if (delegation.status === "active") {
    return (
      <Chip tone="success" dot>
        Approved
      </Chip>
    );
  }
  if (delegation.status === "pending_approval") {
    return (
      <Chip tone="warning" dot>
        Needs approval
      </Chip>
    );
  }
  const reasons = delegation.pausedReasons
    .map((reason) => PAUSED_REASON_LABELS[reason])
    .join(". ");
  return (
    <Tooltip content={`${reasons}. Approve again to resume.`}>
      <Chip tone="warning" dot tabIndex={0}>
        Paused
      </Chip>
    </Tooltip>
  );
}

type LinkItem = {
  id: string;
  label: string;
  href?: string;
  /** Detail on hover, such as when a schedule runs. */
  hint?: ReactNode;
};

/**
 * The first item of a cell's list as a link to its page, and the rest
 * behind "+N", whose popover lists them as links too.
 */
function LinkList({ items, empty }: { items: LinkItem[]; empty: string }) {
  if (items.length === 0) {
    return <span className="text-muted-foreground">{empty}</span>;
  }
  const [first, ...rest] = items;
  return (
    <div className="flex min-w-0 items-center gap-2">
      <LinkEntry item={first} />
      {rest.length > 0 && (
        <Popover>
          <PopoverTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="shrink-0 text-muted-foreground"
              aria-label={`${rest.length} more`}
            >
              +{rest.length}
            </Button>
          </PopoverTrigger>
          <PopoverContent align="start" className="w-auto max-w-80 p-2">
            <ul className="max-h-64 space-y-1 overflow-y-auto">
              {rest.map((item) => (
                <li key={item.id} className="flex px-2 py-1">
                  <LinkEntry item={item} />
                </li>
              ))}
            </ul>
          </PopoverContent>
        </Popover>
      )}
    </div>
  );
}

function LinkEntry({ item }: { item: LinkItem }) {
  // With a hint, the hint's tooltip names the item; without one, a cut-off
  // name shows in full on hover.
  const label = item.hint ? (
    <span className="block min-w-0 truncate">{item.label}</span>
  ) : (
    <Truncate>{item.label}</Truncate>
  );
  const entry = item.href ? (
    <Link
      href={item.href}
      className="min-w-0 underline-offset-4 hover:underline"
    >
      {label}
    </Link>
  ) : (
    <span className="min-w-0">{label}</span>
  );
  return item.hint ? <Tooltip content={item.hint}>{entry}</Tooltip> : entry;
}
