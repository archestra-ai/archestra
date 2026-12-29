"use client";

import { useState } from "react";
import { Button } from "@/components/kit/button";
import { Card } from "@/components/kit/card";
import { Notice } from "@/components/kit/notice";
import { Section } from "@/components/kit/section";
import { Skeleton } from "@/components/kit/skeleton";
import {
  useClientConnection,
  useDecideClientConnection,
} from "@/lib/client-connection.query";
import { postConnected } from "@/lib/connect-signal";
import { followLoopbackRedirect } from "@/lib/utils/loopback-redirect";
import {
  type ApprovedComputer,
  useSignInRequestProblem,
} from "../../../connection/_parts/sign-in-approval";
import { PROGRAM_NAME } from "../../../connection/connect-program.utils";

/**
 * The app (or `archestra login`) opened the page with its sign-in request:
 * the computer that asks, a warning when it started from another network,
 * then Connect or Deny. Either answer hands the browser back to the app.
 * Nothing else is chosen here; the app connects every agent it finds.
 */
export function SignInApprovalSection({
  requestId,
  onApproved,
}: {
  requestId: string;
  onApproved: (computer: ApprovedComputer) => void;
}) {
  const request = useClientConnection(requestId);
  const decision = useDecideClientConnection(requestId);
  const unanswerable = useSignInRequestProblem(requestId);
  const [denied, setDenied] = useState(false);
  const computer = request.data?.deviceName ?? null;
  const problem = denied ? "Sign-in denied" : unanswerable;

  if (problem) {
    return (
      <Section title="Approve sign-in">
        <Notice tone={denied ? "info" : "warning"} title={problem}>
          {denied
            ? `${computer ?? "The computer"} was not connected.`
            : `Update the ${PROGRAM_NAME} app on ${computer ?? "that computer"} and sign in again.`}
        </Notice>
      </Section>
    );
  }

  const approve = () => {
    if (!request.data) return;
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
          // Then hand the approval to the app, which finishes the sign-in.
          followLoopbackRedirect(result.redirectTo);
        },
      },
    );
  };

  return (
    <Section title="Approve sign-in">
      <Card aria-busy={!request.data} className="flex flex-col gap-4">
        <div className="flex flex-col gap-1">
          {request.data ? (
            <p className="text-base font-medium break-words text-strong">
              {computer ? `Connect ${computer}` : "Connect this computer"}
            </p>
          ) : (
            <Skeleton className="h-6 w-44" />
          )}
          {!request.data?.startedElsewhere && (
            <p className="text-sm text-muted-foreground">
              Approve only if you started this sign-in on that computer.
            </p>
          )}
        </div>
        {request.data?.startedElsewhere && (
          // The program reached Archestra from another address than this
          // browser: someone else may have started it and sent the link.
          <Notice tone="warning" title="Started from another network">
            Approve only if you started it on that computer.
          </Notice>
        )}
        <div className="flex flex-wrap items-center justify-end gap-2">
          <Button
            variant="ghost"
            disabled={decision.isPending || !request.data}
            onClick={() =>
              decision.mutate(
                { decision: "deny" },
                {
                  onSuccess: (result) => {
                    setDenied(true);
                    // The app stops waiting.
                    followLoopbackRedirect(result?.redirectTo);
                  },
                },
              )
            }
          >
            Deny
          </Button>
          <Button
            variant="primary"
            disabled={decision.isPending || !request.data}
            onClick={approve}
          >
            {decision.isPending ? "Connecting…" : "Connect this computer"}
          </Button>
        </div>
      </Card>
    </Section>
  );
}
