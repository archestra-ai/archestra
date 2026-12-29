"use client";

import { MessageCircle, ShieldCheck } from "lucide-react";
import { openAppaUrl } from "@/app/openappa/_parts/overview-setup-cards";
import { useOpenAppaSetupState } from "@/app/openappa/_parts/use-openappa-setup-state";
import { Button } from "@/components/kit/button";
import { SetupSteps } from "@/components/kit/setup-steps";
import { Tooltip } from "@/components/kit/tooltip";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { AskSection } from "./_parts/ask-section";
import { ChatButton } from "./_parts/chat-button";
import { DecidesSection } from "./_parts/decides-section";
import { GuardrailsPage } from "./_parts/guardrails-page";
import { HealthSection } from "./_parts/health-section";
import { OverviewActions } from "./_parts/overview-actions";
import { ServersSection } from "./_parts/servers-section";
import { SyncNotice } from "./_parts/sync-notice";

/**
 * /next: the Guardrails overview. Until a policy is saved it is only that
 * first step; after, the ways into the configuration agent, how the policy
 * decides, its health, and the MCP servers it covers.
 */
export default function NextGuardrailsOverviewPage() {
  const { isFresh } = useOpenAppaSetupState();
  return (
    <GuardrailsPage
      tab="overview"
      actions={isFresh === false && <OverviewActions />}
    >
      {isFresh === true && <FirstStep />}
      {isFresh === false && (
        <>
          <SyncNotice />
          <AskSection />
          <DecidesSection />
          <HealthSection />
          <ServersSection />
        </>
      )}
    </GuardrailsPage>
  );
}

/** The one step of a fresh organization: a policy, made in chat. */
function FirstStep() {
  const { data: canEdit } = useHasPermissions({ guardrailsPolicy: ["update"] });
  return (
    <SetupSteps
      steps={[
        {
          id: "policy",
          icon: <ShieldCheck aria-hidden />,
          title: "Turn on the guardrail",
          description: canEdit
            ? "Create your policy in chat; saving it turns enforcement on."
            : "Ask an administrator to create the policy.",
          done: false,
          action: (variant) => (
            <>
              <Button asChild variant="ghost">
                <a
                  href={openAppaUrl("/how-it-works")}
                  target="_blank"
                  rel="noreferrer"
                >
                  How it works
                </a>
              </Button>
              {canEdit ? (
                <ChatButton
                  variant={variant}
                  subject={{ kind: "prompt", promptKey: "setUpPolicy" }}
                >
                  <MessageCircle aria-hidden />
                  <span>Create my policy</span>
                </ChatButton>
              ) : (
                <Tooltip content="Ask an administrator to turn on the guardrail.">
                  <Button type="button" variant={variant} aria-disabled>
                    <MessageCircle aria-hidden />
                    <span>Create my policy</span>
                  </Button>
                </Tooltip>
              )}
            </>
          ),
        },
      ]}
    />
  );
}
