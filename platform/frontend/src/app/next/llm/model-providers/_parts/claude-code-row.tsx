"use client";

import { E2eTestId } from "@archestra/shared";
import { useState } from "react";
import {
  ClaudeCodeAccountDialog,
  shouldStartClaudeCodeSignIn,
} from "@/components/claude-code-account";
import { ConfirmDialog } from "@/components/kit/dialog";
import { SubscriptionBrandIcon } from "@/components/subscription-brand-icon";
import {
  useDisconnectMyClaudeCodeAccount,
  useMyClaudeCodeAccount,
  useMyClaudeCodeSignIn,
} from "@/lib/claude-code-account.query";
import { ConnectionRow } from "./connection-row";
import type { ConnectionStatus } from "./key-rules";

/**
 * Your Claude Pro or Max subscription, first in Subscriptions: one sign-in for
 * every Claude Code agent you run. Connect opens the sign-in dialog and
 * starts the sign-in; Manage reopens it. Nothing shows when the organization
 * turned Claude Code off and no account is stored.
 */
export function ClaudeCodeRow({
  canConnect,
  name,
}: {
  /** The organization leaves new Claude Code connections on. */
  canConnect: boolean;
  /** The organization's name for it. */
  name: string;
}) {
  const [dialogOpen, setDialogOpen] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [disconnectOpen, setDisconnectOpen] = useState(false);

  const account = useMyClaudeCodeAccount(true, dialogOpen);
  const signIn = useMyClaudeCodeSignIn();
  const disconnect = useDisconnectMyClaudeCodeAccount();

  const state = account.data?.state;
  const connected = state === "connected";
  const expired = state === "expired";
  const hasStoredAccount = connected || expired;

  if (!canConnect && !hasStoredAccount) return null;

  const status: ConnectionStatus = account.isError
    ? "error"
    : connected
      ? "connected"
      : expired
        ? "reconnect"
        : "not-connected";

  const openAccountDialog = () => {
    setDialogOpen(true);
    if (
      !shouldStartClaudeCodeSignIn({
        connected,
        signInPending: signIn.isPending,
        state,
      })
    )
      return;
    setSubmitted(true);
    signIn.reset();
    signIn.mutate(undefined);
  };

  return (
    <>
      <ConnectionRow
        testId={`${E2eTestId.SubscriptionProviderCard}-claude-code`}
        icon={<SubscriptionBrandIcon provider="anthropic" size={16} />}
        name={name}
        note={
          account.isError
            ? `Could not check your ${name} subscription`
            : expired
              ? "Your sign-in expired or was revoked"
              : "Works only with Claude Code agent runtimes"
        }
        status={status}
        loading={account.isPending}
        onRetry={() => void account.refetch()}
        onConnect={canConnect ? openAccountDialog : undefined}
        manage={connected ? { onClick: () => setDialogOpen(true) } : undefined}
        disconnect={
          hasStoredAccount
            ? { reason: null, onClick: () => setDisconnectOpen(true) }
            : undefined
        }
      />
      {/* The shared sign-in dialog, in the app's look until it has a kit
          variant. */}
      <ClaudeCodeAccountDialog
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        account={account}
        signIn={signIn}
        disconnect={disconnect}
        submitted={submitted}
        onSubmittedChange={setSubmitted}
      />
      <ConfirmDialog
        open={disconnectOpen}
        onOpenChange={setDisconnectOpen}
        title={`Disconnect ${name}?`}
        description="New runs stop using this account. Active runs keep their token until you revoke it in Claude."
        confirmLabel="Disconnect"
        pendingLabel="Disconnecting…"
        isPending={disconnect.isPending}
        onConfirm={() =>
          disconnect.mutate(undefined, {
            onSuccess: () => setDisconnectOpen(false),
          })
        }
      />
    </>
  );
}
