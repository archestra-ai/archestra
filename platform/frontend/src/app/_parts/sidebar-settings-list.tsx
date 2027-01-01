"use client";

import { Fingerprint, type LucideIcon, Workflow } from "lucide-react";
import React from "react";
import { NavRow } from "@/app/_parts/sidebar-rows";
import {
  type SettingsPage,
  useSettingsNav,
} from "@/app/_parts/use-settings-nav";
import { useMessagingProviders } from "@/app/settings/messaging-channels/_parts/messaging-providers";
import { activeSettingsRowHref } from "@/app/settings/settings-tabs";
import { ChannelIcon } from "@/components/channel-icon";
import { NavLabel, NavList } from "@/components/kit/nav";
import { SidebarGroup } from "@/components/ui/sidebar";
import { useSearchParams } from "@/lib/navigation";

/**
 * All settings in the sidebar: Registries, System and Workspace. A row
 * that stands for several pages (General, People and access) lists them under
 * it while one of them is open, those in Workspace always; the page that is
 * open is the marked row.
 */
export function SidebarSettingsList({
  pathname,
  permissionMap,
  collapsed = false,
}: {
  pathname: string;
  permissionMap: Record<string, boolean>;
  /** The icon rail: only the open row lists its pages, to keep it short. */
  collapsed?: boolean;
}) {
  const searchParams = useSearchParams();
  const groups = useSettingsNav(permissionMap);
  const openHref = openPageHref({
    pathname,
    searchParams,
    hrefs: groups.flatMap((group) =>
      group.rows.flatMap((row) => row.pages.map((entry) => entry.href)),
    ),
  });
  return (
    <SidebarGroup className="p-0">
      {groups.map((group) => (
        <React.Fragment key={group.label}>
          <NavLabel>{group.label}</NavLabel>
          <NavList
            aria-label={group.label}
            className="group-data-[collapsible=icon]:mt-2"
          >
            {group.rows.map((row) => {
              const openPage = row.pages.find(
                (entry) => entry.href === openHref,
              );
              const listsPages = row.pages.length > 1;
              return (
                <React.Fragment key={row.label}>
                  <NavRow
                    item={{
                      title: row.label,
                      url: row.pages[0].url,
                      icon: row.icon,
                      customIsActive: () =>
                        !!openPage &&
                        !listsPages &&
                        !hasOpenSubPage(openPage, pathname),
                    }}
                    pathname={pathname}
                    searchParams={searchParams}
                  />
                  {!listsPages && openPage?.subPages && (
                    <SettingsSubPages
                      kind={openPage.subPages}
                      pathname={pathname}
                      searchParams={searchParams}
                    />
                  )}
                  {(openPage || (group.alwaysOpen && !collapsed)) &&
                    listsPages &&
                    row.pages.map((entry) => (
                      <React.Fragment key={entry.href}>
                        <NavRow
                          nested
                          item={{
                            title: entry.label,
                            url: entry.url,
                            icon: entry.Icon,
                            customIsActive: () =>
                              entry === openPage &&
                              !hasOpenSubPage(entry, pathname),
                          }}
                          pathname={pathname}
                          searchParams={searchParams}
                        />
                        {entry === openPage && entry.subPages && (
                          <SettingsSubPages
                            kind={entry.subPages}
                            pathname={pathname}
                            searchParams={searchParams}
                          />
                        )}
                      </React.Fragment>
                    ))}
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

/** The address of the page that is open: a record's page counts as its list. */
function openPageHref({
  pathname,
  searchParams,
  hrefs,
}: {
  pathname: string;
  searchParams: URLSearchParams;
  hrefs: string[];
}): string {
  if (pathname === "/nocturne") {
    return `/nocturne?tab=${searchParams.get("tab")}`;
  }
  // A record opened from a registry keeps its row marked.
  const registry = RECORD_REGISTRIES.find(([records]) =>
    pathname.startsWith(records),
  );
  if (registry) return registry[1];
  return activeSettingsRowHref(
    pathname,
    hrefs.map((href) => ({ href })),
  );
}

const RECORD_REGISTRIES = [
  ["/agents/", "/registries/agents"],
  ["/a2a/", "/registries/agents"],
  ["/skills/", "/registries/skills"],
  ["/mcp/registry/", "/registries/mcp"],
  ["/knowledge/", "/knowledge/knowledge-bases"],
] as const;

function SettingsSubPages({
  kind,
  pathname,
  searchParams,
}: {
  kind: NonNullable<SettingsPage["subPages"]>;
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

/** Whether a row under the page, not the page's own, is the open one. */
function hasOpenSubPage(entry: SettingsPage, pathname: string) {
  if (!entry.subPages) return false;
  return entry.subPages === "messaging-channels"
    ? pathname !== entry.href
    : SUB_PAGES[entry.subPages].some((sub) => sub.href === pathname);
}

const SUB_PAGES: Record<
  "identity-providers",
  { label: string; href: string; Icon: LucideIcon }[]
> = {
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
