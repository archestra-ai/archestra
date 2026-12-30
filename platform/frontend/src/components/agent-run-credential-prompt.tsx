"use client";

import type { SubscriptionCredentialKind } from "@archestra/shared";
import { AlertTriangle, InfoIcon, KeyRound, Lock } from "lucide-react";
import { type ComponentProps, useId, useState } from "react";
import { SubscriptionSignInButton } from "@/components/account-subscription-controls";
import { ClaudeCodeAccount } from "@/components/claude-code-account";
import Link from "@/components/link";
import { Button } from "@/components/ui/button";
import { InlineNotice, InlineNoticeText } from "@/components/ui/inline-notice";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { getApiRefusal } from "@/lib/utils/api";
import { lazyComponent } from "@/lib/utils/preloadable-lazy";

// The credentials form loads when someone starts connecting.
const AgentRuntimeCredentialsDialog = lazyComponent<
  ComponentProps<
    typeof import("@/components/agent-runtime-credentials-dialog").AgentRuntimeCredentialsDialog
  >
>(() =>
  import("@/components/agent-runtime-credentials-dialog").then(
    (m) => m.AgentRuntimeCredentialsDialog,
  ),
);

type MissingCredential = {
  key: string;
  credentialId?: string;
  label: string;
  description?: string;
  canConnect?: boolean;
  adminOnly?: boolean;
  reconnect?: boolean;
};

type CredentialDeclaration = MissingCredential & {
  scope: "shared" | "per_user";
  required: boolean;
};

export function AgentRuntimeCredentialPrompt({
  agentId,
  missing,
  declarations,
  incompatible,
  accountError,
  accountErrorFromChoice = false,
  accountErrorFromModel = false,
  accountErrorFromConnection = false,
  companyAccountIsPlan = false,
  missingSubscription,
  onConnected,
}: {
  agentId: string;
  missing: MissingCredential[];
  declarations: CredentialDeclaration[];
  incompatible?: string | null;
  /** Why the account the viewer's runs use cannot run. */
  accountError?: string | null;
  /** Whether the viewer fixes `accountError` by choosing their account. */
  accountErrorFromChoice?: boolean;
  /** Whether the viewer fixes `accountError` by picking one of their models. */
  accountErrorFromModel?: boolean;
  /** Whether the viewer fixes `accountError` by picking a connection. */
  accountErrorFromConnection?: boolean;
  /**
   * The agent's company account is an enterprise plan, not an API key: the
   * connection the viewer picks is then called a plan.
   */
  companyAccountIsPlan?: boolean;
  /**
   * The viewer's own subscription their runs wait on, when signing in to it
   * is what `accountError` asks for.
   */
  missingSubscription?: SubscriptionCredentialKind | null;
  onConnected: () => void;
}) {
  const [connecting, setConnecting] = useState(false);
  const [choosingAccount, setChoosingAccount] = useState(false);
  // Credentials the person may not use: no value of theirs can fix these, so
  // they get a plain "ask an admin" notice rather than a Connect button.
  const adminOnly = missing.filter((entry) => entry.adminOnly);
  const blocked = missing.filter(
    (entry) => entry.canConnect === false && !entry.adminOnly,
  );
  const connectable = missing.filter((entry) => entry.canConnect !== false);
  const optionalKeys = new Set(
    declarations
      .filter((declaration) => !declaration.required)
      .map((declaration) => declaration.key),
  );
  const allConnectableOptionalReconnect =
    connectable.length > 0 &&
    connectable.every(
      (entry) => entry.reconnect && optionalKeys.has(entry.key),
    );
  const helperText = allConnectableOptionalReconnect
    ? "Optional — you can start a run without it, or reconnect to include it."
    : connectable.length > 1
      ? "Set up the missing credentials to continue."
      : "Connect it once to use it with every compatible Agent.";

  // Nothing this person connects lets them run it, so the other prompts
  // would only send them on an errand.
  if (adminOnly.length > 0) {
    return (
      <InlineNotice>
        <Lock />
        <span className="font-medium">Only admins can run this agent</span>
        <InlineNoticeText>
          {adminOnlyDescription(adminOnly.map(({ label }) => label))}
        </InlineNoticeText>
      </InlineNotice>
    );
  }

  if (missingSubscription) {
    // Their own sign-in is all that is missing, so it is offered here, as on
    // the agent's page. Signing in refreshes the setup check.
    return (
      <InlineNotice
        variant="warning"
        action={
          <SubscriptionSignInButton
            kind={missingSubscription}
            size="xs"
            variant="outline"
            className="bg-background"
          />
        }
      >
        <AlertTriangle />
        <span className="font-medium">Sign in to run this agent</span>
        {accountError && <InlineNoticeText>{accountError}</InlineNoticeText>}
      </InlineNotice>
    );
  }

  if (accountError && (accountErrorFromConnection || accountErrorFromModel)) {
    // The connection or the model is theirs to pick, and none of theirs
    // runs yet. Both pickers are on the agent's page, on the card for their
    // account, so the notice leads there.
    return (
      <InlineNotice
        variant="warning"
        action={
          <Button asChild size="xs" variant="outline" className="bg-background">
            <Link href={`/agents/${agentId}`}>Open agent</Link>
          </Button>
        }
      >
        <AlertTriangle />
        <span className="font-medium">
          {accountErrorFromConnection
            ? companyAccountIsPlan
              ? "Choose a plan to run this agent"
              : "Choose a connection to run this agent"
            : "Choose a model to run this agent"}
        </span>
        <InlineNoticeText>{accountError}</InlineNoticeText>
      </InlineNotice>
    );
  }

  if (accountError) {
    // The backend's message names the fix; the title only says whose it is.
    return (
      <>
        <InlineNotice
          variant="warning"
          action={
            accountErrorFromChoice && (
              <Button
                type="button"
                size="xs"
                variant="outline"
                className="bg-background"
                onClick={() => setChoosingAccount(true)}
              >
                Choose account
              </Button>
            )
          }
        >
          <AlertTriangle />
          <span className="font-medium">
            {accountErrorFromChoice
              ? "Your account for this agent no longer works"
              : "This agent's account cannot run"}
          </span>
          <InlineNoticeText>{accountError}</InlineNoticeText>
        </InlineNotice>
        {choosingAccount && (
          <AgentRuntimeCredentialsDialog
            agentId={agentId}
            declarations={declarations}
            canEditAgent={false}
            forAccount
            onClose={() => {
              setChoosingAccount(false);
              onConnected();
            }}
          />
        )}
      </>
    );
  }

  if (incompatible) {
    return (
      <output
        aria-live="polite"
        className="flex items-start gap-1.5 text-xs text-muted-foreground"
      >
        <InfoIcon className="mt-0.5 size-3 shrink-0" aria-hidden="true" />
        <span>
          This model is not supported by the runtime.{" "}
          <Link
            href={`/agents/${agentId}`}
            className="whitespace-nowrap rounded-sm underline underline-offset-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
          >
            Agent details
          </Link>
        </span>
      </output>
    );
  }

  if (missing.length === 1 && missing[0].key === "CLAUDE_CODE_ACCOUNT") {
    return <ClaudeCodeAccount agentId={agentId} variant="compact" />;
  }

  return (
    <div className="space-y-2">
      {blocked.length > 0 && (
        <InlineNotice>
          <Lock />
          <span className="font-medium">
            {blocked.length === 1
              ? `You don't have access to ${blocked[0].label}`
              : `You don't have access to ${blocked.length} credentials this Agent needs`}
          </span>
          <InlineNoticeText>
            {blocked.length === 1
              ? "This Agent needs it to run. Ask an admin to share it with you."
              : `${blocked.map(({ label }) => label).join(", ")}. Ask an admin to share them with you.`}
          </InlineNoticeText>
        </InlineNotice>
      )}
      {connectable.length > 0 && (
        <InlineNotice
          action={
            <Button
              type="button"
              size="xs"
              variant="outline"
              className="bg-background"
              onClick={() => setConnecting(true)}
            >
              {allConnectableOptionalReconnect ? "Reconnect" : "Connect"}
            </Button>
          }
        >
          <KeyRound />
          <span className="font-medium">
            {allConnectableOptionalReconnect
              ? connectable.length === 1
                ? `${connectable[0].label} needs to be reconnected`
                : `${connectable.length} optional connections need to be reconnected`
              : connectable.length === 1
                ? `${connectable[0].label} is required`
                : `${connectable.length} connections are required`}
          </span>
          <InlineNoticeText>{helperText}</InlineNoticeText>
        </InlineNotice>
      )}
      {connecting && (
        <AgentRuntimeCredentialsDialog
          agentId={agentId}
          declarations={declarations}
          canEditAgent={false}
          onClose={() => {
            setConnecting(false);
            onConnected();
          }}
        />
      )}
    </div>
  );
}

/** What to tell someone an organization credential keeps from running an agent. */
export function adminOnlyDescription(labels: string[]): string {
  return `It uses ${formatList(labels)} from your organization. Ask an admin to run it for you or change its setup.`;
}

/**
 * The agent's setup check failed, so Send stays off. Says so where the reader
 * is looking instead of only in the disabled button's tooltip.
 */
export function AgentRuntimePreflightError({
  error,
  onRetry,
}: {
  error: unknown;
  onRetry: () => void;
}) {
  const refusal = getApiRefusal(error);
  return (
    <InlineNotice
      variant="error"
      action={
        refusal !== "forbidden" && (
          <Button
            type="button"
            size="xs"
            variant="outline"
            className="bg-background"
            onClick={onRetry}
          >
            Retry
          </Button>
        )
      }
    >
      <AlertTriangle />
      <span className="font-medium">
        Can&apos;t check this agent&apos;s setup
      </span>
      <InlineNoticeText>
        {refusal === "forbidden"
          ? "You don't have access to it. Ask an admin if you need it."
          : refusal === "signed-out"
            ? "Your session ended. Sign in again to continue."
            : "Check your internet connection and try again."}
      </InlineNoticeText>
    </InlineNotice>
  );
}

function formatList(items: string[]): string {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

const OWN_RUNTIME = "default";

/**
 * Which of an agent's runtimes the next run starts on: its own, or one of the
 * alternatives it offers by name.
 */
export function AgentRuntimeOptionPicker({
  options,
  value,
  onChange,
}: {
  options: Array<{ name: string; runtime: { image: string } }>;
  /** The chosen alternative's name; undefined is the agent's own runtime. */
  value: string | undefined;
  onChange: (name: string | undefined) => void;
}) {
  const id = useId();
  return (
    <div
      className="mb-3 flex flex-wrap items-center gap-2 text-sm"
      data-testid="agent-runtime-option-picker"
    >
      <Label htmlFor={id} className="text-muted-foreground">
        Runtime
      </Label>
      <Select
        value={value ?? OWN_RUNTIME}
        onValueChange={(next) =>
          onChange(next === OWN_RUNTIME ? undefined : next)
        }
      >
        <SelectTrigger id={id} size="sm" className="min-w-40">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={OWN_RUNTIME}>Default</SelectItem>
          {options.map((option) => (
            <SelectItem key={option.name} value={option.name}>
              {option.name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}
