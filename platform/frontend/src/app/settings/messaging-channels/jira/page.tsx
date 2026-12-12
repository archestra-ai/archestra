"use client";

import {
  type archestraApiTypes,
  DocsPage,
  MESSAGING_CHANNEL_LABELS,
} from "@archestra/shared";
import { useState } from "react";
import { QueryLoadError } from "@/components/query-load-error";
import { Skeleton } from "@/components/ui/skeleton";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { useJiraChatOpsConfig } from "@/lib/chatops/jira.query";
import { getFrontendDocsUrl } from "@/lib/docs/docs";
import { ChannelPage } from "../_parts/channel-page";
import { CredentialField } from "../_parts/credential-field";
import { SetupStep } from "../_parts/setup-step";
import { ConnectJiraBotStep, JiraBotsSection } from "./jira-bots-section";
import { JiraProjectBindings } from "./jira-project-bindings";
import { JiraSetupDialog } from "./jira-setup-dialog";

type JiraConfig = archestraApiTypes.GetJiraChatOpsConfigResponses["200"];

export default function JiraPage() {
  const config = useJiraChatOpsConfig();
  const { data: canEdit = false } = useHasPermissions({
    organizationSettings: ["update"],
  });

  if (config.isLoading) return <Skeleton className="h-56 w-full" />;
  if (config.isError || !config.data) {
    return (
      <QueryLoadError
        title="Could not load Jira configuration"
        error={config.error}
        onRetry={() => void config.refetch()}
      />
    );
  }

  const siteSaved = !!config.data.id;
  const hasBots = config.data.bots.length > 0;

  return (
    <ChannelPage
      providerLabel={MESSAGING_CHANNEL_LABELS.jira}
      docsUrl={getFrontendDocsUrl(DocsPage.PlatformJira)}
      setupDone={siteSaved && hasBots}
      steps={
        <>
          <JiraSiteStep config={config.data} canEdit={canEdit} />
          <ConnectJiraBotStep config={config.data} canEdit={canEdit} />
        </>
      }
    >
      {hasBots && (
        <>
          <JiraBotsSection config={config.data} canEdit={canEdit} />
          <JiraProjectBindings bots={config.data.bots} canEdit={canEdit} />
        </>
      )}
    </ChannelPage>
  );
}

/** The first step: which Jira Cloud site, and how its events arrive. */
function JiraSiteStep({
  config,
  canEdit,
}: {
  config: JiraConfig;
  canEdit: boolean;
}) {
  const [setupOpen, setSetupOpen] = useState(false);
  const saved = !!config.id;
  const openSetup = canEdit ? () => setSetupOpen(true) : undefined;

  return (
    <>
      <SetupStep
        title="Setup Jira"
        description="Connect your Jira Cloud site and choose how its comment events arrive: polled every minute, or sent to a webhook"
        done={saved}
        ctaLabel={canEdit ? "Setup Jira" : undefined}
        onAction={openSetup}
        doneActionLabel="Reconfigure"
        onDoneAction={openSetup}
      >
        <div className="flex flex-wrap items-center gap-4">
          <CredentialField
            label="Site URL"
            value={saved ? config.siteUrl : undefined}
          />
          <CredentialField
            label="Event delivery"
            value={
              saved ? EVENT_DELIVERY_LABELS[config.ingressMode] : undefined
            }
          />
          {saved && config.ingressMode !== "poll" && (
            <CredentialField
              label="Webhook URL"
              value={config.webhookUrl ?? undefined}
            />
          )}
          {saved && (
            <CredentialField
              label="Jira events"
              value={config.enabled ? "Receiving" : "Paused"}
            />
          )}
        </div>
      </SetupStep>
      {setupOpen && (
        <JiraSetupDialog
          key={config.id ?? "new"}
          config={config}
          onClose={() => setSetupOpen(false)}
        />
      )}
    </>
  );
}

const EVENT_DELIVERY_LABELS: Record<JiraConfig["ingressMode"], string> = {
  poll: "Polling",
  hmac: "Signed webhook",
  automation: "Automation web request",
};
