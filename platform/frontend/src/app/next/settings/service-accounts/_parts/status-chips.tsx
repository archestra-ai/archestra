"use client";

import { Chip } from "@/components/kit/chip";
import { Tooltip } from "@/components/kit/tooltip";
import {
  ACCOUNT_HEALTH_LABELS,
  type AccountHealth,
  describeAccountHealth,
  KEY_STATUS_LABELS,
  type KeyStatus,
} from "@/lib/service-account-status";

/**
 * A service account's state as a chip beside its name. Only the readings
 * that need attention are coloured: an account someone believes works and
 * doesn't (red), a key about to lapse (amber). Active is the usual case, so a
 * list shows no chip for it.
 */
export function AccountHealthChip({
  health,
  showActive = false,
}: {
  health: AccountHealth;
  /** Show "Active" too, as a record's own page does. */
  showActive?: boolean;
}) {
  if (health === "active" && !showActive) return null;
  const chip = (
    <Chip
      tone={HEALTH_TONE[health]}
      dot={health === "disabled" || health === "no-keys" ? "hollow" : true}
    >
      {ACCOUNT_HEALTH_LABELS[health]}
    </Chip>
  );
  const why = describeAccountHealth(health);
  if (!why) return chip;
  return (
    <Tooltip content={why}>
      <span
        // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- focus says why the account can't sign in
        tabIndex={0}
        className="flex shrink-0 rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
      >
        {chip}
      </span>
    </Tooltip>
  );
}

/** A key's state beside its name; nothing for an active key. */
export function KeyStatusChip({ status }: { status: KeyStatus }) {
  if (status === "active") return null;
  return (
    <Chip tone={KEY_TONE[status]} dot={status === "disabled" ? "hollow" : true}>
      {KEY_STATUS_LABELS[status]}
    </Chip>
  );
}

// === Internal helpers

const HEALTH_TONE: Record<
  AccountHealth,
  "neutral" | "success" | "warning" | "destructive"
> = {
  active: "success",
  expiring: "warning",
  "no-usable-keys": "destructive",
  "no-keys": "neutral",
  disabled: "neutral",
};

const KEY_TONE: Record<KeyStatus, "neutral" | "warning" | "destructive"> = {
  active: "neutral",
  expiring: "warning",
  expired: "destructive",
  disabled: "neutral",
};
