"use client";

import {
  MESSAGING_CHANNEL_LABELS,
  type MessagingChannelId,
} from "@archestra/shared";
import { useEffect, useRef } from "react";
import { ChannelIcon } from "@/components/channel-icon";
import Link from "@/components/link";
import { SectionSubnavLink } from "@/components/section-nav";
import { useMessagingChannelCatalog } from "@/lib/integration-overrides";
import { usePathname } from "@/lib/navigation";
import { cn } from "@/lib/utils/tailwind";
import { useTriggerStatuses } from "./use-trigger-statuses";

/** The providers this deployment offers, each with its page and whether it works. */
export function useMessagingProviders() {
  const catalog = useMessagingChannelCatalog();
  const statuses = useTriggerStatuses();
  return CHAT_PROVIDER_IDS.filter(
    (id) =>
      !catalog.isHidden(id) &&
      (id !== "telegram" || statuses.telegramAvailable),
  ).map((id) => ({
    id,
    label: MESSAGING_CHANNEL_LABELS[id],
    href: providerHref(id),
    active:
      id === "ms-teams"
        ? statuses.msTeams
        : id === "slack"
          ? statuses.slack
          : id === "telegram"
            ? statuses.telegram
            : id === "jira"
              ? statuses.jira
              : statuses.email,
  }));
}

/**
 * The provider whose page is open although the organization turned its
 * channel off, or null. Such a page is no longer listed, but its address
 * still opens for anyone who kept it.
 */
export function useTurnedOffMessagingProvider(): MessagingChannelId | null {
  const pathname = usePathname();
  const catalog = useMessagingChannelCatalog();
  return (
    CHAT_PROVIDER_IDS.find(
      (id) => pathname === providerHref(id) && catalog.isHidden(id),
    ) ?? null
  );
}

/** The providers listed under Messaging Channels in the settings sidebar. */
export function MessagingProvidersSubnav() {
  const pathname = usePathname();
  const providers = useMessagingProviders();
  return (
    <div className="flex flex-col gap-0.5 pb-1">
      {providers.map((provider) => (
        <SectionSubnavLink
          key={provider.id}
          href={provider.href}
          active={pathname === provider.href}
          icon={<ChannelIcon channel={provider.id} className="size-4" />}
          label={provider.label}
          status={
            provider.active
              ? { label: "Active", ok: true }
              : { label: "Not set up", ok: false }
          }
        />
      ))}
    </div>
  );
}

/**
 * The same providers as a row, for widths where the settings sidebar is a
 * scrolling strip without room for its subnav.
 */
export function MessagingProvidersRow() {
  const pathname = usePathname();
  const providers = useMessagingProviders();
  // The row scrolls sideways on a phone. Bring the open provider's chip into
  // it, or the page opens on a row that does not show where the reader is.
  // Again when the list changes: a provider can join it once its status loads.
  const currentChip = useRef<HTMLAnchorElement>(null);
  const providerCount = providers.length;
  useEffect(() => {
    currentChip.current?.scrollIntoView({ block: "nearest", inline: "center" });
  }, [pathname, providerCount]);
  return (
    <nav
      aria-label="Messaging providers"
      className="flex gap-2 overflow-x-auto lg:hidden"
    >
      {providers.map((provider) => (
        <Link
          key={provider.id}
          href={provider.href}
          ref={pathname === provider.href ? currentChip : undefined}
          aria-current={pathname === provider.href ? "page" : undefined}
          className={cn(
            "flex shrink-0 items-center gap-2 rounded-md border px-3 py-1.5 text-sm",
            pathname === provider.href
              ? "bg-accent font-medium text-accent-foreground"
              : "text-muted-foreground",
          )}
        >
          <ChannelIcon channel={provider.id} className="size-4" />
          {provider.label}
        </Link>
      ))}
    </nav>
  );
}

const providerHref = (id: MessagingChannelId) =>
  `/settings/messaging-channels/${id}`;

const CHAT_PROVIDER_IDS = [
  "ms-teams",
  "slack",
  "telegram",
  "jira",
  "email",
] as const satisfies readonly MessagingChannelId[];

/**
 * Each provider page's name by its path, for the settings picker on a narrow
 * screen (see `SectionNavItem.pageLabels`).
 */
export const MESSAGING_PROVIDER_PAGE_LABELS: Readonly<Record<string, string>> =
  Object.fromEntries(
    CHAT_PROVIDER_IDS.map((id) => [
      `/settings/messaging-channels/${id}`,
      MESSAGING_CHANNEL_LABELS[id],
    ]),
  );
