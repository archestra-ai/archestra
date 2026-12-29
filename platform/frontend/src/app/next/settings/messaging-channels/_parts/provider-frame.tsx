"use client";

import { DocsPage } from "@archestra/shared";
import type { ReactNode } from "react";
import { ChannelVariantProvider } from "@/app/settings/messaging-channels/_parts/channel-variant.context";
import { useMessagingProviders } from "@/app/settings/messaging-channels/_parts/messaging-providers";
import { Chip } from "@/components/kit/chip";
import { PageTitle } from "@/components/kit/page-header";
import { SectionStack } from "@/components/kit/section";
import { getFrontendDocsUrl } from "@/lib/docs/docs";
import { usePageTitle } from "@/lib/hooks/use-page-title";
import { DocsButton, SettingsFrame } from "../../_parts/settings-frame";

export const MESSAGING_CHANNELS_HREF = "/next/settings/messaging-channels";

export type ProviderId = ReturnType<typeof useMessagingProviders>[number]["id"];

/**
 * A messaging provider's page on `/next`: a back pill to Messaging channels,
 * the provider's name with whether it works, its docs on the page bar, and
 * the provider's own setup and sections drawn with the kit.
 */
export function ProviderFrame({
  id,
  label,
  children,
}: {
  id: ProviderId;
  /** What this organization calls the channel. */
  label: string;
  children: ReactNode;
}) {
  usePageTitle(label);
  const provider = useMessagingProviders().find((each) => each.id === id);
  const active = provider?.active;
  return (
    <SettingsFrame
      back={{ label: "Messaging channels", href: MESSAGING_CHANNELS_HREF }}
      actions={<DocsButton href={DOCS[id]} label={`How to set up ${label}`} />}
    >
      <SectionStack>
        <PageTitle
          title={label}
          chips={
            (active != null || id === "jira") && (
              <>
                {/* No status until it is known: "Not set up" would be
                    wrong for a provider that works. */}
                {active != null && (
                  <Chip
                    tone={active ? "success" : "muted"}
                    dot={active ? true : "hollow"}
                  >
                    {active ? "Active" : "Not set up"}
                  </Chip>
                )}
                {id === "jira" && <Chip tone="muted">Beta</Chip>}
              </>
            )
          }
        />
        <ChannelVariantProvider variant="kit">
          <div className="flex flex-col gap-8">{children}</div>
        </ChannelVariantProvider>
      </SectionStack>
    </SettingsFrame>
  );
}

const DOCS: Record<ProviderId, string | null> = {
  slack: getFrontendDocsUrl(DocsPage.PlatformSlack),
  "ms-teams": getFrontendDocsUrl("agents/triggers-and-channels/ms-teams"),
  telegram: getFrontendDocsUrl("agents/triggers-and-channels/telegram"),
  jira: getFrontendDocsUrl(DocsPage.PlatformJira),
  email: getFrontendDocsUrl(DocsPage.PlatformAgentTriggersEmail),
};
