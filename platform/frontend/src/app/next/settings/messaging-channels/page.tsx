"use client";

import { MessagesSquare } from "lucide-react";
import { useMessagingProviders } from "@/app/settings/messaging-channels/_parts/messaging-providers";
import { ChannelIcon } from "@/components/channel-icon";
import { Button } from "@/components/kit/button";
import { Chip } from "@/components/kit/chip";
import { EmptyCard } from "@/components/kit/empty-card";
import { RowList, RowListItem } from "@/components/kit/row-list";
import Link from "@/components/link";
import { usePageTitle } from "@/lib/hooks/use-page-title";
import { SettingsFrame } from "../_parts/settings-frame";
import { MESSAGING_CHANNELS_HREF } from "./_parts/provider-frame";

/**
 * The messaging providers this deployment offers, each with whether it works
 * and a link to its page. Which providers are offered is set on Agents.
 */
export default function NextMessagingChannelsPage() {
  usePageTitle("Messaging channels");
  const providers = useMessagingProviders();
  return (
    <SettingsFrame title="Messaging channels">
      {providers.length === 0 ? (
        <EmptyCard
          icon={MessagesSquare}
          title="No messaging providers are available"
          description="Turn a messaging channel on in the Agents settings to set up its provider."
          action={
            <Button variant="secondary" asChild>
              <Link href="/next/settings/agents">Agents settings</Link>
            </Button>
          }
        />
      ) : (
        <RowList aria-label="Messaging providers">
          {providers.map((provider) => (
            <RowListItem
              key={provider.id}
              href={`${MESSAGING_CHANNELS_HREF}/${provider.id}`}
              icon={<ChannelIcon channel={provider.id} className="size-4" />}
              title={
                <span className="flex min-w-0 items-center gap-2">
                  {provider.label}
                  {provider.active != null && (
                    <Chip
                      tone={provider.active ? "success" : "muted"}
                      dot={provider.active ? true : "hollow"}
                    >
                      {provider.active ? "Active" : "Not set up"}
                    </Chip>
                  )}
                </span>
              }
            />
          ))}
        </RowList>
      )}
    </SettingsFrame>
  );
}
