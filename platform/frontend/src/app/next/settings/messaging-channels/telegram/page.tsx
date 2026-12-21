"use client";

import { MESSAGING_CHANNEL_LABELS } from "@archestra/shared";
import TelegramPage from "@/app/settings/messaging-channels/telegram/page";
import { ProviderFrame } from "../_parts/provider-frame";

/** The provider's settings page on `/next`: its setup and sections in the kit. */
export default function NextTelegramPage() {
  return (
    <ProviderFrame id="telegram" label={MESSAGING_CHANNEL_LABELS["telegram"]}>
      <TelegramPage />
    </ProviderFrame>
  );
}
