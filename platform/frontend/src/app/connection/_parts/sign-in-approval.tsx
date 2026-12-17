"use client";

// The approval of the app's sign-in, in the Connect page's main card: the
// app (or `archestra login`) opens the page with its request, and the person
// approves it here. Nothing else is chosen: what the app connects is chosen
// in the app, for every agent at once. The server builds each agent's setup,
// and the app then connects every agent with that one sign-in.
//
// It takes the place of the card's headline, actions and line, each with its
// own: the code, the answer, and who signs in. The card keeps its shape.

import { Check, Loader2 } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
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
import { PROGRAM_NAME } from "../connect-program.utils";
import { HeadlineSlot } from "./headline-slot";

/**
 * Why a request the page was opened for cannot be approved here, as the
 * card's headline says it; null for one that can, or while it loads.
 */
export function useSignInRequestProblem(
  requestId: string | null,
): string | null {
  const request = useClientConnection(requestId ?? "");
  if (!requestId) return null;
  if (request.isError) return "This sign-in request expired";
  // Only a sign-in is approved here. An older app asks to approve each
  // agent's setup, which this page no longer does.
  if (request.data && !(request.data.kind === "batch" && request.data.signIn))
    return "This request needs a newer app";
  return null;
}

export function SignInApproval({
  requestId,
  headline,
  onApproved,
  onDenied,
}: {
  requestId: string;
  /** The card's headline, whose room the code takes. */
  headline: string;
  /** The person approved: the app signs in and connects its agents. */
  onApproved: () => void;
  onDenied: () => void;
}) {
  const request = useClientConnection(requestId);
  const decision = useDecideClientConnection(requestId);
  const { data: session } = useSession();
  const [confirmed, setConfirmed] = useState(false);
  const email = session?.user?.email;
  const computer = request.data?.deviceName ?? "that computer";

  const blockedReason = !request.data
    ? "Loading the sign-in request…"
    : !confirmed
      ? `Check that the code matches the code ${PROGRAM_NAME} shows on ${computer}, then select the checkbox to confirm it.`
      : decision.isPending
        ? "Sending your decision…"
        : null;

  return (
    <section aria-labelledby="connect-hero-title" aria-busy={!request.data}>
      {/* Where the headline is: the code to check, and where it comes from. */}
      <HeadlineSlot headline={headline}>
        <div className="flex min-h-9 flex-wrap items-baseline gap-x-4 gap-y-1">
          <h2 id="connect-hero-title" className="sr-only">
            Approve the sign-in
          </h2>
          {request.data ? (
            <p className="font-mono text-2xl font-semibold tracking-wider break-all md:text-3xl">
              {request.data.userCode}
            </p>
          ) : (
            <Skeleton className="h-8 w-44 self-center" />
          )}
          <p className="text-sm text-muted-foreground">
            <span>Sign-in code</span>
            {request.data?.deviceName && (
              <span>
                {" from "}
                <span className="font-medium text-foreground">
                  {request.data.deviceName}
                </span>
              </span>
            )}
          </p>
        </div>
      </HeadlineSlot>
      {/* Where the actions are: the check of the code, then the answer. */}
      <div className="mt-6 flex min-h-9 flex-wrap items-center gap-x-2 gap-y-2">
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
                disabled={blockedReason !== null}
                onClick={() =>
                  decision.mutate(
                    { decision: "approve", signIn: true },
                    {
                      onSuccess: (result) => {
                        if (result?.status !== "approved") return;
                        // Tell any other open Connect page, and this one.
                        postConnected();
                        onApproved();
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
          variant="ghost"
          disabled={decision.isPending || !request.data}
          onClick={() =>
            decision.mutate({ decision: "deny" }, { onSuccess: onDenied })
          }
        >
          <span>Deny</span>
        </Button>
        <label
          htmlFor="confirm-sign-in-code"
          className="flex items-center gap-2 pl-1 text-sm"
        >
          <Checkbox
            id="confirm-sign-in-code"
            checked={confirmed}
            disabled={!request.data}
            onCheckedChange={(value) => setConfirmed(value === true)}
          />
          <span>Code matches</span>
        </label>
      </div>
      {/* Where the line is: who signs in, and what follows. */}
      <p className="mt-3 truncate text-sm text-muted-foreground">
        {email ? `The app signs in as ${email}.` : "The app signs in as you."}
      </p>
    </section>
  );
}
