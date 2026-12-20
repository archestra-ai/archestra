"use client";

import { MESSAGING_CHANNEL_LABELS } from "@archestra/shared";
import JiraPage from "@/app/settings/messaging-channels/jira/page";
import { ProviderFrame } from "../_parts/provider-frame";

/** The provider's settings page on `/next`: its setup and sections in the kit. */
export default function NextJiraPage() {
  return (
    <ProviderFrame id="jira" label={MESSAGING_CHANNEL_LABELS["jira"]}>
      <JiraPage />
    </ProviderFrame>
  );
}
