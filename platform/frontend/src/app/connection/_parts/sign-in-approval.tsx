"use client";

// The approval of the app's sign-in, in the Connect page's main card: the
// app (or `archestra login`) opens the page with its request, and the person
// approves it here. Nothing else is chosen: what the app connects is chosen
// in the app, for every agent at once. The server builds each agent's setup,
// and the app then connects every agent with that one sign-in.
//
// It takes the place of the card's headline, actions and line: the code
// with where it comes from and who signs in, then the answer.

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
import {
  useClientConnection,
  useDecideClientConnection,
} from "@/lib/client-connection.query";
import { postConnected } from "@/lib/connect-signal";
import { PROGRAM_NAME } from "../connect-program.utils";
import { HEADLINE } from "./headline-slot";

/**
 * A request that is gone: answered already, or past its time. The page then
 * goes on as the Connect page with no request.
 */
export const CONNECTION_REQUEST_EXPIRED = "Connection request expired";

/**
 * Why a request the page was opened for cannot be approved here, as the
 * card's headline says it; null for one that can, or while it loads.
 */
export function useSignInRequestProblem(
  requestId: string | null,
): string | null {
  const request = useClientConnection(requestId ?? "");
  if (!requestId) return null;
  if (request.isError) return CONNECTION_REQUEST_EXPIRED;
  // Only a sign-in is approved here. An older app asks to approve each
  // agent's setup, which this page no longer does.
  if (request.data && !(request.data.kind === "batch" && request.data.signIn))
    return "This request needs a newer app";
  return null;
}

/** The computer of a sign-in the person approved, as its request named it. */
export interface ApprovedComputer {
  name: string | null;
  platform: "macos" | "linux" | "windows" | null;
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
  /**
   * The person approved: the app on that computer signs in and connects its
   * agents.
   */
  onApproved: (computer: ApprovedComputer) => void;
  onDenied: () => void;
}) {
  const request = useClientConnection(requestId);
  const decision = useDecideClientConnection(requestId);
  const [confirmed, setConfirmed] = useState(false);
  const computer = request.data?.deviceName ?? "that computer";

  const blockedReason = !request.data
    ? "Loading the sign-in request…"
    : !confirmed
      ? `Check that the code matches the code ${PROGRAM_NAME} shows on ${computer}, then select the checkbox to confirm it.`
      : decision.isPending
        ? "Sending your decision…"
        : null;

  return (
    // The card's own lines keep their room under the approval, so the card
    // is never shorter than it is without a request. The approval has more
    // to show, at a size that reads, so the card is taller while it asks.
    <section
      aria-labelledby="connect-hero-title"
      aria-busy={!request.data}
      className="grid grid-cols-[minmax(0,1fr)]"
    >
      <div aria-hidden className="invisible [grid-area:1/1]">
        <p className={HEADLINE}>{headline}</p>
        <div className="mt-6 h-9" />
        <div className="mt-3 h-5" />
      </div>
      <div className="min-w-0 [grid-area:1/1]">
        {/* The code to check, then the computer it connects. */}
        <div className="min-w-0">
          <h2 id="connect-hero-title" className="sr-only">
            Approve the sign-in
          </h2>
          {request.data ? (
            <p className="font-mono text-2xl font-semibold tracking-wider break-all md:text-3xl">
              {request.data.userCode}
            </p>
          ) : (
            <div className="flex h-8 items-center md:h-9">
              <Skeleton className="h-7 w-44" />
            </div>
          )}
          <p className="mt-1 text-sm text-muted-foreground">
            <span>Connect </span>
            {request.data?.deviceName ? (
              <span className="font-medium text-foreground">
                {request.data.deviceName}
              </span>
            ) : (
              <span>this computer</span>
            )}
            <span>.</span>
          </p>
        </div>
        {/* The answer: the check of the code, then the buttons. */}
        <div className="mt-6">
          <label
            htmlFor="confirm-sign-in-code"
            className="flex items-center gap-2 text-sm"
          >
            <Checkbox
              id="confirm-sign-in-code"
              checked={confirmed}
              disabled={!request.data}
              onCheckedChange={(value) => setConfirmed(value === true)}
            />
            <span>Code matches</span>
          </label>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <Tooltip>
              <TooltipTrigger asChild>
                {/* A disabled button gets no pointer or focus events, so
                    this wrapper carries the reason. */}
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
                            onApproved({
                              name: request.data?.deviceName ?? null,
                              platform: request.data?.platform ?? null,
                            });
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
                    <span>Connect this computer</span>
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
          </div>
        </div>
      </div>
    </section>
  );
}
