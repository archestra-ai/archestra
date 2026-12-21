"use client";

import { MESSAGING_CHANNEL_LABELS } from "@archestra/shared";
import MsTeamsPage from "@/app/settings/messaging-channels/ms-teams/page";
import { ProviderFrame } from "../_parts/provider-frame";

/** The provider's settings page on `/next`: its setup and sections in the kit. */
export default function NextMsTeamsPage() {
  return (
    <ProviderFrame id="ms-teams" label={MESSAGING_CHANNEL_LABELS["ms-teams"]}>
      <MsTeamsPage />
    </ProviderFrame>
  );
}
