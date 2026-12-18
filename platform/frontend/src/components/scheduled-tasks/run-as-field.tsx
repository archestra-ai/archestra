"use client";

import { ArrowUpRight, UserRound } from "lucide-react";
import Link from "@/components/link";
import {
  describeServiceAccount,
  ServiceAccountRow,
  ServiceAccountSelect,
} from "@/components/service-account-select";
import { Label } from "@/components/ui/label";
import { useScopedCapabilities } from "@/lib/auth/auth.query";
import { holdsItemGrant } from "@/lib/auth/auth.utils";
import {
  useServiceAccount,
  useServiceAccounts,
} from "@/lib/service-account.query";

const SERVICE_ACCOUNT_PREFIX = "service-account:";

/** The service account a schedule runs as, or null when it runs as a person. */
export function scheduleServiceAccountId(actorUserId: string): string | null {
  return actorUserId.startsWith(SERVICE_ACCOUNT_PREFIX)
    ? actorUserId.slice(SERVICE_ACCOUNT_PREFIX.length)
    : null;
}

/**
 * Who a new schedule runs as: the caller, or a service account they manage.
 * Shown only to someone who manages at least one; the server still checks
 * that they may act as the one they pick.
 */
export function RunAsField({
  value,
  onValueChange,
  open,
}: {
  /** The service account's id, or null for the caller. */
  value: string | null;
  onValueChange: (serviceAccountId: string | null) => void;
  open: boolean;
}) {
  const { data: grants } = useScopedCapabilities(open);
  const { data: all = [] } = useServiceAccounts({ enabled: open });
  const accounts = all.filter(
    (account) =>
      !account.disabled &&
      holdsItemGrant({
        grants,
        resource: "serviceAccount",
        action: "update",
        id: account.id,
      }),
  );
  if (accounts.length === 0) return null;

  return (
    <div className="space-y-2">
      <Label htmlFor="schedule-run-as">Run as</Label>
      <p
        id="schedule-run-as-description"
        className="text-xs text-muted-foreground"
      >
        Who each run acts as. Its access decides what the agent can reach.
      </p>
      <ServiceAccountSelect
        id="schedule-run-as"
        aria-describedby="schedule-run-as-description"
        className="w-full"
        value={value}
        onValueChange={onValueChange}
        accounts={accounts}
        noneOption={{
          label: "You",
          description: "Runs with your access and connections",
          icon: <UserRound className="size-3" aria-hidden />,
        }}
      />
    </div>
  );
}

/** On an existing schedule, which never changes who it runs as. */
export function RunAsSummary({
  serviceAccountId,
}: {
  serviceAccountId: string;
}) {
  const { data: account } = useServiceAccount(serviceAccountId);
  return (
    <div className="space-y-2">
      <Label>Run as</Label>
      <Link
        href={`/settings/service-accounts/${serviceAccountId}`}
        className="group flex cursor-pointer items-center gap-3 rounded-md border px-3 py-1.5 transition-colors hover:bg-accent/50"
      >
        <div className="min-w-0 flex-1">
          <ServiceAccountRow
            name={account?.name ?? "Service account"}
            subtitle={account ? describeServiceAccount(account) : undefined}
          />
        </div>
        <ArrowUpRight
          className="size-4 shrink-0 text-muted-foreground group-hover:text-foreground"
          aria-hidden
        />
      </Link>
      <p className="text-xs text-muted-foreground">
        Set when the schedule was created.
      </p>
    </div>
  );
}
