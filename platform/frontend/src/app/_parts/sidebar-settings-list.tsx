"use client";

import {
  Container,
  Fingerprint,
  type LucideIcon,
  SlidersHorizontal,
  Workflow,
} from "lucide-react";
import React from "react";
import { NavRow } from "@/app/_parts/sidebar-rows";
import { useMessagingProviders } from "@/app/settings/messaging-channels/_parts/messaging-providers";
import {
  activeSettingsRowHref,
  type SettingsSidebarRow,
  useSettingsSidebarGroups,
} from "@/app/settings/settings-tabs";
import { ChannelIcon } from "@/components/channel-icon";
import { NavLabel, NavList } from "@/components/kit/nav";
import { SidebarGroup } from "@/components/ui/sidebar";
import { useSearchParams } from "@/lib/navigation";
import { cn } from "@/lib/utils/tailwind";

/**
 * Workspace settings in the sidebar, grouped as Organization, People, Chat
 * and apps, Platform and Infrastructure. The Overview has no row: the Settings
 * area row leads there. A page with pages of its own
 * (Agents, Identity providers, Messaging channels) lists them under its row
 * while one of them is open.
 */
export function SidebarSettingsList({ pathname }: { pathname: string }) {
  const searchParams = useSearchParams();
  const groups = useSettingsSidebarGroups();
  const activeHref = activeSettingsRowHref(
    pathname,
    groups.flatMap((group) => group.rows),
  );
  return (
    <SidebarGroup className="pt-0">
      {groups.map((group, index) => (
        <React.Fragment key={group.label}>
          <NavLabel first={index === 0}>{group.label}</NavLabel>
          <NavList
            aria-label={group.label}
            className={cn(index > 0 && "group-data-[collapsible=icon]:mt-2")}
          >
            {group.rows.map((row) => {
              const active = row.href === activeHref;
              return (
                <React.Fragment key={row.href}>
                  <NavRow
                    item={{
                      title: row.label,
                      url: row.href,
                      icon: row.Icon,
                      customIsActive: () =>
                        active && !hasOpenSubPage(row, pathname),
                    }}
                    pathname={pathname}
                    searchParams={searchParams}
                  />
                  {active && row.subPages && (
                    <SettingsSubPages
                      kind={row.subPages}
                      pathname={pathname}
                      searchParams={searchParams}
                    />
                  )}
                </React.Fragment>
              );
            })}
          </NavList>
        </React.Fragment>
      ))}
    </SidebarGroup>
  );
}

// === Internal helpers

function SettingsSubPages({
  kind,
  pathname,
  searchParams,
}: {
  kind: NonNullable<SettingsSidebarRow["subPages"]>;
  pathname: string;
  searchParams: URLSearchParams;
}) {
  if (kind === "messaging-channels") {
    return (
      <MessagingChannelRows pathname={pathname} searchParams={searchParams} />
    );
  }
  return SUB_PAGES[kind].map((page) => (
    <NavRow
      key={page.href}
      nested
      item={{
        title: page.label,
        url: page.href,
        icon: page.Icon,
        beta: page.beta,
        badgeLabel: "Beta",
        customIsActive: (path) => path === page.href,
      }}
      pathname={pathname}
      searchParams={searchParams}
    />
  ));
}

/** Each messaging provider's page, with whether it is set up. */
function MessagingChannelRows({
  pathname,
  searchParams,
}: {
  pathname: string;
  searchParams: URLSearchParams;
}) {
  const providers = useMessagingProviders();
  return providers.map((provider) => (
    <NavRow
      key={provider.id}
      nested
      item={{
        title: provider.label,
        url: provider.href,
        icon: channelIcon(provider.id),
        customIsActive: (path) => path === provider.href,
      }}
      note={
        provider.active === null
          ? undefined
          : provider.active
            ? "Active"
            : "Not set up"
      }
      pathname={pathname}
      searchParams={searchParams}
    />
  ));
}

/** A provider's logo as a row icon, made once per provider. */
function channelIcon(id: ChannelId) {
  let icon = CHANNEL_ICONS.get(id);
  if (!icon) {
    icon = function ProviderIcon({ className }: { className?: string }) {
      return <ChannelIcon channel={id} className={className} />;
    };
    CHANNEL_ICONS.set(id, icon);
  }
  return icon;
}

type ChannelId = React.ComponentProps<typeof ChannelIcon>["channel"];

const CHANNEL_ICONS = new Map<
  ChannelId,
  (props: { className?: string }) => React.ReactNode
>();

/** Whether one of the row's own pages, not the row itself, is open. */
function hasOpenSubPage(row: SettingsSidebarRow, pathname: string) {
  return !!row.subPages && pathname !== row.href;
}

const SUB_PAGES: Record<
  "agents" | "identity-providers",
  { label: string; href: string; Icon: LucideIcon; beta?: boolean }[]
> = {
  agents: [
    { label: "General", href: "/settings/agents", Icon: SlidersHorizontal },
    {
      label: "Runtimes",
      href: "/settings/agents/runtimes",
      Icon: Container,
      beta: true,
    },
  ],
  "identity-providers": [
    {
      label: "Single sign-on",
      href: "/settings/identity-providers",
      Icon: Fingerprint,
    },
    {
      label: "Workload identity",
      href: "/settings/identity-providers/workload-identity",
      Icon: Workflow,
    },
  ],
};
