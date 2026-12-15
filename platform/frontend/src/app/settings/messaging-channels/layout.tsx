"use client";

import { useEffect } from "react";
import { Badge } from "@/components/ui/badge";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { usePathname } from "@/lib/navigation";
import { useSetSettingsPageHeader } from "../layout";
import { ChannelEmptyState, StatusBadge } from "./_parts/channel-layout";
import {
  MessagingProvidersRow,
  useMessagingProviders,
} from "./_parts/messaging-providers";

/**
 * A provider's page. The settings sidebar lists the providers under
 * Messaging Channels, so this only names the open one and says whether it
 * works.
 */
export default function MessagingChannelSettingsLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const pathname = usePathname();
  const providers = useMessagingProviders();
  const current = providers.find((provider) => provider.href === pathname);
  const setPageHeader = useSetSettingsPageHeader();

  // The open provider is the page: name it, and say whether it works.
  // Primitives, not `current`: the provider list is rebuilt on every render.
  const id = current?.id;
  const label = current?.label;
  const active = current?.active;
  useEffect(() => {
    if (!id || !label) return;
    setPageHeader({
      title:
        id === "jira" ? (
          <span className="flex items-center gap-2">
            {label}
            <Tooltip>
              <TooltipTrigger asChild>
                <Badge variant="secondary" tabIndex={0}>
                  Beta
                </Badge>
              </TooltipTrigger>
              <TooltipContent>
                Jira messaging channels are under active development.
              </TooltipContent>
            </Tooltip>
          </span>
        ) : (
          label
        ),
      documentTitle: label,
      description: PROVIDER_DESCRIPTIONS[id],
      // No badge until the status is known: "Not set up" would be wrong for
      // a provider that works.
      status:
        active == null ? undefined : (
          <StatusBadge tone={active ? "success" : "neutral"}>
            {active ? "Active" : "Not set up"}
          </StatusBadge>
        ),
    });
    return () => setPageHeader(null);
  }, [id, label, active, setPageHeader]);

  if (providers.length === 0) {
    return (
      <ChannelEmptyState title="No messaging providers are available">
        Enable a messaging channel under Settings → Agents to configure its
        provider.
      </ChannelEmptyState>
    );
  }

  return (
    <div className="flex flex-col gap-6">
      <MessagingProvidersRow />
      {children}
    </div>
  );
}

const PROVIDER_DESCRIPTIONS: Record<string, string> = {
  slack: "Reach agents from Slack channels and direct messages.",
  "ms-teams": "Reach agents from Microsoft Teams chats and channels.",
  email: "Reach agents by email through a shared mailbox.",
  jira: "Reach agents from Jira issue comments.",
  telegram: "Reach agents through a Telegram bot.",
};
