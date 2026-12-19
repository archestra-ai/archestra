"use client";

// The approval of the app's sign-in, in the Connect page's main card: the
// app (or `archestra login`) opens the page with its request, and the person
// approves it here. Nothing else is chosen: what the app connects is chosen
// in the app, for every agent at once. The server builds each agent's setup,
// and the app then connects every agent with that one sign-in.
//
// It takes the place of the card's headline, actions and line: the computer
// that asks, then the answer. Nothing is compared between the computer and
// the page: the answer goes back to the app on this computer only (a
// redirect to the address it listens on), so a request started elsewhere
// gets nothing from it.

import { Check, Loader2, TriangleAlert } from "lucide-react";
import { Button } from "@/components/ui/button";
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
import { followLoopbackRedirect } from "@/lib/utils/loopback-redirect";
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
  /** The card's headline, whose room the approval takes. */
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

  const blockedReason = !request.data
    ? "Loading the sign-in request…"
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
        {/* The computer that asks. */}
        <div className="min-w-0">
          <h2 id="connect-hero-title" className="sr-only">
            Approve the sign-in
          </h2>
          {request.data ? (
            <p className="text-2xl font-semibold break-words md:text-3xl">
              <span>Connect </span>
              {request.data.deviceName ? (
                <span>{request.data.deviceName}</span>
              ) : (
                <span>this computer</span>
              )}
            </p>
          ) : (
            <div className="flex h-8 items-center md:h-9">
              <Skeleton className="h-7 w-44" />
            </div>
          )}
          {request.data?.startedElsewhere ? (
            // The program reached Archestra from another address than this
            // browser: someone else may have started it and sent the link.
            <InlineNotice variant="warning" className="mt-3">
              <TriangleAlert aria-hidden />
              <InlineNoticeText>
                This sign-in was started from another network. Approve only if
                you started it on that computer.
              </InlineNoticeText>
            </InlineNotice>
          ) : (
            <p className="mt-1 text-sm text-muted-foreground">
              Approve only if you started this sign-in on that computer.
            </p>
          )}
        </div>
        {/* The answer. */}
        <div className="mt-6">
          <div className="flex flex-wrap items-center gap-2">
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
                            // Then hand the approval to the app, which
                            // finishes the sign-in.
                            followLoopbackRedirect(result.redirectTo);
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
                decision.mutate(
                  { decision: "deny" },
                  {
                    onSuccess: (result) => {
                      onDenied();
                      // The app stops waiting.
                      followLoopbackRedirect(result?.redirectTo);
                    },
                  },
                )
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
