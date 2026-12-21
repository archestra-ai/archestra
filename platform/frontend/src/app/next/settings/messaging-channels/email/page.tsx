"use client";

import { MESSAGING_CHANNEL_LABELS } from "@archestra/shared";
import EmailPage from "@/app/settings/messaging-channels/email/page";
import { ProviderFrame } from "../_parts/provider-frame";

/** The provider's settings page on `/next`: its setup and sections in the kit. */
export default function NextEmailPage() {
  return (
    <ProviderFrame id="email" label={MESSAGING_CHANNEL_LABELS["email"]}>
      <EmailPage />
    </ProviderFrame>
  );
}
