"use client";

import { DeleteConfirmDialog } from "@/components/delete-confirm-dialog";

/**
 * Asks before service accounts are disabled: whatever signs in as them stops
 * working at once, so one stray click must not do it. Enabling needs no
 * question. Shown for one account, by name, or for a selection, by count.
 */
export function DisableServiceAccountsDialog({
  accounts,
  isPending,
  onCancel,
  onConfirm,
}: {
  /** The accounts to disable; null keeps the dialog closed. */
  accounts: readonly { name: string }[] | null;
  isPending: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const count = accounts?.length ?? 0;
  const single = count === 1;
  return (
    <DisableConfirmDialog
      open={count > 0}
      title={single ? "Disable service account" : "Disable service accounts"}
      question={
        single
          ? `Disable "${accounts?.[0]?.name ?? ""}"? Anything that signs in as it stops working until you enable it again. Its API keys are kept.`
          : `Disable ${count} service accounts? Anything that signs in as them stops working until you enable them again. Their API keys are kept.`
      }
      isPending={isPending}
      onCancel={onCancel}
      onConfirm={onConfirm}
    />
  );
}

/**
 * Asks before API keys are disabled, for the same reason: whatever uses a
 * key stops working at once. Shown for one key, by name, or for a selection,
 * by count.
 */
export function DisableApiKeysDialog({
  keys,
  isPending,
  onCancel,
  onConfirm,
}: {
  /**
   * The keys to disable, each as the question names it (`"CI" (arch_abc…)`);
   * null keeps the dialog closed.
   */
  keys: readonly string[] | null;
  isPending: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const count = keys?.length ?? 0;
  const single = count === 1;
  return (
    <DisableConfirmDialog
      open={count > 0}
      title={single ? "Disable API key" : "Disable API keys"}
      question={
        single
          ? `Disable ${keys?.[0] ?? ""}? Anything using it stops working until you enable it again.`
          : `Disable ${count} API keys? Anything using them stops working until you enable them again.`
      }
      isPending={isPending}
      onCancel={onCancel}
      onConfirm={onConfirm}
    />
  );
}

/**
 * How a Delete or Revoke question ends: it points at the way that can be
 * undone. Something that is disabled already gets no such advice.
 */
export function disableInsteadHint(
  target: { disabled: boolean } | null | undefined,
): string {
  return target?.disabled ? "" : " To stop it reversibly, disable it instead.";
}

// === Internal helpers

/**
 * What every "Disable" question shares: a name of any length wraps inside
 * the dialog, and the confirm button is not the red of a delete, because
 * disabling can be undone.
 */
function DisableConfirmDialog({
  open,
  title,
  question,
  isPending,
  onCancel,
  onConfirm,
}: {
  open: boolean;
  title: string;
  question: string;
  isPending: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <DeleteConfirmDialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onCancel();
      }}
      title={title}
      description={<span className="break-words">{question}</span>}
      confirmVariant="default"
      confirmLabel="Disable"
      pendingLabel="Disabling..."
      isPending={isPending}
      onConfirm={onConfirm}
    />
  );
}
