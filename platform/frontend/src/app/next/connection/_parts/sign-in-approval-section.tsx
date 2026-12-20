"use client";

import { useState } from "react";
import { Button } from "@/components/kit/button";
import { Card } from "@/components/kit/card";
import { Checkbox } from "@/components/kit/checkbox";
import { Notice } from "@/components/kit/notice";
import { Section } from "@/components/kit/section";
import { Skeleton } from "@/components/kit/skeleton";
import {
  useClientConnection,
  useDecideClientConnection,
} from "@/lib/client-connection.query";
import { postConnected } from "@/lib/connect-signal";
import {
  type ApprovedComputer,
  useSignInRequestProblem,
} from "../../../connection/_parts/sign-in-approval";
import { PROGRAM_NAME } from "../../../connection/connect-program.utils";

/**
 * The app (or `archestra login`) opened the page with its sign-in request:
 * the code to check against the one the app shows, then Connect or Deny.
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
  const [confirmed, setConfirmed] = useState(false);
  const [tried, setTried] = useState(false);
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

  const mismatch = `Check that the code matches the one ${PROGRAM_NAME} shows on ${computer ?? "that computer"}.`;
  const approve = () => {
    setTried(true);
    if (!confirmed || !request.data) return;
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
    );
  };

  return (
    <Section title="Approve sign-in">
      <Card aria-busy={!request.data} className="flex flex-col gap-4">
        <div className="flex flex-col gap-1">
          {request.data ? (
            <p className="font-mono text-2xl leading-8 font-medium tracking-wider break-all text-strong">
              {request.data.userCode}
            </p>
          ) : (
            <Skeleton className="h-8 w-44" />
          )}
          <p className="text-sm text-muted-foreground">
            {computer ? (
              <>
                <span>Connect </span>
                <span className="font-medium text-foreground">{computer}</span>
                <span>.</span>
              </>
            ) : (
              <span>Connect this computer.</span>
            )}
          </p>
        </div>
        <div className="flex flex-col gap-1">
          <Checkbox
            label="Code matches"
            checked={confirmed}
            disabled={!request.data}
            aria-invalid={tried && !confirmed ? true : undefined}
            onCheckedChange={(value) => {
              setConfirmed(value === true);
              setTried(false);
            }}
          />
          {tried && !confirmed && (
            <p role="alert" className="text-xs text-danger">
              {mismatch}
            </p>
          )}
        </div>
        <div className="flex flex-wrap items-center justify-end gap-2">
          <Button
            variant="ghost"
            disabled={decision.isPending || !request.data}
            onClick={() =>
              decision.mutate(
                { decision: "deny" },
                { onSuccess: () => setDenied(true) },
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
