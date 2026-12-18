"use client";

import Link from "@/components/link";
import { Label } from "@/components/ui/label";
import { SearchableSelect } from "@/components/ui/searchable-select";
import { useScopedCapabilities } from "@/lib/auth/auth.query";
import { holdsItemGrant } from "@/lib/auth/auth.utils";
import {
  useServiceAccount,
  useServiceAccounts,
} from "@/lib/service-account.query";

const SERVICE_ACCOUNT_PREFIX = "service-account:";
const YOU = "you";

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
  const accounts = all.filter((account) =>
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
      <SearchableSelect
        id="schedule-run-as"
        value={value ?? YOU}
        onValueChange={(next) => onValueChange(next === YOU ? null : next)}
        pinnedItems={[{ value: YOU, label: "You" }]}
        items={accounts.map((account) => ({
          value: account.id,
          label: account.name,
          description: account.description ?? undefined,
        }))}
        searchPlaceholder="Search service accounts"
        className="w-full"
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
    <div className="space-y-1">
      <Label>Run as</Label>
      <p className="text-sm">
        <Link
          href={`/settings/service-accounts/${serviceAccountId}`}
          className="cursor-pointer hover:underline"
        >
          {account?.name ?? "Service account"}
        </Link>
      </p>
    </div>
  );
}
