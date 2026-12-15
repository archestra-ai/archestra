"use client";

import { Check, Loader2, TriangleAlert } from "lucide-react";
import { type ReactNode, useState } from "react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { InlineNotice, InlineNoticeText } from "@/components/ui/inline-notice";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import {
  useClientConnection,
  useDecideClientConnection,
} from "@/lib/client-connection.query";
import { postConnected } from "@/lib/connect-signal";
import { useAppName } from "@/lib/hooks/use-app-name";
import { ApprovedHandoff } from "./approved-handoff";
import { ClaudeDesktopGatewaySteps } from "./claude-desktop-gateway-steps";
import { ClientIcon } from "./client-icon";
import { CONNECT_CLIENTS, type ConnectClient } from "./clients";
import { PROGRAM_NAME } from "./connect-program.utils";
import { platformLabels, toPlatformOption } from "./platform.utils";
import type { RequestedApp } from "./program-request.utils";

/** One app of a request of the `archestra` program, as its row reports it. */
export interface ApprovalRow {
  clientId: RequestedApp["clientId"];
  /** The row's prepared setup; null while on its way or when it cannot be made. */
  setupId: string | null;
  /** Why the row's setup cannot be made, and how to fix it; null while it can. */
  problem: string | null;
  /** The gateway whose tools the app gets; null when tools are left out. */
  gateway: { id: string; name: string } | null;
  /** The name the app lists the gateway under. */
  mcpServerName: string;
  proxySelected: boolean;
  skillsSelected: boolean;
}

type ClientConnectionApprovalProps = {
  requestId: string;
  /** Called once the approval or denial is recorded, with the decision. */
  onDecided?: (status: "approved" | "denied") => void;
  /**
   * The server refused the approval, for example because a setup expired. A
   * request of the `archestra` program stays open, so the page can prepare
   * the setups again and the person can approve once more.
   */
  onApproveRefused?: () => void;
  /** Under the code: the rows, or what keeps the setup from being made. */
  details?: ReactNode;
} & (
  | {
      /** A request of the installer: one app, set up by the page around. */
      rows?: undefined;
      setupId?: string;
      /**
       * Why the setup cannot be prepared and how to fix it (a selection over a
       * limit, or a refused request); null while it can still arrive.
       */
      setupProblem: string | null;
      clientId: string;
      platform: string;
      /** The gateway whose tools the client gets; null when tools are left out. */
      gateway: { id: string; name: string } | null;
      /** The name the client lists the gateway under. */
      mcpServerName: string;
      proxySelected: boolean;
      skillsSelected: boolean;
    }
  | {
      /**
       * A request of the `archestra` program: its apps, one row each, in the
       * request's order. Approve approves them all, once every row is ready.
       */
      rows: readonly ApprovalRow[];
    }
);

export function ClientConnectionApproval(props: ClientConnectionApprovalProps) {
  const { requestId, onDecided, onApproveRefused, details } = props;
  // A request of the `archestra` program: its rows are the apps it names.
  const program = props.rows !== undefined;
  const rows: readonly ApprovalRow[] =
    props.rows !== undefined
      ? props.rows
      : [
          {
            clientId: props.clientId as ApprovalRow["clientId"],
            setupId: props.setupId ?? null,
            problem: props.setupProblem,
            gateway: props.gateway,
            mcpServerName: props.mcpServerName,
            proxySelected: props.proxySelected,
            skillsSelected: props.skillsSelected,
          },
        ];
  // The installer's card shows its app; a program's rows show theirs.
  const client =
    props.rows === undefined
      ? CONNECT_CLIENTS.find((c) => c.id === props.clientId)
      : undefined;
  const request = useClientConnection(requestId);
  const decision = useDecideClientConnection(requestId);
  const [confirmed, setConfirmed] = useState(false);
  const appName = useAppName();
  const approved = decision.data?.status === "approved";
  if (decision.data)
    return (
      <output className="block space-y-4 p-5 text-sm sm:p-6">
        {approved ? (
          <ApprovedHandoff
            apps={rows.map((row) => ({
              clientId: row.clientId,
              clientLabel: labelOf(row.clientId),
              gateway: row.gateway,
              mcpServerName: row.mcpServerName,
              proxySelected: row.proxySelected,
              skillsSelected: row.skillsSelected,
              clientSteps: clientSteps(row),
            }))}
            appName={appName}
            platform={
              props.rows === undefined
                ? props.platform
                : (request.data?.platform ?? "")
            }
            program={program}
          />
        ) : (
          <InlineNotice variant="neutral">
            <span>
              {program
                ? "Connection denied. Nothing on that computer was changed."
                : "Connection denied. The installer cannot apply this setup."}
            </span>
          </InlineNotice>
        )}
      </output>
    );
  if (request.isError)
    return (
      <div className="p-5 sm:p-6">
        <InlineNotice variant="error" role="alert">
          <TriangleAlert aria-hidden />
          <InlineNoticeText>
            {program
              ? "This connection request is unavailable or expired. Start again from the Connect page."
              : "This connection request is unavailable or expired. Start the installer again."}
          </InlineNoticeText>
        </InlineNotice>
      </div>
    );
  if (!request.data)
    // The card's own layout with placeholders, so the request lands without
    // moving anything.
    return (
      <div aria-busy>
        <div className="space-y-3 p-4 sm:p-5">
          <CardHeading client={client} program={program} />
          <div className="rounded-lg border bg-muted/40 px-3 py-2">
            <p className="text-xs text-muted-foreground">
              {codeLabel(program)}
            </p>
            <div className="flex h-7 items-center">
              <Skeleton className="h-5 w-36" />
            </div>
          </div>
          <div className="flex h-5 items-center">
            <Skeleton className="h-4 w-72" />
          </div>
        </div>
        {/* Outside the spaced column, so it adds no gap. */}
        <output className="sr-only">Loading connection request…</output>
        <div className="flex flex-wrap gap-2 border-t bg-muted/20 px-4 py-3 sm:px-5">
          <Skeleton className="h-8 w-44" />
          <Skeleton className="h-8 w-16" />
        </div>
      </div>
    );
  // The installer's request names one app and system, which the page must
  // show; a program's rows are built from its request.
  const matches =
    props.rows !== undefined ||
    (request.data.clientId === props.clientId &&
      request.data.platform === props.platform);
  const requestedClientId = request.data.clientId;
  const requestedClientLabel =
    CONNECT_CLIENTS.find((c) => c.id === requestedClientId)?.label ??
    "another app";
  const several = rows.length > 1;
  const blockedRow = rows.find((row) => row.problem);
  // Approve stays off until every check passes; the tooltip names the first
  // one that does not, and what to do about it.
  const approveBlockedReason = !matches
    ? `Your terminal asked to connect ${requestedClientLabel} on ${platformLabels[toPlatformOption(request.data.platform)]}. Select the same app and operating system on this page, then approve.`
    : rows.length === 0
      ? "Every app in this request is already connected, so there is nothing to approve."
      : blockedRow
        ? several
          ? `${labelOf(blockedRow.clientId)}: ${blockedRow.problem}`
          : blockedRow.problem
        : !confirmed
          ? `Check that the code above matches the code ${codeSource(program)}, then select the checkbox to confirm it.`
          : rows.some((row) => !row.setupId)
            ? several
              ? "Preparing the setups. Approve turns on as soon as they are ready."
              : program
                ? "Preparing the setup. Approve turns on as soon as it is ready."
                : "Preparing the setup for your terminal. Approve turns on as soon as it is ready."
            : null;
  // Something is still on its way (a setup, or the decision being sent):
  // show it moving, so a disabled button does not read as stuck.
  const working =
    rows.some((row) => !row.setupId && !row.problem) || decision.isPending;
  const approveDisabledReason =
    approveBlockedReason ??
    (decision.isPending ? "Sending your decision…" : null);
  const approve = () =>
    decision.mutate(
      props.rows !== undefined
        ? {
            decision: "approve",
            setups: props.rows.map((row) => ({
              clientId: row.clientId,
              setupId: row.setupId as string,
            })),
          }
        : { decision: "approve", setupId: props.setupId as string },
      {
        // Tell the Connect page in another tab to show what's next.
        onSuccess: (result) => {
          if (result?.status === "approved") postConnected();
          onDecided?.(result?.status ?? "approved");
        },
        onError: () => onApproveRefused?.(),
      },
    );
  return (
    <div>
      <div className="space-y-3 p-4 sm:p-5">
        <CardHeading client={client} program={program} />
        <div className="flex flex-wrap items-end justify-between gap-x-4 gap-y-1 rounded-lg border bg-muted/40 px-3 py-2">
          <div className="min-w-0">
            <p className="text-xs text-muted-foreground">
              {codeLabel(program)}
            </p>
            <p className="break-all font-mono text-xl font-semibold tracking-wider">
              {request.data.userCode}
            </p>
          </div>
          {request.data.deviceName && (
            <p className="break-words pb-1 text-xs text-muted-foreground">
              <span>from </span>
              <span className="font-medium text-foreground">
                {request.data.deviceName}
              </span>
            </p>
          )}
        </div>
        <label
          htmlFor="confirm-connection-code"
          className="flex items-center gap-2.5 text-sm"
        >
          <Checkbox
            id="confirm-connection-code"
            checked={confirmed}
            onCheckedChange={(value) => setConfirmed(value === true)}
          />
          <span>{`This code matches the code ${codeSource(program, "my")}.`}</span>
        </label>
        {!matches && (
          <InlineNotice role="alert">
            <TriangleAlert aria-hidden />
            <InlineNoticeText>
              Select the requested client and operating system before approving.
            </InlineNoticeText>
          </InlineNotice>
        )}
        {details}
      </div>
      <div className="flex flex-wrap gap-2 border-t bg-muted/20 px-4 py-3 sm:px-5">
        <Tooltip>
          <TooltipTrigger asChild>
            {/* A disabled button gets no pointer or focus events, so this
                wrapper carries the reason. It stays mounted either way, so
                Approve keeps its identity and focus when it turns on. */}
            <span
              className="inline-flex"
              // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a tab stop only while the button inside is disabled, so its reason stays reachable
              tabIndex={approveDisabledReason ? 0 : undefined}
            >
              <Button
                size="sm"
                disabled={approveDisabledReason !== null}
                onClick={approve}
              >
                {/* The icon changes, not the width: Deny stays in place
                    when the setup is ready. */}
                {working ? (
                  <Loader2
                    aria-hidden
                    data-testid="approve-connection-progress"
                    className="animate-spin"
                  />
                ) : (
                  <Check aria-hidden />
                )}
                <span>Approve connection</span>
              </Button>
            </span>
          </TooltipTrigger>
          {approveDisabledReason && (
            <TooltipContent className="max-w-xs">
              {approveDisabledReason}
            </TooltipContent>
          )}
        </Tooltip>
        <Button
          size="sm"
          variant="outline"
          disabled={decision.isPending}
          onClick={() =>
            decision.mutate(
              { decision: "deny" },
              { onSuccess: () => onDecided?.("denied") },
            )
          }
        >
          <span>Deny</span>
        </Button>
      </div>
    </div>
  );
}

/** What is left to do inside the app itself once it is connected. */
function clientSteps(row: ApprovalRow): ReactNode {
  const { clientId, gateway, skillsSelected, proxySelected, mcpServerName } =
    row;
  const gatewaySelected = gateway !== null;
  if (clientId === "cursor")
    return (
      <ul className="list-disc space-y-1 pl-5 text-muted-foreground">
        {gatewaySelected && (
          <li>
            In Cursor, open Customize → MCPs and authenticate the gateway.
          </li>
        )}
        {skillsSelected && <li>Reload Cursor to see shared skills.</li>}
        {proxySelected && (
          <li>
            Quit and reopen Cursor to load its model settings. Add models under
            Settings → Models by their provider-qualified id, such as
            anthropic:&lt;model&gt;.
          </li>
        )}
      </ul>
    );
  if (clientId === "claude-desktop" && gatewaySelected)
    return <ClaudeDesktopGatewaySteps gatewayName={mcpServerName} />;
  return null;
}

function labelOf(clientId: string): string {
  return CONNECT_CLIENTS.find((c) => c.id === clientId)?.label ?? "your agent";
}

function CardHeading({
  client,
  program,
}: {
  client: ConnectClient | undefined;
  program: boolean;
}) {
  return (
    <div className="flex items-start gap-3">
      {client && <ClientIcon client={client} size={24} />}
      <div className="min-w-0 space-y-0.5">
        <h2 className="text-sm font-semibold">Confirm the connection</h2>
        <p className="text-sm text-muted-foreground">
          {program
            ? `Check the code matches the one ${PROGRAM_NAME} shows, then approve.`
            : "Check the code matches your terminal, then approve."}
        </p>
      </div>
    </div>
  );
}

/** What the code is called: the installer prints it in a terminal. */
function codeLabel(program: boolean): string {
  return program ? "Connection code" : "Terminal code";
}

/**
 * Where the code to compare is. The installer prints it in a terminal; the
 * `archestra` program shows it in its window, or in the terminal it was
 * started from, so its words name no place.
 */
function codeSource(program: boolean, owner: "my" | "your" = "your"): string {
  return program ? `${PROGRAM_NAME} shows` : `in ${owner} terminal`;
}
