"use client";

// The approval of `archestra login`: the program signs in, and nothing else
// is chosen here. The server builds each app's setup from its earlier one on
// that computer, or from the Connect page's defaults, and the program then
// connects every app with that one sign-in.

import { Check, CircleCheck, Loader2, TriangleAlert } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { InlineNotice, InlineNoticeText } from "@/components/ui/inline-notice";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { useSession } from "@/lib/auth/auth.query";
import {
  useClientConnection,
  useDecideClientConnection,
} from "@/lib/client-connection.query";
import { postConnected } from "@/lib/connect-signal";
import { PROGRAM_NAME } from "./connect-program.utils";

export function SignInApproval({ requestId }: { requestId: string }) {
  const request = useClientConnection(requestId);
  const decision = useDecideClientConnection(requestId);
  const { data: session } = useSession();
  const [confirmed, setConfirmed] = useState(false);
  const email = session?.user?.email;
  const computer = request.data?.deviceName ?? "that computer";

  if (decision.data)
    return (
      <output className="block p-5 text-sm sm:p-6">
        {decision.data.status === "approved" ? (
          <div className="flex items-start gap-3">
            <CircleCheck
              aria-hidden
              className="mt-0.5 size-5 shrink-0 text-emerald-600 dark:text-emerald-400"
            />
            <div className="space-y-1">
              <h2 className="text-base font-semibold leading-tight">
                Signed in
              </h2>
              <p className="text-muted-foreground">
                {`${PROGRAM_NAME} finishes connecting the apps on ${computer}. You can close this tab.`}
              </p>
            </div>
          </div>
        ) : (
          <InlineNotice variant="neutral">
            <InlineNoticeText>
              Sign-in denied. Nothing on that computer was changed.
            </InlineNoticeText>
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
            This sign-in request is unavailable or expired. Run archestra login
            again.
          </InlineNoticeText>
        </InlineNotice>
      </div>
    );

  const blockedReason = !request.data
    ? "Loading the sign-in request…"
    : !confirmed
      ? `Check that the code above matches the code ${PROGRAM_NAME} shows, then select the checkbox to confirm it.`
      : decision.isPending
        ? "Sending your decision…"
        : null;

  return (
    <div aria-busy={!request.data}>
      <div className="space-y-3 p-4 sm:p-5">
        <div className="space-y-0.5">
          <h2 className="text-sm font-semibold">Confirm the sign-in</h2>
          <p className="text-sm text-muted-foreground">
            {`Check the code matches the one ${PROGRAM_NAME} shows, then approve.`}
          </p>
        </div>
        <div className="flex flex-wrap items-end justify-between gap-x-4 gap-y-1 rounded-lg border bg-muted/40 px-3 py-2">
          <div className="min-w-0">
            <p className="text-xs text-muted-foreground">Sign-in code</p>
            {request.data ? (
              <p className="break-all font-mono text-xl font-semibold tracking-wider">
                {request.data.userCode}
              </p>
            ) : (
              <div className="flex h-7 items-center">
                <Skeleton className="h-5 w-36" />
              </div>
            )}
          </div>
          {request.data?.deviceName && (
            <p className="break-words pb-1 text-xs text-muted-foreground">
              <span>from </span>
              <span className="font-medium text-foreground">
                {request.data.deviceName}
              </span>
            </p>
          )}
        </div>
        <label
          htmlFor="confirm-sign-in-code"
          className="flex items-center gap-2.5 text-sm"
        >
          <Checkbox
            id="confirm-sign-in-code"
            checked={confirmed}
            disabled={!request.data}
            onCheckedChange={(value) => setConfirmed(value === true)}
          />
          <span>{`This code matches the code ${PROGRAM_NAME} shows.`}</span>
        </label>
        <p className="text-sm text-muted-foreground">
          {email
            ? `${PROGRAM_NAME} on ${computer} signs in as ${email} and connects its apps with that sign-in.`
            : `${PROGRAM_NAME} on ${computer} signs in as you and connects its apps with that sign-in.`}
        </p>
      </div>
      <div className="flex flex-wrap gap-2 border-t bg-muted/20 px-4 py-3 sm:px-5">
        <Tooltip>
          <TooltipTrigger asChild>
            {/* A disabled button gets no pointer or focus events, so this
                wrapper carries the reason. */}
            <span
              className="inline-flex"
              // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a tab stop only while the button inside is disabled, so its reason stays reachable
              tabIndex={blockedReason ? 0 : undefined}
            >
              <Button
                size="sm"
                disabled={blockedReason !== null}
                onClick={() =>
                  decision.mutate(
                    { decision: "approve", signIn: true },
                    {
                      // Tell the Connect page in another tab to show what's next.
                      onSuccess: (result) => {
                        if (result?.status === "approved") postConnected();
                      },
                    },
                  )
                }
              >
                {decision.isPending ? (
                  <Loader2 aria-hidden className="animate-spin" />
                ) : (
                  <Check aria-hidden />
                )}
                <span>Approve sign-in</span>
              </Button>
            </span>
          </TooltipTrigger>
          {blockedReason && (
            <TooltipContent className="max-w-xs">
              {blockedReason}
            </TooltipContent>
          )}
        </Tooltip>
        <Button
          size="sm"
          variant="outline"
          disabled={decision.isPending || !request.data}
          onClick={() => decision.mutate({ decision: "deny" })}
        >
          <span>Deny</span>
        </Button>
      </div>
    </div>
  );
}
