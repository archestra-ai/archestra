"use client";

import { MESSAGING_CHANNEL_LABELS } from "@archestra/shared";
import SlackPage from "@/app/settings/messaging-channels/slack/page";
import { ProviderFrame } from "../_parts/provider-frame";

/** The provider's settings page on `/next`: its setup and sections in the kit. */
export default function NextSlackPage() {
  return (
    <ProviderFrame id="slack" label={MESSAGING_CHANNEL_LABELS["slack"]}>
      <SlackPage />
    </ProviderFrame>
  );
}
